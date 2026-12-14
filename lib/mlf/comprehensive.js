/**
 * Comprehensive: one resumable full synthesis of the library's meaning-generation and
 * cognition/epistemology material, then incremental updates.
 *
 * What "full" means here follows §18 literally: an inventory of what actually exists,
 * a source map that points back to book/chapter/card, domain coverage with explicit
 * `source_missing` markers, candidate methods extracted from real material, and a
 * report. It is **not** "one giant model context" and not a claim that Kant has been
 * studied when no Kant text is in the library.
 *
 * Model use is opt-in (`useModel: true`) and bounded to at most two calls (one per
 * domain). Any source id a model invents is dropped before it can become a method, so
 * `source_refs` always point at records that exist in this library.
 *
 * The job is checkpointed per phase and per book batch, so a crash resumes instead of
 * re-reading everything (§32.2, §34).
 *
 * @module humanities-kb/lib/mlf/comprehensive
 */

import path from 'node:path'
import { readJson, writeJson, ensureDir, appendJsonl } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { parseLinguisticAnnotations } from '../linguistics/annotation.js'
import { appendAudit, ensureMlf, mlfLayout, mlfPath, readMlfJson, writeMlfJson } from './store.js'
import { normalizeMethod, normalizeProposal, normalizeSource, recordHash, stableId, validateMethod } from './records.js'
import { loadActiveMlf } from './governance.js'
import { collectSemanticMaterials, runSemanticSynthesis, semanticLayout } from './semantic-synthesis.js'

/** Comprehensive state schema. */
export const COMPREHENSIVE_SCHEMA_VERSION = 'mlf-comprehensive/1.0'

/** The two frozen knowledge domains (D24, D25). */
export const DOMAINS = Object.freeze([
  {
    id: 'meaning-generation',
    label: '意义生成研究（Meaning Generation Studies）',
    // Broad-first topics and the marker words used to find real material.
    topics: [
      { id: 'metaphor', label: '隐喻', markers: ['隐喻', 'metaphor', '源域', '目标域'] },
      { id: 'metonymy', label: '转喻', markers: ['转喻', 'metonymy'] },
      { id: 'symbol', label: '象征与符号', markers: ['象征', '符号', 'symbol', 'sign'] },
      { id: 'irony', label: '反讽与修辞', markers: ['反讽', '修辞', 'irony', 'rhetoric'] },
      { id: 'narrative', label: '叙事与视角', markers: ['叙事', '叙述', 'narrative', '视角'] },
      { id: 'pragmatics', label: '语用、预设与含意', markers: ['语用', '预设', '含意', 'pragmatic', 'presupposition', 'implicature'] },
      { id: 'discourse', label: '话语形成与分析', markers: ['话语', 'discourse'] },
      { id: 'intertextuality', label: '互文性', markers: ['互文', 'intertext'] },
      { id: 'frame', label: '认知框架与意象图式', markers: ['框架', '图式', 'frame', 'schema', 'image schema'] },
      { id: 'hermeneutics', label: '诠释学与文本多义性', markers: ['诠释', '解释学', 'hermeneutic', '多义'] },
    ],
  },
  {
    id: 'cognition-epistemology',
    label: '认知与认识论研究（Cognitive & Epistemological Studies）',
    topics: [
      { id: 'conditions_of_knowledge', label: '认识的条件与限度', markers: ['认识论', 'epistemolog', '康德', 'kant', '先验'] },
      { id: 'experience_and_induction', label: '经验、因果与归纳', markers: ['休谟', 'hume', '归纳', 'induction', '因果'] },
      { id: 'reasoning_forms', label: '演绎、归纳、溯因与假设生成', markers: ['演绎', '溯因', 'abduction', 'deduction', '推理'] },
      { id: 'inquiry', label: '经验、知觉与探究', markers: ['杜威', 'dewey', '探究', 'inquiry', '知觉'] },
      { id: 'scientific_method', label: '科学方法、证据与反证', markers: ['科学方法', '证伪', 'falsif', '证据', '模型假设'] },
      { id: 'interpretation', label: '解释、理解与反思', markers: ['解释', '理解', '反思', 'interpretation', 'reflection'] },
      { id: 'skepticism', label: '怀疑论', markers: ['怀疑', 'skeptic'] },
    ],
  },
])

const BATCH_SIZE = 20

function matcher(markers) {
  const lowered = markers.map(marker => marker.toLowerCase())
  return text => {
    const haystack = String(text ?? '').toLowerCase()
    return lowered.some(marker => haystack.includes(marker))
  }
}

/** Persisted job state, resumable by phase. */
async function readState(root) {
  return readJson(mlfLayout(root).comprehensiveState).catch(() => undefined)
}

async function writeState(root, state) {
  await writeMlfJson(root, ['comprehensive', 'state.json'], state)
}

