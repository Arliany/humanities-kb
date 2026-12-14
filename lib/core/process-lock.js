/**
 * Cross-process writer lock for one knowledge base.
 *
 * The in-process file lock in `lock.js` serialises concurrent tool calls; it cannot
 * stop a second Node process (another DSH instance or a standalone panel) from
 * writing the same library. This module adds one OS-level writer:
 *
 *  - acquisition is an atomic exclusive create of `.hkb-writer.lock`;
 *  - the lock records pid, host, process start time, kb_id and heartbeat;
 *  - a second process is refused with the holder's identity;
 *  - a lock whose pid is dead on the same host is recovered automatically (the
 *    process provably no longer exists); a lock from another host, an unreadable
 *    lock, or a live pid whose start time does not match (PID reuse) is refused
 *    and needs a human decision;
 *  - when the pid exists but cannot be verified (PID recycled to a protected
 *    process, or a sandbox that cannot spawn the start-time probe), a heartbeat
 *    nobody refreshed for `STALE_HEARTBEAT_MS` proves the writer is gone and the
 *    lock is recovered. Without that proof it stays refused.
 *
 * @module humanities-kb/lib/core/process-lock
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'

const HOST = (() => {
  try { return os.hostname() } catch { return 'unknown-host' }
})()

/** How often the holder refreshes `heartbeat_at`. */
export const HEARTBEAT_INTERVAL_MS = 20000
/**
 * How long a lock may go without a heartbeat before it counts as abandoned.
 *
 * This is the second liveness witness. The PID table lies in two ways: a dead
 * owner's PID can be recycled to an unrelated process, and `process.kill(pid, 0)`
 * reports EPERM (which `pidAlive` reads as "alive") for a PID this process is not
 * allowed to open. The start-time cross-check that exposes both cases needs
 * PowerShell, and a sandboxed host cannot spawn it. A holder that is really
 * running refreshes every `HEARTBEAT_INTERVAL_MS`; a record nobody touched for
 * several minutes proves the writer is gone even when the PID says otherwise.
 */
export const STALE_HEARTBEAT_MS = 10 * 60 * 1000

/**
 * Age of a lock's heartbeat in milliseconds, or null when the record carries none.
 * Falls back to `acquired_at` so a lock written by an older version still ages.
 */
export function heartbeatAgeMs(record, now = Date.now()) {
  const beat = record?.heartbeat_at ?? record?.acquired_at
  const at = Date.parse(String(beat ?? ''))
  return Number.isFinite(at) ? now - at : null
}

/** True only when the record carries a heartbeat that provably stopped. */
export function heartbeatExpired(record, now = Date.now()) {
  const age = heartbeatAgeMs(record, now)
  return age !== null && age > STALE_HEARTBEAT_MS
}

export function lockFile(root) {
  return path.join(root, '.hkb-writer.lock')
}

function processStartedAt() {
  return new Date(Date.now() - process.uptime() * 1000).toISOString()
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Process start time via PowerShell (Windows only); null when unavailable.
 *
 * This runs on the lock-recovery path, where a wrong answer means either stealing a
 * live process's lock or refusing to recover a dead one. It must therefore be total:
 * a missing PowerShell, a sandbox that forbids piped child stdio (spawn throws
 * synchronously there), a hung child and a malformed reply all resolve to `null`, which
 * callers treat as "cannot verify" — never as "different process".
 */
async function processStartTime(pid) {
  if (process.platform !== 'win32') return null
  return new Promise(resolve => {
    const script = `try { (Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch { '' }`
    let child
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    } catch {
      // Sandboxed hosts can reject the spawn itself; "cannot verify" is the safe answer.
      resolve(null)
      return
    }
    const out = []
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    // A wedged PowerShell must not hold lock recovery hostage.
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish(null)
    }, 5000)
    timer.unref?.()
    child.stdout?.on('data', chunk => out.push(chunk))
    child.on('error', () => finish(null))
    child.on('close', () => {
      const text = Buffer.concat(out).toString('utf8').trim()
      finish(text === '' ? null : text)
    })
  })
}

