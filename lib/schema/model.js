/**
 * Integrated ideational schema: structure, statuses, and the quality checks the
 * specification demands.
 *
 * A schema is not a graph. It is a layered, readable argument about how a body of
 * thought hangs together: what problem it answers, on what assumptions, through
 * which concepts and mechanisms, where it stops being valid, and what is still
 * contested. The validator below refuses to let a pile of edges masquerade as one.
 *
 * Ten layers follow the specification but are not all mandatory — a topic decides
 * which ones carry content. What *is* mandatory is enforced in {@link validateSchema}.
 *
 * @module humanities-kb/lib/schema/model
 */

/** The ten layers a schema may fill. `requires` marks layers every schema must carry. */
export const SCHEMA_LAYERS = Object.freeze([
  { id: 'problematic', label: '问题/现象层', question: '这组思想围绕什么问题、什么现象形成？', requires: true },
  { id: 'context', label: '历史与社会语境层', question: '在什么历史、制度、语言与论争环境里出现？' },
  { id: 'meta_theory', label: '元理论假设层', question: '本体论、认识论、价值论、人性观等前提是什么？' },
  { id: 'traditions', label: '思想传统/范式层', question: '属于哪些学派、传统或研究纲领？边界是否有争议？' },
  { id: 'theories', label: '理论/模型层', question: '有哪些理论，各自解释什么，彼此竞争还是互补？' },
  { id: 'concepts', label: '概念簇与命题层', question: '核心概念如何定义、如何组成命题、承担什么功能？', requires: true },
  { id: 'mechanisms', label: '机制与过程层', question: '理论提出的生成、行动或制度机制是什么？' },
  { id: 'methods_evidence', label: '方法与证据层', question: '用什么方法、什么证据，能支持何种结论？' },
  { id: 'application_boundary', label: '应用与边界层', question: '适用于哪些情境，在哪里失效或需修正？', requires: true },
  { id: 'debates', label: '争论与开放问题层', question: '哪些判断互相冲突，哪些问题尚未解决？' },
])

export const SCHEMA_STATUSES = Object.freeze([
  'draft',
  'under_review',
  'validated_for_scope',
  'contested',
  'superseded',
])

/**
 * Relation types allowed between nodes inside a schema.
 *
 * Genealogical claims are deliberately absent: they belong to the genealogy layer,
 * where every edge must carry an evidence grade E1–E5.
 */
export const SCHEMA_RELATION_TYPES = Object.freeze([
  'defines',
  'component_of',
  'entails',
  'presupposes',
  'contrasts_with',
  'complementary_to',
  'explains',
  'conditions',
  'mechanism_of',
  'feedback_with',
  'comparable_with',
])

/** How settled a relation is, independent of how confident the author is. */
export const RELATION_STATUSES = Object.freeze(['supported', 'contested', 'hypothesized', 'undetermined'])

/** Layer ids that must carry content in every schema. */
const REQUIRED_LAYERS = SCHEMA_LAYERS.filter(layer => layer.requires === true).map(layer => layer.id)

/** Minimum characters for a `why` explanation, judged by the validator. */
const MIN_WHY_CHARS = 20

/** Build the empty skeleton for a new schema. */
export function emptySchema(input = {}) {
  const layerMap = {}
  for (const layer of SCHEMA_LAYERS) layerMap[layer.id] = []
  return {
    schema_id: input.schema_id ?? null,
    title: input.title ?? null,
    version: input.version ?? null,
    status: input.status ?? 'draft',
    scope: {
      question: input.scope?.question ?? null,
      disciplines: Array.isArray(input.scope?.disciplines) ? input.scope.disciplines : [],
      time_range: input.scope?.time_range ?? null,
      geography: input.scope?.geography ?? null,
      materials: Array.isArray(input.scope?.materials) ? input.scope.materials : [],
      coverage_note: input.scope?.coverage_note ?? null,
      agreement_note: input.scope?.agreement_note ?? null,
    },
    retrieval_keywords: Array.isArray(input.retrieval_keywords) ? input.retrieval_keywords : [],
    layers: { ...layerMap, ...(input.layers ?? {}) },
    key_relations: Array.isArray(input.key_relations) ? input.key_relations : [],
    genealogy_paths: Array.isArray(input.genealogy_paths) ? input.genealogy_paths : [],
    competing_views: Array.isArray(input.competing_views) ? input.competing_views : [],
    counterexamples: Array.isArray(input.counterexamples) ? input.counterexamples : [],
    open_questions: Array.isArray(input.open_questions) ? input.open_questions : [],
    provenance: input.provenance ?? { revisions: [] },
  }
}