/** Rows of the source catalogue, one per card/book evidence anchor. */
async function buildSources(context) {
  const { root, index } = context
  const sources = []
  const annotations = []
  const corpus = []
  const books = index.listBooks()
  for (const book of books) {
    sources.push(normalizeSource({
      book_id: book.book_id,
      source_kind: 'book',
      title: book.title,
      note: `学科：${book.primary_discipline ?? '未标注'}；章节 ${index.listChapters(book.book_id).length}`,
    }))
    corpus.push({ kind: 'book', id: book.book_id, text: `${book.title ?? ''} ${book.primary_discipline ?? ''}` })
  }
  const items = index.listItems({})
  const cardsDir = layout(root).itemsDir
  const { readText } = await import('../core/fsx.js')
  for (const item of items) {
    sources.push(normalizeSource({
      book_id: (item.book_ids ?? [])[0] ?? null,
      chapter_id: (item.chapter_ids ?? [])[0] ?? null,
      card_id: item.id,
      source_kind: 'card',
      title: item.title,
      note: `${item.type}/${item.review_status ?? 'unknown'}`,
    }))
    // The index payload omits the body for size, so read the card file. This is the
    // only place Comprehensive reads card bodies, and it only keeps a short excerpt in
    // memory for topic coverage plus the structured annotation units.
    let body = String(item.body ?? '')
    if (body === '') body = await readText(path.join(cardsDir(item.type), `${item.id}.md`)) ?? ''
    corpus.push({ kind: 'card', id: item.id, text: `${item.title ?? ''} ${body.slice(0, 1800)}` })
    if (body.includes('hkb-linguistics:begin')) {
      const parsed = parseLinguisticAnnotations(body)
      for (const unit of parsed?.units ?? []) {
        annotations.push({
          card_id: item.id,
          book_id: (item.book_ids ?? [])[0] ?? null,
          chapter_id: (item.chapter_ids ?? [])[0] ?? null,
          unit_type: String(unit.unit_type ?? ''),
          mechanism: String(unit.mechanism ?? ''),
          expression: String(unit.expression ?? ''),
          anchor_snippet: String(unit.evidence_refs?.[0]?.anchor_snippet ?? '').slice(0, 120),
        })
      }
    }
  }
  return { sources, books, items, annotations, corpus }
}

/** Count how much real material each topic has. */
function scoreTopics(domains, corpus) {
  return domains.map(domain => ({
    domain_id: domain.id,
    label: domain.label,
    topics: domain.topics.map(topic => {
      const matches = matcher(topic.markers)
      const hits = corpus.filter(entry => matches(entry.text))
      return {
        topic_id: topic.id,
        label: topic.label,
        status: hits.length === 0 ? 'source_missing' : hits.length < 3 ? 'thin' : 'available',
        material_count: hits.length,
        source_refs: hits.slice(0, 8).map(entry => entry.id),
        note: hits.length === 0 ? '知识库中没有找到该主题的材料：标记待补充，不声称已学习' : '',
      }
    }),
  }))
}

/** Candidate methods derived only from annotation mechanisms that actually occur. */
function annotationCandidates(annotations) {
  const mechanismToMethod = {
    metaphor: { name: '隐喻映射分析（来自库内语言学注释）', layer: 'deep', problem: '把有文本依据的隐喻映射操作化，避免把一切深层意义当隐喻' },
    metonymy: { name: '转喻分析（来自库内语言学注释）', layer: 'deep', problem: '识别以邻近关系替代的指称方式，并与隐喻区分' },
    irony: { name: '反讽分析（来自库内语言学注释）', layer: 'deep', problem: '识别字面与意图意义张力，避免把反讽读成字面陈述' },
    pragmatic_inference: { name: '语用推理分析（来自库内语言学注释）', layer: 'pragmatic', problem: '重建预设、含意与言语行为，区分文本支持与推测' },
    discourse_pattern: { name: '话语模式分析（来自库内语言学注释）', layer: 'pragmatic', problem: '识别话语组织方式及其理论功能' },
    frame: { name: '框架/图式分析（来自库内语言学注释）', layer: 'deep', problem: '识别概念框架与意象图式如何组织对象' },
    frame_element: { name: '框架要素分析（来自库内语言学注释）', layer: 'deep', problem: '拆解框架要素及其被投射/未被投射的部分' },
  }
  const counts = new Map()
  for (const unit of annotations) {
    const mechanism = String(unit.mechanism ?? unit.unit_type ?? '')
    if (mechanism === '' || mechanism === 'literal' || mechanism === 'undetermined') continue
    const key = mechanism
    const record = counts.get(key) ?? { count: 0, examples: [] }
    record.count += 1
    if (record.examples.length < 5) {
      record.examples.push({
        source: normalizeSource({
          book_id: unit.book_id,
          chapter_id: unit.chapter_id,
          card_id: unit.card_id,
          source_kind: 'annotation',
          title: String(unit.expression ?? ''),
          note: `mechanism=${mechanism}`,
        }),
        snippet: unit.anchor_snippet,
      })
    }
    counts.set(key, record)
  }
  const candidates = []
  for (const [mechanism, record] of counts) {
    if (record.count < 2) continue
    const seed = mechanismToMethod[mechanism]
    if (seed === undefined) continue
    const methodId = `m_annot_${mechanism}`
    const draft = normalizeMethod({
      method_id: methodId,
      name: seed.name,
      version: '0.1.0',
      layer: seed.layer,
      problem: seed.problem,
      steps: [
        '在章节原文中定位标注为该机制的表达，并保留逐字引文。',
        '按语言学注释字段记录语境、机制、替代解释与局限。',
        '回到章节整体，说明该机制如何参与论证或意义结构。',
      ],
      inputs: ['章节原文', '库内语言学注释'],
      outputs: ['机制分析记录', '证据片段', '替代解释与局限'],
      applicable_to: { disciplines: [], text_types: ['argumentative', 'literary', 'theoretical'] },
      not_applicable: ['没有该机制证据的文本'],
      limitations: ['由库内注释频次触发，尚未在固定测试集上验证', '注释本身来自既有分析，可能存在既有偏差'],
      theory_sources: record.examples.map(example => example.source),
      tests: { report_id: null, passed: 0, failed: 0, uncertain: 0 },
      notes: `由 Comprehensive 从 ${record.count} 条真实注释中提取`,
    })
    candidates.push({ method: draft, count: record.count, mechanism, evidence: record.examples.slice(0, 3) })
  }
  return candidates
}

