/**
 * Read-only forensic scan of a knowledge base's learning/OCR job records.
 *
 * Used by the lock-contention investigation to answer "what actually happened in
 * the two `running + claim=0` incidents" from the durable job files. It never
 * writes to the knowledge base.
 *
 *   node scripts/11-job-forensics.mjs <kb-root>
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

const root = process.argv[2]
if (root === undefined) {
  console.error('usage: node scripts/11-job-forensics.mjs <kb-root> [out.json]')
  process.exit(2)
}
const outFile = process.argv[3] ?? null

const jobsDir = path.join(root, 'learning-state', 'jobs')
const perfDir = path.join(root, 'reports', 'performance')

async function listJson(dir) {
  const entries = await fs.readdir(dir).catch(() => [])
  return entries.filter(name => name.endsWith('.json') && !name.endsWith('.summary.json') && name !== 'active.json').sort()
}

const outcomes = []
for (const name of await listJson(jobsDir)) {
  const text = await fs.readFile(path.join(jobsDir, name), 'utf8').catch(() => '')
  let job
  try {
    job = JSON.parse(text)
  } catch {
    outcomes.push({ file: name, parse_error: true, bytes: text.length })
    continue
  }
  const chapters = Array.isArray(job.chapters) ? job.chapters : []
  const tracePath = path.join(perfDir, `learning-${job.job_id}.jsonl`)
  const traceText = await fs.readFile(tracePath, 'utf8').catch(() => '')
  let traceEvents = 0
  let tornLines = 0
  for (const line of traceText.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      JSON.parse(line)
      traceEvents += 1
    } catch {
      tornLines += 1
    }
  }
  const created = Date.parse(job.created_at ?? '')
  const finished = Date.parse(job.finished_at ?? job.updated_at ?? '')
  outcomes.push({
    file: name,
    job_id: job.job_id,
    status: job.status,
    needs_recovery: job.needs_recovery === true,
    cancel_requested: job.cancel_requested === true,
    request: { count: job.request?.count ?? null, max_workers: job.request?.max_workers ?? null, ocr: job.request?.ocr === true },
    created_at: job.created_at ?? null,
    finished_at: job.finished_at ?? null,
    wall_ms: Number.isFinite(created) && Number.isFinite(finished) ? finished - created : null,
    done: job.done ?? 0,
    failed: job.failed ?? 0,
    skipped: job.skipped ?? 0,
    chapters_running: chapters.filter(entry => entry.status === 'running').length,
    chapters_total_entries: chapters.length,
    planned: Array.isArray(job.planned) ? job.planned.length : 0,
    perf_summary: job.perf_summary ?? null,
    trace_events: traceEvents,
    trace_torn_lines: tornLines,
    timeline: Array.isArray(job.timeline) ? job.timeline.map(entry => `${entry.event}@${entry.at}`) : [],
    last_error: job.last_error ?? null,
    last_log: Array.isArray(job.log) ? job.log.slice(-3) : [],
    result: job.result ?? null,
  })
}

const summary = {
  root,
  scanned_at: new Date().toISOString(),
  job_count: outcomes.length,
  statuses: outcomes.reduce((acc, entry) => {
    const key = entry.parse_error === true ? 'unparsable' : String(entry.status)
    acc[key] = (acc[key] ?? 0) + 1
    return acc
  }, {}),
  suspicious: outcomes.filter(entry => (entry.status === 'interrupted' && entry.done === 0)
    || (entry.status === 'failed')
    || (entry.status === 'completed' && entry.done === 0 && entry.processed !== 0)
    || entry.trace_torn_lines > 0
    || entry.parse_error === true),
  jobs: outcomes,
}
if (outFile === null) console.log(JSON.stringify(summary, null, 2))
else {
  await fs.mkdir(path.dirname(outFile), { recursive: true })
  await fs.writeFile(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log(`wrote ${outFile} (${summary.job_count} jobs)`)
}
