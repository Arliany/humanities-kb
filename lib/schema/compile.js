/**
 * Compile a Schema Context Packet for one question.
 *
 * The point of this module is restraint. A model that receives "the whole
 * knowledge base" answers from a blur; a packet answers from a chosen slice and
 * says why that slice and not another. The pipeline follows the specification:
 *
 *   candidate retrieval → schema routing → relation expansion → conflict scan →
 *   evidence filtering → budgeted assembly → call rationale.
 *
 * Everything dropped is recorded, so the caller can see the packet's limits
 * instead of assuming completeness.
 *
 * @module humanities-kb/lib/schema/compile
 */

import { CODES } from '../core/errors.js'
import { writeJson, readJsonl } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { shortHash } from '../core/ids.js'
import { tokenize } from '../search/tokenize.js'
import { loadAllSchemas } from './store.js'
import { SCHEMA_LAYERS } from './model.js'
import { LINGUISTIC_TASK_LAYER_PRIORITY, classifyLinguisticTask, isLinguisticTaskType } from '../linguistics/classify.js'
import { recallLinguisticCandidates } from '../linguistics/retrieve.js'

/** Which layers matter for which task. First match wins; defaults are last. */
const TASK_LAYER_PRIORITY = {
  explanation: ['problematic', 'concepts', 'theories', 'mechanisms', 'application_boundary'],
  comparison: ['concepts', 'theories', 'traditions', 'debates', 'application_boundary'],
  genealogy: ['traditions', 'context', 'theories', 'debates'],
  interpretation: ['problematic', 'concepts', 'context', 'methods_evidence'],
  research_design: ['problematic', 'methods_evidence', 'mechanisms', 'application_boundary'],
  application: ['application_boundary', 'mechanisms', 'methods_evidence', 'debates'],
  // Linguistic task types reuse the same ten layers with different priorities.
  ...LINGUISTIC_TASK_LAYER_PRIORITY,
}

const TASK_KEYWORDS = [
  { type: 'comparison', pattern: /比较|对比|异同|区别|vs\.?|差异/ },
  { type: 'genealogy', pattern: /来源|谱系|影响|继承|演变|流变|思想史|历史脉络/ },
  { type: 'interpretation', pattern: /解读|如何理解|阐释|细读|意象|文本怎么/ },
  { type: 'application', pattern: /应用|实践|政策|干预|落地|怎么办|设计一个/ },
  { type: 'research_design', pattern: /研究设计|怎么研究|方法论|如何测量|假设怎么检验/ },
]

/**
 * Compile a packet.
 * @param {object} context `{ root, index, config }`.
 * @param {object} request `{ question, task_type, disciplines, schema_ids, max_chars, persist }`.
 */
/**
 * Identifiers a schema actually references. Used to attribute a genealogy edge to
 * the schema that contains its endpoints instead of always crediting the first one.
 */
function schemaNodeIds(schema) {
  const ids = new Set()
  for (const entries of Object.values(schema?.layers ?? {})) {
    for (const entry of entries ?? []) {
      for (const id of entry.item_ids ?? []) ids.add(String(id))
    }
  }
  for (const relation of schema?.key_relations ?? []) {
    if (relation.from !== undefined) ids.add(String(relation.from))
    if (relation.to !== undefined) ids.add(String(relation.to))
  }
  return ids
}

/**
 * Compact form of one claim for the context packet: what kind of assertion it is,
 * how well it stands, and how strong its modality is. The packet must carry this
 * or the answer cannot distinguish "established" from "cannot tell yet".
 */
function claimBrief(claim) {
  if (claim === undefined || claim === null) return null
  return {
    claim_id: claim.claim_id,
    claim_type: claim.claim_type ?? null,
    epistemic_status: claim.epistemic_status ?? null,
    modality: claim.modality ?? null,
    text: String(claim.claim_text ?? '').slice(0, 180),
    scope: claim.scope ?? null,
  }
}

/** Statuses that mean "the present material cannot decide". */
const UNRESOLVED_STATUSES = ['undetermined_or_unclassifiable', 'not_assessable_from_current_material']