/** Coerce one layer entry into a readable record. */
function normalizeEntry(entry, layerId) {
  if (typeof entry === 'string') return { text: entry.trim(), item_ids: [], claim_ids: [], evidence: [] }
  const record = entry !== null && typeof entry === 'object' ? entry : {}
  return {
    text: typeof record.text === 'string' ? record.text.trim() : '',
    title: typeof record.title === 'string' ? record.title.trim() : null,
    item_ids: Array.isArray(record.item_ids) ? record.item_ids.map(String) : [],
    // §20.11: a node's proposition must trace to a claim and its epistemic status.
    claim_ids: Array.isArray(record.claim_ids) ? record.claim_ids.map(String) : [],
    evidence: Array.isArray(record.evidence) ? record.evidence : [],
    ...(layerId === 'concepts' ? { role: typeof record.role === 'string' ? record.role : null } : {}),
    ...(record.note === undefined ? {} : { note: String(record.note) }),
  }
}

/** Normalize a submitted schema payload. */
export function normalizeSchema(input) {
  const base = emptySchema(input)
  const layers = {}
  for (const layer of SCHEMA_LAYERS) {
    const raw = input.layers?.[layer.id]
    layers[layer.id] = Array.isArray(raw) ? raw.map(entry => normalizeEntry(entry, layer.id)).filter(entry => entry.text !== '') : []
  }
  return {
    ...base,
    layers,
    key_relations: base.key_relations.map(relation => ({
      from: String(relation?.from ?? ''),
      to: String(relation?.to ?? ''),
      type: String(relation?.type ?? ''),
      why: typeof relation?.why === 'string' ? relation.why.trim() : '',
      status: RELATION_STATUSES.includes(relation?.status) ? relation.status : 'undetermined',
      evidence: Array.isArray(relation?.evidence) ? relation.evidence : [],
      boundary: typeof relation?.boundary === 'string' ? relation.boundary.trim() : null,
    })),
    competing_views: base.competing_views.map(view => ({
      view: typeof view?.view === 'string' ? view.view.trim() : '',
      held_by: Array.isArray(view?.held_by) ? view.held_by.map(String) : [],
      why_incompatible: typeof view?.why_incompatible === 'string' ? view.why_incompatible.trim() : null,
      evidence: Array.isArray(view?.evidence) ? view.evidence : [],
    })),
    counterexamples: base.counterexamples.map(item => ({
      text: typeof item?.text === 'string' ? item.text.trim() : '',
      source: typeof item?.source === 'string' ? item.source : null,
    })),
    open_questions: base.open_questions.map(question => (typeof question === 'string' ? question.trim() : String(question?.text ?? '').trim())).filter(text => text !== ''),
  }
}

/**
 * Validate one schema against the ten quality dimensions of the specification.
 *
 * Errors block saving; warnings are stored with the schema so a reader sees what
 * is thin. Nothing here judges whether the scholarship is right — it judges
 * whether the schema is *checkable*.
 *
 * @param {object} schema normalized schema.
 * @param {object} context `{ items: Map|object, books: Map|object, genealogyIds: Set }`.
 * @returns {{ok: boolean, errors: Array, warnings: Array, dimensions: object}}
 */