/**
 * Optional model enrichment: one call per domain, strictly allowlisted sources.
 * Any method whose source_refs are not in the allowlist is discarded.
 */
async function modelCandidates(context, { domain, topics, sourceIds, chat, timeoutMs }) {
  if (typeof chat !== 'function') return { skipped: '没有可用模型' }
  const available = topics.filter(topic => topic.status !== 'source_missing').map(topic => `${topic.topic_id}（${topic.label}，材料数 ${topic.material_count}）`)
  const prompt = [
    '你在为 humanities-kb 的 MLF 方法库提取候选方法。只输出 JSON，不要解释。',
    `知识域：${domain.label}`,
    `库内可追溯来源 ID（只能引用这些 id，不得发明）：${sourceIds.slice(0, 60).join(', ')}`,
    `该域中确实有材料的主题：${available.join('；') || '（无）'}`,
    '要求：广度优先、深度按需。每个方法必须给出可执行步骤、输入、输出、适用文本类型、不适用条件、局限。',
    '输出：{"methods":[{"name":"…","layer":"surface|deep|pragmatic|cross_layer","problem":"…","steps":["…"],"inputs":["…"],"outputs":["…"],"text_types":["argumentative|literary|theoretical|empirical|exponential|all"],"not_applicable":["…"],"limitations":["…"],"source_refs":["只能填上面的来源 id"]}]}',
    '只输出 3–6 个方法；没有材料支持的主题不要编造方法。',
  ].join('\n')
  try {
    const reply = await context.chat(prompt, { timeoutMs, label: 'mlf-comprehensive' }, 2000)
    const raw = String(reply ?? '')
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return { skipped: '模型没有返回 JSON' }
    const parsed = JSON.parse(raw.slice(start, end + 1))
    const allow = new Set(sourceIds)
    const topicsById = new Map(topics.map(topic => [topic.topic_id, topic]))
    const accepted = []
    const rejected = []
    for (const candidate of Array.isArray(parsed.methods) ? parsed.methods.slice(0, 6) : []) {
      const refs = (Array.isArray(candidate?.source_refs) ? candidate.source_refs : []).filter(id => allow.has(String(id)))
      if (refs.length === 0) {
        rejected.push({ name: candidate?.name, reason: '来源 id 不在库内允许清单中，丢弃（不得虚构来源）' })
        continue
      }
      const matchedTopic = available.length === 0
        ? undefined
        : topics.find(topic => refs.includes(topic.source_refs?.[0]) || String(candidate?.name ?? '').includes(topic.label))
      const method = normalizeMethod({
        name: candidate.name,
        version: '0.1.0',
        layer: candidate.layer,
        problem: candidate.problem,
        steps: Array.isArray(candidate.steps) ? candidate.steps : [],
        inputs: Array.isArray(candidate.inputs) ? candidate.inputs : [],
        outputs: Array.isArray(candidate.outputs) ? candidate.outputs : [],
        applicable_to: { disciplines: [], text_types: Array.isArray(candidate.text_types) ? candidate.text_types : ['all'] },
        not_applicable: candidate.not_applicable,
        limitations: candidate.limitations,
        theory_sources: refs.map(id => normalizeSource({ card_id: id.startsWith('k_') ? id : null, book_id: id.startsWith('bk_') ? id : null, chapter_id: id.startsWith('bkc_') ? id : null, source_kind: 'card', title: id })),
        tests: { report_id: null, passed: 0, failed: 0, uncertain: 0 },
        notes: `由 Comprehensive 模型阶段提出（domain=${domain.id}${matchedTopic === undefined ? '' : `, topic=${matchedTopic.topic_id}`}）`,
      })
      const problems = validateMethod(method)
      if (problems.length > 0) rejected.push({ name: candidate.name, reason: problems.join('；') })
      else accepted.push({ method, evidence: [], count: 0, mechanism: 'model', topic: matchedTopic?.topic_id ?? null })
    }
    return { accepted, rejected }
  } catch (error) {
    return { skipped: `模型阶段失败：${String(error?.message ?? error).slice(0, 160)}` }
  }
}

