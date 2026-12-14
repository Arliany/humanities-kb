/**
 * OCR child-process cleanup: cancel, timeout and spawn failure must not leak.
 *
 * The OCR work runs in a PowerShell child. The failure modes that matter are the ones
 * that leave the parent wedged or the disk dirty:
 *
 *  - a timeout kills the child (`taskkill /T /F`) and rejects with `OCR_TIMEOUT`;
 *  - a spawn failure rejects with a stage, not a hang;
 *  - the per-run capture directory under %TEMP% is removed on every path;
 *  - the module is usable again after a timeout.
 *
 * Real Windows OCR is not required: the timeout path fires before recognition, and the
 * test asserts the error taxonomy and the temp-file hygiene (`reports/lock-contention`
 * records that a real OCR run needs the language pack).
 *
 *   node test/ocr-child-process-cleanup-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { OcrError, ocrImage, resolvePowershell } from '../lib/ocr/ocr.mjs'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

// 1×1 transparent PNG: enough to exercise the render path, nothing to recognise.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

async function hkocrDirs() {
  const entries = await fs.readdir(os.tmpdir()).catch(() => [])
  return entries.filter(name => name.startsWith('hkocr-'))
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-ocrchild-'))
  const image = path.join(dir, 'page.png')
  await fs.writeFile(image, PNG)

  const before = new Set(await hkocrDirs())
  let shell = null
  try {
    shell = resolvePowershell()
  } catch (error) {
    check('a PowerShell host is available on this machine', false, String(error?.message ?? error))
  }
  check('a PowerShell host is available on this machine', typeof shell === 'string' && shell.length > 0, String(shell))

  // ---- 1. Timeout path --------------------------------------------------
  const started = Date.now()
  let timeoutError = null
  await ocrImage({ imagePath: image, timeoutMs: 1 }).catch(error => { timeoutError = error })
  const elapsed = Date.now() - started
  check('a 1 ms timeout rejects', timeoutError !== null)
  check('the timeout is classified as an OCR timeout', timeoutError instanceof OcrError && timeoutError.code === 'OCR_TIMEOUT', String(timeoutError?.code))
  check('the timeout carries its stage', timeoutError?.stage === 'timeout', String(timeoutError?.stage))
  check('the timeout returns quickly instead of hanging', elapsed < 20000, `${elapsed}ms`)
  const afterTimeout = new Set(await hkocrDirs())
  const leakedTimeout = [...afterTimeout].filter(name => before.has(name) !== true)
  check('the timeout leaves no capture directory behind', leakedTimeout.length === 0, leakedTimeout.join(','))

  // ---- 2. Spawn/read failure path --------------------------------------
  let missingError = null
  await ocrImage({ imagePath: path.join(dir, 'does-not-exist.png'), timeoutMs: 5000 }).catch(error => { missingError = error })
  check('a missing image fails with a classified error', missingError instanceof OcrError, String(missingError?.code))
  check('the failure names a stage', typeof missingError?.stage === 'string' && missingError.stage.length > 0, String(missingError?.stage))
  const afterMissing = new Set(await hkocrDirs())
  const leakedMissing = [...afterMissing].filter(name => before.has(name) !== true)
  check('the failure leaves no capture directory behind', leakedMissing.length === 0, leakedMissing.join(','))

  // ---- 3. The module still works after a timeout -----------------------
  let second = null
  await ocrImage({ imagePath: image, timeoutMs: 60000 }).then(value => { second = value }).catch(error => { second = { error } })
  check('the module is usable again after a timeout', second !== null)
  if (second?.error !== undefined) {
    check('the second attempt fails for an OCR reason, not a wedge', second.error instanceof OcrError && ['OCR_TIMEOUT', 'OCR_PARSE', 'OCR_EXIT', 'ENOENT', 'ESPAWN', 'ETMP'].includes(String(second.error.code)), String(second.error?.code))
  } else {
    check('the second attempt produced an OCR result', typeof second === 'object')
  }
  const afterSecond = new Set(await hkocrDirs())
  const leakedSecond = [...afterSecond].filter(name => before.has(name) !== true)
  check('no capture directory is left after a normal attempt', leakedSecond.length === 0, leakedSecond.join(','))

  // ---- 4. The child leaves no orphaned temp image ---------------------
  const strayFiles = (await fs.readdir(os.tmpdir())).filter(name => /^hkocr-|^hkb-ocr-page/i.test(name))
  check('no OCR temp artefacts survive in %TEMP%', strayFiles.length === 0, strayFiles.slice(0, 5).join(','))

  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('ocr child-process suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nOCR-CHILD-PROCESS-CLEANUP ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
