/**
 * ACE background-job checks: immediate submission, a single writer, real stage
 * counters, pause at a safe checkpoint, resume, cancel that keeps finished
 * batches, and restart recovery that marks a dead run interrupted.
 *
 *   node test/corpus-synthesis-job-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, waitForAceJob } from './fixtures/ace-fixture.mjs'
import {
  submitSynthesisJob,
  waitForSynthesisJob,
  synthesisStatus,
  listSynthesisJobs,
  pauseSynthesisJob,
  resumeSynthesisJob,
  cancelSynthesisJob,
} from '../lib/hce/corpus-synthesis/runner.js'
import { jobSummary, readJob, updateJob, recoverJobs, jobsDir } from '../lib/hce/corpus-synthesis/job-store.js'
import { readWorkspaceSafe } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { layout } from '../lib/core/paths.js'
import { readJsonl } from '../lib/core/fsx.js'

const { check, report } = createSuite('ACE-JOB')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Slow chat: enough time to observe and steer a running job. */
function slowChat(fixture, delayMs = 90) {
  const base = createAceChat(fixture)
  const calls = []
  return {
    calls,
    chat: async prompt => {
      calls.push(prompt)
      await sleep(delayMs)
      return base.chat(prompt)
    },
  }
}

async function pollUntil(fn, timeoutMs = 10000, intervalMs = 20) {
  const started = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - started > timeoutMs) return null
    await sleep(intervalMs)
  }
}

