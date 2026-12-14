/**
 * HCE Phase 2 — RCA run lifecycle, idempotency, cancel/timeout/resume.
 *
 *   node test/hce-rca-run-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture, createQueueChat, makeCandidate } from './fixtures/rca-fixture.mjs'
import { rcaSnippetKey } from '../lib/hce/rca/context-builder.js'
import { runRca, proposeHceRelations, getRcaRun, commitHceRelationCandidates, resumeRcaRun } from '../lib/hce/rca/orchestrator.js'
import { createRun, startRun, markInterrupted, updateRun, getRun } from '../lib/hce/rca/run-store.js'
import { RCA_PROTOCOL_VERSION, RCA_CODES } from '../lib/hce/rca/constants.js'
import { listHceObjects, getHceObject } from '../lib/hce/store.js'
import { listClaims } from '../lib/epistemic/store.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-RCA-RUN')

function requestFor(fixture, overrides = {}) {
  return {
    request_id: `req_${Date.now()}`,
    scope: fixture.scope(),
    query: '',
    limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 6, model_timeout_ms: 500 },
    policy: { auto_publish_explicit_relations: false },
    dry_run: true,
    ...overrides,
  }
}

async function main() {
  const fixture = await createRcaFixture()
  try {
    const { A, B, C } = fixture.concepts
    const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
    const candidate = makeCandidate({
      participants: [{ role: 'explainer', ref_id: B.object_id }, { role: 'explained', ref_id: A.object_id }],
      evidenceKeys: [cardKey],
    })
    const relationsBefore = (await listHceObjects(fixture.root, 'relation')).length
    const claimsBefore = (await listClaims(fixture.root)).length

    // Full run: commits a claim and a relation.
    const chat = createQueueChat([{ candidates: [candidate] }])
    const first = await runRca({ ...fixture.context, chat: chat.chat }, requestFor(fixture, { dry_run: false }))
    check('full run completes', first.ok === true, JSON.stringify(first.errors).slice(0, 240))
    check('full run creates exactly one relation', (await listHceObjects(fixture.root, 'relation')).length === relationsBefore + 1)
    check('full run creates one claim', (await listClaims(fixture.root)).length === claimsBefore + 1)
    const createdRelation = await getHceObject(fixture.root, 'relation', first.relation_refs[0])
    check('created relation is candidate by default', createdRelation?.lifecycle_status === 'candidate', createdRelation?.lifecycle_status)
    check('run report files exist', await Promise.all([
      layout(fixture.root).rcaRunFile(first.run_id),
      layout(fixture.root).rcaCandidates(first.run_id),
      layout(fixture.root).rcaValidation(first.run_id),
      layout(fixture.root).rcaCheckpoints(first.run_id),
      layout(fixture.root).rcaSummary(first.run_id),
    ].map(file => fs.access(file).then(() => true).catch(() => false))).then(values => values.every(Boolean)))

    // Retry the same run: duplicate relation, no duplicate claim.
    const retryChat = createQueueChat([{ candidates: [candidate] }])
    const retry = await runRca({ ...fixture.context, chat: retryChat.chat }, requestFor(fixture, { dry_run: false }))
    check('retry completes', retry.ok === true, JSON.stringify(retry.errors).slice(0, 200))
    check('retry does not duplicate the relation', (await listHceObjects(fixture.root, 'relation')).length === relationsBefore + 1)
    check('retry does not duplicate the claim', (await listClaims(fixture.root)).length === claimsBefore + 1)
    check('retry reports a duplicate', retry.counts.duplicates >= 1, JSON.stringify(retry.counts))

    // Two concurrent runs creating the same relation.
    const concurrent = await Promise.all([
      runRca({ ...fixture.context, chat: createQueueChat([{ candidates: [candidate] }]).chat }, requestFor(fixture, { dry_run: false })),
      runRca({ ...fixture.context, chat: createQueueChat([{ candidates: [candidate] }]).chat }, requestFor(fixture, { dry_run: false })),
    ])
    check('concurrent runs never duplicate the relation', (await listHceObjects(fixture.root, 'relation')).length === relationsBefore + 1)
    check('concurrent runs report no store conflict', concurrent.every(result => (result.errors ?? []).every(error => error.code !== RCA_CODES.STORE_CONFLICT)), JSON.stringify(concurrent.map(result => result.errors).slice(0, 200)))

    // Invalid JSON: one repair attempt, then a structured failure.
    const invalidChat = createQueueChat(['not json at all', 'still not json'])
    const invalid = await runRca({ ...fixture.context, chat: invalidChat.chat }, requestFor(fixture))
    check('invalid JSON fails with a stable code', invalid.ok === false && invalid.errors.some(error => error.code === RCA_CODES.MODEL_INVALID_JSON))
    check('invalid JSON is repaired exactly once', invalidChat.count === 2, String(invalidChat.count))

    // One repair succeeds.
    const repairChat = createQueueChat(['not json', JSON.stringify({ candidates: [candidate] })])
    const repaired = await runRca({ ...fixture.context, chat: repairChat.chat }, requestFor(fixture))
    check('a single repair can recover', repaired.ok === true, JSON.stringify(repaired.errors).slice(0, 200))
    check('repair used two model calls', repairChat.count === 2)

    // Timeout is bounded and structured.
    const started = Date.now()
    const timeout = await runRca({ ...fixture.context, chat: () => new Promise(() => {}) }, requestFor(fixture, {
      limits: { max_sources: 8, max_relation_candidates: 4, max_model_calls: 6, model_timeout_ms: 30 },
    }))
    check('timeout returns a stable code', timeout.ok === false && timeout.errors.some(error => error.code === RCA_CODES.MODEL_TIMEOUT), JSON.stringify(timeout.errors).slice(0, 200))
    check('timeout does not hang the run', Date.now() - started < 3000, `${Date.now() - started}ms`)

    // Cancellation: no further model call, no relation written.
    const controller = new AbortController()
    const cancelChat = (prompt, options) => {
      controller.abort()
      return JSON.stringify({ candidates: [candidate] })
    }
    const cancelled = await runRca({ ...fixture.context, chat: cancelChat, signal: controller.signal }, requestFor(fixture))
    check('cancelled run is marked cancelled', cancelled.status === 'cancelled', cancelled.status)
    check('cancelled run writes no relation', (await listHceObjects(fixture.root, 'relation')).length === relationsBefore + 1)

    // Resume an interrupted run with no checkpointed candidates.
    const interrupted = await createRun(fixture.context, {
      protocol_version: RCA_PROTOCOL_VERSION,
      request_id: 'req_resume',
      request: requestFor(fixture, { dry_run: false }),
      scope_summary: null,
      limits: requestFor(fixture).limits,
      policy: {},
      focus_snapshot: null,
      model: { adapter: 'chat', label: 'fake' },
    })
    await startRun(fixture.context, interrupted.run_id)
    await markInterrupted(fixture.context, interrupted.run_id)
    const resumed = await resumeRcaRun({ ...fixture.context, chat: createQueueChat([{ candidates: [candidate] }]).chat }, interrupted.run_id)
    check('interrupted run resumes', resumed.ok === true && resumed.resumed === true, JSON.stringify(resumed).slice(0, 240))
    check('resumed run writes the relation once', (await listHceObjects(fixture.root, 'relation')).length === relationsBefore + 1)
    const again = await resumeRcaRun(fixture.context, interrupted.run_id)
    check('resuming a finished run is a no-op', again.resumed === false)

    // Explicit commit API revalidates and is idempotent. Use a pair that no
    // earlier run has committed, so "created" is unambiguous.
    const commitCandidate = makeCandidate({
      candidate_key: 'local_commit_candidate',
      participants: [{ role: 'explainer', ref_id: C.object_id }, { role: 'explained', ref_id: A.object_id }],
      evidenceKeys: [cardKey],
    })
    const propose = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: [commitCandidate] }]).chat }, requestFor(fixture))
    const reportRow = await getRcaRun(fixture.context, propose.run_id)
    const candidateId = reportRow.candidates[0].candidate_id
    const committed = await commitHceRelationCandidates(fixture.context, propose.run_id, [candidateId], {})
    check('explicit commit creates the relation', committed.ok === true && committed.committed.length === 1, JSON.stringify(committed.blocked).slice(0, 200))
    const committedAgain = await commitHceRelationCandidates(fixture.context, propose.run_id, [candidateId], {})
    check('explicit commit is idempotent', committedAgain.duplicates.length === 1 && committedAgain.committed.length === 0)
    check('commit reports the relation id', String(committed.committed[0].relation_id).startsWith('hce_rel_'))

    // Candidate cap stops safely.
    const twoCandidates = [
      candidate,
      makeCandidate({
        candidate_key: 'local_candidate_002',
        participants: [{ role: 'explainer', ref_id: C.object_id }, { role: 'explained', ref_id: A.object_id }],
        evidenceKeys: [cardKey],
      }),
    ]
    const capped = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: twoCandidates }]).chat }, requestFor(fixture, {
      limits: { max_sources: 8, max_relation_candidates: 1, max_model_calls: 4 },
    }))
    check('candidate cap truncates the batch', capped.candidate_refs.length === 1 && capped.warnings.some(warning => String(warning.message ?? warning).includes('截断')))

    // Run states cannot move backwards.
    const finished = await getRun(fixture.root, first.run_id)
    let illegal = null
    try {
      await updateRun(fixture.context, first.run_id, { status: 'running' })
    } catch (error) {
      illegal = error
    }
    check('terminal run cannot restart', illegal !== null && illegal.code === RCA_CODES.RUN_STATE_INVALID, String(illegal?.code ?? ''))
    check('run stores protocol version', finished.protocol_version === RCA_PROTOCOL_VERSION)

    // A damaged run report must not be treated as an empty run.
    await fs.writeFile(layout(fixture.root).rcaRunFile(propose.run_id), '{broken', 'utf8')
    const damaged = await getRcaRun(fixture.context, propose.run_id).catch(error => ({ error }))
    check('damaged run report raises instead of reading empty', Boolean(damaged.error), String(damaged.error?.code ?? ''))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('run suite completed', false, describeError(error)))
  .finally(() => report())
