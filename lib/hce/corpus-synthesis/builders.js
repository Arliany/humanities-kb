/**
 * Stage builders: one structured model call per pipeline layer.
 *
 * Every builder does three things in the same order:
 *   1. render a prompt whose only inputs are the materials this stage was given;
 *   2. call the model for a JSON object, with bounded retries;
 *   3. normalize the reply locally — unknown card/book/discipline references are
 *      dropped with a warning, missing fields become empty values, and nothing the
 *      model invents can enter the workspace unvalidated.
 *
 * Models are allowed to be exploratory (`working_hypothesis`), but the output is
 * always labelled as AI 综合, never as an author statement or a formal HCE object.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/builders
 */

import { ACE_CONCEPTION_CATEGORIES, ACE_PROMPTS, ACE_RELATION_TYPES, ACE_UNKNOWN_DISCIPLINE } from './constants.js'
import { callJson, renderPrompt } from './model.js'
import { conceptionId } from './ids.js'

/** Trim a value to a string with a hard length cap. */
function text(value, max = 2000) {
  if (value === undefined || value === null) return ''
  return String(value).trim().slice(0, max)
}

/** Normalize a string array, dropping blanks and duplicates. */
function stringArray(value, maxItems = 40, maxLen = 400) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const item = text(entry, maxLen)
    if (item === '') continue
    if (!out.includes(item)) out.push(item)
    if (out.length >= maxItems) break
  }
  return out
}

/** Keep only references present in the allowed set. */
function refs(value, allowed) {
  const kept = []
  const dropped = []
  for (const entry of Array.isArray(value) ? value : []) {
    const id = text(entry, 120)
    if (id === '') continue
    if (allowed !== null && !allowed.has(id)) {
      if (!dropped.includes(id)) dropped.push(id)
      continue
    }
    if (!kept.includes(id)) kept.push(id)
  }
  return { refs: kept, dropped }
}

/** Normalize one loosely-typed model item into `{term, explanation, refs}`. */
function conceptItem(entry, allowedCards) {
  const term = text(entry?.term ?? entry?.concept ?? entry?.name, 200)
  if (term === '') return null
  const source = refs(entry?.source_card_refs ?? entry?.card_ids, allowedCards)
  return { term, explanation: text(entry?.explanation ?? entry?.definition, 1200), source_card_refs: source.refs, dropped_refs: source.dropped }
}

function propositionItem(entry, allowedCards) {
  const statement = text(entry?.statement ?? entry?.claim ?? entry?.proposition, 1500)
  if (statement === '') return null
  const source = refs(entry?.source_card_refs ?? entry?.card_ids, allowedCards)
  return { statement, source_card_refs: source.refs, dropped_refs: source.dropped }
}

/** Merge dropped-reference warnings without repeating the same id. */
function pushDropped(warnings, context, dropped) {
  if (dropped.length === 0) return
  warnings.push(`${context} 丢弃了不存在的引用：${dropped.slice(0, 8).join(', ')}${dropped.length > 8 ? ' …' : ''}`)
}

/**
 * Card-batch analysis.
 * @returns {Promise<{ok:boolean, result?:object, error?:object}>}
 */