/**
 * Run or resume the full synthesis.
 *
 * @param {object} context `{ root, index, config, chat }`.
 * @param {object} [options] `{ resume, useModel, timeoutMs, batchSize }`.
 * @returns {Promise<object>} report with per-phase results.
 */
export async function runComprehensive(context, options = {}) {
  const { root, index } = context
  await ensureMlf(root)
  const now = new Date().toISOString()
  const previous = await readState(root)
  const resume = options.resume !== false && previous !== undefined && previous?.status === 'running'
  const state = resume
    ? { ...previous, resumed_at: now }
    : {
      schema_version: COMPREHENSIVE_SCHEMA_VERSION,
      run_id: stableId('mlcr', [now]),
      mode: 'full',
      status: 'running',
      started_at: now,
      updated_at: now,
      phase: 'inventory',
      phases: {},
      progress: { books_done: 0, cards_done: 0 },
      result: {},
    }
  await writeState(root, state)
  const log = message => {
    state.updated_at = new Date().toISOString()
    state.progress.last_message = message
  }

  // ── phase 1: inventory ────────────────────────────────────────────────────────
  // The checkpoint stores the compact facts needed by later phases (annotations +
  // coverage), never the raw card bodies: a large library must not turn its state file
  // into a second copy of the knowledge base.
  let inventory
  if (state.phases.inventory?.done === true && resume) {
    inventory = state.phases.inventory.data
  } else {
    const built = await buildSources(context)
    // Write in batches so a huge library does not require one giant array in memory
    // and a crash still leaves the already-written rows readable.
    const sourcesFile = mlfLayout(root).sources
    const tmp = mlfPath(root, 'cognitive-knowledge', 'sources.jsonl.tmp')
    await ensureDir(path.dirname(tmp))
    const handle = await import('node:fs/promises')
    await handle.writeFile(tmp, '')
    for (let at = 0; at < built.sources.length; at += BATCH_SIZE) {
      for (const source of built.sources.slice(at, at + BATCH_SIZE)) await appendJsonl(tmp, source)
      state.progress.sources_done = Math.min(built.sources.length, at + BATCH_SIZE)
      await writeState(root, state)
    }
    // Windows rename over an existing file is not reliably atomic; remove the old copy
    // first (it is derived data that is about to be rewritten).
    await handle.rm(sourcesFile, { force: true }).catch(() => {})
    await handle.rename(tmp, sourcesFile)
    inventory = {
      annotations: built.annotations,
      counts: { books: built.books.length, cards: built.items.length, sources: built.sources.length },
      coverage_domains: scoreTopics(DOMAINS, built.corpus),
    }
    state.phases.inventory = { done: true, finished_at: new Date().toISOString(), data: inventory }
    log(`inventory: ${inventory.counts.books} 本书 / ${inventory.counts.cards} 张卡 / ${inventory.counts.sources} 条来源 / ${inventory.annotations.length} 条注释单元`)
    await writeState(root, state)
    await writeInventoryReport(root, inventory)
  }

  // ── phase 2: coverage ────────────────────────────────────────────────────────
  let coverage
  if (state.phases.coverage?.done === true && resume) {
    coverage = state.phases.coverage.data
  } else {
    state.phase = 'coverage'
    coverage = {
      schema_version: 'mlf-coverage/1.0',
      run_id: state.run_id,
      updated_at: new Date().toISOString(),
      domains: inventory.coverage_domains,
      library: inventory.counts,
    }
    await writeMlfJson(root, ['cognitive-knowledge', 'coverage.json'], coverage)
    for (const domain of coverage.domains) {
      const file = mlfPath(root, 'cognitive-knowledge', domain.domain_id, 'domains.jsonl')
      await ensureDir(path.dirname(file))
      const handle = await import('node:fs/promises')
      await handle.writeFile(file, '')
      for (const topic of domain.topics) await appendJsonl(file, { domain_id: domain.domain_id, ...topic })
    }
    state.phases.coverage = { done: true, finished_at: new Date().toISOString(), data: coverage }
    log(`coverage: ${coverage.domains.map(domain => `${domain.domain_id} 缺 ${domain.topics.filter(topic => topic.status === 'source_missing').length}`).join('；')}`)
    await writeState(root, state)
    await writeCoverageReport(root, coverage)
  }

  // ── phase 2b: real, batched semantic synthesis ─────────────────────────────
  // Invetory/coverage is not theoretical understanding. Only this phase reads the
  // actual material and produces traceable theory results; it is opt-in because it
  // calls a model, and when it is skipped the run says so instead of claiming it ran.
  let semantic = null
  const completion = { inventory_complete: true, semantic_synthesis_complete: false, mode: 'deterministic_only' }
  if (options.useModel === true && typeof context.chat === 'function') {
    state.phase = 'semantic'
    semantic = await runSemanticSynthesis(context, {
      resume: options.resume !== false,
      timeoutMs: options.timeoutMs,
      maxBatches: options.maxBatches,
      maxChars: options.maxBatchChars,
    })
    completion.mode = 'model_batches'
    completion.semantic_synthesis_complete = semantic.semantic_synthesis_complete === true
    completion.semantic = {
      run_id: semantic.run_id,
      planned_batches: semantic.batch_count,
      completed_batches: semantic.completion?.completed_batches ?? 0,
      failed_batches: semantic.completion?.failed_batches ?? 0,
      processed_sources: semantic.completion?.processed_sources ?? 0,
      source_total: semantic.completion?.source_total ?? 0,
      report_path: semantic.report_path,
    }
    state.phases.semantic = { done: semantic.semantic_synthesis_complete === true, finished_at: new Date().toISOString(), data: completion.semantic }
    log(`semantic: ${completion.semantic.completed_batches}/${completion.semantic.planned_batches} 批完成；语义综合完成=${completion.semantic_synthesis_complete}`)
    await writeState(root, state)
  } else {
    completion.semantic_skipped = '未启用模型阶段：只完成资产盘点与主题覆盖，不声称已完成语义综合'
  }

  // ── phase 3: candidate methods ───────────────────────────────────────────────
  if (state.phases.candidates?.done !== true || !resume) {
    state.phase = 'candidates'
    const deterministic = annotationCandidates(inventory.annotations)
    const proposals = []
    const candidates = []
    const discards = []
    const writeCandidate = async (entry, domainId) => {
      const problems = validateMethod(entry.method)
      if (problems.length > 0) {
        discards.push({ method_id: entry.method.method_id, problems })
        return
      }
      const proposal = normalizeProposal({
        kind: 'method',
        target_id: entry.method.method_id,
        to_version: entry.method.version,
        title: entry.method.name,
        status: 'needs_research',
        content: entry.method,
        content_hash: entry.method.content_hash,
        source_refs: entry.method.theory_sources ?? [],
        diff_summary: [
          `来源：${domainId}`,
          `证据条数：${entry.count ?? 0}（机制 ${entry.mechanism ?? 'n/a'}）`,
          ...(entry.evidence ?? []).slice(0, 3).map(item => item.snippet).filter(Boolean),
        ],
        risk: '候选方法尚未在固定测试集上验证；在完成测试前不得进入正式方法库',
        note: 'Comprehensive 初始全量综合产出',
      })
      // A re-run must not demote an already-approved proposal back to needs_research:
      // the approval record and Active pointer would disagree with the proposal status.
      // Check before writing the candidate too, or an approved method would reappear as
      // a fresh candidate in the panel counts.
      const { readProposal } = await import('./governance.js')
      const existing = await readProposal(root, proposal.proposal_id).catch(() => undefined)
      if (existing?.status === 'approved') {
        candidates.push({ method_id: entry.method.method_id, name: entry.method.name, proposal_id: proposal.proposal_id, domain: domainId, evidence_count: entry.count ?? 0, note: '已批准：保留提案状态，不重写' })
        proposals.push(proposal.proposal_id)
        return
      }
      await writeMlfJson(root, ['methods', 'candidates', `${entry.method.method_id}.json`], { ...entry.method, status: 'candidate', proposal_id: proposal.proposal_id })
      await writeMlfJson(root, ['proposals', `${proposal.proposal_id}.json`], proposal)
      candidates.push({ method_id: entry.method.method_id, name: entry.method.name, proposal_id: proposal.proposal_id, domain: domainId, evidence_count: entry.count ?? 0 })
      proposals.push(proposal.proposal_id)
    }
    for (const entry of deterministic) await writeCandidate(entry, 'meaning-generation')

    const modelResults = []
    if (options.useModel === true && typeof context.chat === 'function') {
      const allow = [...new Set([
        ...inventory.annotations.map(annotation => annotation.card_id),
        ...coverage.domains.flatMap(domain => domain.topics.flatMap(topic => topic.source_refs)),
      ])].filter(Boolean)
      for (const domain of coverage.domains) {
        const enriched = await modelCandidates(context, {
          domain,
          topics: domain.topics,
          sourceIds: allow,
          chat: context.chat,
          timeoutMs: Number.isSafeInteger(options.timeoutMs) ? options.timeoutMs : 180000,
        })
        modelResults.push({ domain: domain.id, ...enriched })
        for (const entry of enriched.accepted ?? []) await writeCandidate(entry, domain.id)
      }
    }
    state.phases.candidates = {
      done: true,
      finished_at: new Date().toISOString(),
      data: { candidates, proposals, discards, model: modelResults, deterministic_count: deterministic.length },
    }
    state.result.candidates = candidates.length
    log(`candidates: ${candidates.length} 个候选方法（${discards.length} 个因缺来源/校验失败被丢弃）`)
    await writeState(root, state)
  }

  // ── phase 4: report ──────────────────────────────────────────────────────────
  state.phase = 'report'
  // `completed` means the run finished, not that semantic synthesis happened. The
  // completion block is the honest answer to the latter; a partial semantic run is
  // reported as partial instead of being rounded up to complete.
  state.status = completion.semantic_synthesis_complete === true
    ? 'completed'
    : completion.mode === 'model_batches' ? 'partial' : 'completed'
  state.completion = completion
  state.finished_at = new Date().toISOString()
  const phaseCandidates = state.phases.candidates.data
  const report = buildReport({ state, coverage, candidates: phaseCandidates, completion, semantic })
  await ensureDir(path.dirname(mlfLayout(root).comprehensiveReport))
  await (await import('node:fs/promises')).writeFile(mlfLayout(root).comprehensiveReport, report)
  await writeMlfJson(root, ['comprehensive', 'result.json'], {
    schema_version: COMPREHENSIVE_SCHEMA_VERSION,
    run_id: state.run_id,
    finished_at: state.finished_at,
    status: state.status,
    completion,
    phases: Object.keys(state.phases),
    semantic: semantic === null ? null : {
      run_id: semantic.run_id,
      status: semantic.status,
      semantic_synthesis_complete: semantic.semantic_synthesis_complete,
      completion: semantic.completion,
      report_path: semantic.report_path,
    },
    coverage_summary: coverage.domains.map(domain => ({
      domain_id: domain.domain_id,
      available: domain.topics.filter(topic => topic.status === 'available').length,
      thin: domain.topics.filter(topic => topic.status === 'thin').length,
      source_missing: domain.topics.filter(topic => topic.status === 'source_missing').map(topic => topic.topic_id),
    })),
    candidates: phaseCandidates.candidates,
    discards: phaseCandidates.discards,
    model_phase: phaseCandidates.model ?? [],
    semantic_candidates: semantic?.candidates ?? [],
    auto_published: false,
  })
  state.phase = 'done'
  await writeState(root, state)
  await appendAudit(root, 'comprehensive_run', {
    run_id: state.run_id,
    mode: state.mode,
    candidates: phaseCandidates.candidates.length,
    source_missing: coverage.domains.flatMap(domain => domain.topics.filter(topic => topic.status === 'source_missing').map(topic => `${domain.domain_id}/${topic.topic_id}`)),
  })
  return {
    ok: true,
    run_id: state.run_id,
    status: state.status,
    resumed: resume,
    completion,
    semantic: semantic === null ? null : {
      run_id: semantic.run_id,
      status: semantic.status,
      semantic_synthesis_complete: semantic.semantic_synthesis_complete,
      called_batches: semantic.called_batches,
      completion: semantic.completion,
      report_path: semantic.report_path,
      candidate_count: (semantic.candidates ?? []).length,
    },
    coverage,
    candidates: phaseCandidates.candidates,
    discards: phaseCandidates.discards,
    report_path: mlfLayout(root).comprehensiveReport,
    auto_published: false,
  }
}

