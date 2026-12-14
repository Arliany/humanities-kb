/**
 * Test runner: runs every test/*.mjs in one process at a time and records the exit
 * code, wall-clock duration and the tail of the output.
 *
 * Why a runner exists at all: the delivery manual used to say "39 test files pass"
 * without a record of which files ran, which exited non-zero, or how long each took.
 * `node scripts/run-tests.mjs` writes `reports/lock-contention/test-run-<stamp>.json`
 * and prints a table; `--out` overrides the report path and `--only a,b` runs a subset.
 *
 *   node scripts/run-tests.mjs
 *   node scripts/run-tests.mjs --only lock-manager-recovery-check,smoke
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

const ROOT = path.resolve(import.meta.dirname, '..')
const TEST_DIR = path.join(ROOT, 'test')

function parseArgs(argv) {
  const out = { only: null, out: null, timeoutMs: 600000 }
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at]
    if (arg === '--only') out.only = String(argv[++at] ?? '').split(',').map(v => v.trim()).filter(Boolean)
    else if (arg === '--out') out.out = String(argv[++at] ?? '')
    else if (arg === '--timeout') out.timeoutMs = Number(argv[++at])
  }
  return out
}

/**
 * Run one test file.
 *
 * Output goes to real files, not pipes: under the Windows harness sandbox a child
 * process cannot open named pipes, and `stdio: 'pipe'` fails with EPERM. File-backed
 * stdio is also what `lib/ocr/ocr.mjs` has to do for the same reason.
 */
async function runOne(file, timeoutMs) {
  const started = Date.now()
  const captureDir = path.join(ROOT, 'tmp', 'test-capture')
  await fs.mkdir(captureDir, { recursive: true })
  const base = path.basename(file, '.mjs')
  const outPath = path.join(captureDir, `${base}.out.log`)
  const errPath = path.join(captureDir, `${base}.err.log`)
  const outHandle = await fs.open(outPath, 'w')
  const errHandle = await fs.open(errPath, 'w')
  const cleanup = async () => {
    await outHandle.close().catch(() => {})
    await errHandle.close().catch(() => {})
  }
  return new Promise(resolve => {
    let timedOut = false
    let child
    try {
      child = spawn(process.execPath, [file], {
        cwd: ROOT,
        stdio: ['ignore', outHandle.fd, errHandle.fd],
        env: { ...process.env, HKB_TEST_DIR: path.join(ROOT, 'tmp', 'test-run') },
      })
    } catch (error) {
      void cleanup().then(() => resolve({ file: path.basename(file), code: -1, ms: Date.now() - started, timedOut, stdout: '', stderr: String(error?.message ?? error) }))
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, timeoutMs)
    const finish = async code => {
      clearTimeout(timer)
      await cleanup()
      const out = await fs.readFile(outPath, 'utf8').catch(() => '')
      const err = await fs.readFile(errPath, 'utf8').catch(() => '')
      const pass = (out.match(/^PASS\b/gm) ?? []).length
      const fail = (out.match(/^FAIL\b/gm) ?? []).length
      // An explicit SKIPPED line (e.g. ENVIRONMENT_MISSING) is neither a pass nor a
      // failure: it must be visible as a skip in the summary, never rounded up.
      const skipped = /^SKIPPED\b/m.test(out)
      resolve({ file: path.basename(file), code: code ?? -1, ms: Date.now() - started, timedOut, pass, fail, skipped, stdout: out.slice(-4000), stderr: err.slice(-4000) })
    }
    child.on('error', error => {
      void cleanup().then(() => resolve({ file: path.basename(file), code: -1, ms: Date.now() - started, timedOut, stdout: '', stderr: String(error?.message ?? error) }))
    })
    child.on('close', code => { void finish(code) })
  })
}

const args = parseArgs(process.argv.slice(2))
const all = (await fs.readdir(TEST_DIR)).filter(name => name.endsWith('.mjs')).sort()
const selected = args.only === null ? all : all.filter(name => args.only.includes(name.replace(/\.mjs$/, '')) || args.only.includes(name))
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')
const outFile = args.out === null ? path.join(ROOT, 'reports', 'lock-contention', `test-run-${stamp}.json`) : path.resolve(args.out)

const results = []
for (const name of selected) {
  process.stdout.write(`... ${name}\n`)
  const result = await runOne(path.join(TEST_DIR, name), args.timeoutMs)
  results.push(result)
  const ok = result.code === 0 && result.fail === 0 && result.timedOut !== true && result.skipped !== true
  const mark = result.skipped === true ? 'SKIP' : ok ? 'PASS' : 'FAIL'
  process.stdout.write(`${mark}  ${name}  ${result.ms}ms  pass=${result.pass ?? 0} fail=${result.fail ?? 0}${result.skipped ? ' SKIPPED' : ''}${result.timedOut ? ' TIMEOUT' : ''}\n`)
}

const summary = {
  at: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  total: results.length,
  passed: results.filter(r => r.code === 0 && r.fail === 0 && r.timedOut !== true && r.skipped !== true).length,
  skipped: results.filter(r => r.skipped === true).length,
  failed: results.filter(r => !(r.code === 0 && r.fail === 0 && r.timedOut !== true && r.skipped !== true)).length,
  results,
}
await fs.mkdir(path.dirname(outFile), { recursive: true })
await fs.writeFile(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
process.stdout.write(`\n${summary.passed}/${summary.total} passed; ${summary.skipped} skipped; ${summary.failed} failed; report: ${outFile}\n`)
process.exitCode = summary.failed === 0 ? 0 : 1