export async function analyzeCardBatch(chat, payload, options = {}) {
  const allowedCards = new Set(payload.allowed_cards ?? [])
  const prompt = await renderPrompt('batch', ACE_PROMPTS.batch, {
    input: {
      book: { book_id: payload.batch.book_id, title: payload.batch.book_title, discipline: payload.batch.discipline },
      chapter: { chapter_id: payload.batch.chapter_id, title: payload.batch.chapter_title },
      cards: payload.batch.cards,
      card_text: payload.batch.prompt_text,
    },
    allowed: { source_card_refs: [...allowedCards] },
  })
  const called = await callJson(chat, prompt, options)
  if (!called.ok) return { ok: false, error: called.error }
  const value = called.value
  const warnings = []
  const source = refs(value.source_card_refs ?? value.card_ids, allowedCards)
  pushDropped(warnings, '批次分析', source.dropped)

  const coreConcepts = []
  for (const entry of Array.isArray(value.core_concepts) ? value.core_concepts : []) {
    const normalized = conceptItem(entry, allowedCards)
    if (normalized === null) continue
    pushDropped(warnings, `批次分析-概念 ${normalized.term}`, normalized.dropped_refs)
    coreConcepts.push({ term: normalized.term, explanation: normalized.explanation, source_card_refs: normalized.source_card_refs })
  }
  const propositions = []
  for (const entry of Array.isArray(value.propositions) ? value.propositions : []) {
    const normalized = propositionItem(entry, allowedCards)
    if (normalized === null) continue
    pushDropped(warnings, '批次分析-命题', normalized.dropped_refs)
    propositions.push({ statement: normalized.statement, source_card_refs: normalized.source_card_refs })
  }
  const explanatoryRelations = []
  for (const entry of Array.isArray(value.explanatory_relations) ? value.explanatory_relations : []) {
    const from = text(entry?.from ?? entry?.cause, 200)
    const to = text(entry?.to ?? entry?.effect, 200)
    if (from === '' || to === '') continue
    const relationRefs = refs(entry?.source_card_refs, allowedCards)
    pushDropped(warnings, '批次分析-解释关系', relationRefs.dropped)
    explanatoryRelations.push({ from, to, note: text(entry?.note ?? entry?.mechanism, 800), source_card_refs: relationRefs.refs })
  }

  const result = {
    stage: 'batch',
    batch_key: payload.batch.batch_key,
    book_id: payload.batch.book_id,
    book_title: payload.batch.book_title,
    chapter_id: payload.batch.chapter_id,
    chapter_title: payload.batch.chapter_title,
    discipline: payload.batch.discipline,
    cards: payload.batch.cards,
    main_topics: stringArray(value.main_topics ?? value.topics),
    core_concepts: coreConcepts,
    propositions,
    explanatory_relations: explanatoryRelations,
    connectable_topics: stringArray(value.connectable_topics),
    unresolved: stringArray(value.unresolved ?? value.unknown),
    source_card_refs: source.refs.length > 0 ? source.refs : [...new Set(payload.batch.cards.map(card => card.card_id))],
    warnings,
    model_attempts: called.attempts,
    model_ms: called.elapsed_ms,
  }
  return { ok: true, result }
}

/** Normalize one conception returned by a stage. */
function conceptionEntry(entry, allowed) {
  const title = text(entry?.title, 200)
  const statement = text(entry?.statement ?? entry?.content, 2000)
  if (title === '' || statement === '') return null
  const warnings = []
  const cardRefs = refs(entry?.source_card_refs ?? entry?.card_ids, allowed.cards)
  pushDropped(warnings, `观念「${title}」`, cardRefs.dropped)
  const bookRefs = refs(entry?.book_refs, allowed.books)
  const disciplineRefs = refs(entry?.discipline_refs, allowed.disciplines)
  const keywords = stringArray(entry?.keywords, 20, 80)
  const category = ACE_CONCEPTION_CATEGORIES.includes(entry?.category) ? entry.category : 'working_hypothesis'
  return {
    key: text(entry?.key ?? entry?.id, 80) || `k${Math.random().toString(36).slice(2, 10)}`,
    conception_id: conceptionId(title, statement),
    title,
    statement,
    explanation: text(entry?.explanation, 2000),
    category,
    keywords,
    discipline_refs: disciplineRefs.refs,
    book_refs: bookRefs.refs,
    source_card_refs: cardRefs.refs,
    warnings,
  }
}

/** Allowed-reference sets used by the upper stages. */
function allowedSet(payload, key) {
  const value = payload[key]
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value)
  return null
}

