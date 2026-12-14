/**
 * Comprehensive semantic synthesis: read real library material in batches and produce
 * traceable theory-level results.
 *
 * The existing Comprehensive inventory counts sources and matches topic keywords. That
 * is useful, but it is not theoretical understanding: sending only source ids and
 * counts to a model produces exactly the "claimed to have understood" failure the
 * repair taskbook forbids (§4). This module adds the missing layer:
 *
 *  - every batch prompt contains the actual chapter-note / concept / argument /
 *    close-reading / linguistic-annotation material, with its source ids;
 *  - the model must return structured results (traditions, claims, concepts,
 *    divergences, method candidates), each with source refs from an allowlist;
 *  - fabricated or missing source refs drop the item instead of entering a report;
 *  - results are written batch by batch with a checkpoint, so an interrupted run resumes
 *    from the last completed batch and never re-calls a finished one;
 *  - the run distinguishes `inventory_complete` from `semantic_synthesis_complete`;
 *  - candidate methods are proposals (`needs_research`) and never enter Active; an
 *    already-approved proposal is not demoted by a re-run.
 *
 * @module humanities-kb/lib/mlf/semantic-synthesis
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { ensureDir, readJson, readText, writeJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { parseLinguisticAnnotations } from '../linguistics/annotation.js'
import { appendAudit, ensureMlf, mlfPath, readMlfJson, writeMlfJson } from './store.js'
import { normalizeMethod, normalizeProposal, normalizeSource, recordHash, stableId, validateMethod } from './records.js'
import { DOMAINS } from './comprehensive.js'

/** Semantic-synthesis state schema. */
export const SEMANTIC_SCHEMA_VERSION = 'mlf-semantic-synthesis/1.0'

/** Default per-batch material budget (characters). */
export const SEMANTIC_BATCH_CHARS = 5200

/** Default maximum batches one run may call; a resume continues beyond it. */
export const SEMANTIC_MAX_BATCHES = 40

const MAX_MATERIAL_CHARS = 1200
const MAX_MATERIALS_PER_BATCH = 8

/** Lowercase marker matcher. */
function matcher(markers) {
  const lowered = markers.map(marker => marker.toLowerCase())
  return text => {
    const haystack = String(text ?? '').toLowerCase()
    return lowered.some(marker => haystack.includes(marker))
  }
}

/** Directory helpers under meta-learning/mlf/comprehensive/semantic. */
export function semanticLayout(root) {
  return {
    dir: mlfPath(root, 'comprehensive', 'semantic'),
    state: mlfPath(root, 'comprehensive', 'semantic', 'state.json'),
    batchDir: mlfPath(root, 'comprehensive', 'semantic', 'batches'),
    batch: batchId => mlfPath(root, 'comprehensive', 'semantic', 'batches', `${batchId}.json`),
    inventoryReport: mlfPath(root, 'comprehensive', 'inventory-report.md'),
    coverageReport: mlfPath(root, 'comprehensive', 'coverage-report.md'),
    semanticReport: mlfPath(root, 'comprehensive', 'semantic-synthesis-report.md'),
    divergenceRegistry: mlfPath(root, 'comprehensive', 'divergence-registry.json'),
    candidateMethods: mlfPath(root, 'comprehensive', 'candidate-methods.json'),
  }
}

/** Every topic in both domains, flattened. */
function topicIndex() {
  return DOMAINS.flatMap(domain => domain.topics.map(topic => ({ ...topic, domain_id: domain.id, domain_label: domain.label })))
}

/** Read a card body from the index payload or its file. */
async function cardBody(root, item) {
  if (typeof item.body === 'string' && item.body !== '') return item.body
  const file = layout(root).item(item.type, item.id)
  return (await readText(file)) ?? ''
}

/**
 * Collect readable material with real content and source ids.
 *
 * Only types whose body contains substantive theory material are included. The
 * material keeps a bounded excerpt: enough for synthesis, never the whole library in
 * one prompt.
 * @param {object} context `{ root, index }`.
 * @returns {Promise<{materials: Array<object>, counts: object, by_domain: object, unclassified: number}>}
 */
