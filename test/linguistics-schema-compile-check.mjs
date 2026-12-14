/**
 * Phase 3 checks: linguistic task routing reuses the ten existing schema layers,
 * and a context packet can carry annotation evidence without changing the layers.
 *
 *   node test/linguistics-schema-compile-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { saveCard } from '../lib/knowledge/store.js'
import { normalizeSchema, validateSchema, SCHEMA_LAYERS } from '../lib/schema/model.js'
import { saveSchema } from '../lib/schema/store.js'
import { compilePacket, inferTaskType } from '../lib/schema/compile.js'
import { upsertAnnotationSection } from '../lib/linguistics/annotation.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK = 'bk_lc'
const CHAPTER = 'bk_lc_ch1'
const EVIDENCE = [{ book_id: BOOK, chapter_id: CHAPTER, pdf_page: 4, anchor_snippet: '陷入思想的深渊' }]
const TEN_LAYERS = ['problematic', 'context', 'meta_theory', 'traditions', 'theories', 'concepts', 'mechanisms', 'methods_evidence', 'application_boundary', 'debates']

function conceptBody() {
  return [
    '## 语境定义\n「思想的深渊」把抽象的思维困境说成有深度、可坠落的物理空间。',
    '## 概念边界\n这里分析的是表达机制，不主张作者真的相信思维有物理深度。',
    '## 理论功能\n用空间经验解释抽象概念如何被组织和言说。',
    '## 适用范围\n只在汉语书面语描述思维困境的语料范围内成立。',
  ].join('\n\n')
}

function schemaFixture() {
  return {
    title: '隐喻与思维：空间经验的映射',
    scope: {
      question: '「思想的深渊」这类表达如何把空间经验映射到抽象思维？',
      materials: [BOOK],
      disciplines: ['linguistics'],
      coverage_note: '单本测试书，只验证机制分析，不代表跨文化普遍性。',
    },
    retrieval_keywords: ['隐喻', '深渊', '映射', '思维'],
    layers: {
      problematic: [{ text: '抽象思维为何常被描述成有深度、可坠落的空问？', evidence: EVIDENCE }],
      concepts: [{ text: '「思想的深渊」把空间深度映射为思维困境的程度。', item_ids: [], claim_ids: [] }],
      mechanisms: [{ text: '机制：源域的空间关系提供推论结构，目标域获得程度与不可脱身的含义。', claim_ids: [] }],
      application_boundary: [{ text: '只适用于已出现空间表达的汉语文本，不能直接推广到其他语言。', claim_ids: [] }],
    },
    key_relations: [{
      from: '空间深度',
      to: '思维困境',
      type: 'explains',
      why: '深度经验提供了可比较的程度结构，使抽象困境可以被表述和推论。',
      status: 'supported',
      evidence: EVIDENCE,
    }],
    competing_views: [{ view: '这只是惯用化表达，不构成概念隐喻', why_incompatible: '若只是惯用化，就无需稳定的映射结构，但语料仍需检验' }],
    counterexamples: ['同一作者也用战争域描述思维'],
    open_questions: ['该映射是否跨语体稳定？'],
  }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-ling-compile-${Date.now().toString(36)}`)
  try {
    await ensureKb(root)
    const config = normalizeConfig({})
    const index = await openIndex(root)
    const context = { root, index, config }

    // ---- 1. Task types are additive and map onto the ten layers ----------
    check('schema still has exactly ten layers', SCHEMA_LAYERS.length === 10, String(SCHEMA_LAYERS.length))
    check('schema layer names are unchanged', SCHEMA_LAYERS.map(layer => layer.id).join(',') === TEN_LAYERS.join(','))
    check('metaphor question routes to metaphor_metonymy_analysis', inferTaskType('「思想的深渊」这个隐喻如何映射到思维？') === 'metaphor_metonymy_analysis')
    check('metonymy question routes to the same type', inferTaskType('「白宫」如何转喻指代美国政府？') === 'metaphor_metonymy_analysis')
    check('sense question routes to sense_disambiguation', inferTaskType('「道」这个词有几个义项？') === 'sense_disambiguation')
    check('frame question routes to frame_analysis', inferTaskType('这个框架语义场景有哪些参与者？') === 'frame_analysis')
    check('pragmatic question routes to pragmatic_analysis', inferTaskType('这句话的会话含义是什么？') === 'pragmatic_analysis')
    check('discourse question routes to discourse_analysis', inferTaskType('语域与身份如何相关？') === 'discourse_analysis')
    check('general linguistic question routes to linguistic_analysis', inferTaskType('汉语句法构式如何组织意义？') === 'linguistic_analysis')
    check('non-linguistic question keeps the old routing', inferTaskType('比较两位作者对现代性的不同诊断') === 'comparison')

    // ---- 2. Save an annotated card and a matching schema ----------------
    const annotations = {
      schema_version: 'hkb-linguistics-annotation/v1',
      created_by: 'agent',
      units: [{
        unit_type: 'metaphor_mapping',
        analysis_origin: 'agent_analysis',
        expression: '思想的深渊',
        language: 'zh',
        context_summary: '作者用空间词描述抽象思维困境。',
        basic_sense: '深渊指很深的物理空间。',
        contextual_sense: '思维困境被说成有深度的空间。',
        mechanism: 'metaphor',
        source_domain: '空间深度',
        target_domain: '思维困境',
        mapping_pairs: [{ source_element: '深度', target_element: '困境程度', evidence_refs: EVIDENCE }],
        inferences: ['越深越难脱身'],
        non_projected_features: ['物理坠落方向'],
        context_conditions: ['汉语书面语'],
        alternative_analyses: ['也可能是惯用化表达'],
        limitations: ['单例'],
        knowledge_kind: 'AGENT_INFERENCE',
        support_status: 'hypothesized',
        confidence_label: 'low',
        evidence_refs: EVIDENCE,
        theory_refs: [],
      }],
    }
    const card = await saveCard(context, {
      type: 'concept',
      title: '思想的深渊：隐喻分析',
      body: upsertAnnotationSection(conceptBody(), annotations),
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'medium',
      confidence_reason: '单例分析，尚未跨文本比较',
    })
    check('annotated concept card saves', card.ok === true, JSON.stringify(card.errors ?? []))

    const schema = normalizeSchema(schemaFixture())
    const validation = validateSchema(schema, {
      items: new Map([[card.item_id, { id: card.item_id }]]),
      books: new Map([[BOOK, { book_id: BOOK }]]),
      genealogyIds: new Set(),
      claims: new Map(),
    })
    check('schema validates', validation.ok === true, JSON.stringify(validation.errors.slice(0, 2)))
    check('validation has no linguistic schema dimension', Object.keys(validation.dimensions).every(key => !String(key).includes('linguistic')))
    await saveSchema({ root, schema, validation, reason: '语言学图纸测试 fixture' })

    // ---- 3. Packet keeps the ten layers and adds linguistic candidates ---
    const packet = await compilePacket(context, {
      question: '「思想的深渊」这个隐喻如何把空间经验映射到思维？',
      persist: false,
      use_vector: false,
      max_chars: 40000,
    })
    check('packet compiles', packet.ok === true, packet.code ?? packet.packet_id)
    check('task type is linguistic', packet.task_type === 'metaphor_metonymy_analysis', packet.task_type)
    check('packet layers stay inside the ten', (packet.layers ?? []).every(layer => TEN_LAYERS.includes(layer.layer)))
    check('packet does not invent a linguistic layer', (packet.layers ?? []).every(layer => !String(layer.layer).startsWith('L')))

    const linguistic = packet.linguistic_analysis
    check('packet carries linguistic analysis', linguistic?.ok === true && linguistic?.candidate_count >= 1, JSON.stringify({ ok: linguistic?.ok, n: linguistic?.candidate_count, reason: linguistic?.reason }))
    const candidate = linguistic?.candidates?.[0]
    check('candidate keeps card identity and recall reason', candidate?.item_id === card.item_id && candidate?.recall?.why !== undefined)
    check('candidate keeps units and evidence', (candidate?.units ?? []).length >= 1 && (candidate?.units?.[0]?.evidence_refs ?? []).length >= 1)
    check('candidate is explicitly a candidate, not a relation', typeof linguistic?.candidate_policy === 'string' && linguistic.candidate_policy.includes('候选'))
    const hintLayers = Object.keys(candidate?.schema_layer_hint?.by_layer ?? {})
    check('unit maps only onto existing layers', hintLayers.length > 0 && hintLayers.every(layer => TEN_LAYERS.includes(layer)), hintLayers.join(','))
    const bundleSnippets = (packet.evidence_bundle ?? []).map(entry => entry.snippet)
    check('packet evidence bundle keeps the annotation evidence traceable', bundleSnippets.includes('陷入思想的深渊') && (packet.evidence_bundle ?? []).length > 0, JSON.stringify(bundleSnippets))
    check('packet records the routing priority', (linguistic?.routing?.layer_priority ?? []).every(layer => TEN_LAYERS.includes(layer)))

    // ---- 4. A non-linguistic packet is untouched ------------------------
    const plain = await compilePacket(context, { question: '这部作品如何组织空间经验与思维？', persist: false, use_vector: false })
    check('non-linguistic packet has no linguistic section', plain.ok === true && plain.linguistic_analysis === null && plain.linguistic_task === null)

    index.close?.()
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('schema compile suite completed', false, String(error?.stack ?? error).slice(0, 500)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLINGUISTICS-SCHEMA-COMPILE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