/** Single-book dossier. */
export async function buildBookDossier(chat, payload, options = {}) {
  const allowedCards = allowedSet(payload, 'allowed_cards')
  const allowedBooks = new Set([payload.book.book_id])
  const prompt = await renderPrompt('dossier', ACE_PROMPTS.dossier, {
    input: {
      book: payload.book,
      coverage: payload.coverage,
      batch_results: payload.batch_results,
      previous_dossier: payload.previous_dossier ?? null,
    },
    allowed: { source_card_refs: [...(allowedCards ?? [])], book_refs: [payload.book.book_id] },
  })
  const called = await callJson(chat, prompt, options)
  if (!called.ok) return { ok: false, error: called.error }
  const value = called.value
  const warnings = []

  const collectConcepts = key => {
    const out = []
    for (const entry of Array.isArray(value[key]) ? value[key] : []) {
      const normalized = conceptItem(entry, allowedCards)
      if (normalized === null) continue
      pushDropped(warnings, `书籍档案-${key}`, normalized.dropped_refs)
      out.push({ term: normalized.term, explanation: normalized.explanation, source_card_refs: normalized.source_card_refs })
    }
    return out
  }
  const collectPropositions = key => {
    const out = []
    for (const entry of Array.isArray(value[key]) ? value[key] : []) {
      const normalized = propositionItem(entry, allowedCards)
      if (normalized === null) continue
      pushDropped(warnings, `书籍档案-${key}`, normalized.dropped_refs)
      out.push({ statement: normalized.statement, source_card_refs: normalized.source_card_refs })
    }
    return out
  }

  const dossier = {
    stage: 'dossier',
    book_id: payload.book.book_id,
    title: payload.book.title,
    discipline: payload.book.discipline,
    source_card_count: payload.coverage.source_card_count,
    processed_card_count: payload.coverage.processed_card_count,
    failed_card_count: payload.coverage.failed_card_count,
    coverage_ratio: payload.coverage.coverage_ratio,
    central_question: text(value.central_question, 1200),
    main_topics: stringArray(value.main_topics),
    core_conceptions: collectConcepts('core_conceptions'),
    key_concepts: collectConcepts('key_concepts'),
    arguments: collectPropositions('arguments'),
    explanatory_patterns: stringArray(value.explanatory_patterns, 20, 800),
    relations_to_other_topics: stringArray(value.relations_to_other_topics, 20, 800),
    open_questions: stringArray(value.open_questions),
    source_card_refs: refs(value.source_card_refs, allowedCards).refs,
    warnings,
    generation_status: 'completed',
    updated_at: new Date().toISOString(),
  }
  if (dossier.source_card_refs.length === 0) {
    dossier.source_card_refs = [...new Set(payload.batch_results.flatMap(batch => [
      ...(Array.isArray(batch.cards) ? batch.cards.map(card => card.card_id) : []),
      ...(Array.isArray(batch.source_card_refs) ? batch.source_card_refs : []),
    ]))]
  }
  if (dossier.core_conceptions.length === 0 && dossier.main_topics.length === 0) {
    dossier.generation_status = 'degraded'
    warnings.push('模型没有产出可用的核心观念或主题：保留档案但标记为 degraded')
  }
  return { ok: true, result: dossier }
}

/** Discipline map from the dossiers that share a discipline. */
export async function buildDisciplineMap(chat, payload, options = {}) {
  const allowedBooks = allowedSet(payload, 'allowed_books')
  const allowedCards = allowedSet(payload, 'allowed_cards')
  const prompt = await renderPrompt('discipline', ACE_PROMPTS.discipline, {
    input: {
      discipline_id: payload.discipline_id,
      books: payload.books,
      dossiers: payload.dossiers,
    },
    allowed: { book_refs: [...(allowedBooks ?? [])], source_card_refs: [...(allowedCards ?? [])] },
  })
  const called = await callJson(chat, prompt, options)
  if (!called.ok) return { ok: false, error: called.error }
  const value = called.value
  const warnings = []
  const bookRefs = refs(value.book_refs, allowedBooks)
  pushDropped(warnings, '学科地图-书', bookRefs.dropped)
  const repeated = []
  for (const entry of Array.isArray(value.recurring_conceptions) ? value.recurring_conceptions : []) {
    const normalized = conceptItem(entry, allowedCards)
    if (normalized === null) continue
    pushDropped(warnings, '学科地图-重复观念', normalized.dropped_refs)
    repeated.push({ term: normalized.term, explanation: normalized.explanation, source_card_refs: normalized.source_card_refs })
  }
  const map = {
    stage: 'discipline',
    discipline_id: payload.discipline_id,
    discipline_label: text(value.discipline_label, 120) || payload.discipline_id,
    book_refs: bookRefs.refs.length > 0 ? bookRefs.refs : (payload.books ?? []).map(book => book.book_id),
    recurring_topics: stringArray(value.recurring_topics, 30, 400),
    recurring_conceptions: repeated,
    core_questions: stringArray(value.core_questions, 20, 600),
    explanatory_patterns: stringArray(value.explanatory_patterns, 20, 800),
    differences_and_tensions: stringArray(value.differences_and_tensions, 20, 800),
    open_questions: stringArray(value.open_questions, 20, 600),
    warnings,
    generation_status: 'completed',
    updated_at: new Date().toISOString(),
  }
  if (map.recurring_topics.length === 0 && map.recurring_conceptions.length === 0) {
    map.generation_status = 'degraded'
    warnings.push('学科地图没有产出可用主题或观念：保留但标记 degraded')
  }
  return { ok: true, result: map }
}

