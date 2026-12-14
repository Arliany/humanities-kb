/**
 * Isolated knowledge base with every source module HCE has to reference.
 *
 * HCE is a reference layer: almost every meaningful assertion needs a real card,
 * claim, chapter, schema, genealogy edge and linguistic unit behind it. Building
 * that once here keeps the six HCE suites focused on HCE behaviour, and every
 * suite still gets its own temporary root (the live library is never touched).
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../../lib/core/config.js'
import { ensureLayout } from '../../lib/core/paths.js'
import { appendJsonl, ensureDir, writeJson } from '../../lib/core/fsx.js'
import { shortHash } from '../../lib/core/ids.js'
import { openIndex } from '../../lib/search/index.js'
import { saveCard } from '../../lib/knowledge/store.js'
import { saveClaim } from '../../lib/epistemic/store.js'
import { upsertAnnotationSection } from '../../lib/linguistics/annotation.js'

const BOOK_ID = 'bk_hcefixture1'
const CHAPTER_ID = 'bk_hcefixture1_ch0001'

function conceptBody() {
  return [
    '## 语境定义\n集体认同是群体成员在共同符号与实践中形成的归属感，其内涵取决于具体理论传统。',
    '## 概念边界\n它不同于个体身份，也不能等同于情绪性的群体归属。',
    '## 理论功能\n用来说明群体如何通过符号边界维持自身，并解释动员的可能条件。',
    '## 适用范围\n适用于现代社会运动与族群研究，不直接解释面对面的小群体互动。',
  ].join('\n\n')
}

function closeReadingBody() {
  return [
    '## 文本定位\n本章在界定集体仪式时使用「集体认同」一词。',
    '## 形式观察\n定义句采用「由……形成」的结构，随后并列三个要素。',
    '## 解释主张\n作者把认同视为过程而非固定实体。',
    '## 其他可能解释\n也可读作对本质主义认同观的批评，但本章证据有限。',
  ].join('\n\n')
}

const EVIDENCE = [{
  book_id: BOOK_ID,
  chapter_id: CHAPTER_ID,
  pdf_page: 12,
  printed_page: '7',
  edition: '测试版',
  anchor_snippet: '集体认同由共同符号与实践形成',
}]

/**
 * Build one temporary knowledge base.
 * @returns {Promise<object>} fixture with ids and a cleanup function.
 */
