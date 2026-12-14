/**
 * Config wiring checks (task §6.1).
 *
 * `panelPort` and `ocr.unlockDpi` were documented but dropped by normalizeConfig, so
 * the values never reached the panel or the OCR renderer. These checks cover both the
 * normalized config and the real panel listener.
 *
 *   node test/config-check.mjs
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { normalizeConfig } from '../lib/core/config.js'
import { resolveUnlockDpi } from '../lib/ocr/unlock.js'
import { startPanelServer } from '../panel/server.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function main() {
  const good = normalizeConfig({ panelPort: 7899, ocr: { unlockDpi: 250 } })
  check('valid panelPort reaches the normalized config', good.panelPort === 7899, String(good.panelPort))
  check('valid unlockDpi reaches the normalized config', good.ocr.unlockDpi === 250, String(good.ocr.unlockDpi))
  check('valid values produce no warnings', (good.warnings ?? []).length === 0, JSON.stringify(good.warnings))

  const badPort = normalizeConfig({ panelPort: 80 })
  check('invalid panelPort falls back to 7860', badPort.panelPort === 7860, String(badPort.panelPort))
  check('invalid panelPort records a warning', (badPort.warnings ?? []).some(entry => entry.field === 'panelPort'), JSON.stringify(badPort.warnings))

  const badDpi = normalizeConfig({ ocr: { unlockDpi: 10 } })
  check('invalid unlockDpi falls back to 300', badDpi.ocr.unlockDpi === 300, String(badDpi.ocr.unlockDpi))
  check('invalid unlockDpi records a warning', (badDpi.warnings ?? []).some(entry => entry.field === 'ocr.unlockDpi'),
    JSON.stringify(badDpi.warnings))

  check('resolveUnlockDpi uses the configured value', resolveUnlockDpi(good, undefined) === 250, String(resolveUnlockDpi(good, undefined)))
  check('resolveUnlockDpi honours an explicit override', resolveUnlockDpi(good, 200) === 200)
  check('resolveUnlockDpi falls back to 300', resolveUnlockDpi(normalizeConfig({}), undefined) === 300)

  // Phase 1: learning concurrency (1–6, default 4, visible warning when invalid).
  const learningDefault = normalizeConfig({})
  check('learning.maxWorkers defaults to 4', learningDefault.learning?.maxWorkers === 4, String(learningDefault.learning?.maxWorkers))
  const learningSix = normalizeConfig({ learning: { maxWorkers: 6 } })
  check('learning.maxWorkers accepts the upper bound 6', learningSix.learning.maxWorkers === 6 && (learningSix.warnings ?? []).length === 0, JSON.stringify(learningSix))
  const learningBad = normalizeConfig({ learning: { maxWorkers: 9 } })
  check('learning.maxWorkers above 6 falls back to 4', learningBad.learning.maxWorkers === 4, String(learningBad.learning.maxWorkers))
  check('learning.maxWorkers records a visible warning', (learningBad.warnings ?? []).some(entry => entry.field === 'learning.maxWorkers'), JSON.stringify(learningBad.warnings))
  const learningZero = normalizeConfig({ learning: { maxWorkers: 0 } })
  check('learning.maxWorkers refuses 0 (no unlimited concurrency)', learningZero.learning.maxWorkers === 4 && (learningZero.warnings ?? []).some(entry => entry.field === 'learning.maxWorkers'), String(learningZero.learning.maxWorkers))
  const learningFraction = normalizeConfig({ learning: { maxWorkers: 2.5 } })
  check('learning.maxWorkers refuses a fraction', learningFraction.learning.maxWorkers === 4, String(learningFraction.learning.maxWorkers))

  // The panel must listen on the port it is given (wiring from index.startPanel is
  // `config.panelPort` → this argument; verified together with the config above).
  const root = path.join(os.tmpdir(), `hkb-config-${Date.now().toString(36)}`)
  const port = await freePort()
  const started = await startPanelServer({ kb: root, port, skipProcessLock: true })
  try {
    const actual = started.server.address().port
    const health = await fetch(`http://127.0.0.1:${actual}/api/health`).then(response => response.json())
    check('panel listens on the requested port', actual === port && health.app === 'humanities-kb-panel', `${actual}/${port}`)
  } finally {
    await new Promise(resolve => started.server.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('config suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nCONFIG ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