/** Read the current lock, or undefined. */
export async function inspectProcessLock(root) {
  try {
    const raw = await fs.readFile(lockFile(root), 'utf8')
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function writeLock(file, record) {
  return fs.writeFile(file, JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'w' })
}

/**
 * Acquire the writer lock.
 * @param {string} root knowledge-base root.
 * @param {object} [options] `{ kbId, force, probe }`. `probe` swaps the two liveness
 *   primitives (`pidAlive`, `processStartTime`) and exists for tests only.
 * @returns {Promise<{ok: boolean, code?: string, lock?: object, holder?: object, reason?: string, reentrant?: boolean, recovered?: boolean}>}
 */
export async function acquireProcessLock(root, options = {}) {
  const aliveOf = options.probe?.pidAlive ?? pidAlive
  const startTimeOf = options.probe?.processStartTime ?? processStartTime
  const file = lockFile(root)
  const record = {
    pid: process.pid,
    host: HOST,
    process_started_at: processStartedAt(),
    acquired_at: new Date().toISOString(),
    heartbeat_at: new Date().toISOString(),
    kb_id: options.kbId ?? null,
    token: randomBytes(12).toString('hex'),
  }
  let handle
  try {
    handle = await fs.open(file, 'wx')
  } catch (error) {
    if (error?.code !== 'EEXIST') return { ok: false, code: 'LOCK_IO', reason: String(error?.message ?? error) }
    const existing = await inspectProcessLock(root)
    if (existing === undefined) {
      return { ok: false, code: 'LOCK_UNREADABLE', reason: '锁文件存在但无法解析；请人工检查后再决定是否删除', file }
    }
    if (existing.pid === process.pid && existing.host === HOST) {
      // Same PID is only reentrant when it is really this process; a recycled PID
      // with a different start time must not inherit someone else's lock.
      const actual = await startTimeOf(process.pid)
      if (actual !== null && existing.process_started_at !== undefined) {
        const diff = Math.abs(Date.parse(actual) - Date.parse(existing.process_started_at))
        if (Number.isFinite(diff) && diff > 5000) {
          return { ok: false, code: 'LOCK_PID_REUSE', holder: existing, reason: '锁中的 PID 已被其他进程复用；请人工确认后删除锁文件' }
        }
      }
      return { ok: true, reentrant: true, lock: existing }
    }
    if (existing.host !== HOST) {
      return { ok: false, code: 'LOCK_OTHER_HOST', holder: existing, reason: `另一台主机（${existing.host}）持有写锁；请在该主机关闭写入服务` }
    }
    // Liveness has two independent witnesses: the PID table and the heartbeat.
    let evidence
    if (aliveOf(existing.pid)) {
      // PID may have been reused by an unrelated process; compare start time.
      const actual = existing.process_started_at === undefined ? null : await startTimeOf(existing.pid)
      if (actual !== null) {
        const diff = Math.abs(Date.parse(actual) - Date.parse(existing.process_started_at))
        if (Number.isFinite(diff) && diff > 5000) {
          return { ok: false, code: 'LOCK_PID_REUSE', holder: existing, reason: '锁中的 PID 已被其他进程复用；请人工确认后删除锁文件' }
        }
        // The recorded process is verifiably still itself: never steal its lock,
        // even if its heartbeat stalled (a hung holder may still hold writings).
        return { ok: false, code: 'LOCKED', holder: existing, reason: `进程 ${existing.pid}（${existing.host}）正在写该知识库` }
      }
      // The pid exists but cannot be verified: `process.kill(pid, 0)` reports EPERM
      // for a recycled PID owned by another user, and spawning PowerShell to read
      // the start time fails under a sandbox. A heartbeat nobody refreshed for
      // several intervals is the only remaining proof that the writer is gone.
      if (!heartbeatExpired(existing)) {
        return { ok: false, code: 'LOCKED', holder: existing, reason: `进程 ${existing.pid}（${existing.host}）可能正在写该知识库；无法校验其启动时间，且心跳仍在刷新` }
      }
      evidence = 'stale-heartbeat'
    } else {
      // The recorded process no longer exists: safe stale recovery.
      evidence = 'dead-pid'
    }
    if (options.force === false) {
      return { ok: false, code: 'STALE_LOCK', holder: existing, reason: evidence === 'dead-pid' ? '发现残留锁（进程已不存在）；可安全恢复' : '发现残留锁（心跳已停止）；可安全恢复' }
    }
    await fs.rm(file, { force: true })
    try {
      handle = await fs.open(file, 'wx')
    } catch (second) {
      return { ok: false, code: 'LOCK_RACE', reason: `恢复锁时发生竞争：${String(second?.message ?? second)}` }
    }
    record.recovered = {
      pid: existing.pid,
      host: existing.host,
      acquired_at: existing.acquired_at ?? null,
      heartbeat_at: existing.heartbeat_at ?? null,
      evidence,
    }
  }
  try {
    await handle.writeFile(JSON.stringify(record, null, 2), 'utf8')
    await handle.close()
  } catch (error) {
    try { await handle.close() } catch { /* already closed */ }
    return { ok: false, code: 'LOCK_IO', reason: `写入锁失败：${String(error?.message ?? error)}` }
  }

  const lock = {
    ...record,
    file,
    release: () => releaseProcessLock(lock),
    heartbeat: null,
  }
  lock.heartbeat = setInterval(() => {
    // Only refresh a lock we still own; do not resurrect a deleted lock.
    inspectProcessLock(root).then(current => {
      if (current?.token === record.token) writeLock(file, { ...current, heartbeat_at: new Date().toISOString() }).catch(() => {})
    }).catch(() => {})
  }, HEARTBEAT_INTERVAL_MS)
  lock.heartbeat.unref?.()
  return { ok: true, lock, reentrant: false, recovered: record.recovered !== undefined }
}

/**
 * Release a lock owned by this process.
 * @param {object} lock value from `acquireProcessLock`.
 */
export async function releaseProcessLock(lock) {
  if (lock === undefined || lock === null) return false
  if (lock.heartbeat !== null && lock.heartbeat !== undefined) clearInterval(lock.heartbeat)
  const current = await inspectProcessLock(path.dirname(lock.file))
  if (current?.token !== lock.token) return false
  await fs.rm(lock.file, { force: true })
  return true
}
