/**
 * Shared fixture for the ACE checks.
 *
 * Builds a throwaway knowledge base (never the live library) with a few books,
 * chapters, cards and an unassigned card, then provides a deterministic fake chat
 * that answers each pipeline stage. No network, no real model, no live data.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureLayout } from '../../lib/core/paths.js'
import { ensureKb } from '../../lib/core/config.js'
import { normalizeConfig } from '../../lib/core/config.js'
import { openIndex } from '../../lib/search/index.js'
import { saveCard } from '../../lib/knowledge/store.js'

const BODY = (title, extra = '') => `## 语境定义\n${title}指的是在特定社会条件下形成的行动与解释框架。${extra}\n## 概念边界\n它不同于单纯的个人偏好，也不能还原为制度压力。\n## 理论功能\n用于解释行动者如何在结构中保持能动性。\n## 适用范围\n限于现代绩效社会与公共制度情境。\n`

const ARGUMENT_BODY = (claim, extra = '') => `## 中心命题\n${claim}\n## 前提\n制度条件与主体解释共同作用。${extra}\n## 推理步骤\n从制度约束推到行动选择，再推到意义解释。\n## 证据\n文本中的案例与论证片段。\n## 未解决问题\n跨文化适用性仍需检验。\n`

/**
 * Create the fixture.
 * @param {object} [options] `{ longCardChars }`.
 */