/** Write the deterministic inventory report (what actually exists in the library). */
async function writeInventoryReport(root, inventory) {
  const lines = [
    `# Comprehensive 资产盘点报告（${new Date().toISOString()}）`,
    '',
    `- 书籍：${inventory.counts.books}`,
    `- 知识卡：${inventory.counts.cards}`,
    `- 来源条目：${inventory.counts.sources}`,
    `- 语言学注释单元：${inventory.annotations.length}`,
    '',
    '> 本报告只盘点资产与来源索引，不构成理论理解或语义综合结论。',
    '',
  ]
  await ensureDir(path.dirname(semanticLayout(root).inventoryReport))
  await (await import('node:fs/promises')).writeFile(semanticLayout(root).inventoryReport, `${lines.join('\n')}\n`)
}

/** Write the domain/topic coverage report (keyword coverage is a conservative signal). */
async function writeCoverageReport(root, coverage) {
  const lines = [
    `# Comprehensive 覆盖报告（${coverage.run_id ?? ''}）`,
    '',
    `- 书籍：${coverage.library.books}；知识卡：${coverage.library.cards}；来源：${coverage.library.sources}`,
    '',
    '| 知识域 | 主题 | 状态 | 材料数 | 说明 |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const domain of coverage.domains) {
    for (const topic of domain.topics) lines.push(`| ${domain.label} | ${topic.label} | ${topic.status} | ${topic.material_count} | ${topic.note || ''} |`)
  }
  lines.push('')
  lines.push('> 覆盖状态来自关键词命中，是「有没有材料」的判断，不是理论理解质量评估。')
  lines.push('')
  await ensureDir(path.dirname(semanticLayout(root).coverageReport))
  await (await import('node:fs/promises')).writeFile(semanticLayout(root).coverageReport, `${lines.join('\n')}\n`)
}