export async function collectSemanticMaterials(context) {
  const { root, index } = context
  const topics = topicIndex()
  const materials = []
  const counts = { books: 0, cards: 0, annotations: 0, materials: 0 }
  const byDomain = Object.fromEntries(DOMAINS.map(domain => [domain.id, []]))
  let unclassified = 0
  const books = index.listBooks()
  counts.books = books.length
  const items = index.listItems({})
  counts.cards = items.length
  for (const item of items) {
    if (!['chapter_note', 'concept', 'argument', 'close_reading', 'book_overview'].includes(item.type)) continue
    const body = await cardBody(root, item)
    if (body.trim() === '') continue
    const bookIds = Array.isArray(item.book_ids) ? item.book_ids : []
    const chapterIds = Array.isArray(item.chapter_ids) ? item.chapter_ids : []
    const excerpt = `${item.title ?? ''}\n${body}`.slice(0, MAX_MATERIAL_CHARS)
    const matchedTopics = topics.filter(topic => matcher(topic.markers)(excerpt))
    const material = {
      material_id: `mat_${createHash('sha256').update(`${item.type}|${item.id}`).digest('hex').slice(0, 12)}`,
      source_id: item.id,
      card_id: item.id,
      book_id: bookIds[0] ?? null,
      chapter_id: chapterIds[0] ?? null,
      card_type: item.type,
      title: String(item.title ?? ''),
      text: excerpt,
      topics: matchedTopics.map(topic => topic.id),
      domain_id: matchedTopics[0]?.domain_id ?? null,
    }
    materials.push(material)
    if (material.domain_id === null) unclassified += 1
    else byDomain[material.domain_id].push(material)
    // Structured linguistic units are first-class material: they already carry
    // expression / mechanism / evidence, so the synthesis can use them directly.
    if (body.includes('hkb-linguistics:begin')) {
      const parsed = parseLinguisticAnnotations(body)
      for (const unit of parsed?.units ?? []) {
        if (String(unit?.expression ?? '').trim() === '') continue
        const annotationText = [
          `表达：${unit.expression}`,
          unit.contextual_sense === undefined ? '' : `语境义：${String(unit.contextual_sense).slice(0, 200)}`,
          unit.mechanism === undefined ? '' : `机制：${unit.mechanism}`,
          `证据：${String(unit.evidence_refs?.[0]?.anchor_snippet ?? '').slice(0, 160)}`,
          (unit.alternative_analyses ?? []).length === 0 ? '' : `替代解释：${(unit.alternative_analyses ?? []).slice(0, 2).join('；')}`,
        ].filter(Boolean).join('\n')
        const annotationMaterial = {
          material_id: `mat_lng_${createHash('sha256').update(`${item.id}|${unit.expression}|${unit.mechanism ?? ''}`).digest('hex').slice(0, 12)}`,
          source_id: item.id,
          card_id: item.id,
          book_id: bookIds[0] ?? null,
          chapter_id: chapterIds[0] ?? null,
          card_type: 'linguistic_annotation',
          title: String(unit.expression).slice(0, 80),
          text: annotationText.slice(0, 800),
          topics: topics.filter(topic => matcher(topic.markers)(annotationText)).map(topic => topic.id),
          domain_id: 'meaning-generation',
        }
        counts.annotations += 1
        materials.push(annotationMaterial)
        byDomain[annotationMaterial.domain_id].push(annotationMaterial)
      }
    }
  }
  counts.materials = materials.length
  return { materials, counts, by_domain: byDomain, unclassified }
}

/**
 * Plan batches by domain and topic, bounded by a character budget.
 * Batch ids are stable for the same set of material ids, so a resume can match them.
 * @param {Array<object>} materials collected materials.
 * @param {object} [options] `{ maxChars, maxMaterials }`.
 */