async function main() {
  const fixture = await createAceFixture()
  try {
    const slow = slowChat(fixture)
    const startedAt = Date.now()
    const submitted = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: slow.chat }, { mode: 'full', max_workers: 2, max_retries: 0 })
    const submitMs = Date.now() - startedAt
    check('submit returns quickly with a job id', submitted.ok === true && submitted.accepted === true && submitMs < 3000, `${submitMs}ms`)
    const second = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: slow.chat }, { mode: 'auto' })
    check('a second writer is refused as BUSY', second.ok === true && second.accepted === false && second.busy === true && second.existing?.job_id === submitted.job_id, JSON.stringify({ accepted: second.accepted, existing: second.existing?.job_id }))

    const running = await pollUntil(async () => {
      const job = await readJob(fixture.root, submitted.job_id)
      return job !== null && job !== undefined && ['queued', 'running'].includes(job.status) ? true : null
    })
    check('job starts running in the background', running === true)

    const waited = await waitForAceJob(fixture.root, submitted.job_id, { timeoutMs: 60000, pollMs: 30 })
    check('first job completes', waited.job?.status === 'completed', JSON.stringify({ status: waited.job?.status, error: waited.job?.last_error }))
    const summary = jobSummary(waited.job)
    check('status exposes stage and real counters', summary.current_stage === 'workspace_commit' && summary.progress_percent === 100 && summary.batches_total > 0 && summary.batches_completed === summary.batches_total, JSON.stringify({ stage: summary.current_stage, percent: summary.progress_percent }))
    check('status exposes coverage and model-call budget', summary.coverage?.cards_total > 0 && summary.model_calls > 0 && summary.model_call_budget === 400)
    check('status is resumable=false after a clean completion', summary.resumable === false)

    const listed = await listSynthesisJobs(fixture.root, 5)
    check('list returns recent jobs', listed.ok === true && listed.jobs.length >= 1 && listed.jobs[0].job_id === submitted.job_id)
    const fetched = await synthesisStatus(fixture.root, submitted.job_id)
    check('get returns the requested job', fetched.ok === true && fetched.job.job_id === submitted.job_id)

    // Pause -> resume on a second fixture.
    const fixture2 = await createAceFixture()
    try {
      const slow2 = slowChat(fixture2, 120)
      const job2 = await submitSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: slow2.chat }, { mode: 'full', max_workers: 1, max_retries: 0 })
      const observed = await pollUntil(async () => {
        const job = await readJob(fixture2.root, job2.job_id)
        return (job?.progress?.batches_completed ?? 0) >= 1 ? job : null
      })
      check('job makes batch progress before pause', observed !== null, JSON.stringify(observed?.progress))
      const paused = await pauseSynthesisJob(fixture2.root, job2.job_id)
      check('pause request is accepted', paused.ok === true)
      const pausedJob = await waitForAceJob(fixture2.root, job2.job_id, { timeoutMs: 30000, pollMs: 20 })
      check('job stops as paused', pausedJob.job?.status === 'paused', String(pausedJob.job?.status))
      check('paused job is resumable', jobSummary(pausedJob.job).resumable === true)
      const savedBatches = await readJsonl(layout(fixture2.root).aceBatchResults(job2.run_id))
      check('pause keeps finished batches on disk', savedBatches.length > 0, String(savedBatches.length))

      const resumed = await resumeSynthesisJob({ root: fixture2.root, config: fixture2.config, chat: slow2.chat }, job2.job_id)
      check('resume is accepted', resumed.ok === true && resumed.resumed === true)
      const finished = await waitForAceJob(fixture2.root, job2.job_id, { timeoutMs: 60000, pollMs: 30 })
      check('resumed job completes', finished.job?.status === 'completed', JSON.stringify({ status: finished.job?.status, error: finished.job?.last_error }))
      check('resume created a workspace', (await readWorkspaceSafe(fixture2.root)).available === true)
    } finally {
      await fixture2.close()
    }

    // Cancel -> keep results -> resume to completion.
    const fixture3 = await createAceFixture()
    try {
      const slow3 = slowChat(fixture3, 120)
      const job3 = await submitSynthesisJob({ root: fixture3.root, config: fixture3.config, chat: slow3.chat }, { mode: 'full', max_workers: 1, max_retries: 0 })
      await pollUntil(async () => {
        const job = await readJob(fixture3.root, job3.job_id)
        return (job?.progress?.batches_completed ?? 0) >= 1 ? job : null
      })
      const cancelled = await cancelSynthesisJob(fixture3.root, job3.job_id)
      check('cancel request is accepted', cancelled.ok === true)
      const cancelledJob = await waitForAceJob(fixture3.root, job3.job_id, { timeoutMs: 30000, pollMs: 20 })
      check('job stops as cancelled', cancelledJob.job?.status === 'cancelled', String(cancelledJob.job?.status))
      const kept = await readJsonl(layout(fixture3.root).aceBatchResults(job3.run_id))
      check('cancelled job keeps finished batches', kept.length > 0, String(kept.length))
      check('cancelled job did not commit a workspace', (await readWorkspaceSafe(fixture3.root)).available === false)

      const resumed = await resumeSynthesisJob({ root: fixture3.root, config: fixture3.config, chat: slow3.chat }, job3.job_id)
      check('cancelled job can be resumed', resumed.ok === true)
      const finished = await waitForAceJob(fixture3.root, job3.job_id, { timeoutMs: 60000, pollMs: 30 })
      check('resumed cancelled job completes', finished.job?.status === 'completed', JSON.stringify({ status: finished.job?.status, error: finished.job?.last_error }))
    } finally {
      await fixture3.close()
    }

    // Restart recovery: a dead process must be marked interrupted, never completed.
    const fixture4 = await createAceFixture()
    try {
      const slow4 = slowChat(fixture4)
      const job4 = await submitSynthesisJob({ root: fixture4.root, config: fixture4.config, chat: slow4.chat }, { mode: 'full', max_workers: 1, max_retries: 0 })
      await waitForAceJob(fixture4.root, job4.job_id, { timeoutMs: 60000, pollMs: 30 })
      await updateJob(fixture4.root, job4.job_id, {
        status: 'running',
        pid: 999999,
        host: 'dead-host-for-test',
        heartbeat_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      })
      const interrupted = await recoverJobs(fixture4.root)
      check('dead running job is recovered as interrupted', interrupted.some(job => job.job_id === job4.job_id) && (await readJob(fixture4.root, job4.job_id)).status === 'interrupted')
      check('interrupted job is marked resumable', jobSummary(await readJob(fixture4.root, job4.job_id)).resumable === true)
      const resumeStats = await resumeSynthesisJob({ root: fixture4.root, config: fixture4.config, chat: slow4.chat }, job4.job_id)
      check('interrupted job can be resumed', resumeStats.ok === true)
      const done = await waitForAceJob(fixture4.root, job4.job_id, { timeoutMs: 60000, pollMs: 30 })
      check('resumed interrupted job completes', done.job?.status === 'completed', JSON.stringify({ status: done.job?.status, error: done.job?.last_error }))
      check('resume of an already-finished run does not duplicate batch results', (await readJsonl(layout(fixture4.root).aceBatchResults(job4.run_id))).length === jobSummary(done.job).batches_total)
    } finally {
      await fixture4.close()
    }
    check('job files live under learning-state/ace-jobs', jobsDir(fixture.root).includes('ace-jobs'))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('job suite completed', false, describeError(error)))
  .finally(() => report())
