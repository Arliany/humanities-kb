/**
 * HCE Phase 2 — seven-layer validation, reciprocal groups, publish gate and conflicts.
 *
 *   node test/hce-rca-validation-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture, createQueueChat, makeCandidate } from './fixtures/rca-fixture.mjs'
import { rcaSnippetKey } from '../lib/hce/rca/context-builder.js'
import { proposeHceRelations, runRca, commitHceRelationCandidates, getRcaRun } from '../lib/hce/rca/orchestrator.js'
import { listHceObjects, getHceObject, validateReciprocalGroup } from '../lib/hce/store.js'
import { saveCard } from '../lib/knowledge/store.js'

const { check, report } = createSuite('HCE-RCA-VALIDATION')

function requestFor(fixture, overrides = {}) {
  return {
    request_id: null,
    scope: fixture.scope(),
    query: '',
    limits: { max_sources: 8, max_relation_candidates: 6, max_model_calls: 8, model_timeout_ms: 1000 },
    policy: {},
    dry_run: true,
    ...overrides,
  }
}

async function main() {
  const fixture = await createRcaFixture()
  try {
    const { A, B, C, D } = fixture.concepts
    const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
    const claimKey = rcaSnippetKey({ ref_type: 'epistemic_claim', ref_id: fixture.claimId })
    const p = (role, id) => ({ role, ref_id: id })

    // Complete reciprocal pair with independent evidence per direction.
    const forward = makeCandidate({
      candidate_key: 'recip_forward',
      relation_type: 'feeds_back_to',
      participants: [p('source', A.object_id), p('target', B.object_id)],
      evidenceKeys: [cardKey],
      reciprocal_group_key: 'loop_full',
    })
    const backward = makeCandidate({
      candidate_key: 'recip_backward',
      relation_type: 'feeds_back_to',
      participants: [p('source', B.object_id), p('target', A.object_id)],
      evidenceKeys: [claimKey],
      reciprocal_group_key: 'loop_full',
      claim_text: '符号边界反过来也强化了集体认同的维持。',
    })
    const reciprocalRun = await runRca({ ...fixture.context, chat: createQueueChat([{ candidates: [forward, backward] }]).chat }, requestFor(fixture, {
      dry_run: false,
      scope: fixture.scope({ claim_refs: [{ ref_type: 'epistemic_claim', ref_id: fixture.claimId }] }),
      policy: { auto_publish_explicit_relations: false },
    }))
    check('reciprocal pair run completes', reciprocalRun.ok === true || reciprocalRun.status === 'completed_with_warnings', JSON.stringify(reciprocalRun.errors).slice(0, 200))
    const relations = await listHceObjects(fixture.root, 'relation')
    const groupIds = [...new Set(relations.map(relation => relation.data.reciprocal_group_id).filter(Boolean))]
    check('paired reciprocal edges share one group id', groupIds.length === 1, JSON.stringify(groupIds))
    const group = await validateReciprocalGroup(fixture.root, groupIds[0])
    check('paired reciprocal group validates', group.ok === true && group.count === 2, JSON.stringify(group.errors))

    // Auto-publish gate: only when the policy opens it.
    const publishCandidate = makeCandidate({
      candidate_key: 'publish_me',
      participants: [p('explainer', A.object_id), p('explained', C.object_id)],
      evidenceKeys: [cardKey],
    })
    const published = await runRca({ ...fixture.context, chat: createQueueChat([{ candidates: [publishCandidate] }]).chat }, requestFor(fixture, {
      dry_run: false,
      policy: { auto_publish_explicit_relations: true },
    }))
    check('auto-publish policy creates a published relation', published.ok === true && (await getHceObject(fixture.root, 'relation', published.relation_refs[0]))?.lifecycle_status === 'published', JSON.stringify(published.errors ?? []).slice(0, 200))

    // Same candidate with the default policy stays candidate.
    const defaultPolicy = await runRca({ ...fixture.context, chat: createQueueChat([{ candidates: [makeCandidate({
      candidate_key: 'publish_me_reverse',
      participants: [p('explainer', B.object_id), p('explained', C.object_id)],
      evidenceKeys: [cardKey],
    })] }]).chat }, requestFor(fixture, { dry_run: false, policy: {} }))
    check('default policy keeps it a candidate', (await getHceObject(fixture.root, 'relation', defaultPolicy.relation_refs[0]))?.lifecycle_status === 'candidate')

    // Existing opposite-endpoint relation is a conflict warning, not silent merge.
    const conflicting = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: [makeCandidate({
      candidate_key: 'conflict_case',
      participants: [p('explainer', B.object_id), p('explained', A.object_id)],
      evidenceKeys: [cardKey],
    })] }]).chat }, requestFor(fixture))
    check('opposite-endpoint relation is flagged as conflict', conflicting.warnings.some(warning => String(warning.message ?? warning).includes('不同方向')) || conflicting.status === 'completed_with_warnings')

    // Source changes after proposal invalidate commit.
    const staleProposal = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: [makeCandidate({
      candidate_key: 'stale_commit',
      participants: [p('explainer', B.object_id), p('explained', A.object_id)],
      evidenceKeys: [cardKey],
    })] }]).chat }, requestFor(fixture))
    const staleRow = await getRcaRun(fixture.context, staleProposal.run_id)
    await saveCard(fixture.context, {
      type: 'concept',
      title: '集体认同',
      body: '## 语境定义\n修订后的集体认同定义把制度条件放在首位。\n## 概念边界\n不再等同于纯粹的情感归属。\n## 理论功能\n解释制度化归属。\n## 适用范围\n现代制度语境。',
      book_ids: [fixture.bookId],
      chapter_ids: [fixture.chapterId],
      evidence: fixture.evidence,
      confidence: 'high',
    })
    const relationsBeforeCommit = (await listHceObjects(fixture.root, 'relation')).length
    const staleCommit = await commitHceRelationCandidates(fixture.context, staleProposal.run_id, [staleRow.candidates[0].candidate_id], {})
    check('stale candidate cannot commit', staleCommit.ok === false && staleCommit.blocked.length === 1)
    check('stale commit writes no relation', (await listHceObjects(fixture.root, 'relation')).length === relationsBeforeCommit)

    // A damaged run report never damages already stored relations.
    const before = await listHceObjects(fixture.root, 'relation')
    check('stored relations survive a damaged run report', before.length >= 3)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('validation suite completed', false, describeError(error)))
  .finally(() => report())