export function planSemanticBatches(materials, options = {}) {
  const maxChars = Number.isSafeInteger(options.maxChars) ? options.maxChars : SEMANTIC_BATCH_CHARS
  const maxMaterials = Number.isSafeInteger(options.maxMaterials) ? options.maxMaterials : MAX_MATERIALS_PER_BATCH
  const groups = new Map()
  for (const material of materials) {
    const key = `${material.domain_id ?? 'unclassified'}|${(material.topics ?? [])[0] ?? 'general'}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(material)
  }
  const batches = []
  for (const [key, group] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const [domainId, topicId] = key.split('|')
    let current = []
    let chars = 0
    const flush = () => {
      if (current.length === 0) return
      const ids = current.map(material => material.material_id)
      const batchId = `msb_${createHash('sha256').update(`${domainId}|${ids.join(',')}`).digest('hex').slice(0, 16)}`
      batches.push({
        batch_id: batchId,
        domain_id: domainId,
        topic_id: topicId,
        materials: current,
        source_ids: [...new Set(current.map(material => material.source_id))],
        chars,
      })
      current = []
      chars = 0
    }
    for (const material of group) {
      if (current.length >= maxMaterials || chars + material.text.length > maxChars) flush()
      current.push(material)
      chars += material.text.length
    }
    flush()
  }
  return { batches, total_chars: batches.reduce((sum, batch) => sum + batch.chars, 0) }
}

/** Stable checkpoint state. */
async function readState(root) {
  return readJson(semanticLayout(root).state).catch(() => undefined)
}

async function writeState(root, state) {
  await writeMlfJson(root, ['comprehensive', 'semantic', 'state.json'], { ...state, updated_at: new Date().toISOString() })
}

/** Build the batch prompt with real content and a strict source allowlist. */
export function buildSemanticPrompt({ domain, batch, batchIndex, batchTotal }) {
  const allowed = [...new Set(batch.materials.map(material => material.source_id).filter(Boolean))]
  const lines = [
    '你在为 humanities-kb 的 MLF 方法库做可追溯的理论语义综合。只输出 JSON，不要解释。',
    `知识域：${domain?.label ?? batch.domain_id}（domain_id=${batch.domain_id}；topic=${batch.topic_id}）`,
    `本批：第 ${batchIndex + 1}/${batchTotal} 批；材料 ${batch.materials.length} 条；来源 id 白名单：${allowed.join(', ')}`,
    '',
    '=== 真实材料（下面每段都是库内实际内容；只能引用它标注的来源 id） ===',
  ]
  for (const [at, material] of batch.materials.entries()) {
    lines.push(`--- 材料 ${at + 1}｜来源 ${material.source_id}｜类型 ${material.card_type}｜主题 ${(material.topics ?? []).join('/') || '未标注'}｜书目 ${material.book_id ?? '未标注'}/${material.chapter_id ?? '未标注'} ---`)
    lines.push(material.text)
    lines.push('')
  }
  lines.push(
    '=== 综合要求 ===',
    '1. 每个实质性判断必须给 source_refs，且只能填上面白名单里的来源 id；编造或不在白名单的 id 被拒绝。',
    '2. 保留每个理论传统/作者的独立身份：相同词语不得自动视为同一概念；理论前提冲突必须保留并存视图，不得强行统一。',
    '3. 只综合本批材料实际支持的内容；材料不足的主题写进 source_missing，不得虚构“已学习”。',
    '4. 提取的方法候选必须是可执行步骤，并给出适用条件、不适用条件与局限；它只是候选，不会自动进入正式方法库。',
    '5. 理论间关系只用：complementary|overlapping|competing|incompatible|incommensurable|unknown。',
    '',
    '=== 输出 JSON（只输出这一个对象） ===',
    '{',
    '  "theory_traditions": [{ "name": "传统/作者", "authors": ["…"], "object": "研究对象", "problem": "核心问题", "source_refs": ["白名单 id"] }],',
    '  "concepts": [{ "name": "概念", "contextual_sense": "语境含义", "theoretical_function": "理论功能", "limitations": "局限", "source_refs": ["白名单 id"] }],',
    '  "claims": [{ "claim": "实质判断", "claim_kind": "theoretical|empirical|methodological", "source_refs": ["白名单 id"] }],',
    '  "divergences": [{ "between": ["理论A", "理论B"], "relation": "complementary|overlapping|competing|incompatible|incommensurable|unknown", "basis": "分歧依据", "source_refs": ["白名单 id"] }],',
    '  "candidate_methods": [{ "name": "方法名", "layer": "surface|deep|pragmatic|cross_layer", "problem": "要解决的问题", "steps": ["可执行步骤 2–5 条"], "inputs": ["…"], "outputs": ["…"], "text_types": ["argumentative|literary|theoretical|empirical|all"], "not_applicable": ["…"], "limitations": ["…"], "source_refs": ["白名单 id"] }],',
    '  "coverage": { "topics_covered": ["…"], "source_missing": ["…"] },',
    '  "warnings": ["…"]',
    '}',
    '规则：没有本批材料支持的理论、概念或方法不要写；宁可少给，不得编造。',
  )
  return lines.join('\n')
}

/** Reject any item whose source refs are missing or outside the allowlist. */
export function validateSemanticOutput(parsed, allowlist) {
  const allow = new Set(allowlist)
  const rejected = []
  const keep = (list, label, refField = 'source_refs') => {
    const out = []
    for (const item of Array.isArray(list) ? list : []) {
      if (item === null || typeof item !== 'object') continue
      const refs = [...new Set((Array.isArray(item[refField]) ? item[refField] : []).map(ref => String(ref ?? '').trim()).filter(ref => ref !== ''))]
      const bad = refs.filter(ref => !allow.has(ref))
      if (bad.length > 0) {
        rejected.push({ kind: label, name: item.name ?? item.claim ?? null, reason: `引用了白名单之外的来源：${bad.slice(0, 3).join(', ')}` })
        continue
      }
      if (refs.length === 0) {
        rejected.push({ kind: label, name: item.name ?? item.claim ?? null, reason: '没有关联任何白名单来源（不得凭空综合）' })
        continue
      }
      out.push({ ...item, [refField]: refs })
    }
    return out
  }
  return {
    theory_traditions: keep(parsed?.theory_traditions, 'theory_tradition'),
    concepts: keep(parsed?.concepts, 'concept'),
    claims: keep(parsed?.claims, 'claim'),
    divergences: keep(parsed?.divergences, 'divergence'),
    candidate_methods: keep(parsed?.candidate_methods, 'candidate_method'),
    coverage: parsed?.coverage ?? {},
    warnings: Array.isArray(parsed?.warnings) ? parsed.warnings.slice(0, 8) : [],
    rejected,
  }
}

/** One batch model call. Returns a structured result and never throws. */
export async function runSemanticBatch({ chat, domain, batch, batchIndex, batchTotal, timeoutMs }) {
  if (typeof chat !== 'function') return { ok: false, skipped: 'no_model' }
  const prompt = buildSemanticPrompt({ domain, batch, batchIndex, batchTotal })
  const allowlist = [...new Set(batch.materials.map(material => material.source_id).filter(Boolean))]
  try {
    const reply = await chat(prompt, { timeoutMs: Number.isSafeInteger(timeoutMs) ? timeoutMs : 180000, label: 'mlf-semantic' }, 2600)
    const raw = String(reply ?? '')
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return { ok: false, error: '模型没有返回 JSON', allowlist }
    let parsed
    try {
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch {
      return { ok: false, error: '模型返回的 JSON 无法解析', allowlist }
    }
    const validated = validateSemanticOutput(parsed, allowlist)
    return { ok: true, ...validated, allowlist, prompt_chars: prompt.length }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 200), allowlist }
  }
}

/** Write one validated batch result to disk (the batch file is the durable record). */
async function persistBatch(root, state, batch, result, batchIndex) {
  const layoutInfo = semanticLayout(root)
  await ensureDir(layoutInfo.batchDir)
  const output = {
    schema_version: SEMANTIC_SCHEMA_VERSION,
    run_id: state.run_id,
    batch_id: batch.batch_id,
    domain_id: batch.domain_id,
    topic_id: batch.topic_id,
    batch_index: batchIndex,
    source_ids: batch.source_ids,
    material_ids: batch.materials.map(material => material.material_id),
    model: state.model ?? null,
    status: result.ok ? 'done' : 'failed',
    error: result.error ?? null,
    rejected: result.rejected ?? [],
    theory_traditions: result.theory_traditions ?? [],
    concepts: result.concepts ?? [],
    claims: result.claims ?? [],
    divergences: result.divergences ?? [],
    candidate_methods: result.candidate_methods ?? [],
    coverage: result.coverage ?? {},
    warnings: result.warnings ?? [],
    finished_at: new Date().toISOString(),
  }
  await writeJson(layoutInfo.batch(batch.batch_id), output)
  return output
}

/** Convert validated candidate methods into proposals (never Active). */
async function writeCandidateMethods(root, candidates, { domainId, topicId, batchId, model }) {
  const written = []
  const rejected = []
  for (const candidate of candidates ?? []) {
    const refs = (candidate.source_refs ?? []).map(ref => normalizeSource({
      card_id: String(ref).startsWith('k_') ? String(ref) : null,
      book_id: String(ref).startsWith('bk_') ? String(ref) : null,
      chapter_id: String(ref).startsWith('bkc_') ? String(ref) : null,
      source_kind: 'card',
      title: String(ref),
    }))
    if (refs.length === 0) {
      rejected.push({ name: candidate.name, reason: '候选方法没有可追溯来源' })
      continue
    }
    const draft = normalizeMethod({
      name: String(candidate.name ?? '').slice(0, 120),
      version: '0.1.0',
      layer: ['surface', 'deep', 'pragmatic', 'cross_layer'].includes(candidate.layer) ? candidate.layer : 'deep',
      problem: String(candidate.problem ?? '').slice(0, 400),
      steps: Array.isArray(candidate.steps) ? candidate.steps.slice(0, 5).map(step => String(step).slice(0, 300)) : [],
      inputs: Array.isArray(candidate.inputs) ? candidate.inputs.slice(0, 5) : [],
      outputs: Array.isArray(candidate.outputs) ? candidate.outputs.slice(0, 5) : [],
      applicable_to: { disciplines: [], text_types: Array.isArray(candidate.text_types) && candidate.text_types.length > 0 ? candidate.text_types : ['all'] },
      not_applicable: candidate.not_applicable,
      limitations: candidate.limitations,
      theory_sources: refs,
      tests: { report_id: null, passed: 0, failed: 0, uncertain: 0 },
      notes: `由 Comprehensive 语义综合提出（domain=${domainId}, topic=${topicId}, batch=${batchId}）`,
    })
    const problems = validateMethod(draft)
    if (problems.length > 0) {
      rejected.push({ name: candidate.name, reason: problems.join('；') })
      continue
    }
    const proposal = normalizeProposal({
      kind: 'method',
      target_id: draft.method_id,
      to_version: draft.version,
      title: draft.name,
      status: 'needs_research',
      content: draft,
      content_hash: draft.content_hash ?? recordHash(draft),
      source_refs: refs,
      diff_summary: [`语义综合批次 ${batchId}`, `来源 ${refs.length} 条`],
      risk: '由模型语义综合提出的候选方法：尚未在固定测试集上验证，也未经人类审批',
      note: `Comprehensive 语义综合（${domainId}/${topicId}）；模型 ${model ?? 'unknown'}`,
    })
    // A re-run must not demote an already-approved proposal back to needs_research.
    const existing = await readMlfJson(root, 'proposals', `${proposal.proposal_id}.json`).catch(() => undefined)
    if (existing?.status === 'approved') {
      written.push({ method_id: draft.method_id, proposal_id: proposal.proposal_id, name: draft.name, status: 'already_approved' })
      continue
    }
    await writeMlfJson(root, ['methods', 'candidates', `${draft.method_id}.json`], { ...draft, status: 'candidate', proposal_id: proposal.proposal_id })
    await writeMlfJson(root, ['proposals', `${proposal.proposal_id}.json`], proposal)
    written.push({ method_id: draft.method_id, proposal_id: proposal.proposal_id, name: draft.name, status: 'needs_research', layer: draft.layer })
  }
  return { written, rejected }
}

/** Render the human-readable semantic synthesis report. */
function buildSemanticReport({ state, domains, batches, divergences, candidates, rejected }) {
  const lines = []
  lines.push(`# Comprehensive 语义综合报告（${state.run_id}）`)
  lines.push('')
  lines.push(`- 生成时间：${new Date().toISOString()}`)
  lines.push(`- 状态：${state.status}`)
  lines.push(`- inventory_complete：${state.completion.inventory_complete}`)
  lines.push(`- semantic_synthesis_complete：${state.completion.semantic_synthesis_complete}`)
  lines.push(`- 批次：计划 ${state.completion.planned_batches}，完成 ${state.completion.completed_batches}，失败 ${state.completion.failed_batches}`)
  lines.push(`- 来源：计划 ${state.completion.source_total}，已处理 ${state.completion.processed_sources}，未处理 ${state.completion.unprocessed_sources}，缺失 ${state.completion.missing_sources}`)
  lines.push('')
  lines.push('> 本报告只声称已完成实际分批语义综合的部分；失败批次与缺失来源在下面逐条列出，不以关键词命中率冒充完成。')
  lines.push('')
  for (const domain of domains) {
    lines.push(`## ${domain.label}`)
    lines.push('')
    const domainBatches = batches.filter(batch => batch.domain_id === domain.id)
    lines.push(`- 批次：${domainBatches.length}；已完成 ${domainBatches.filter(batch => batch.status === 'done').length}`)
    const traditions = [...new Set(domainBatches.flatMap(batch => (batch.theory_traditions ?? []).map(item => item.name)).filter(Boolean))]
    lines.push(`- 理论传统：${traditions.length === 0 ? '（本批材料未产生可追溯理论结构）' : traditions.join('、')}`)
    lines.push('')
    for (const batch of domainBatches) {
      lines.push(`### 批次 ${batch.batch_id}（${batch.status}）`)
      lines.push(`- 来源：${(batch.source_ids ?? []).join(', ') || '（无）'}`)
      if (batch.error) lines.push(`- 失败原因：${batch.error}`)
      for (const item of batch.theory_traditions ?? []) lines.push(`- 理论传统：${item.name}｜对象：${item.object ?? ''}｜问题：${item.problem ?? ''}｜来源：${(item.source_refs ?? []).join(', ')}`)
      for (const item of batch.claims ?? []) lines.push(`- 判断（${item.claim_kind ?? 'theoretical'}）：${item.claim}｜来源：${(item.source_refs ?? []).join(', ')}`)
      lines.push('')
    }
  }
  lines.push('## 理论分歧登记')
  lines.push('')
  if (divergences.length === 0) lines.push('（本批材料没有产生可追溯的分歧记录）')
  for (const divergence of divergences) {
    lines.push(`- ${(divergence.between ?? []).join(' vs ')}：${divergence.relation}｜依据：${divergence.basis ?? ''}｜来源：${(divergence.source_refs ?? []).join(', ')}`)
  }
  lines.push('')
  lines.push('## 候选方法（needs_research，未经审批不得加载）')
  lines.push('')
  if (candidates.length === 0) lines.push('（本次没有产生满足条件的候选方法）')
  for (const candidate of candidates) lines.push(`- ${candidate.name}（${candidate.method_id}）→ 提案 ${candidate.proposal_id}｜状态 ${candidate.status}`)
  if (rejected.length > 0) {
    lines.push('')
    lines.push('## 被拒绝的项（来源不可追溯或校验失败）')
    lines.push('')
    for (const item of rejected) lines.push(`- ${item.kind}: ${item.name ?? '(未命名)'}：${item.reason}`)
  }
  lines.push('')
  lines.push('## 已知限制')
  lines.push('')
  lines.push('- 语义综合的结论只能追溯到卡片/注释来源，不替代人工理论审查。')
  lines.push('- 候选方法必须经过固定测试集与人类审批才能进入正式方法库。')
  lines.push('- 本报告不建立跨卡关系图。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/**
 * Run (or resume) the batched semantic synthesis.
 *
 * @param {object} context `{ root, index, chat, modelLabel }`.
 * @param {object} [options] `{ resume, timeoutMs, maxBatches, maxChars, inventory }`.
 */
export async function runSemanticSynthesis(context, options = {}) {
  const { root } = context
  await ensureMlf(root)
  const now = new Date().toISOString()
  const previous = await readState(root)
  const resume = options.resume !== false && previous !== undefined && ['running', 'partial', 'failed'].includes(previous?.status)
  const state = resume
    ? { ...previous, resumed_at: now }
    : {
        schema_version: SEMANTIC_SCHEMA_VERSION,
        run_id: stableId('mlss', [now]),
        status: 'running',
        started_at: now,
        updated_at: now,
        model: context.modelLabel ?? null,
        batches: {},
        completion: null,
      }
  state.model = context.modelLabel ?? state.model ?? null
  await writeState(root, state)

  const collected = options.inventory === undefined ? await collectSemanticMaterials(context) : options.inventory
  const plan = planSemanticBatches(collected.materials, { maxChars: options.maxChars })
  let batches = plan.batches
  const maxBatches = Number.isSafeInteger(options.maxBatches) ? options.maxBatches : SEMANTIC_MAX_BATCHES
  if (batches.length > maxBatches) {
    // Bound one run's model cost; a later resume continues with the rest.
    batches = batches.slice(0, maxBatches)
  }
  const domainById = new Map(DOMAINS.map(domain => [domain.id, domain]))
  let called = 0
  for (const [at, batch] of plan.batches.entries()) {
    const stored = state.batches[batch.batch_id]
    const outputFile = semanticLayout(root).batch(batch.batch_id)
    const outputExists = (await readJson(outputFile).catch(() => undefined)) !== undefined
    if (stored?.status === 'done' && outputExists) continue
    if (at >= maxBatches) continue
    const result = await runSemanticBatch({
      chat: context.chat,
      domain: domainById.get(batch.domain_id),
      batch,
      batchIndex: at,
      batchTotal: plan.batches.length,
      timeoutMs: options.timeoutMs,
    })
    called += 1
    const output = await persistBatch(root, state, batch, result, at)
    const domain = domainById.get(batch.domain_id)
    const candidateResult = output.status === 'done'
      ? await writeCandidateMethods(root, output.candidate_methods, { domainId: batch.domain_id, topicId: batch.topic_id, batchId: batch.batch_id, model: state.model })
      : { written: [], rejected: [] }
    state.batches[batch.batch_id] = {
      status: output.status,
      domain_id: batch.domain_id,
      topic_id: batch.topic_id,
      source_ids: batch.source_ids,
      output_file: `batches/${batch.batch_id}.json`,
      error: output.error ?? null,
      rejected: output.rejected.length + candidateResult.rejected.length,
      candidates: candidateResult.written,
      finished_at: output.finished_at,
      domain_label: domain?.label ?? batch.domain_id,
    }
    state.progress = { batch: at + 1, total: plan.batches.length, candidates: Object.values(state.batches).reduce((sum, entry) => sum + (entry.candidates ?? []).length, 0) }
    // Checkpoint after every batch: an interruption keeps the completed ones.
    await writeState(root, state)
  }

  // ── completion accounting ─────────────────────────────────────────────────
  const doneBatches = Object.values(state.batches).filter(entry => entry.status === 'done')
  const failedBatches = Object.values(state.batches).filter(entry => entry.status === 'failed')
  const plannedSources = new Set(plan.batches.flatMap(batch => batch.source_ids))
  const processedSources = new Set(doneBatches.flatMap(entry => entry.source_ids))
  const allPlannedAccounted = Object.keys(state.batches).length >= plan.batches.length
  const semanticComplete = plan.batches.length > 0 && doneBatches.length === plan.batches.length && failedBatches.length === 0
  state.completion = {
    inventory_complete: true,
    semantic_synthesis_complete: semanticComplete,
    mode: context.chat === undefined || typeof context.chat !== 'function' ? 'deterministic_only' : 'model_batches',
    planned_batches: plan.batches.length,
    completed_batches: doneBatches.length,
    failed_batches: failedBatches.length,
    pending_batches: plan.batches.length - doneBatches.length - failedBatches.length,
    all_planned_accounted: allPlannedAccounted,
    source_total: plannedSources.size,
    processed_sources: processedSources.size,
    unprocessed_sources: plannedSources.size - processedSources.size,
    missing_sources: collected.unclassified,
    batches: Object.values(state.batches).map(entry => ({
      batch_id: Object.keys(state.batches).find(key => state.batches[key] === entry),
      status: entry.status,
      domain_id: entry.domain_id,
      topic_id: entry.topic_id,
      source_ids: entry.source_ids,
      output_file: entry.output_file,
      error: entry.error,
    })),
  }
  state.status = semanticComplete ? 'completed' : doneBatches.length > 0 ? 'partial' : 'failed'
  state.finished_at = new Date().toISOString()

  // ── aggregate outputs ─────────────────────────────────────────────────────
  const batchOutputs = []
  for (const batch of plan.batches) {
    const entry = state.batches[batch.batch_id]
    if (entry === undefined) continue
    const stored = await readJson(semanticLayout(root).batch(batch.batch_id)).catch(() => undefined)
    if (stored === undefined) continue
    batchOutputs.push({ ...stored, status: entry.status, source_ids: entry.source_ids, domain_id: entry.domain_id, topic_id: entry.topic_id })
  }
  const divergences = batchOutputs.flatMap(batch => batch.divergences ?? [])
  const candidateMethods = Object.values(state.batches).flatMap(entry => entry.candidates ?? [])
  const rejected = batchOutputs.flatMap(batch => batch.rejected ?? [])
  const domains = DOMAINS.map(domain => ({ id: domain.id, label: domain.label }))
  const layoutInfo = semanticLayout(root)
  await ensureDir(path.dirname(layoutInfo.semanticReport))
  const { writeFile } = await import('node:fs/promises')
  await writeFile(layoutInfo.semanticReport, buildSemanticReport({ state, domains, batches: batchOutputs, divergences, candidates: candidateMethods, rejected }))
  await writeJson(layoutInfo.divergenceRegistry, { schema_version: SEMANTIC_SCHEMA_VERSION, run_id: state.run_id, divergences })
  await writeJson(layoutInfo.candidateMethods, { schema_version: SEMANTIC_SCHEMA_VERSION, run_id: state.run_id, candidates: candidateMethods, rejected })
  await writeState(root, state)
  await appendAudit(root, 'comprehensive_semantic_run', {
    run_id: state.run_id,
    batches: called,
    completed: state.completion.completed_batches,
    failed: state.completion.failed_batches,
    semantic_synthesis_complete: semanticComplete,
  })
  return {
    ok: true,
    run_id: state.run_id,
    status: state.status,
    resumed: resume,
    called_batches: called,
    completion: state.completion,
    semantic_synthesis_complete: semanticComplete,
    divergences: divergences.length,
    candidates: candidateMethods,
    rejected,
    report_path: layoutInfo.semanticReport,
    batch_count: plan.batches.length,
  }
}

/** Read semantic state + last report for the panel/tool. */
export async function semanticStatus(root) {
  const state = await readState(root)
  return { ok: true, state: state ?? null }
}