export async function createAceFixture(options = {}) {
  const root = path.join(os.tmpdir(), `hkb-ace-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
  await ensureLayout(root)
  await ensureKb(root)
  const config = normalizeConfig({})
  const index = await openIndex(root)
  const context = { root, index, config }

  const books = [
    { book_id: 'bk_econ_01', title: '绩效社会的经济逻辑', primary_discipline: 'economics', chapters: [{ chapter_id: 'ch_econ_01a', title: '第一章 绩效与主体' }, { chapter_id: 'ch_econ_01b', title: '第二章 制度与激励' }] },
    { book_id: 'bk_econ_02', title: '市场与道德', primary_discipline: 'economics', chapters: [{ chapter_id: 'ch_econ_02a', title: '第一章 市场边界' }] },
    { book_id: 'bk_phil_01', title: '主体性的哲学谱系', primary_discipline: 'philosophy', chapters: [{ chapter_id: 'ch_phil_01a', title: '第一章 能动性' }] },
  ]
  for (const book of books) {
    index.upsertBook({
      book_id: book.book_id,
      title: book.title,
      primary_discipline: book.primary_discipline,
      parse: { status: 'parsed', pages: 12, text_pages: 12 },
      updated_at: new Date().toISOString(),
    })
    book.chapters.forEach((chapter, ordinal) => {
      index.upsertChapter(book.book_id, { chapter_id: chapter.chapter_id, title: chapter.title, ordinal, status: 'qa_passed' })
    })
  }

  const submissions = [
    { type: 'concept', title: '绩效主体', body: BODY('绩效主体'), book_ids: ['bk_econ_01'], chapter_ids: ['ch_econ_01a'], review_status: 'passed', confidence: 'medium' },
    { type: 'concept', title: '制度激励', body: BODY('制度激励'), book_ids: ['bk_econ_01'], chapter_ids: ['ch_econ_01b'], review_status: 'needs_review', confidence: 'low' },
    { type: 'argument', title: '绩效与倦怠的因果链', body: ARGUMENT_BODY('绩效规范的内化导致倦怠'), book_ids: ['bk_econ_01'], chapter_ids: ['ch_econ_01a'], review_status: 'passed', confidence: 'medium', claim_type: 'causal', epistemic_status: 'provisionally_supported', modality: 'probabilistic' },
    { type: 'concept', title: '市场边界', body: BODY('市场边界'), book_ids: ['bk_econ_02'], chapter_ids: ['ch_econ_02a'], review_status: 'passed', confidence: 'medium' },
    { type: 'concept', title: '道德动机', body: BODY('道德动机'), book_ids: ['bk_econ_02'], chapter_ids: ['ch_econ_02a'], review_status: 'pending', confidence: 'low' },
    { type: 'concept', title: '主体能动性', body: BODY('主体能动性'), book_ids: ['bk_phil_01'], chapter_ids: ['ch_phil_01a'], review_status: 'passed', confidence: 'high' },
    { type: 'argument', title: '结构与能动性的张力', body: ARGUMENT_BODY('结构约束并不取消能动性'), book_ids: ['bk_phil_01'], chapter_ids: ['ch_phil_01a'], review_status: 'passed', confidence: 'medium', claim_type: 'interpretive', epistemic_status: 'provisional' },
    { type: 'concept', title: '未归属的方法概念', body: BODY('未归属的方法概念'), book_ids: [], chapter_ids: [], review_status: 'needs_review', confidence: 'low' },
  ]
  if (Number.isSafeInteger(options.longCardChars)) {
    submissions.push({
      type: 'concept',
      title: '超长卡片',
      body: `${BODY('超长卡片')}${'补充材料。'.repeat(Math.ceil(options.longCardChars / 5))}`,
      book_ids: ['bk_econ_01'],
      chapter_ids: ['ch_econ_01b'],
      review_status: 'passed',
      confidence: 'low',
    })
  }

  const cards = []
  for (const submission of submissions) {
    const result = await saveCard(context, submission)
    cards.push({ card_id: result.item_id, title: submission.title, book_ids: submission.book_ids, review_status: result.review_status })
  }

  const cardIds = cards.map(card => card.card_id)
  return {
    root,
    config,
    index,
    context,
    books,
    cards,
    cardIds,
    close: async () => {
      try { index.close?.() } catch { /* ignore */ }
      await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    },
  }
}

/** Extract card ids the prompt says are available (used to keep fake refs legal). */
export function cardIdsInPrompt(prompt) {
  const ids = new Set()
  for (const match of String(prompt).matchAll(/\[CARD:([A-Za-z0-9_-]+)/g)) ids.add(match[1])
  for (const match of String(prompt).matchAll(/"card_id"\s*:\s*"([A-Za-z0-9_-]+)"/g)) ids.add(match[1])
  return [...ids]
}

/**
 * Deterministic fake model keyed by the `ACE_STAGE:` marker the builders prepend.
 * @param {object} fixture from createAceFixture.
 * @param {object} [overrides] `{ batch: (prompt, call) => string, ... }`.
 */
export function createAceChat(fixture, overrides = {}) {
  const calls = []
  const pick = (prompt, fallback) => {
    const ids = cardIdsInPrompt(prompt)
    const usable = ids.length > 0 ? ids : fixture.cardIds
    return usable.length > 0 ? usable : fallback
  }
  const chat = async prompt => {
    const stage = /^ACE_STAGE:([a-z_]+)/.exec(String(prompt))?.[1] ?? 'unknown'
    const call = { stage, prompt, at: new Date().toISOString() }
    calls.push(call)
    if (typeof overrides[stage] === 'function') return overrides[stage](prompt, call, calls)
    if (typeof overrides.all === 'function') return overrides.all(prompt, call, calls)
    switch (stage) {
      case 'batch': {
        const ids = pick(prompt, fixture.cardIds.slice(0, 1))
        return JSON.stringify({
          main_topics: ['绩效与主体', '制度约束'],
          core_concepts: [{ term: '绩效主体', explanation: '把外部要求内化为自我要求', source_card_refs: ids.slice(0, 1) }],
          propositions: [{ statement: '绩效规范的内化会放大倦怠', source_card_refs: ids.slice(0, 2) }],
          explanatory_relations: [{ from: '制度激励', to: '主体行为', note: '通过自我解释中介', source_card_refs: ids.slice(0, 1) }],
          connectable_topics: ['道德动机'],
          unresolved: ['跨文化差异'],
          source_card_refs: ids.slice(0, 3),
        })
      }
      case 'dossier': {
        const ids = pick(prompt, fixture.cardIds.slice(0, 1))
        return JSON.stringify({
          central_question: '绩效社会如何塑造主体？',
          main_topics: ['绩效', '主体性'],
          core_conceptions: [{ term: '绩效主体', explanation: '自我剥削的行动者', source_card_refs: ids.slice(0, 1) }],
          key_concepts: [{ term: '倦怠', explanation: '过度绩效的后果', source_card_refs: ids.slice(0, 1) }],
          arguments: [{ statement: '绩效规范内化导致倦怠', source_card_refs: ids.slice(0, 2) }],
          explanatory_patterns: ['制度—主体—意义'],
          relations_to_other_topics: ['能动性问题'],
          open_questions: ['材料是否支持普遍性？'],
          source_card_refs: ids.slice(0, 3),
        })
      }
      case 'discipline': {
        return JSON.stringify({
          discipline_label: '经济学',
          book_refs: ['bk_econ_01', 'bk_econ_02'],
          recurring_topics: ['制度与行动'],
          recurring_conceptions: [{ term: '制度激励', explanation: '制度通过激励塑造行动', source_card_refs: pick(prompt, fixture.cardIds).slice(0, 1) }],
          core_questions: ['制度如何影响主体？'],
          explanatory_patterns: ['激励—行为'],
          differences_and_tensions: ['市场边界存在争议'],
          open_questions: ['道德动机能否被激励解释？'],
        })
      }
      case 'cross': {
        return JSON.stringify({
          shared_questions: ['主体如何在结构中行动？'],
          complementary_conceptions: ['经济学解释激励，哲学解释能动性'],
          competing_explanations: ['制度决定论 vs 能动性'],
          connective_concepts: ['主体性'],
          candidate_conceptions: [{
            key: 'c1',
            title: '制度与能动性的双向构成',
            statement: '制度通过激励塑造行动，行动者也通过解释改写制度意义。',
            explanation: '由经济学与哲学地图共同支持。',
            category: 'cross_disciplinary',
            keywords: ['制度', '能动性'],
            discipline_refs: ['economics', 'philosophy'],
            book_refs: ['bk_econ_01', 'bk_phil_01'],
            source_card_refs: pick(prompt, fixture.cardIds).slice(0, 2),
          }],
          needs_verification: ['需要更多跨文化材料'],
        })
      }
      case 'overall': {
        const ids = pick(prompt, fixture.cardIds)
        return JSON.stringify({
          conceptions: [
            { key: 'c1', title: '制度与能动性的双向构成', statement: '制度通过激励塑造行动，行动者也通过解释改写制度意义。', explanation: '综合经济学与哲学的认知地图。', category: 'foundational', keywords: ['制度', '能动性'], discipline_refs: ['economics', 'philosophy'], book_refs: ['bk_econ_01', 'bk_phil_01'], source_card_refs: ids.slice(0, 2) },
            { key: 'c2', title: '绩效规范的内化机制', statement: '绩效要求被主体内化为自我要求，从而放大倦怠。', explanation: '来自经济学书籍档案。', category: 'disciplinary', keywords: ['绩效', '倦怠'], discipline_refs: ['economics'], book_refs: ['bk_econ_01'], source_card_refs: ids.slice(0, 1) },
            { key: 'c3', title: '市场边界的工作性假设', statement: '市场与非市场领域之间存在需要论证的边界。', explanation: '来自跨学科候选观念。', category: 'working_hypothesis', keywords: ['市场', '边界'], discipline_refs: ['economics'], book_refs: ['bk_econ_02'], source_card_refs: ids.slice(1, 2) },
          ],
          relations: [
            { from_key: 'c1', to_key: 'c2', type: 'supports', note: '能动性构成内化机制的补充' },
            { from_key: 'c3', to_key: 'c1', type: 'relates_to', note: '边界问题需要能动性视角' },
          ],
          overall_framework: {
            title: '制度—主体—意义的整体框架',
            overview: '以制度与能动性的双向构成为主线。',
            narrative: '经济学提供激励解释，哲学提供能动性解释，两者在工作性框架中并置。',
            tree: [{ title: '基础观念', conception_keys: ['c1'], children: [{ title: '机制', conception_keys: ['c2'], children: [] }] }, { title: '开放假设', conception_keys: ['c3'], children: [] }],
          },
          open_questions: ['跨文化适用性', '如何检验内化机制'],
          coverage_notes: ['覆盖当前测试库全部卡片'],
        })
      }
      case 'feedback':
        return JSON.stringify({
          patch: { statement: '制度通过激励塑造行动，但行动者保留解释与抵抗的能力。', explanation: '补充主体能动性，避免制度决定论。', keywords: ['制度', '能动性', '抵抗'] },
          merged: null,
          source_card_refs: fixture.cardIds.slice(0, 1),
          rationale: '按成员意见补入能动性维度。',
        })
      default:
        return JSON.stringify({ ok: true })
    }
  }
  return { chat, calls }
}

/** A chat that always returns unusable JSON. */
export function brokenChat() {
  return async () => 'not a json object at all'
}

/** Wait until the job is no longer queued/running. */
export async function waitForAceJob(root, jobId, options = {}) {
  const { waitForSynthesisJob } = await import('../../lib/hce/corpus-synthesis/runner.js')
  return waitForSynthesisJob(root, jobId, options)
}
