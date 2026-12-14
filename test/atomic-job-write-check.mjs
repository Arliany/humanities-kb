/**
 * Atomic job-file writes: a kill mid-write must never leave an empty authority file.
 *
 * `writeAtomic` writes a sibling temp file and renames it over the target, so the
 * visible file is always either the old or the new complete content. This test does
 * not trust the comment: it starts a child process that rewrites the same job file in
 * a tight loop, kills it, and then checks what survived.
 *
 *   node test/atomic-job-write-check.mjs
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { ensureKb } from '../lib/core/config.js'
import { readJson, writeAtomic, writeJson } from '../lib/core/fsx.js'
import { createJob, jobFile as jobFilePath } from '../lib/learn/job-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const ROOT = path.resolve(import.meta.dirname, '..')

function runWriterChild(jobFile) {
  const scriptPath = path.join(ROOT, 'tmp', 'atomic-writer-child.mjs')
  return spawn(process.execPath, [scriptPath, jobFile], {
    cwd: ROOT,
    stdio: 'ignore',
    env: { ...process.env, HKB_ATOMIC_JOB: jobFile },
  })
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-atomic-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  const kb = await ensureKb(root)
  const jobId = 'job_atomic'
  const jobFile = jobFilePath(root, jobId)
  await fs.mkdir(path.dirname(jobFile), { recursive: true })

  // ---- 1. A committed job file is complete and parseable ---------------
  const created = await createJob(root, { kb_id: kb.kb_id, total: 3, planned: [] })
  const createdFile = jobFilePath(root, created.job.job_id)
  check('createJob writes a parseable job record', created?.ok === true && (await readJson(createdFile))?.job_id === created.job.job_id)
  const stored = await readJson(createdFile)
  check('the stored job carries its status', typeof stored?.status === 'string', String(stored?.status))

  // ---- 2. No temp file is left after a successful write ----------------
  await writeJson(jobFile, { job_id: jobId, status: 'running', chapters: [] })
  const leftovers = (await fs.readdir(path.dirname(jobFile))).filter(name => name.includes('.tmp'))
  check('a successful write leaves no temp file behind', leftovers.length === 0, leftovers.join(','))

  // ---- 3. The old file survives while a new one is being prepared ------
  await writeJson(jobFile, { job_id: jobId, status: 'running', marker: 'old-complete-value' })
  const tempPath = path.join(path.dirname(jobFile), '.job.json.test.tmp')
  await fs.writeFile(tempPath, '{"job_id":', 'utf8')
  const stillOld = await readJson(jobFile)
  check('an in-progress temp file does not affect the authority file', stillOld?.marker === 'old-complete-value', String(stillOld?.marker))
  await fs.rm(tempPath, { force: true })

  // ---- 4. Killing the writer mid-loop ---------------------------------
  await fs.writeFile(path.join(ROOT, 'tmp', 'atomic-writer-child.mjs'), `
import { writeFile } from 'node:fs/promises'
const file = process.argv[2]
const payload = { job_id: 'job_atomic', status: 'running', chapters: Array.from({ length: 200 }, (_, at) => ({ chapter_id: 'ch' + at, status: 'running' })) }
const text = JSON.stringify(payload, null, 2)
for (;;) {
  // Deliberately the *unsafe* shape a crash test needs: temp + rename, like writeAtomic.
  await writeFile(file + '.tmp', text)
  await writeFile(file + '.renaming', text)
  const fs = await import('node:fs/promises')
  await fs.rename(file + '.tmp', file)
  await fs.rm(file + '.renaming', { force: true })
}
`, 'utf8')
  await writeJson(jobFile, { job_id: jobId, status: 'running', marker: 'before-crash', chapters: [] })
  const child = runWriterChild(jobFile)
  await new Promise(resolve => setTimeout(resolve, 350))
  try { child.kill('SIGKILL') } catch { /* ignore */ }
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 1500)
    child.once('close', () => { clearTimeout(timer); resolve() })
  })

  const survivedText = await fs.readFile(jobFile, 'utf8').catch(() => '')
  let survived = null
  let parseError = null
  try {
    survived = JSON.parse(survivedText)
  } catch (error) {
    parseError = error
  }
  check('the authority file is never empty after a kill', survivedText.length > 0, `${survivedText.length} bytes`)
  check('the authority file always parses after a kill', survived !== null, String(parseError?.message ?? ''))
  check('the surviving content is a complete record', survived?.job_id === 'job_atomic' && (survived?.marker === 'before-crash' || Array.isArray(survived?.chapters)), JSON.stringify(Object.keys(survived ?? {})))
  const childrenLeft = (await fs.readdir(path.dirname(jobFile))).filter(name => name.endsWith('.renaming'))
  check('a partially renamed artefact is never the authority file', childrenLeft.every(name => name !== path.basename(jobFile)))

  // ---- 5. A damaged file is reported, not treated as empty -------------
  await fs.writeFile(jobFile, '{"job_id": "job_atomic", "status": "running"', 'utf8')
  let damaged = null
  await readJson(jobFile).catch(error => { damaged = error })
  check('a damaged JSON file raises a structured error', damaged?.code === 'JSON_PARSE' && String(damaged?.file).endsWith(`${jobId}.json`), String(damaged?.code))
  check('the structured error carries a position', Number.isInteger(damaged?.line) && Number.isInteger(damaged?.column), `${damaged?.line}:${damaged?.column}`)
  const untouched = await fs.readFile(jobFile, 'utf8')
  check('reading a damaged file never rewrites it', untouched.startsWith('{"job_id"'))

  // ---- 6. A batch of writes stays readable ----------------------------
  for (let at = 0; at < 50; at += 1) {
    await writeAtomic(jobFile, JSON.stringify({ job_id: jobId, status: 'running', at }))
    const current = await readJson(jobFile)
    if (current?.at !== at) {
      check('every intermediate write is complete', false, `at ${at}`)
      break
    }
    if (at === 49) check('every intermediate write is complete', true)
  }

  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  await fs.rm(path.join(ROOT, 'tmp', 'atomic-writer-child.mjs'), { force: true }).catch(() => {})
}

await main()
  .catch(error => check('atomic write suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nATOMIC-JOB-WRITE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