/** Cross-disciplinary connections. */
export async function buildCrossDisciplinary(chat, payload, options = {}) {
  const allowedDisciplines = allowedSet(payload, 'allowed_disciplines')
  const allowedCards = allowedSet(payload, 'allowed_cards')
  const prompt = await renderPrompt('cross', ACE_PROMPTS.cross, {
    input: { discipline_maps: payload.discipline_maps },
    allowed: { discipline_refs: [...(allowedDisciplines ?? [])], source_card_refs: [...(allowedCards ?? [])] },
  })
  const called = await callJson(chat, prompt, options)
  if (!called.ok) return { ok: false, error: called.error }
  const value = called.value
  const warnings = []
  const candidates = []
  for (const entry of Array.isArray(value.candidate_conceptions) ? value.candidate_conceptions : []) {
    const normalized = conceptionEntry(entry, { cards: allowedCards, books: null, disciplines: allowedDisciplines })
    if (normalized === null) continue
    for (const warning of normalized.warnings) warnings.push(warning)
    candidates.push(normalized)
  }
  const result = {
    stage: 'cross',
    shared_questions: stringArray(value.shared_questions, 20, 600),
    complementary_conceptions: stringArray(value.complementary_conceptions, 20, 800),
    competing_explanations: stringArray(value.competing_explanations, 20, 800),
    connective_concepts: stringArray(value.connective_concepts, 30, 400),
    candidate_conceptions: candidates,
    needs_verification: stringArray(value.needs_verification, 20, 600),
    warnings,
    updated_at: new Date().toISOString(),
  }
  return { ok: true, result }
}

/** Final overall conceptions, relations and framework. */
export async function buildOverallConceptions(chat, payload, options = {}) {
  const allowedCards = allowedSet(payload, 'allowed_cards')
  const allowedBooks = allowedSet(payload, 'allowed_books')
  const allowedDisciplines = allowedSet(payload, 'allowed_disciplines')
  const prompt = await renderPrompt('overall', ACE_PROMPTS.overall, {
    input: {
      discipline_maps: payload.discipline_maps,
      cross_disciplinary: payload.cross_disciplinary,
      book_dossiers: payload.book_dossiers,
      previous_conceptions: payload.previous_conceptions ?? [],
    },
    allowed: {
      source_card_refs: [...(allowedCards ?? [])],
      book_refs: [...(allowedBooks ?? [])],
      discipline_refs: [...(allowedDisciplines ?? [])],
    },
  })
  const called = await callJson(chat, prompt, options)
  if (!called.ok) return { ok: false, error: called.error }
  const value = called.value
  const warnings = []
  const allowed = { cards: allowedCards, books: allowedBooks, disciplines: allowedDisciplines }

  const conceptions = []
  const keyToId = new Map()
  for (const entry of Array.isArray(value.conceptions) ? value.conceptions : []) {
    const normalized = conceptionEntry(entry, allowed)
    if (normalized === null) continue
    for (const warning of normalized.warnings) warnings.push(warning)
    if (conceptions.some(conception => conception.conception_id === normalized.conception_id)) continue
    if (keyToId.has(normalized.key)) {
      warnings.push(`整体观念输出重复的 key：${normalized.key}（后一个被忽略）`)
      continue
    }
    keyToId.set(normalized.key, normalized.conception_id)
    conceptions.push(normalized)
  }
  const idByKey = id => keyToId.get(String(id ?? '')) ?? (conceptions.some(conception => conception.conception_id === id) ? id : null)

  const relations = []
  for (const entry of Array.isArray(value.relations) ? value.relations : []) {
    const from = idByKey(entry?.from_key ?? entry?.from ?? entry?.from_id)
    const to = idByKey(entry?.to_key ?? entry?.to ?? entry?.to_id)
    if (from === null || to === null || from === to) continue
    const type = ACE_RELATION_TYPES.includes(entry?.type) ? entry.type : 'relates_to'
    relations.push({ from, to, type, note: text(entry?.note, 800) })
  }

  const frameworkValue = value.overall_framework ?? value.framework ?? {}
  const walkTree = (entries, depth) => {
    if (depth > 4 || !Array.isArray(entries)) return []
    const out = []
    for (const node of entries) {
      if (node === null || typeof node !== 'object') continue
      const title = text(node.title ?? node.label, 200)
      if (title === '') continue
      const keys = Array.isArray(node.conception_keys) ? node.conception_keys : Array.isArray(node.conception_ids) ? node.conception_ids : []
      const ids = keys.map(key => idByKey(key)).filter(Boolean)
      out.push({ title, level: Number.isSafeInteger(node.level) ? node.level : depth, conception_ids: ids, children: walkTree(node.children, depth + 1) })
    }
    return out
  }
  const tree = walkTree(frameworkValue.tree ?? [], 0)
  const framework = {
    title: text(frameworkValue.title, 200) || '整体观念框架',
    overview: text(frameworkValue.overview ?? frameworkValue.summary, 3000),
    narrative: text(frameworkValue.narrative, 4000),
    tree,
    stale: false,
    needs_refresh: false,
  }

  const result = {
    stage: 'overall',
    conceptions: conceptions.map(conception => {
      const { key, warnings: itemWarnings, ...rest } = conception
      return { ...rest, status: 'working', version: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), warnings: itemWarnings }
    }),
    conception_relations: relations,
    overall_framework: framework,
    open_questions: stringArray(value.open_questions, 30, 800),
    coverage_notes: stringArray(value.coverage_notes, 20, 600),
    warnings,
    updated_at: new Date().toISOString(),
  }
  if (result.conceptions.length === 0) {
    return { ok: false, error: { code: 'MODEL_INVALID_JSON', message: '整体观念阶段没有产出可用观念（模型返回为空）' } }
  }
  return { ok: true, result }
}

