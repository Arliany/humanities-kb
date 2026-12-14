/**
 * HCE Phase 1 — typed references and evidence (§15.2, §11.2-11.3).
 *
 *   node test/hce-reference-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import { makeConcept, makeEvidence } from './fixtures/hce-objects.mjs'
import { addObservation } from '../lib/epistemic/store.js'
import { saveCard } from '../lib/knowledge/store.js'
import { resolveHceReference, normalizeReference } from '../lib/hce/references.js'
import { validateEvidenceRefs } from '../lib/hce/evidence.js'
import { createHceObject } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-REFERENCE')
const ref = (refType, refId, extra = {}) => ({ ref_type: refType, ref_id: refId, ...extra })

async function main() {
  const fixture = await createHceFixture()
  try {
    const observation = await addObservation(fixture.context, {
      observation_type: 'textual_passage',
      description: '第一章明确写道集体认同由共同符号与实践形成。',
      source_ref: { book_id: fixture.bookId, chapter_id: fixture.chapterId, pdf_page: 12 },
    })

    const hceConcept = await createHceObject(fixture.context, makeConcept(fixture, { label: '引用测试概念' }))

    const resolvable = [
      ['knowledge_card', fixture.cardId],
      ['book', fixture.bookId],
      ['chapter', fixture.chapterId],
      ['epistemic_claim', fixture.claimId],
      ['epistemic_observation', observation.observation.observation_id],
      ['ideational_schema', fixture.schemaId],
      ['genealogy_edge', fixture.edgeId],
      ['linguistic_unit', fixture.unitId],
      ['hce_concept', hceConcept.object.object_id],
    ]
    for (const [refType, refId] of resolvable) {
      const result = await resolveHceReference(ref(refType, refId, { role: 'source' }), fixture.context)
      check(`resolve ${refType}`, result.ok === true && result.status === 'resolved', `${result.status}: ${result.errors.join('; ').slice(0, 120)}`)
    }

    const mismatch = await resolveHceReference(ref('knowledge_card', fixture.claimId), fixture.context)
    check('ref_type/target mismatch fails', mismatch.ok === false && mismatch.status === 'type_mismatch', mismatch.status)

    const missing = await resolveHceReference(ref('knowledge_card', 'k_ffffffffffff'), fixture.context)
    check('missing target fails', missing.ok === false && missing.status === 'missing', missing.status)

    const missingVersion = await resolveHceReference(ref('knowledge_card', fixture.cardId, { ref_version: '9.9.9' }), fixture.context)
    check('missing version fails', missingVersion.ok === false && missingVersion.status === 'version_missing', missingVersion.status)

    const unknown = await resolveHceReference(ref('book_section', fixture.bookId), fixture.context)
    check('unknown ref_type fails explicitly', unknown.ok === false && unknown.status === 'unsupported_type', unknown.status)

    const malformed = await resolveHceReference(ref('knowledge_card', 'not-a-card-id'), fixture.context)
    check('malformed id fails explicitly', malformed.ok === false && malformed.status === 'malformed_id', malformed.status)

    // Source revision detection: record the revision, then change the card.
    const original = await resolveHceReference(ref('knowledge_card', fixture.cardId), fixture.context)
    const pinned = ref('knowledge_card', fixture.cardId, { ref_revision: original.revision })
    const unchanged = await resolveHceReference(pinned, fixture.context)
    check('unchanged source revision is accepted', unchanged.ok === true && unchanged.warnings.length === 0, JSON.stringify(unchanged.warnings))

    await saveCard(fixture.context, {
      type: 'concept',
      title: '集体认同',
      body: `${['## 语境定义\n集体认同是群体成员在共同符号与实践中形成的归属感，其内涵取决于具体理论传统。', '## 概念边界\n它不同于个体身份，也不能等同于情绪性的群体归属。', '## 理论功能\n用来说明群体如何通过符号边界维持自身。', '## 适用范围\n适用于现代社会运动与族群研究。'].join('\n\n')}`,
      book_ids: [fixture.bookId],
      chapter_ids: [fixture.chapterId],
      evidence: fixture.evidence,
      confidence: 'high',
    })
    const changed = await resolveHceReference(pinned, fixture.context)
    check('changed source revision produces a stale warning', changed.warnings.some(warning => String(warning).includes('source_revision_changed')), JSON.stringify(changed.warnings))

    // ---- evidence -------------------------------------------------------
    const supports = makeEvidence(fixture, 'supports')
    const challenges = makeEvidence(fixture, 'challenges', { evidence_kind: 'empirical_finding' })
    const evidenceSet = await validateEvidenceRefs([supports, challenges], fixture.context)
    check('supports and challenges are kept apart', evidenceSet.ok === true && evidenceSet.entries.filter(entry => entry.evidence_role === 'challenges').length === 1)
    check('evidence ids are stable', evidenceSet.entries[0].evidence_ref_id === (await validateEvidenceRefs([supports], fixture.context)).entries[0].evidence_ref_id)

    const noSource = await validateEvidenceRefs([{ evidence_role: 'supports', evidence_kind: 'textual_passage', locator: {} }], fixture.context)
    check('evidence without a source fails', noSource.ok === false && noSource.errors.some(error => String(error).includes('source')), JSON.stringify(noSource.errors))

    const badPage = await validateEvidenceRefs([makeEvidence(fixture, 'supports', { locator: { book_id: fixture.bookId, chapter_id: fixture.chapterId, pdf_page: -3 } })], fixture.context)
    check('negative page numbers fail', badPage.ok === false)

    const noLocator = await validateEvidenceRefs([makeEvidence(fixture, 'supports', { locator: {} })], fixture.context)
    check('evidence without page/anchor warns about traceability', noLocator.ok === true && noLocator.warnings.length > 0, JSON.stringify(noLocator.warnings))

    const visual = await validateEvidenceRefs([makeEvidence(fixture, 'contextualizes', { evidence_kind: 'visual_observation' })], fixture.context)
    check('visual_observation is accepted as a reserved kind', visual.ok === true)
    check('unknown evidence role fails', (await validateEvidenceRefs([makeEvidence(fixture, 'proves')], fixture.context)).ok === false)

    const verified = await validateEvidenceRefs([makeEvidence(fixture, 'supports')], fixture.context)
    check('a real anchor is verified against chapter text', verified.ok === true && verified.warnings.every(warning => !String(warning).includes('暂不可回查')), JSON.stringify(verified.warnings))

    const fabricated = await validateEvidenceRefs([makeEvidence(fixture, 'supports', {
      locator: { book_id: fixture.bookId, chapter_id: fixture.chapterId, pdf_page: 12, anchor_snippet: '这段引文在正文中并不存在' },
    })], fixture.context)
    check('a fabricated anchor fails verification', fabricated.ok === false && fabricated.errors.some(error => String(error).includes('核对失败')), JSON.stringify(fabricated.errors))

    const normalizedRef = normalizeReference({ ref_type: ' knowledge_card ', ref_id: ' k_x ' })
    check('normalizeReference trims and defaults', normalizedRef.ref_type === 'knowledge_card' && normalizedRef.ref_id === 'k_x' && normalizedRef.ref_version === null)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('reference suite completed', false, describeError(error)))
  .finally(() => report())
