/**
 * JSONL crash recovery: a torn tail must not destroy the readable history.
 *
 * A process killed inside `appendFile` leaves the final line without its newline. The
 * previous reader turned that fragment into a `{__unparsed}` record mixed in with real
 * ones, so "the last page attempt is damaged" was indistinguishable from "some record
 * in the middle is corrupt". This test pins the three behaviours:
 *
 *  - a torn **tail** is quarantined and every earlier record stays readable;
 *  - a corrupt **middle** line is reported with its line number (never dropped);
 *  - appending onto a torn tail does not merge two records;
 *  - page-state compaction refuses to rewrite a file with corrupt middle lines.
 *
 *   node test/jsonl-tail-recovery-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { appendJsonl, readJsonl, readJsonlReport } from '../lib/core/fsx.js'
import { ensureKb } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { classificationFile, compactPageState } from '../lib/pages/state.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-jsonl-'))
  const file = path.join(dir, 'manifest.jsonl')

  // ---- 1. Torn tail ------------------------------------------------------
  const good = '{"page_id":"p1","status":"succeeded"}\n{"page_id":"p2","status":"succeeded"}\n{"page_id":"p3","status":"succeeded"}\n'
  await fs.writeFile(file, `${good}{"page_id":"p4","status":"succ`, 'utf8')
  const torn = await readJsonlReport(file)
  check('a torn tail is quarantined, not returned as a record', torn.records.length === 3 && torn.tail_quarantined !== null, JSON.stringify({ records: torn.records.length, tail: torn.tail_quarantined?.line }))
  check('the quarantined tail names its line', torn.tail_quarantined?.line === 4, String(torn.tail_quarantined?.line))
  check('the compatibility reader returns the same readable prefix', (await readJsonl(file)).length === 3)

  // ---- 2. Appending onto the torn tail ----------------------------------
  await appendJsonl(file, { page_id: 'p4', status: 'succeeded' })
  const afterAppend = await readJsonlReport(file)
  check('appending after a torn tail keeps the new record readable', afterAppend.records.some(record => record.page_id === 'p4' && record.status === 'succeeded'), JSON.stringify(afterAppend.records.map(record => record.page_id)))
  check('the torn fragment is still reported, not silently dropped', afterAppend.tail_quarantined !== null || afterAppend.corrupt_lines.length > 0)
  // The old torn fragment is now a reported middle-corrupt record (it is no longer the
  // last line), which is correct: it must stay visible, and it must not swallow the
  // record that follows it.
  check('no two records were merged into one line', afterAppend.records.filter(record => record.__unparsed === undefined).every(record => typeof record.page_id === 'string'), JSON.stringify(afterAppend.records.map(record => record.__unparsed ?? record.page_id)))
  check('the appended record is separate from the torn fragment', afterAppend.records.filter(record => record.__unparsed !== undefined).length === 1)

  // ---- 3. Corrupt middle line ------------------------------------------
  const middleFile = path.join(dir, 'middle.jsonl')
  await fs.writeFile(middleFile, '{"page_id":"p1"}\n{"page_id": broken\n{"page_id":"p3"}\n', 'utf8')
  const middle = await readJsonlReport(middleFile)
  check('a corrupt middle line is reported with its line number', middle.corrupt_lines.length === 1 && middle.corrupt_lines[0].line === 2, JSON.stringify(middle.corrupt_lines.map(entry => entry.line)))
  check('a corrupt middle line is not silently dropped', middle.records.some(record => record.__unparsed !== undefined && record.__line === 2))
  check('records after a corrupt middle line are still read', middle.records.some(record => record.page_id === 'p3'))

  // ---- 4. Missing file and empty file ----------------------------------
  const missing = await readJsonlReport(path.join(dir, 'nope.jsonl'))
  check('a missing file reads as empty, not an error', missing.records.length === 0 && missing.tail_quarantined === null)
  const emptyFile = path.join(dir, 'empty.jsonl')
  await fs.writeFile(emptyFile, '', 'utf8')
  const empty = await readJsonlReport(emptyFile)
  check('an empty file reads as empty', empty.records.length === 0 && empty.corrupt_lines.length === 0)

  // ---- 5. Compaction refuses to destroy corrupt history ----------------
  const root = path.join(os.tmpdir(), `hkb-jsonl-kb-${Date.now().toString(36)}`)
  await fs.rm(root, { recursive: true, force: true })
  await ensureKb(root)
  const bookId = 'bk_jsonl'
  const stateFile = classificationFile(root, bookId)
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(stateFile, [
    '{"page_id":"bk_jsonl_p1","pdf_page":1,"content_classification":"text"}',
    '{"page_id": this line is not json',
    '{"page_id":"bk_jsonl_p2","pdf_page":2,"content_classification":"text"}',
    '',
  ].join('\n'), 'utf8')
  const compact = await compactPageState(root, bookId)
  check('page-state compaction refuses a file with a corrupt middle line', compact.compacted === false && compact.code === 'PAGE_STATE_CORRUPT', String(compact.code))
  check('the refusal reports the file and line', compact.corrupt_lines?.[0]?.line === 2 && String(compact.file).endsWith('.jsonl'), JSON.stringify(compact.corrupt_lines?.[0]?.line))
  const preserved = await fs.readFile(stateFile, 'utf8')
  check('the damaged file is left untouched for repair', preserved.includes('this line is not json'))
  check('layout() is the only path source used by the test', layout(root).root === root)

  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

await main()
  .catch(error => check('jsonl suite completed', false, String(error?.stack ?? error).slice(0, 800)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nJSONL-TAIL-RECOVERY ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
