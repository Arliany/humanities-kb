/**
 * Print the interrupted/cancelled learning jobs from a forensics JSON report.
 * Read-only: it only reads the report produced by `11-job-forensics.mjs`.
 *
 *   node scripts/11-job-forensics-pick.mjs <forensics.json>
 */

import fs from 'node:fs/promises'
import process from 'node:process'

const file = process.argv[2]
if (file === undefined) {
  console.error('usage: node scripts/11-job-forensics-pick.mjs <forensics.json>')
  process.exit(2)
}
const report = JSON.parse(await fs.readFile(file, 'utf8'))
const pick = (report.jobs ?? [])
  .filter(job => ['interrupted', 'cancelled'].includes(job.status))
  .map(job => ({
    job_id: job.job_id,
    status: job.status,
    wall_ms: job.wall_ms,
    done: job.done,
    failed: job.failed,
    skipped: job.skipped,
    planned: job.planned,
    chapter_entries: job.chapters_total_entries,
    chapters_running: job.chapters_running,
    trace_events: job.trace_events,
    trace_torn_lines: job.trace_torn_lines,
    request: job.request,
    timeline: job.timeline,
    last_error: job.last_error,
    last_log: job.last_log,
    result: job.result,
  }))
console.log(JSON.stringify(pick, null, 2))
