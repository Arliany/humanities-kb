/**
 * Phase 4 · Lens Application final-status ordering (guide P1-1).
 *
 * The bug: `applyCognitiveLens()` decided `status`/`ok` from the *raw* required
 * fields and top-level evidence, and only afterwards normalized
 * `interpretation_claims` — where empty targets/statements are filtered out and
 * disallowed refs add errors. A reply whose claims were all dropped therefore came
 * back as `status=completed`, `ok=true`, `errors.length>0`.
 *
 * The rule pinned here: collect every error first, then decide the status.
 *   `ok === (status === 'completed')`, and `completed` implies no errors and at
 *   least one valid structured interpretation claim.
 *
 *   node --experimental-sqlite test/hce-lens-application-status-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { applyCognitiveLens } from '../lib/hce/phase4/lens-application.js'

const { check, report } = createSuite('HCE-LENS-APPLICATION-STATUS')

const LENS = {
  object_id: 'hce_len_test',
  object_version: '1.0.0',
  object_type: 'lens',
  lifecycle_status: 'draft',
  data: {
    lens_key: 'test-lens',
    lens_name: '测试透镜',
    lens_kind: 'interpretive',
    typical_questions: ['问什么'],
    attention_targets: ['看什么'],
    analysis_procedure: ['第一步'],
    interpretation_rules: ['规则'],
    admissible_evidence: ['文本片段'],
    forbidden_inferences: ['不得因果化'],
    known_blind_spots: ['盲点'],
    scope_and_limits: '仅限文本',
  },
}

const CONTEXT_DATA = {
  research_question: '测试问题',
  allowed_refs: ['hce_concept:hce_cpt_1'],
  allowed_evidence: [{ evidence_ref_id: 'ev1', source: { source_type: 'knowledge_card', card_id: 'k_1' }, locator: { quote: '原文' }, snippet_key: 's1' }],
  snippets: [{ snippet_key: 's1', source_ref: { source_type: 'knowledge_card', card_id: 'k_1' }, excerpt: '原文' }],
  focus: {},
  coverage: { sources: 1 },
}

const RESOLVED = { limits: { model_timeout_ms: 5000, max_context_chars: 60000 } }

const VALID_APPLICATION = {
  lens_ref: { ref_type: 'hce_lens', ref_id: 'hce_len_test' },
  explanandum: '待解释现象',
  observations: ['观察'],
  salient_factors: ['因素'],
  interpretations: ['解释'],
  interpretation_claims: [{
    target: '机制',
    stance: 'supports',
    statement: '该机制成立',
    rationale: '因为文本如此',
    claim_refs: ['hce_concept:hce_cpt_1'],
    evidence_refs: [{ evidence_ref_id: 'ev1' }],
  }],
  supporting_claim_refs: ['hce_concept:hce_cpt_1'],
  evidence_refs: [{ evidence_ref_id: 'ev1' }],
  excluded_or_unexplained_material: ['未解释部分'],
  known_blind_spots_triggered: [],
  unresolved_questions: ['未解决问题'],
  scope_and_confidence_notes: '范围与置信说明',
}

async function run(application) {
  const chat = async () => JSON.stringify(application)
  return applyCognitiveLens(
    { root: 'unused-root', chat },
    { lensRef: { ref_type: 'hce_lens', ref_id: 'hce_len_test' }, lensObject: LENS, contextData: CONTEXT_DATA, resolved: RESOLVED, state: {} },
  )
}

function assertConsistent(label, result, expectedStatus) {
  check(`${label}: ok matches status`, result.ok === (result.status === 'completed'), JSON.stringify({ ok: result.ok, status: result.status }))
  check(`${label}: expected ${expectedStatus}`, result.status === expectedStatus, String(result.status))
  check(`${label}: application.status mirrors result.status`, result.application?.status === result.status, String(result.application?.status))
  check(`${label}: application.errors mirrors errors`, (result.application?.errors ?? []).length === (result.errors ?? []).length, `${(result.application?.errors ?? []).length}/${(result.errors ?? []).length}`)
}

async function main() {
  try {
    // Case 1: every interpretation claim is filtered out (empty target/statement).
    const dropped = await run({
      ...VALID_APPLICATION,
      interpretation_claims: [
        { target: '', stance: 'supports', statement: '', rationale: '', claim_refs: [], evidence_refs: [] },
        { target: '  ', stance: 'supports', statement: '   ', rationale: '', claim_refs: [], evidence_refs: [] },
      ],
    })
    assertConsistent('all claims filtered', dropped, 'under_review')
    check('all claims filtered: not reported as completed', dropped.ok === false, String(dropped.ok))
    check('all claims filtered: error explains missing structured claims', dropped.errors.some(error => String(error.message).includes('interpretation_claims')), JSON.stringify(dropped.errors.map(error => error.message)))
    check('all claims filtered: application keeps zero structured claims', (dropped.application?.interpretation_claims ?? []).length === 0, String((dropped.application?.interpretation_claims ?? []).length))

    // Case 2: top-level evidence is fine, but a nested claim_ref is not allowed.
    const badClaimRef = await run({
      ...VALID_APPLICATION,
      interpretation_claims: [{ ...VALID_APPLICATION.interpretation_claims[0], claim_refs: ['hce_concept:hce_cpt_ghost'] }],
    })
    assertConsistent('disallowed nested claim_ref', badClaimRef, 'under_review')
    check('disallowed nested claim_ref: error is recorded', badClaimRef.errors.some(error => error.code === 'P4_REFERENCE_NOT_ALLOWED'), JSON.stringify(badClaimRef.errors.map(error => error.code)))
    check('disallowed nested claim_ref: not completed', badClaimRef.ok === false)

    // Case 3: a nested evidence_ref is outside the allowed evidence set.
    const badEvidence = await run({
      ...VALID_APPLICATION,
      interpretation_claims: [{ ...VALID_APPLICATION.interpretation_claims[0], evidence_refs: [{ evidence_ref_id: 'ev-ghost' }] }],
    })
    assertConsistent('disallowed nested evidence_ref', badEvidence, 'under_review')
    check('disallowed nested evidence_ref: error is recorded', badEvidence.errors.some(error => error.code === 'P4_REFERENCE_NOT_ALLOWED'), JSON.stringify(badEvidence.errors.map(error => error.code)))

    // Case 4: structure, refs and evidence are all valid → the only completed case.
    const valid = await run(VALID_APPLICATION)
    assertConsistent('valid application', valid, 'completed')
    check('valid application: ok is true', valid.ok === true)
    check('valid application: zero errors', (valid.errors ?? []).length === 0, JSON.stringify(valid.errors))
    check('valid application: at least one structured claim', (valid.application?.interpretation_claims ?? []).length > 0, String((valid.application?.interpretation_claims ?? []).length))

    // Case 5: complete structure, valid refs, but no evidence at all.
    const noEvidence = await run({
      ...VALID_APPLICATION,
      evidence_refs: [],
      interpretation_claims: [{ ...VALID_APPLICATION.interpretation_claims[0], evidence_refs: [] }],
    })
    assertConsistent('no evidence', noEvidence, 'insufficient_evidence')
    check('no evidence: not completed', noEvidence.ok === false)
  } catch (error) {
    check('lens application suite completed', false, describeError(error))
  } finally {
    report()
  }
}

await main()
