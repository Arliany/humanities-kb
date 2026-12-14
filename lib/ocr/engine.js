/**
 * OCR engine selection: local Windows OCR, or the dsh-vision-router branch.
 *
 * The panel runs as a plain Node HTTP server, so it cannot call another DSH
 * plugin's tools directly. What it *can* do is detect that dsh-vision-router is
 * installed in the local DSH profile and offer the vision branch: render the
 * pages to PNG, hand the task to the agent session (which owns the `vision_ocr`
 * tool), and write the transcriptions back. That is why `vision` resolves to a
 * *plan*, not to an in-process executor. When the plugin is absent the branch is
 * unavailable and the default local OCR runs, which is exactly the fallback the
 * panel promises.
 *
 * Detection is filesystem-only and never imports the other plugin: importing it
 * would need the DSH host context and would couple two independent bundles.
 *
 * @module humanities-kb/lib/ocr/engine
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Requested engine values accepted from the panel and the tool. */
export const OCR_ENGINE_CHOICES = Object.freeze(['auto', 'windows', 'vision'])

/** Cache window for the filesystem probe (profile installs rarely change). */
const PROBE_TTL_MS = 60_000

let cachedProbe = null
let cachedAt = 0

/**
 * Locate an installed dsh-vision-router package in the DSH profiles.
 *
 * Checked, in order:
 *   1. `HKB_VISION_ROUTER` (explicit directory or package.json path);
 *   2. `<home>/.dsh/profiles/<profile>/node_modules/dsh-vision-router`;
 *   3. pnpm's content store under `node_modules/.pnpm/dsh-vision-router@*`.
 *
 * A package is accepted only when its own `name` field is `dsh-vision-router`,
 * so an unrelated directory with a similar name cannot turn the branch on.
 *
 * @param {object} [options] `{ home, override, fresh }`.
 * @returns {Promise<{available: boolean, version: string|null, path: string|null,
 *   profile: string|null, manifest: string|null, checked: number, reason: string}>}
 */
export async function detectVisionRouter(options = {}) {
  const fresh = options.fresh === true
  if (!fresh && cachedProbe !== null && Date.now() - cachedAt < PROBE_TTL_MS) return cachedProbe

  const home = options.home ?? process.env.USERPROFILE ?? process.env.HOME ?? os.homedir()
  const override = options.override ?? process.env.HKB_VISION_ROUTER
  const candidates = []
  if (typeof override === 'string' && override.trim() !== '') {
    const value = override.trim()
    candidates.push(value.endsWith('package.json') ? value : path.join(value, 'package.json'))
  }
  const profilesDir = path.join(home, '.dsh', 'profiles')
  let profiles = []
  try {
    profiles = await fs.readdir(profilesDir, { withFileTypes: true })
  } catch {
    profiles = []
  }
  for (const entry of profiles) {
    if (entry.isDirectory() !== true) continue
    const base = path.join(profilesDir, entry.name, 'node_modules')
    candidates.push({ file: path.join(base, 'dsh-vision-router', 'package.json'), profile: entry.name })
    let pnpm = []
    try {
      pnpm = await fs.readdir(path.join(base, '.pnpm'))
    } catch {
      pnpm = []
    }
    for (const dir of pnpm) {
      if (!dir.startsWith('dsh-vision-router@')) continue
      candidates.push({
        file: path.join(base, '.pnpm', dir, 'node_modules', 'dsh-vision-router', 'package.json'),
        profile: entry.name,
      })
    }
  }

  let checked = 0
  for (const candidate of candidates) {
    const file = typeof candidate === 'string' ? candidate : candidate.file
    const profile = typeof candidate === 'string' ? null : (candidate.profile ?? null)
    checked += 1
    try {
      const pkg = JSON.parse(await fs.readFile(file, 'utf8'))
      if (pkg?.name !== 'dsh-vision-router') continue
      const probe = {
        available: true,
        version: typeof pkg.version === 'string' ? pkg.version : null,
        path: path.dirname(file),
        profile,
        manifest: file,
        checked,
        reason: '',
      }
      cachedProbe = probe
      cachedAt = Date.now()
      return probe
    } catch {
      // Missing or unreadable: keep looking.
    }
  }
  const probe = {
    available: false,
    version: null,
    path: null,
    profile: null,
    manifest: null,
    checked,
    reason: '未在本机 DSH profile 中检测到 dsh-vision-router',
  }
  cachedProbe = probe
  cachedAt = Date.now()
  return probe
}

/** Forget the probe cache (tests and explicit panel refresh). */
export function resetVisionRouterProbe() {
  cachedProbe = null
  cachedAt = 0
}

/**
 * Resolve the engine a request actually runs.
 *
 * `auto` deliberately stays on local OCR: the vision branch needs an agent turn
 * to transcribe, so silently switching a background panel job to "plan only"
 * would look like a hang. `vision` is an explicit, visible choice.
 *
 * @param {string|undefined} requested `auto` | `windows` | `vision`.
 * @param {object} detection result of {@link detectVisionRouter}.
 * @returns {{engine: 'windows'|'vision', mode: 'execute'|'plan', requested: string,
 *   fallback: boolean, reason: string|null}}
 */
export function resolveOcrEngine(requested, detection) {
  const wanted = OCR_ENGINE_CHOICES.includes(requested) ? requested : 'auto'
  if (wanted === 'vision') {
    if (detection?.available === true) {
      return { engine: 'vision', mode: 'plan', requested: wanted, fallback: false, reason: null }
    }
    return {
      engine: 'windows',
      mode: 'execute',
      requested: wanted,
      fallback: true,
      reason: '未检测到 dsh-vision-router，已按默认方式用本地 Windows OCR 解锁',
    }
  }
  return { engine: 'windows', mode: 'execute', requested: wanted, fallback: false, reason: null }
}

/** One-line, human-readable description of the detected vision branch. */
export function describeVisionRouter(detection) {
  if (detection?.available !== true) {
    return '未检测到 dsh-vision-router：OCR 使用本地 Windows 识别（默认方式）'
  }
  const version = detection.version === null ? '' : ` v${detection.version}`
  return `已检测到 dsh-vision-router${version}：可选视觉 OCR（由会话智能体用 vision_ocr 转写页面）`
}