export async function createHceFixture() {
  const root = path.join(os.tmpdir(), `hkb-hce-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  await ensureKb(root)
  await ensureLayout(root)

  await ensureDir(path.join(root, 'catalog'))
  await appendJsonl(path.join(root, 'catalog', 'books.jsonl'), {
    book_id: BOOK_ID,
    title: 'HCE 测试书',
    authors: ['测试作者'],
    year: 2026,
    language: 'zh',
    primary_discipline: 'sociology',
    pages: 120,
    chapters: 1,
    status: 'partial',
    updated_at: new Date().toISOString(),
  })
  await ensureDir(path.join(root, 'sources', BOOK_ID))
  await writeJson(path.join(root, 'sources', BOOK_ID, 'chapter-map.json'), {
    book_id: BOOK_ID,
    generated_at: new Date().toISOString(),
    chapters: [{ chapter_id: CHAPTER_ID, ordinal: 1, title: '第一章', pdf_pages: [1, 12] }],
  })
  // Chapter text makes the existing evidence verifier checkable instead of
  // leaving every anchor in a "chapter has no text yet" state.
  await ensureDir(path.join(root, 'sources', BOOK_ID, 'text'))
  await fs.writeFile(
    path.join(root, 'sources', BOOK_ID, 'text', `${CHAPTER_ID}.txt`),
    '第一章 集体仪式与认同\n\n集体认同由共同符号与实践形成，并受制度条件调节。\n',
    'utf8',
  )

  const index = await openIndex(root)
  const context = { root, index, config: { retrieval: {}, embedding: {} } }

  const conceptCard = await saveCard(context, {
    type: 'concept',
    title: '集体认同',
    body: conceptBody(),
    book_ids: [BOOK_ID],
    chapter_ids: [CHAPTER_ID],
    evidence: EVIDENCE,
    confidence: 'high',
  })

  const annotated = await saveCard(context, {
    type: 'close_reading',
    title: '集体认同定义句细读',
    body: upsertAnnotationSection(closeReadingBody(), {
      schema_version: 'hkb-linguistics-annotation/v1',
      created_by: 'agent',
      units: [{
        unit_type: 'sense',
        analysis_origin: 'author_explicit',
        expression: '集体认同',
        language: 'zh',
        context_summary: '作者在界定集体仪式时使用该表达。',
        contextual_sense: '群体成员在共同符号与实践中形成的归属感。',
        mechanism: 'literal',
        knowledge_kind: 'AUTHOR_CLAIM',
        support_status: 'supported',
        confidence_label: 'high',
        evidence_refs: EVIDENCE,
      }],
    }),
    book_ids: [BOOK_ID],
    chapter_ids: [CHAPTER_ID],
    evidence: EVIDENCE,
    confidence: 'high',
  })

  const claim = (await saveClaim(context, {
    claim_text: '集体认同通过共同符号与实践形成，并受制度条件调节。',
    claim_type: 'theoretical-mechanistic',
    speaker_status: 'agent_inference',
    epistemic_status: 'hypothesis_or_unverified',
    modality: 'contingent',
    uncertainty_reason: '当前只有概念与文本材料，尚缺独立经验研究。',
    evidence_links: EVIDENCE,
  })).claim
  const causalClaim = (await saveClaim(context, {
    claim_text: '共同符号的反复使用因果地增强了群体成员的归属感。',
    claim_type: 'causal',
    speaker_status: 'agent_inference',
    epistemic_status: 'hypothesis_or_unverified',
    modality: 'probabilistic',
    uncertainty_reason: '因果识别策略与混杂因素控制尚待补充。',
    evidence_links: EVIDENCE,
  })).claim

  const schemaId = `sch_${shortHash('hce-fixture-schema')}`
  await ensureDir(path.join(root, 'knowledge', 'schemas', schemaId))
  await writeJson(path.join(root, 'knowledge', 'schemas', schemaId, 'structure.json'), {
    schema_id: schemaId,
    title: '集体认同专题图式',
    version: '1.0.0',
    status: 'draft',
    scope: { question: '集体认同如何形成？', disciplines: ['sociology'], materials: [] },
    layers: {
      problematic: [{ text: '集体认同如何形成并维持？', item_ids: [conceptCard.item_id], claim_ids: [claim.claim_id], evidence: EVIDENCE }],
      concepts: [{ text: '集体认同', item_ids: [conceptCard.item_id], claim_ids: [claim.claim_id], evidence: EVIDENCE }],
      application_boundary: [{ text: '仅限现代社会运动语境', item_ids: [], claim_ids: [], evidence: [] }],
    },
    key_relations: [],
    provenance: { revisions: [] },
  })

  const edgeId = `gen_${shortHash('hce-fixture-edge')}`
  await ensureDir(path.join(root, 'knowledge', 'relations'))
  await appendJsonl(path.join(root, 'knowledge', 'relations', 'genealogy.jsonl'), {
    edge_id: edgeId,
    from: BOOK_ID,
    to: conceptCard.item_id,
    type: 'cites',
    evidence_grade: 'E1_primary_explicit',
    note: '测试用谱系边：书中有明确引用。',
    evidence: EVIDENCE,
    created_at: new Date().toISOString(),
  })

  const annotatedCard = await saveCard(context, {
    type: 'close_reading',
    title: '带语言学注释的细读',
    body: upsertAnnotationSection(closeReadingBody(), {
      schema_version: 'hkb-linguistics-annotation/v1',
      created_by: 'agent',
      units: [{
        unit_type: 'sense',
        analysis_origin: 'author_explicit',
        expression: '集体仪式',
        language: 'zh',
        context_summary: '作者在界定仪式时使用该表达。',
        contextual_sense: '群体共同参与、重复进行的象征实践。',
        mechanism: 'literal',
        knowledge_kind: 'AUTHOR_CLAIM',
        support_status: 'supported',
        confidence_label: 'high',
        evidence_refs: EVIDENCE,
      }],
    }),
    book_ids: [BOOK_ID],
    chapter_ids: [CHAPTER_ID],
    evidence: EVIDENCE,
    confidence: 'high',
  })
  const annotatedRead = await import('../../lib/knowledge/store.js').then(store =>
    store.getCard(context, annotatedCard.item_id))
  const { parseLinguisticAnnotations } = await import('../../lib/linguistics/annotation.js')
  const parsed = parseLinguisticAnnotations(annotatedRead.body)
  const unitId = parsed.units[0]?.unit_id ?? null

  return {
    root,
    index,
    context,
    bookId: BOOK_ID,
    chapterId: CHAPTER_ID,
    cardId: conceptCard.item_id,
    annotatedCardId: annotatedCard.item_id,
    claimId: claim.claim_id,
    causalClaimId: causalClaim.claim_id,
    schemaId,
    edgeId,
    unitId,
    evidence: EVIDENCE,
    async close() {
      index.close?.()
      await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    },
  }
}