export function validateSchema(schema, context = {}) {
  const errors = []
  const warnings = []
  const dimensions = {}
  // Two thresholds come from the approved active strategy when supplied.
  const minWhyChars = Number.isFinite(context.strategy?.schema?.min_why_chars) ? context.strategy.schema.min_why_chars : MIN_WHY_CHARS
  const minLayers = Number.isFinite(context.strategy?.schema?.min_layers) ? context.strategy.schema.min_layers : 3
  const add = (dimension, severity, message) => {
    dimensions[dimension] = dimensions[dimension] ?? { errors: 0, warnings: 0 }
    if (severity === 'error') {
      errors.push({ dimension, message })
      dimensions[dimension].errors += 1
    } else {
      warnings.push({ dimension, message })
      dimensions[dimension].warnings += 1
    }
  }
  const itemExists = id => (context.items === undefined ? true : context.items.has(id))
  const bookExists = id => (context.books === undefined ? true : context.books.has ? context.books.has(id) : context.books[id] !== undefined)

  // 1. Coverage ------------------------------------------------------------
  const materials = schema.scope.materials ?? []
  if (materials.length === 0) add('coverage', 'error', '未声明材料范围（scope.materials 为空）：无法判断覆盖了什么、漏了什么')
  const unknownBooks = materials.filter(id => !bookExists(id))
  if (unknownBooks.length > 0) add('coverage', 'error', `材料中有不存在的书：${unknownBooks.join(', ')}`)
  if (materials.length > 0 && materials.length < 2) add('coverage', 'warning', '只涉及 1 本书：结论更接近单书摘要，而非跨文本图式')
  if (typeof schema.scope.coverage_note !== 'string' || schema.scope.coverage_note.trim() === '') {
    add('coverage', 'warning', '缺少 coverage_note：未说明这份材料清单在该领域的代表性边界')
  }
  if (typeof schema.scope.question !== 'string' || schema.scope.question.trim().length < 8) {
    add('coverage', 'error', '缺少明确的 scope.question：图式必须围绕一个问题形成')
  }

  // 2. Structure -----------------------------------------------------------
  const filledLayers = SCHEMA_LAYERS.filter(layer => (schema.layers[layer.id] ?? []).length > 0).map(layer => layer.id)
  const unknownLayers = Object.keys(schema.layers).filter(id => !SCHEMA_LAYERS.some(layer => layer.id === id) && (schema.layers[id] ?? []).length > 0)
  if (unknownLayers.length > 0) add('structure', 'error', `含未知层级：${unknownLayers.join(', ')}`)
  for (const layerId of REQUIRED_LAYERS) {
    if ((schema.layers[layerId] ?? []).length === 0) add('structure', 'error', `必需层级为空：${layerId}（${SCHEMA_LAYERS.find(layer => layer.id === layerId)?.label}）`)
  }
  if (filledLayers.length < minLayers) add('structure', 'error', `只填写了 ${filledLayers.length} 个层级：不足以构成多层的整体图式（当前策略要求 ≥${minLayers} 层）`)
  const thinEntry = Object.entries(schema.layers).find(([, entries]) => entries.some(entry => entry.text.length < 24))
  if (thinEntry !== undefined) add('structure', 'warning', `层级 ${thinEntry[0]} 有内容过短的条目（< 24 字），可能只是标签而非说明`)

  // 3. Explanatory power (why, not just "related to") ----------------------
  for (const [index, relation] of schema.key_relations.entries()) {
    const where = `key_relations[${index}] (${relation.from || '?'} → ${relation.to || '?'})`
    if (relation.from === '' || relation.to === '') add('structure', 'error', `${where} 缺少端点`)
    if (!SCHEMA_RELATION_TYPES.includes(relation.type)) add('structure', 'error', `${where} 关系类型不在允许集合内：${relation.type}`)
    if (relation.why.length < minWhyChars) {
      add('explanatory_power', 'error', `${where} 没有说明「为什么成立」（why 少于 ${minWhyChars} 字，当前策略要求）：关系图不等于解释`)
    }
  }
  if (schema.key_relations.length === 0) add('explanatory_power', 'error', '没有任何关键关系：图式缺少结构')

  // 4. Historical accuracy (genealogy claims need graded edges) ------------
  if (schema.genealogy_paths.length > 0 && context.genealogyIds !== undefined) {
    for (const path of schema.genealogy_paths) {
      const id = String(path?.edge_id ?? '')
      if (id === '' || !context.genealogyIds.has(id)) {
        add('historical_accuracy', 'error', `谱系路径引用了不存在的谱系边：${id || '(空)'}；谱系关系必须先在 hkb_genealogy 登记并带证据等级`)
      }
    }
  } else if (schema.genealogy_paths.length > 0) {
    add('historical_accuracy', 'warning', '谱系路径未经等级校验（未提供谱系索引）')
  }
  const traditionsUnknown = (schema.layers.traditions ?? []).some(entry => entry.text.length < 16)
  if (traditionsUnknown) add('historical_accuracy', 'warning', '思想传统层有过短条目：学派归属需要理由，不能只写名字')

  // 5. Contextual accuracy -------------------------------------------------
  const conceptEntries = schema.layers.concepts ?? []
  const missingItems = conceptEntries.flatMap(entry => entry.item_ids).filter(id => !itemExists(id))
  if (missingItems.length > 0) add('contextual_accuracy', 'error', `概念层引用了不存在的知识卡：${missingItems.join(', ')}`)
  if (conceptEntries.length === 0) add('contextual_accuracy', 'error', '概念层为空：图式至少要说明它在用哪些概念')
  const conceptWithoutLink = conceptEntries.filter(entry => entry.item_ids.length === 0 && entry.evidence.length === 0)
  if (conceptWithoutLink.length > 0) {
    add('contextual_accuracy', 'warning', `${conceptWithoutLink.length} 个概念条目既没有知识卡引用也没有定位证据：无法回到具体语境`)
  }

  // 6. Plurality (preserve disagreement) -----------------------------------
  //
  // Author extraction is not reliable enough to gate this: a book whose title
  // page is a scan has no extracted authors, and a check keyed on that would wave
  // through a schema that merges two books without recording any disagreement.
  // The gate therefore keys on the number of materials, and lets the caller state
  // explicitly — with a reason — that the sources really do agree.
  const authors = new Set()
  for (const id of materials) {
    const book = context.books?.get ? context.books.get(id) : context.books?.[id]
    for (const author of book?.authors ?? []) authors.add(String(author))
  }
  const hasDebates = (schema.layers.debates ?? []).length > 0
  const agreementNote = typeof schema.scope.agreement_note === 'string' ? schema.scope.agreement_note.trim() : ''
  const spansMultipleSources = materials.length >= 2 || authors.size >= 2
  if (spansMultipleSources && schema.competing_views.length === 0 && !hasDebates && agreementNote === '') {
    add(
      'plurality',
      'error',
      `材料涉及 ${materials.length} 本书${authors.size > 0 ? `、${authors.size} 位（可识别的）作者` : ''}，但既没有 competing_views、也没有争论层：这会抹平分歧。若这些材料在该问题上确实无分歧，请用 scope.agreement_note 说明依据。`,
    )
  }
  if (agreementNote !== '' && schema.competing_views.length === 0 && !hasDebates) {
    add('plurality', 'warning', `声明材料无分歧（agreement_note）：请确认这是经过查证的判断，而不是没找反例`)
  }
  for (const [index, view] of schema.competing_views.entries()) {
    if (view.view === '') add('plurality', 'error', `competing_views[${index}] 缺少内容`)
    if (view.held_by.length === 0) add('plurality', 'warning', `competing_views[${index}] 未标注持此观点的人`)
    if (view.why_incompatible === null) add('plurality', 'warning', `competing_views[${index}] 未说明为何与主图式不兼容`)
  }

  // 7. Boundary ------------------------------------------------------------
  if ((schema.layers.application_boundary ?? []).length === 0) add('boundary', 'error', '边界层为空：未说明图式在哪失效')
  const boundaryMentionsHere = (schema.layers.application_boundary ?? []).some(entry => /此处|此处不|不适用|失效|超出|仅适用|仅限/.test(entry.text))
  if (!boundaryMentionsHere) add('boundary', 'warning', '边界层没有明确写出「不适用」的情形，可能只描述了适用范围')

  // 8. Traceability --------------------------------------------------------
  const relationsWithoutEvidence = schema.key_relations.filter(relation => relation.evidence.length === 0)
  if (relationsWithoutEvidence.length > 0) {
    add('traceability', 'error', `${relationsWithoutEvidence.length} 条关键关系没有来源证据`)
  }
  for (const [index, relation] of schema.key_relations.entries()) {
    for (const [evIndex, evidence] of relation.evidence.entries()) {
      if (typeof evidence?.book_id !== 'string' || evidence.book_id === '') {
        add('traceability', 'error', `key_relations[${index}].evidence[${evIndex}] 缺少 book_id`)
      }
      if (!bookExists(evidence?.book_id)) {
        add('traceability', 'error', `key_relations[${index}].evidence[${evIndex}] 指向不存在的书：${evidence?.book_id}`)
      }
      if (evidence?.chapter_id === undefined && evidence?.anchor_snippet === undefined) {
        add('traceability', 'warning', `key_relations[${index}].evidence[${evIndex}] 只有 book_id，没有章节或引文`)
      }
    }
  }

  // 9. Evolvability --------------------------------------------------------
  if (!Array.isArray(schema.provenance?.revisions) || schema.provenance.revisions.length === 0) {
    add('evolvability', 'warning', '没有版本记录：修订时必须留下变更理由')
  }
  if (schema.open_questions.length === 0) add('evolvability', 'warning', '没有开放问题：一份「全部已解决」的图式通常意味着没有找反例')
  if (!SCHEMA_STATUSES.includes(schema.status)) add('evolvability', 'error', `未知图式状态：${schema.status}`)

  // 10. Callability --------------------------------------------------------
  if ((schema.retrieval_keywords ?? []).length === 0) {
    add('callability', 'warning', '没有检索关键词：问题路由只能靠标题匹配，容易调错图式')
  }
  const onlyProse = filledLayers.length > 0 && filledLayers.every(id => (schema.layers[id] ?? []).every(entry => entry.evidence.length === 0 && entry.item_ids.length === 0))
  if (onlyProse) add('callability', 'warning', '所有层都是纯文字，没有指向知识卡或证据：按问题摘录时会失去可引用材料')

  // 11. Epistemic linkage (§20.11) ----------------------------------------
  // A schema node states a proposition; that proposition must trace to a claim and
  // to its epistemic status, otherwise the figure cannot say how well it is supported.
  if (context.claims !== undefined) {
    const claims = context.claims
    const lookup = id => (typeof claims.get === 'function' ? claims.get(id) : claims[id])
    let referenced = 0
    let unresolved = 0
    for (const [layerId, entries] of Object.entries(schema.layers)) {
      for (const entry of entries) {
        for (const claimId of entry.claim_ids ?? []) {
          referenced += 1
          const claim = lookup(claimId)
          if (claim === undefined) {
            add('epistemic_linkage', 'error', `层 ${layerId} 引用了不存在的主张：${claimId}`)
            continue
          }
          if (['undetermined_or_unclassifiable', 'not_assessable_from_current_material'].includes(claim.epistemic_status)) {
            unresolved += 1
          }
        }
      }
    }
    if (unresolved > 0) {
      add('epistemic_linkage', 'warning', `${unresolved} 处节点引用「尚不能判定」的主张：图式必须保留该不确定性，不能写成已确立结论`)
    }
    if (referenced === 0) {
      add('epistemic_linkage', 'warning', '没有任何节点引用主张（claim_ids 为空）：图式的命题层面无法追溯证据状态')
    }
  }

  return { ok: errors.length === 0, errors, warnings, dimensions, filledLayers }
}

