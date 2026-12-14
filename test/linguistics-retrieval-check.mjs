/**
 * Phase 4 checks: `hkb_linguistic_search` reuses hybrid retrieval, returns typed
 * candidates with evidence, and never turns similarity into a semantic relation.
 *
 *   node test/linguistics-retrieval-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { saveCard } from '../lib/knowledge/store.js'
import { buildTools } from '../lib/tools/index.js'
import { upsertAnnotationSection } from '../lib/linguistics/annotation.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK_A = 'bk_ra'
const BOOK_B = 'bk_rb'

function conceptBody() {
  return [
    '## 语境定义\n「思想的深渊」把抽象思维困境说成有深度、可坠落的物理空间。',
    '## 概念边界\n这里分析表达机制，不主张思维真的有物理深度。',
    '## 理论功能\n说明空间经验如何参与抽象概念的组织。',
    '## 适用范围\n只在汉语书面语描述思维困境时成立。',
  ].join('\n\n')
}

function closeReadingBody() {
  return [
    '## 文本定位\n报道用「白宫」指代美国政府。',
    '## 形式观察\n地点名词出现在施事位置。',
    '## 解释主张\n以地点代机构是转喻，不是隐喻映射。',
    '## 其他可能解释\n也可读作提喻，取决于理论定义。',
  ].join('\n\n')
}

function annotation(unit) {
  return upsertAnnotationSection('', {
    schema_version: 'hkb-linguistics-annotation/v1',
    created_by: 'agent',
    units: [unit],
  })
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-ling-retr-${Date.now().toString(36)}`)
  try {
    await ensureKb(root)
    const config = normalizeConfig({})
    config.embedding.model = '' // deterministic full-text-only test
    const index = await openIndex(root)
    const context = { root, index, config }

    const metaphorCard = await saveCard(context, {
      type: 'concept',
      title: '思想的深渊：隐喻分析',
      body: `${conceptBody()}\n\n${annotation({
        unit_type: 'metaphor_mapping',
        analysis_origin: 'agent_analysis',
        expression: '思想的深渊',
        language: 'zh',
        context_summary: '作者描述抽象思维困境。',
        basic_sense: '深渊是很深的物理空间。',
        contextual_sense: '思维困境被说成有深度的空间。',
        mechanism: 'metaphor',
        source_domain: '空间深度',
        target_domain: '思维困境',
        mapping_pairs: [{ source_element: '深度', target_element: '困境程度' }],
        inferences: ['越深越难脱身'],
        non_projected_features: ['物理坠落方向'],
        context_conditions: ['汉语书面语'],
        alternative_analyses: ['也可能是惯用化表达'],
        limitations: ['单例'],
        knowledge_kind: 'AGENT_INFERENCE',
        support_status: 'hypothesized',
        confidence_label: 'low',
        evidence_refs: [{ book_id: BOOK_A, chapter_id: 'bk_ra_ch1', pdf_page: 4, printed_page: null, anchor_snippet: '陷入思想的深渊' }],
      })}`,
      book_ids: [BOOK_A],
      chapter_ids: ['bk_ra_ch1'],
      evidence: [{ book_id: BOOK_A, chapter_id: 'bk_ra_ch1', pdf_page: 4, anchor_snippet: '陷入思想的深渊' }],
      confidence: 'medium',
      confidence_reason: '单例分析',
    })
    const metonymyCard = await saveCard(context, {
      type: 'close_reading',
      title: '白宫与政府：转喻',
      body: `${closeReadingBody()}\n\n${annotation({
        unit_type: 'metonymy_mapping',
        analysis_origin: 'author_explicit',
        expression: '白宫',
        language: 'zh',
        context_summary: '新闻报道中的机构指代。',
        basic_sense: '美国总统官邸。',
        contextual_sense: '指代美国政府。',
        mechanism: 'metonymy',
        source_domain: '',
        target_domain: '',
        knowledge_kind: 'OBSERVATION',
        support_status: 'supported',
        confidence_label: 'high',
        evidence_refs: [{ book_id: BOOK_B, chapter_id: 'bk_rb_ch1', pdf_page: 2, printed_page: null, anchor_snippet: '白宫宣布了新政策' }],
      })}`,
      book_ids: [BOOK_B],
      chapter_ids: ['bk_rb_ch1'],
      evidence: [{ book_id: BOOK_B, chapter_id: 'bk_rb_ch1', pdf_page: 2, anchor_snippet: '白宫宣布了新政策' }],
      confidence: 'high',
    })
    const plainCard = await saveCard(context, {
      type: 'concept',
      title: '无注释的普通概念',
      body: conceptBody(),
      book_ids: [BOOK_A],
      chapter_ids: ['bk_ra_ch1'],
      evidence: [{ book_id: BOOK_A, chapter_id: 'bk_ra_ch1', pdf_page: 4, anchor_snippet: '陷入思想的深渊' }],
      confidence: 'medium',
      confidence_reason: '普通卡',
    })
    check('fixture cards saved', [metaphorCard, metonymyCard, plainCard].every(card => card.ok === true))
    index.close?.()

    const tools = buildTools({ ctx: {}, config: normalizeConfig({ root }) })
    const search = tools.find(tool => tool.name === 'hkb_linguistic_search')
    check('the read-only tool exists', search !== undefined)
    check('tool schema forbids additional properties', search.parameters.additionalProperties === false)
    check('tool exposes typed filters', Array.isArray(search.parameters.properties.unit_type.enum) && search.parameters.properties.mechanism.enum.includes('metaphor'))

    const found = await search.execute({ query: '深渊 隐喻', use_vector: false, limit: 5 }, {})
    check('search succeeds', found.ok === true, found.message ?? '')
    check('metaphor card is recalled', found.candidates.some(candidate => candidate.item_id === metaphorCard.item_id))
    check('plain card without annotations is skipped', !found.candidates.some(candidate => candidate.item_id === plainCard.item_id))
    const hit = found.candidates.find(candidate => candidate.item_id === metaphorCard.item_id)
    check('hit carries unit type and mechanism', hit?.units?.[0]?.unit_type === 'metaphor_mapping' && hit?.units?.[0]?.mechanism === 'metaphor')
    check('hit carries evidence refs', (hit?.units?.[0]?.evidence_refs ?? []).length === 1 && hit.units[0].evidence_refs[0].anchor_snippet === '陷入思想的深渊')
    check('hit carries a retrieval reason', typeof hit?.recall?.why === 'string' && hit.recall.why.length > 0)
    check('result states the candidate-only policy', String(found.candidate_policy).includes('候选'))
    check('result never fabricates a relation field', !JSON.stringify(found).includes('same_concept_as')
      && !JSON.stringify(found).includes('near_synonym_of')
      && !JSON.stringify(found).includes('metaphor_maps_to'))

    const byMechanism = await search.execute({ query: '白宫 转喻', mechanism: 'metonymy', use_vector: false }, {})
    check('mechanism filter returns only metonymy', byMechanism.candidates.length >= 1
      && byMechanism.candidates.every(candidate => candidate.units.every(unit => unit.mechanism === 'metonymy')))
    const byType = await search.execute({ query: '白宫 转喻', unit_type: 'metonymy_mapping', use_vector: false }, {})
    check('unit_type filter returns only that type', byType.candidates.length >= 1
      && byType.candidates.every(candidate => candidate.units.every(unit => unit.unit_type === 'metonymy_mapping')))
    const byKind = await search.execute({ query: '白宫 转喻', knowledge_kind: 'THEORETICAL_MODEL', use_vector: false }, {})
    check('an unmatched filter returns an explicit gap', byKind.candidates.length === 0 && typeof byKind.gap === 'string')

    const badFilter = await search.execute({ query: '深渊', unit_type: 'nonsense' }, {})
    check('invalid filter is refused structurally', badFilter.ok === false && badFilter.code === 'BAD_ARGUMENT', JSON.stringify(badFilter).slice(0, 160))
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('retrieval suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLINGUISTICS-RETRIEVAL ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