export async function compilePacket(context, request) {
  const { root, index } = context
  const question = String(request.question ?? '').trim()
  if (question === '') throw Object.assign(new Error('question 不能为空'), { code: CODES.BAD_ARGUMENT })
  const maxChars = Number.isSafeInteger(request.max_chars) ? Math.max(2000, request.max_chars) : 12000
  const taskType = request.task_type ?? inferTaskType(question)
  const linguisticTask = classifyLinguisticTask({ question, taskType })
  const questionTokens = new Set(tokenize(question))
  const schemas = await loadAllSchemas(root)
  const genealogy = await readJsonl(layout(root).genealogy)
  const items = new Map(index.listItems({}).map(item => [item.id, item]))
  // Claims are the epistemic layer of the figure; the packet reads them here so a
  // node's proposition arrives with its status instead of as bare text.
  const { listClaims } = await import('../epistemic/store.js')
  const claims = new Map((await listClaims(root, {})).map(claim => [claim.claim_id, claim]))
  const dropped = []

  // 1. Routing ------------------------------------------------------------
  const scored = schemas
    .filter(schema => schema.status !== 'superseded')
    .filter(schema => !Array.isArray(request.schema_ids) || request.schema_ids.length === 0 || request.schema_ids.includes(schema.schema_id))
    .filter(schema => !Array.isArray(request.disciplines) || request.disciplines.length === 0 || (schema.scope?.disciplines ?? []).some(discipline => request.disciplines.includes(discipline)))
    .map(schema => {
      const keywords = schema.retrieval_keywords ?? []
      const haystack = new Set(tokenize(`${schema.title} ${schema.scope?.question ?? ''} ${keywords.join(' ')}`))
      let overlap = 0
      for (const token of questionTokens) if (haystack.has(token)) overlap += 1
      const keywordHit = keywords.filter(keyword => question.includes(keyword)).length
      const statusBonus = schema.status === 'validated_for_scope' ? 4 : schema.status === 'under_review' ? 1 : 0
      return { schema, score: keywordHit * 3 + overlap + statusBonus }
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)

  const limit = Number.isSafeInteger(request.max_schemas) && request.max_schemas >= 1 ? request.max_schemas : 2
  const selected = scored.slice(0, limit)
  // Exclusions are whatever selection actually left out — hard-coding 2 both
  // repeated a selected schema (max_schemas=3) and hid one (max_schemas=1).
  const excluded = scored.slice(selected.length).map(entry => ({
    schema_id: entry.schema.schema_id,
    title: entry.schema.title,
    score: entry.score,
    reason: '得分低于前两个候选；见 schema_retrieve 可单独调用',
  }))

  if (selected.length === 0) {
    return {
      ok: false,
      code: 'NO_SCHEMA_MATCH',
      message: '没有图式与这个问题匹配：先 hkb_schema_build 建一个，或换用更贴近图式关键词的问法',
      available_schemas: schemas.map(schema => ({ schema_id: schema.schema_id, title: schema.title, keywords: schema.retrieval_keywords })),
    }
  }

  // 2. Layer selection ----------------------------------------------------
  const layerPriority = TASK_LAYER_PRIORITY[taskType] ?? TASK_LAYER_PRIORITY.explanation
  const selectedLayers = []
  for (const { schema } of selected) {
    for (const layerId of layerPriority) {
      const definition = SCHEMA_LAYERS.find(layer => layer.id === layerId)
      const entries = schema.layers?.[layerId] ?? []
      if (entries.length === 0) continue
      selectedLayers.push({
        schema_id: schema.schema_id,
        layer: layerId,
        label: definition?.label ?? layerId,
        entries: entries.map(entry => ({
          text: entry.text,
          title: entry.title ?? null,
          item_ids: entry.item_ids ?? [],
          claim_ids: entry.claim_ids ?? [],
          claims: (entry.claim_ids ?? []).map(id => claimBrief(claims.get(id))).filter(Boolean),
          evidence: (entry.evidence ?? []).slice(0, 3),
        })),
      })
    }
  }

  // 3. Relation expansion -------------------------------------------------
  const nodeIds = new Set()
  for (const { schema } of selected) {
    for (const relation of schema.key_relations ?? []) {
      nodeIds.add(relation.from)
      nodeIds.add(relation.to)
    }
  }
  const criticalRelations = []
  for (const { schema } of selected) {
    for (const relation of schema.key_relations ?? []) {
      criticalRelations.push({
        schema_id: schema.schema_id,
        from: relation.from,
        to: relation.to,
        type: relation.type,
        why: relation.why,
        status: relation.status,
        boundary: relation.boundary ?? null,
        evidence: relation.evidence.slice(0, 3),
      })
    }
  }

  // 4. Genealogy paths for the nodes we pulled in -------------------------
  const genealogyPaths = []
  for (const node of nodeIds) {
    const related = genealogy.filter(edge => edge.from === node || edge.to === node)
    for (const edge of related) {
      genealogyPaths.push({
        edge_id: edge.edge_id,
        from: edge.from,
        to: edge.to,
        type: edge.type,
        grade: edge.evidence_grade,
        note: edge.note,
        contested: edge.contested === true,
        // Attribute the edge to the schema that actually contains one of its
        // endpoints; the old expression always evaluated to the first selected schema.
        via_schema: selected.find(entry => schemaNodeIds(entry.schema).has(edge.from) || schemaNodeIds(entry.schema).has(edge.to))?.schema.schema_id ?? null,
      })
    }
  }
  const uniqueGenealogy = [...new Map(genealogyPaths.map(path => [path.edge_id, path])).values()].slice(0, 12)

  // 5. Conflict scan ------------------------------------------------------
  const competing = []
  for (const { schema } of selected) {
    for (const view of schema.competing_views ?? []) {
      competing.push({ schema_id: schema.schema_id, ...view })
    }
  }
  const contestedRelations = criticalRelations.filter(relation => relation.status === 'contested' || relation.status === 'undetermined')
  const lowConfidenceCards = [...nodeIds]
    .filter(node => node.startsWith('k_'))
    .map(node => items.get(node))
    .filter(item => item !== undefined && item.confidence !== 'high')
    .map(item => ({ item_id: item.id, title: item.title, confidence: item.confidence, review_status: item.review_status }))

  // 6. Linguistics recall (only for linguistic tasks) ----------------------
  // This reads candidates from the *existing* hybrid search and parses their card
  // annotations. It adds no schema layer and no relation: a candidate is a
  // candidate, and the packet says so.
  let linguisticAnalysis = null
  if (isLinguisticTaskType(taskType)) {
    // Strategy is only consulted for linguistic tasks: a normal packet must not pay
    // for, or be affected by, a policy it never uses.
    const linguisticPolicy = await resolveLinguisticPolicy(root)
    const routing = {
      task_type: taskType,
      layer_priority: layerPriority,
      matched: linguisticTask.matched,
      explicit: linguisticTask.explicit,
      policy: linguisticPolicy,
    }
    if (linguisticPolicy.enabled !== true) {
      linguisticAnalysis = {
        task_type: taskType,
        routing,
        enabled: false,
        ok: true,
        candidates: [],
        candidate_count: 0,
        note: '当前生效策略关闭了语言学候选召回；既有十层图式与检索行为不受影响',
      }
    } else {
      const recall = await recallLinguisticCandidates(context, {
        question,
        limit: linguisticPolicy.candidate_limit,
        useVector: request.use_vector !== false,
      })
      linguisticAnalysis = {
        task_type: taskType,
        routing,
        enabled: true,
        ok: recall.ok === true,
        degraded: recall.degraded === true || recall.ok === false,
        reason: recall.message ?? null,
        candidates: recall.candidates ?? [],
        candidate_count: Array.isArray(recall.candidates) ? recall.candidates.length : 0,
        vector: recall.vector ?? null,
        weights: recall.weights ?? null,
        gap: recall.gap ?? null,
        candidate_policy: recall.candidate_policy ?? null,
      }
    }
  }

  // 7. Evidence bundle ----------------------------------------------------
  const evidence = []
  const seen = new Set()
  const pushEvidence = (entry, from) => {
    if (entry === undefined || entry === null) return
    const key = `${entry.book_id}/${entry.chapter_id}/${entry.pdf_page ?? ''}/${String(entry.anchor_snippet ?? '').slice(0, 40)}`
    if (seen.has(key)) return
    seen.add(key)
    evidence.push({ from, book_id: entry.book_id ?? null, chapter_id: entry.chapter_id ?? null, pdf_page: entry.pdf_page ?? null, printed_page: entry.printed_page ?? null, snippet: entry.anchor_snippet === undefined ? null : String(entry.anchor_snippet).slice(0, 160) })
  }
  for (const relation of criticalRelations) for (const entry of relation.evidence) pushEvidence(entry, `relation:${relation.from}->${relation.to}`)
  for (const layer of selectedLayers) for (const entry of layer.entries) for (const ev of entry.evidence) pushEvidence(ev, `layer:${layer.layer}`)
  if (linguisticAnalysis !== null) {
    for (const candidate of linguisticAnalysis.candidates ?? []) {
      for (const unit of candidate.units ?? []) {
        for (const ref of unit.evidence_refs ?? []) pushEvidence(ref, `linguistic:${candidate.item_id}/${unit.unit_id}`)
      }
    }
  }

  // 7. Budgeted assembly --------------------------------------------------
  const packet = {
    packet_note: 'Schema Context Packet — 只含回答本问题所需的切片，不是全库检索结果',
    packet_id: `scp_${shortHash(`${question}:${Date.now()}`)}`,
    query: question,
    task_type: taskType,
    created_at: new Date().toISOString(),
    scope: {
      disciplines: request.disciplines ?? [...new Set(selected.flatMap(entry => entry.schema.scope?.disciplines ?? []))],
      materials: [...new Set(selected.flatMap(entry => entry.schema.scope?.materials ?? []))],
      analysis_level: layerPriority.slice(0, 2),
    },
    selected_schemas: selected.map(entry => ({
      schema_id: entry.schema.schema_id,
      title: entry.schema.title,
      version: entry.schema.version,
      status: entry.schema.status,
      selection_rationale: rationaleFor(entry.schema, questionTokens, entry.score),
      scope_and_limits: entry.schema.layers?.application_boundary?.map(item => item.text) ?? [],
    })),
    layers: selectedLayers,
    critical_relations: criticalRelations,
    genealogical_paths: uniqueGenealogy,
    competing_views_and_tensions: competing,
    contested_relations: contestedRelations,
    low_confidence_nodes: lowConfidenceCards,
    counterexamples_and_gaps: selected.flatMap(entry => [
      ...(entry.schema.counterexamples ?? []).map(item => ({ schema_id: entry.schema.schema_id, kind: 'counterexample', text: item.text, source: item.source })),
      ...(entry.schema.open_questions ?? []).map(text => ({ schema_id: entry.schema.schema_id, kind: 'open_question', text })),
    ]).slice(0, 20),
    evidence_bundle: evidence.slice(0, 40),
    epistemic: (() => {
      const usedIds = [...new Set(selectedLayers.flatMap(layer => layer.entries.flatMap(entry => entry.claim_ids ?? [])))]
      const used = usedIds.map(id => claims.get(id)).filter(Boolean)
      const byStatus = {}
      for (const claim of used) byStatus[claim.epistemic_status] = (byStatus[claim.epistemic_status] ?? 0) + 1
      return {
        claims: used.map(claimBrief).slice(0, 24),
        by_status: byStatus,
        unresolved: used.filter(claim => UNRESOLVED_STATUSES.includes(claim.epistemic_status)).map(claimBrief).slice(0, 12),
        missing_from_store: usedIds.filter(id => !claims.has(id)).slice(0, 12),
        note: '每条主张带类型与认识论状态；unresolved 是本问题下「尚不能判定」的部分，回答不得写成已确立结论',
      }
    })(),
    confidence_and_uncertainty: buildUncertainty(criticalRelations, lowConfidenceCards, uniqueGenealogy),
    linguistic_task: linguisticTask.linguistic
      ? { task_type: taskType, matched: linguisticTask.matched, explicit: linguisticTask.explicit }
      : null,
    linguistic_analysis: linguisticAnalysis,
    follow_up_questions: buildFollowUps(taskType, competing, contestedRelations),
    excluded_candidates: excluded,
    dropped_for_budget: dropped,
  }
  if (linguisticAnalysis !== null) {
    packet.follow_up_questions.push('语言学分析只在具体语境与材料范围内成立：回答须同时给出语料证据与成立条件，不得把一次映射扩张为跨文化普遍规律')
  }

  // Enforce the budget by dropping the least load-bearing parts first.
  const dropOrder = ['counterexamples_and_gaps', 'linguistic_analysis', 'epistemic', 'genealogical_paths', 'layers', 'critical_relations']
  let serialized = JSON.stringify(packet)
  for (const key of dropOrder) {
    if (serialized.length <= maxChars) break
    if (key === 'layers') {
      // Keep whole layers in priority order until the budget runs out. Trimming
      // the packet without layers first is what makes this measurement correct;
      // subtracting layer sizes from the full packet size removed everything.
      const base = JSON.stringify({ ...packet, layers: [] }).length
      let allowance = maxChars - base
      const keptLayers = []
      for (const layer of packet.layers) {
        const layerSize = JSON.stringify(layer).length
        if (layerSize > allowance) break
        keptLayers.push(layer)
        allowance -= layerSize
      }
      dropped.push({ field: 'layers', removed: packet.layers.length - keptLayers.length, reason: `超出 ${maxChars} 字符预算，按层级优先级从低到高截断` })
      packet.layers = keptLayers
      serialized = JSON.stringify(packet)
      continue
    }
    const array = Array.isArray(packet[key]) ? packet[key] : []
    const keep = Math.max(0, Math.floor(array.length / 2))
    dropped.push({ field: key, removed: array.length - keep, reason: `超出 ${maxChars} 字符预算，按优先级截断` })
    packet[key] = array.slice(0, keep)
    serialized = JSON.stringify(packet)
  }
  packet.budget = { max_chars: maxChars, used_chars: serialized.length, truncated: dropped.length > 0 }

  if (request.persist !== false) {
    await writeJson(layout(root).packet(packet.packet_id), packet)
  }
  return { ok: true, ...packet }
}

/** Infer the task type from question wording. */
export function inferTaskType(question) {
  // Linguistic questions get their own routing *before* the generic patterns: a
  // question about a metaphor mapping is not merely "interpretation".
  const linguistic = classifyLinguisticTask({ question })
  if (linguistic.linguistic) return linguistic.task_type
  for (const entry of TASK_KEYWORDS) if (entry.pattern.test(question)) return entry.type
  return 'explanation'
}

/**
 * Effective linguistics recall policy.
 *
 * The fields are consumed here (and by annotation validation), so an approved
 * strategy change really changes behaviour instead of becoming a dead setting.
 */
async function resolveLinguisticPolicy(root) {
  const fallback = { enabled: true, candidate_limit: 6, source: 'default' }
  try {
    const { loadActiveStrategy } = await import('../meta/strategy.js')
    const active = await loadActiveStrategy(root)
    const configured = active?.strategy?.retrieval?.linguistic
    if (configured !== null && typeof configured === 'object') {
      return {
        enabled: configured.enabled !== false,
        candidate_limit: Number.isSafeInteger(configured.candidate_limit)
          ? Math.max(1, Math.min(20, configured.candidate_limit))
          : 6,
        source: `strategy:${active.strategy.version}`,
      }
    }
  } catch {
    // A strategy problem must degrade routing, never break the packet.
  }
  return fallback
}

/** Why this schema, in words the caller can quote. */
function rationaleFor(schema, questionTokens, score) {  const keywords = (schema.retrieval_keywords ?? []).filter(keyword => [...questionTokens].some(token => keyword.includes(token) || token.includes(keyword)))
  const parts = [`得分 ${score}`]
  if (keywords.length > 0) parts.push(`命中检索词：${keywords.join('、')}`)
  parts.push(`图式问题：「${schema.scope?.question ?? ''}」`)
  parts.push(`状态：${schema.status}（${schema.status === 'validated_for_scope' ? '在该材料范围内通过校验' : '尚未通过校验，结论需谨慎'}）`)
  return parts.join('；')
}

/** Collect the honest uncertainty statement. */
function buildUncertainty(relations, lowConfidence, genealogy) {
  const notes = []
  const contested = relations.filter(relation => relation.status === 'contested').length
  if (contested > 0) notes.push(`${contested} 条关键关系被标为 contested：不同立场都有支持材料，不能合并成单一结论`)
  if (lowConfidence.length > 0) notes.push(`${lowConfidence.length} 个支撑节点置信度为 medium/low：结论强度不应超过这些节点的强度`)
  const weakest = genealogy.map(path => path.grade).sort().pop()
  if (weakest !== undefined) notes.push(`谱系边最弱证据等级为 ${weakest}：影响关系不能仅凭相似性成立`)
  if (notes.length === 0) notes.push('所选图式的关键关系均为 supported，且支撑节点置信度较高；但这只表示在已声明材料范围内成立')
  return notes
}

/** Suggest what to ask next, grounded in what the packet lacks. */
function buildFollowUps(taskType, competing, contested) {
  const out = []
  if (competing.length > 0) out.push('这些竞争观点各自的代表文本是哪几页？需要并列引证时用 hkb_source_trace 逐条核')
  if (contested.length > 0) out.push('标为 contested 的关系，缺的是哪类证据？补哪本书/哪一章能推进判断')
  if (taskType === 'genealogy') out.push('是否存在平行的独立发展？用 hkb_genealogy 查 E5 相似边，避免误当影响')
  if (taskType === 'application') out.push('把该图式用于具体情境前，先确认边界层里的失效条件是否被违反')
  out.push('若材料范围不足，先补书再重建图式（hkb_schema_build 带 change_reason）')
  return out
}