/** Render a schema as readable Markdown (the human-facing half). */
export function renderOverview(schema) {
  const lines = [
    `# ${schema.title ?? '（未命名图式）'}`,
    '',
    `- schema_id: \`${schema.schema_id}\``,
    `- 版本: ${schema.version}`,
    `- 状态: ${schema.status}`,
    `- 核心问题: ${schema.scope.question ?? '（未写）'}`,
    `- 涉及材料: ${(schema.scope.materials ?? []).join(', ') || '（未声明）'}`,
    '',
  ]
  if (schema.scope.coverage_note) lines.push(`> 覆盖范围说明：${schema.scope.coverage_note}`, '')
  if (schema.scope.agreement_note) lines.push(`> 材料间无分歧的依据：${schema.scope.agreement_note}`, '')

  for (const layer of SCHEMA_LAYERS) {
    const entries = schema.layers[layer.id] ?? []
    if (entries.length === 0) continue
    lines.push(`## ${layer.label}`, '', `*${layer.question}*`, '')
    for (const entry of entries) {
      if (entry.title) lines.push(`### ${entry.title}`, '')
      lines.push(entry.text, '')
      if (entry.item_ids.length > 0) lines.push(`关联知识卡：${entry.item_ids.map(id => `\`${id}\``).join('、')}`, '')
      if (entry.evidence.length > 0) {
        lines.push('证据：')
        for (const evidence of entry.evidence) {
          lines.push(`- ${evidence.book_id ?? '?'}/${evidence.chapter_id ?? '?'}${evidence.pdf_page === undefined ? '' : ` p.${evidence.pdf_page}`}${evidence.anchor_snippet === undefined ? '' : ` —「${String(evidence.anchor_snippet).slice(0, 60)}」`}`)
        }
        lines.push('')
      }
    }
  }

  if (schema.key_relations.length > 0) {
    lines.push('## 关键关系', '', '| 起 | 关系 | 止 | 为什么 | 状态 |', '|---|---|---|---|---|')
    for (const relation of schema.key_relations) {
      lines.push(`| ${relation.from} | ${relation.type} | ${relation.to} | ${relation.why.replace(/\|/g, '\\|')} | ${relation.status} |`)
    }
    lines.push('')
  }
  if (schema.competing_views.length > 0) {
    lines.push('## 竞争观点与不可通约之处', '')
    for (const view of schema.competing_views) {
      lines.push(`- **${view.view}**${view.held_by.length > 0 ? `（${view.held_by.join('、')}）` : ''}${view.why_incompatible === null ? '' : ` — 不兼容原因：${view.why_incompatible}`}`)
    }
    lines.push('')
  }
  if (schema.counterexamples.length > 0) {
    lines.push('## 反例', '')
    for (const item of schema.counterexamples) lines.push(`- ${item.text}${item.source === null ? '' : `（${item.source}）`}`)
    lines.push('')
  }
  if (schema.open_questions.length > 0) {
    lines.push('## 开放问题', '')
    for (const question of schema.open_questions) lines.push(`- ${question}`)
    lines.push('')
  }
  lines.push('---', '', '> 本文件由 `hkb_schema_build` 生成；结构数据在同目录 `structure.json`，历史版本在 `versions.jsonl`。', '')
  return lines.join('\n')
}