/** Feedback patch / merge content. */
export async function buildFeedbackPatch(chat, payload, options = {}) {
  const allowedCards = new Set(payload.allowed_cards ?? [])
  const prompt = await renderPrompt('feedback', ACE_PROMPTS.feedback, {
    input: {
      operation: payload.operation,
      feedback: payload.feedback,
      target: payload.target,
      merge_targets: payload.merge_targets ?? null,
    },
    allowed: { source_card_refs: [...allowedCards] },
  })
  const called = await callJson(chat, prompt, options)
  if (!called.ok) return { ok: false, error: called.error }
  const value = called.value
  const warnings = []
  const source = refs(value.source_card_refs, allowedCards.size === 0 ? null : allowedCards)
  pushDropped(warnings, '反馈修订', source.dropped)
  const patch = value.patch !== null && typeof value.patch === 'object' && !Array.isArray(value.patch) ? value.patch : {}
  const merged = value.merged !== null && typeof value.merged === 'object' && !Array.isArray(value.merged) ? value.merged : null
  return {
    ok: true,
    result: {
      patch: {
        title: patch.title === undefined ? undefined : text(patch.title, 200),
        statement: patch.statement === undefined ? undefined : text(patch.statement, 2000),
        explanation: patch.explanation === undefined ? undefined : text(patch.explanation, 2000),
        category: patch.category === undefined ? undefined : (ACE_CONCEPTION_CATEGORIES.includes(patch.category) ? patch.category : undefined),
        keywords: patch.keywords === undefined ? undefined : stringArray(patch.keywords, 20, 80),
        discipline_refs: patch.discipline_refs === undefined ? undefined : stringArray(patch.discipline_refs, 20, 120),
        book_refs: patch.book_refs === undefined ? undefined : stringArray(patch.book_refs, 20, 120),
      },
      merged: merged === null ? null : {
        title: text(merged.title, 200),
        statement: text(merged.statement, 2000),
        explanation: text(merged.explanation, 2000),
        category: ACE_CONCEPTION_CATEGORIES.includes(merged.category) ? merged.category : 'cross_disciplinary',
        keywords: stringArray(merged.keywords, 20, 80),
        discipline_refs: stringArray(merged.discipline_refs, 20, 120),
        book_refs: stringArray(merged.book_refs, 20, 120),
      },
      source_card_refs: source.refs,
      rationale: text(value.rationale, 2000),
      warnings,
    },
  }
}

/** Unknown discipline helper re-exported so callers do not import constants twice. */
export { ACE_UNKNOWN_DISCIPLINE }
