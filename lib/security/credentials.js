/**
 * Credential storage adapter.
 *
 * API keys must never live inside a migratable knowledge base. On Windows this
 * module protects secrets with DPAPI (`CurrentUser` scope) through PowerShell and
 * stores only the ciphertext under `%APPDATA%\humanities-kb\credentials`. On other
 * platforms it reports "unsupported" instead of inventing a homemade cipher — the
 * caller then asks the user to re-enter the key per session rather than writing
 * plaintext into the knowledge base.
 *
 * The knowledge base keeps only a reference (`has_key` / `key_ref`).
 *
 * @module humanities-kb/lib/security/credentials
 */

import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

/** Directory for protected secrets (never inside the knowledge base). */
export function credentialDir() {
  const base = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(base, 'humanities-kb', 'credentials')
}

/** Stable per-library + per-key file name. */
export function credentialFile(root, keyRef = 'cloud') {
  const digest = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 24)
  return path.join(credentialDir(), `${digest}-${String(keyRef).replace(/[^A-Za-z0-9_-]/g, '_')}.bin`)
}

/** True when the platform has a supported secure store. */
export function secureStoreSupported() {
  return process.platform === 'win32' && process.env.HKB_DISABLE_DPAPI !== '1'
}

function runPowerShell(script, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const out = []
    const err = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) reject(new Error(`PowerShell 退出码 ${code}：${Buffer.concat(err).toString('utf8').slice(0, 300)}`))
      else resolve(Buffer.concat(out).toString('utf8').trim())
    })
    child.stdin.end(input)
  })
}

const PROTECT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$b64 = [Console]::In.ReadToEnd().Trim()',
  '$bytes = [Convert]::FromBase64String($b64)',
  '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, "CurrentUser")',
  '[Convert]::ToBase64String($protected)',
].join('\n')

const UNPROTECT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$b64 = [Console]::In.ReadToEnd().Trim()',
  '$bytes = [Convert]::FromBase64String($b64)',
  '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, "CurrentUser")',
  '[Convert]::ToBase64String($plain)',
].join('\n')

/**
 * Store one secret.
 * @returns {Promise<{ok: boolean, file?: string, reason?: string}>}
 */
export async function storeSecret(root, secret, keyRef = 'cloud') {
  if (typeof secret !== 'string' || secret === '') return { ok: false, reason: '密钥为空' }
  if (!secureStoreSupported()) {
    return { ok: false, reason: process.platform === 'win32' ? 'DPAPI 已被环境变量禁用' : '当前平台没有受支持的凭据存储；请不要把密钥写入知识库' }
  }
  try {
    const protectedB64 = await runPowerShell(PROTECT_SCRIPT, Buffer.from(secret, 'utf8').toString('base64'))
    if (!/^[A-Za-z0-9+/=]+$/.test(protectedB64) || protectedB64.length < 16) return { ok: false, reason: 'DPAPI 返回内容异常' }
    await fs.mkdir(credentialDir(), { recursive: true })
    const file = credentialFile(root, keyRef)
    await fs.writeFile(file, protectedB64, 'utf8')
    return { ok: true, file }
  } catch (error) {
    return { ok: false, reason: `DPAPI 保护失败：${String(error?.message ?? error).slice(0, 300)}` }
  }
}

/**
 * Load one secret.
 * @returns {Promise<{ok: boolean, secret?: string, reason?: string}>}
 */
export async function loadSecret(root, keyRef = 'cloud') {
  if (!secureStoreSupported()) return { ok: false, reason: '当前平台没有受支持的凭据存储' }
  const file = credentialFile(root, keyRef)
  try {
    const protectedB64 = (await fs.readFile(file, 'utf8')).trim()
    if (protectedB64 === '') return { ok: false, reason: '凭据文件为空' }
    const plainB64 = await runPowerShell(UNPROTECT_SCRIPT, protectedB64)
    return { ok: true, secret: Buffer.from(plainB64, 'base64').toString('utf8') }
  } catch (error) {
    return { ok: false, reason: `读取凭据失败：${String(error?.message ?? error).slice(0, 300)}` }
  }
}

/** Delete one stored secret. */
export async function deleteSecret(root, keyRef = 'cloud') {
  try {
    await fs.rm(credentialFile(root, keyRef), { force: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** Whether a secret file exists (does not decrypt it). */
export async function hasSecret(root, keyRef = 'cloud') {
  try {
    await fs.access(credentialFile(root, keyRef))
    return true
  } catch {
    return false
  }
}