/** Human-readable Comprehensive report. No claim that unread material was studied. */
function buildReport({ state, coverage, candidates, completion, semantic }) {
  const lines = []
  lines.push(`# Comprehensive 综合报告（${state.run_id}）`)
  lines.push('')
  lines.push(`- 生成时间：${new Date().toISOString()}`)
  lines.push(`- 状态：${state.status}；数据来源：本库已有书籍、章节、知识卡与语言学注释`)
  lines.push(`- inventory_complete：${completion.inventory_complete}`)
  lines.push(`- semantic_synthesis_complete：${completion.semantic_synthesis_complete}${completion.semantic_skipped === undefined ? '' : `（${completion.semantic_skipped}）`}`)
  if (semantic !== null && semantic !== undefined) {
    lines.push(`- 语义综合：${semantic.completion.completed_batches}/${semantic.batch_count} 批完成，失败 ${semantic.completion.failed_batches}；来源 ${semantic.completion.processed_sources}/${semantic.completion.source_total}；明细见 ${semantic.report_path}`)
  }
  lines.push(`- 说明：候选方法一律停在 needs_research，不自动发布；未找到材料的主题标记 source_missing，不声称已学习。`)
  lines.push('')
  lines.push('## 1. 库内材料')
  lines.push('')
  lines.push(`- 书籍：${coverage.library.books}`)
  lines.push(`- 知识卡：${coverage.library.cards}`)
  lines.push(`- 来源条目：${coverage.library.sources}`)
  lines.push('')
  for (const domain of coverage.domains) {
    lines.push(`## ${domain.label}`)
    lines.push('')
    lines.push('| 主题 | 状态 | 材料数 | 说明 |')
    lines.push('| --- | --- | --- | --- |')
    for (const topic of domain.topics) {
      lines.push(`| ${topic.label} | ${topic.status} | ${topic.material_count} | ${topic.note || ''} |`)
    }
    lines.push('')
  }
  lines.push('## 候选方法（未经审批，不得加载）')
  lines.push('')
  if (candidates.candidates.length === 0) lines.push('（本次没有从库内材料中提取到满足条件的候选方法）')
  for (const candidate of candidates.candidates) {
    lines.push(`- \`${candidate.method_id}\` ${candidate.name} — 领域 ${candidate.domain}，证据 ${candidate.evidence_count} 条，提案 ${candidate.proposal_id}`)
  }
  if ((candidates.discards ?? []).length > 0) {
    lines.push('')
    lines.push('## 被丢弃的候选（缺来源或校验失败）')
    lines.push('')
    for (const discard of candidates.discards) lines.push(`- \`${discard.method_id}\`：${discard.problems.join('；')}`)
  }
  if ((candidates.model ?? []).length > 0) {
    lines.push('')
    lines.push('## 模型阶段')
    lines.push('')
    for (const entry of candidates.model) lines.push(`- ${entry.domain}：接受 ${(entry.accepted ?? []).length}，丢弃 ${(entry.rejected ?? []).length}${entry.skipped === undefined ? '' : `，跳过：${entry.skipped}`}`)
  }
  lines.push('')
  if (semantic !== null && semantic !== undefined) {
    lines.push('## 语义综合（真实材料分批）')
    lines.push('')
    lines.push(`- semantic_synthesis_complete：${semantic.semantic_synthesis_complete}`)
    lines.push(`- 批次：${semantic.completion.completed_batches}/${semantic.batch_count} 完成，${semantic.completion.failed_batches} 失败`)
    lines.push(`- 明细报告：${semantic.report_path}`)
    lines.push(`- 候选方法：${(semantic.candidates ?? []).length} 个（needs_research，未经审批不得加载）`)
    lines.push('')
  }
  lines.push('## 已知限制')
  lines.push('')
  lines.push('- 主题覆盖按关键词命中统计，可能漏掉改写过的论述；这是保守的「有没有材料」判断，不是理论理解判断。')
  lines.push('- 候选方法必须经过固定测试集与人类审批才可进入正式方法库。')
  lines.push('- 本次不建立跨卡关系图，也不改写任何既有知识卡。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/** Read the current comprehensive state for the panel/tool. */
export async function comprehensiveStatus(root) {
  const state = await readState(root)
  const result = await readJson(mlfPath(root, 'comprehensive', 'result.json')).catch(() => undefined)
  return { ok: true, state: state ?? null, result: result ?? null }
}

/**
 * Incremental synthesis: analyse only what changed since the last completed run, and
 * report which existing methods the change may affect.
 *
 * It never re-reads the whole library (§18.3) and never edits a formal method: a change
 * that touches an Active method's source becomes a re-test item for a human decision.
 *
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ since }` — defaults to the last complete run's finish time.
 */
export async function runIncrementalComprehensive(context, options = {}) {
  const { root, index } = context
  const last = await readJson(mlfPath(root, 'comprehensive', 'result.json')).catch(() => undefined)
  const since = options.since ?? last?.finished_at ?? null
  if (typeof since !== 'string' || since === '') {
    return { ok: false, error: '还没有完成过一次全量综合：先运行 comprehensive_start，再谈增量' }
  }
  const items = index.listItems({})
  const changedCards = items.filter(item => String(item.updated_at ?? '') > since)
  const books = index.listBooks()
  const changedBooks = books.filter(book => String(book.updated_at ?? book.imported_at ?? '') > since)
  if (changedCards.length === 0 && changedBooks.length === 0) {
    return { ok: true, changed_cards: 0, changed_books: 0, since, note: '自上次综合后没有新材料：增量综合为空，不做任何写入（不重复全量读取）' }
  }
  // Only cards that actually carry structured linguistic work can produce new method
  // candidates; other card edits are reported but do not invent methods.
  const annotations = []
  for (const item of changedCards) {
    const body = await readTextSafe(root, item)
    if (!body.includes('hkb-linguistics:begin')) continue
    for (const unit of parseLinguisticAnnotations(body)?.units ?? []) {
      annotations.push({
        card_id: item.id,
        book_id: (item.book_ids ?? [])[0] ?? null,
        chapter_id: (item.chapter_ids ?? [])[0] ?? null,
        unit_type: String(unit.unit_type ?? ''),
        mechanism: String(unit.mechanism ?? ''),
        expression: String(unit.expression ?? ''),
        anchor_snippet: String(unit.evidence_refs?.[0]?.anchor_snippet ?? '').slice(0, 120),
      })
    }
  }
  const candidates = annotationCandidates(annotations)
  const written = []
  for (const entry of candidates) {
    const problems = validateMethod(entry.method)
    if (problems.length > 0) continue
    const proposal = normalizeProposal({
      kind: 'method',
      target_id: entry.method.method_id,
      to_version: entry.method.version,
      title: entry.method.name,
      status: 'needs_research',
      content: entry.method,
      content_hash: entry.method.content_hash,
      source_refs: entry.method.theory_sources ?? [],
      diff_summary: [`增量综合新增证据 ${entry.count} 条（机制 ${entry.mechanism}）`, `自 ${since} 起`],
      risk: '增量证据尚未在固定测试集上验证',
      note: 'Comprehensive 增量综合产出',
    })
    const existing = await readMlfJson(root, 'proposals', `${proposal.proposal_id}.json`).catch(() => undefined)
    if (existing?.status === 'approved') continue
    await writeMlfJson(root, ['methods', 'candidates', `${entry.method.method_id}.json`], { ...entry.method, status: 'candidate', proposal_id: proposal.proposal_id })
    await writeMlfJson(root, ['proposals', `${proposal.proposal_id}.json`], proposal)
    written.push({ method_id: entry.method.method_id, proposal_id: proposal.proposal_id })
  }

  // Which formal methods cite the changed material? Those need a re-test, not a silent
  // rule change.
  const changedIds = new Set([...changedCards.map(item => item.id), ...changedBooks.map(book => book.book_id)])
  const loaded = await loadActiveMlf(root)
  const affected = loaded.methods
    .filter(method => (method.theory_sources ?? []).some(source => changedIds.has(source.card_id) || changedIds.has(source.book_id) || changedIds.has(source.chapter_id)))
    .map(method => ({ method_id: method.method_id, version: method.version, needs_retest: true }))
  const runId = stableId('mlci', [since, String(changedCards.length), String(changedBooks.length)])
  const report = {
    schema_version: COMPREHENSIVE_SCHEMA_VERSION,
    mode: 'incremental',
    run_id: runId,
    since,
    finished_at: new Date().toISOString(),
    changed_cards: changedCards.length,
    changed_books: changedBooks.length,
    new_annotation_units: annotations.length,
    candidates: written,
    affected_active_methods: affected,
    auto_published: false,
    note: '增量综合只分析变化部分；受影响的方法需要重新测试并由人类决定是否更新，不自动改写。',
  }
  await writeMlfJson(root, ['comprehensive', 'incremental', `${runId}.json`], report)
  await appendAudit(root, 'comprehensive_incremental', {
    run_id: runId,
    since,
    changed_cards: changedCards.length,
    candidates: written.length,
    affected_methods: affected.map(method => method.method_id),
  })
  return { ok: true, ...report }
}

/** Read a card body from the index payload or its file. */
async function readTextSafe(root, item) {
  if (typeof item.body === 'string' && item.body !== '') return item.body
  const { readText } = await import('../core/fsx.js')
  return (await readText(layout(root).item(item.type, item.id))) ?? ''
}
