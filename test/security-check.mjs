/**
 * Security and multi-process checks (task §6.2–§6.4).
 *
 * Covers: DPAPI credential roundtrip, legacy plaintext-key migration (success and
 * failure), structured export refusal, key revocation, cross-process writer lock,
 * stale-lock recovery, malformed lock refusal and PID-reuse refusal.
 *
 *   node test/security-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { exportKnowledgeBase } from '../lib/export/pack.js'
import { startPanelServer } from '../panel/server.mjs'
import { acquireProcessLock, releaseProcessLock, inspectProcessLock, lockFile } from '../lib/core/process-lock.js'
import { storeSecret, loadSecret, deleteSecret, credentialFile } from '../lib/security/credentials.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const LEGACY_KEY = 'sk-legacy-plaintext-0123456789abcdef'

async function scanForSecret(dir, secret) {
  const hits = []
  async function walk(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { await walk(full); continue }
      if (entry.name.endsWith('.zip')) continue
      const stat = await fs.stat(full).catch(() => null)
      if (stat === null || stat.size > 2 * 1024 * 1024) continue
      const text = await fs.readFile(full, 'utf8').catch(() => '')
      if (text.includes(secret)) hits.push(path.relative(dir, full))
    }
  }
  await walk(dir)
  return hits
}

async function startPanel(kb) {
  const started = await startPanelServer({ kb, port: 0, skipProcessLock: true })
  const port = started.server.address().port
  return { started, port }
}

async function closePanel(panel) {
  await new Promise(resolve => panel.started.server.close(resolve))
}

async function exportPanelFile(root) {
  const index = await openIndex(root)
  try {
    const report = await exportKnowledgeBase({ root, index, config: normalizeConfig({}) }, { profile: 'knowledge_only', outputDir: path.join(root, 'exports') })
    if (report.ok !== true) return { ok: false, message: 'export not ok' }
    const zip = report.archive
    const out = path.join(os.tmpdir(), `hkb-sec-export-${Date.now().toString(36)}`)
    await fs.mkdir(out, { recursive: true })
    const { execFileSync } = await import('node:child_process')
    execFileSync('tar', ['-xf', zip, '-C', out, 'config/panel.json'], { stdio: 'ignore' })
    const text = await fs.readFile(path.join(out, 'config', 'panel.json'), 'utf8').catch(() => null)
    await fs.rm(out, { recursive: true, force: true })
    return { ok: true, panel: text }
  } finally {
    index.close?.()
  }
}

async function main() {
  // ---------------------------------------------------------------- DPAPI
  if (process.platform === 'win32' && process.env.HKB_DISABLE_DPAPI !== '1') {
    const root = path.join(os.tmpdir(), `hkb-dpapi-${Date.now().toString(36)}`)
    const stored = await storeSecret(root, 'secret-roundtrip-value', 'test')
    check('DPAPI stores a secret', stored.ok === true, stored.reason ?? '')
    if (stored.ok) {
      const raw = await fs.readFile(stored.file, 'utf8')
      check('credential file does not contain plaintext', !raw.includes('secret-roundtrip-value'), `${raw.length} bytes`)
      const loaded = await loadSecret(root, 'test')
      check('DPAPI decrypts to the same secret', loaded.ok === true && loaded.secret === 'secret-roundtrip-value')
      await deleteSecret(root, 'test')
      check('delete removes the credential file', !(await fs.stat(credentialFile(root, 'test')).then(() => true).catch(() => false)))
    }
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  } else {
    console.log('NOT RUN [SEC] DPAPI roundtrip (platform or HKB_DISABLE_DPAPI)')
  }

  // ------------------------------------------- legacy migration (success)
  const kbA = path.join(os.tmpdir(), `hkb-key-migrate-${Date.now().toString(36)}`)
  await ensureKb(kbA)
  await fs.mkdir(path.join(kbA, 'config'), { recursive: true })
  await fs.writeFile(path.join(kbA, 'config', 'panel.json'), JSON.stringify({
    provider: 'openai', model: '', cloud: { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: LEGACY_KEY },
  }, null, 2), 'utf8')
  const panelA = await startPanel(kbA)
  try {
    const stored = JSON.parse(await fs.readFile(path.join(kbA, 'config', 'panel.json'), 'utf8'))
    check('legacy plaintext key is removed from panel.json', String(stored.cloud?.apiKey ?? '') === '', JSON.stringify(stored.cloud))
    check('panel.json keeps only has_key reference', stored.cloud?.has_key === true && stored.cloud?.key_ref === 'cloud')
    const loaded = await loadSecret(kbA, 'cloud')
    check('migrated key survives in the credential store', loaded.ok === true && loaded.secret === LEGACY_KEY)
    const status = await fetch(`http://127.0.0.1:${panelA.port}/api/status`).then(response => response.json())
    check('status reports the key as configured, not its value', status.model_choice.cloud_configured === true && JSON.stringify(status).includes(LEGACY_KEY) === false)
    const leaked = await scanForSecret(kbA, LEGACY_KEY)
    check('no plaintext key remains in the knowledge base', leaked.length === 0, leaked.join(','))
    const exported = await exportPanelFile(kbA)
    check('export after migration contains no plaintext key', exported.ok === true && exported.panel !== null && !exported.panel.includes(LEGACY_KEY), exported.message ?? 'ok')
    const revoked = await fetch(`http://127.0.0.1:${panelA.port}/api/credentials/revoke`, { method: 'POST' }).then(response => response.json())
    check('revoke clears the key reference', revoked.ok === true && revoked.has_key === false)
    const afterRevoke = JSON.parse(await fs.readFile(path.join(kbA, 'config', 'panel.json'), 'utf8'))
    check('revoked panel.json has has_key=false', afterRevoke.cloud?.has_key === false)
    check('revoked credential file is gone', (await loadSecret(kbA, 'cloud')).ok === false)
  } finally {
    await closePanel(panelA)
    await fs.rm(kbA, { recursive: true, force: true }).catch(() => {})
  }

  // ------------------------------------------- legacy migration (failure)
  const previousDisable = process.env.HKB_DISABLE_DPAPI
  process.env.HKB_DISABLE_DPAPI = '1'
  const kbB = path.join(os.tmpdir(), `hkb-key-legacy-${Date.now().toString(36)}`)
  await ensureKb(kbB)
  await fs.writeFile(path.join(kbB, 'config', 'panel.json'), JSON.stringify({
    provider: 'openai', model: '', cloud: { baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: LEGACY_KEY },
  }, null, 2), 'utf8')
  const panelB = await startPanel(kbB)
  try {
    const status = await fetch(`http://127.0.0.1:${panelB.port}/api/status`).then(response => response.json())
    check('failed migration is reported, not hidden', status.model_choice.cloud_legacy_plain_key === true, JSON.stringify(status.model_choice))
    let exportError = null
    try {
      await exportPanelFile(kbB)
    } catch (error) {
      exportError = error
    }
    check('export refuses while a plaintext key remains', exportError?.code === 'EXPORT_FAILED', String(exportError?.code ?? exportError?.message))
    const stillThere = JSON.parse(await fs.readFile(path.join(kbB, 'config', 'panel.json'), 'utf8'))
    check('failed migration does not silently drop the key', String(stillThere.cloud?.apiKey ?? '') === LEGACY_KEY)
  } finally {
    await closePanel(panelB)
    await fs.rm(kbB, { recursive: true, force: true }).catch(() => {})
    if (previousDisable === undefined) delete process.env.HKB_DISABLE_DPAPI
    else process.env.HKB_DISABLE_DPAPI = previousDisable
  }

  // ------------------------------------------------------------ process lock
  const root = path.join(os.tmpdir(), `hkb-lock-${Date.now().toString(36)}`)
  await ensureKb(root)
  const first = await acquireProcessLock(root, { kbId: 'kb_test' })
  check('first process acquires the writer lock', first.ok === true && (await inspectProcessLock(root))?.pid === process.pid)
  const reentrant = await acquireProcessLock(root, { kbId: 'kb_test' })
  check('same process re-acquires reentrantly', reentrant.ok === true && reentrant.reentrant === true)
  await releaseProcessLock(first.lock)
  check('release removes the lock file', (await inspectProcessLock(root)) === undefined)

  const childScript = path.join(root, 'hold-lock.mjs')
  const marker = path.join(root, 'lock-ready.json')
  const lockModule = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'core', 'process-lock.js')).href
  await fs.writeFile(childScript, [
    `import fs from 'node:fs/promises'`,
    `import { acquireProcessLock } from ${JSON.stringify(lockModule)}`,
    `const lock = await acquireProcessLock(process.env.LOCK_ROOT, { kbId: 'kb_child' })`,
    `await fs.writeFile(process.env.LOCK_READY, JSON.stringify({ ok: lock.ok, code: lock.code ?? null, pid: process.pid }))`,
    `if (!lock.ok) process.exit(2)`,
    `setTimeout(() => {}, 60000)`,
  ].join('\n'), 'utf8')
  const child = spawn(process.execPath, [childScript], { env: { ...process.env, LOCK_ROOT: root, LOCK_READY: marker }, stdio: 'ignore' })
  for (let i = 0; i < 50; i += 1) {
    if (await fs.stat(marker).then(() => true).catch(() => false)) break
    await sleep(100)
  }
  const ready = JSON.parse(await fs.readFile(marker, 'utf8'))
  check('child process holds the lock', ready.ok === true, JSON.stringify(ready))
  const blocked = await acquireProcessLock(root, { kbId: 'kb_main' })
  check('second process is refused with holder identity', blocked.ok === false && blocked.code === 'LOCKED' && blocked.holder?.pid === ready.pid, blocked.code ?? '')
  child.kill()
  await new Promise(resolve => child.once('exit', resolve))
  const recovered = await acquireProcessLock(root, { kbId: 'kb_main' })
  check('dead-holder lock is recovered after verifying the process is gone', recovered.ok === true && recovered.recovered === true)
  await releaseProcessLock(recovered.lock)

  await fs.writeFile(lockFile(root), 'not a json lock', 'utf8')
  const malformed = await acquireProcessLock(root, { kbId: 'kb_main' })
  check('malformed lock is refused, not deleted', malformed.ok === false && malformed.code === 'LOCK_UNREADABLE', malformed.code ?? '')
  await fs.rm(lockFile(root), { force: true })

  await fs.writeFile(lockFile(root), JSON.stringify({
    pid: process.pid, host: os.hostname(), process_started_at: '2000-01-01T00:00:00.000Z', acquired_at: new Date().toISOString(), token: 'stale-token', kb_id: 'kb_test',
  }, null, 2), 'utf8')
  const reuse = await acquireProcessLock(root, { kbId: 'kb_main' })
  check('PID reuse is detected by process start time', reuse.ok === false && reuse.code === 'LOCK_PID_REUSE', reuse.code ?? '')
  await fs.rm(path.join(root, '.hkb-writer.lock'), { force: true })
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('security suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nSECURITY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
