/**
 * Conversational correction of the overall-conception workspace.
 *
 * The model understands the member's wording and proposes a patch; *this module*
 * decides whether the patch is legal, applies it to a copy, validates every
 * source reference, writes a new version and leaves the old one untouched. A
 * model can therefore never write a file directly, invent a card id, or delete a
 * conception.
 *
 * Operations: suggest / apply / merge / archive / restore.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/feedback
 */

import { appendFeedbackRecord, commitWorkspace, readSourceMap, readWorkspaceSafe, restoreWorkspaceVersion } from './workspace-store.js'
import { buildFeedbackPatch } from './builders.js'
import { createSynthesisChat } from './model.js'
import { scoreConception, extractTokens } from './retrieval.js'
import { conceptionId, relationId } from './ids.js'
import { ACE_CONCEPTION_CATEGORIES, ACE_CONCEPTION_EDITABLE_FIELDS, ACE_FEEDBACK_OPERATIONS } from './constants.js'

/** Structured failure helper. */
function failure(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return { ok: false, code, message, details }
}

/** Current workspace or a structured failure. */
async function requireWorkspace(root) {
  const safe = await readWorkspaceSafe(root)
  if (safe.available !== true) return { ok: false, response: failure('WORKSPACE_MISSING', `还没有整体观念工作区（${safe.reason}）。先运行 hce_synthesize_all。`) }
  return { ok: true, current: safe.current }
}

/** Find one conception by id. */
function findById(current, id) {
  return (current.conceptions ?? []).find(conception => conception.conception_id === id)
}

/**
 * Resolve the conception a natural-language feedback refers to.
 *
 * A single clear match may be modified; several equally plausible matches must be
 * confirmed by the member instead of guessed. Explicit `target_id` always wins.
 *
 * @returns {{ok: boolean, target?: object, candidates?: Array<object>, code?: string, message?: string}}
 */
export function resolveFeedbackTarget(current, args = {}) {
  const explicitId = typeof args.target_id === 'string' ? args.target_id.trim() : ''
  if (explicitId !== '') {
    const target = findById(current, explicitId)
    if (target === undefined) return { ok: false, code: 'CONCEPTION_NOT_FOUND', message: `找不到观念 ${explicitId}` }
    return { ok: true, target }
  }
  const feedback = String(args.feedback ?? '').trim()
  if (feedback === '') return { ok: false, code: 'BAD_ARGUMENT', message: '需要 target_id，或用 feedback 描述要修改的观念' }
  const questionTokens = new Set(extractTokens(feedback))
  const scored = (current.conceptions ?? [])
    .filter(conception => conception.status !== 'archived')
    .map(conception => ({ conception, ...scoreConception(questionTokens, conception) }))
    .filter(entry => entry.score > 0 && entry.hits.length >= 1)
    .sort((a, b) => b.score - a.score)
  if (scored.length === 0) return { ok: false, code: 'CONCEPTION_NOT_FOUND', message: '工作区里没有与这段反馈匹配的观念；请给出更具体的描述或 target_id' }
  const best = scored[0]
  const second = scored[1]
  const ambiguous = second !== undefined && best.score - second.score < 0.15
  if (ambiguous) {
    return {
      ok: false,
      code: 'TARGET_AMBIGUOUS',
      message: '有多个观念同样匹配这段反馈：不自动修改，请确认 target_id',
      candidates: scored.slice(0, 5).map(entry => ({
        conception_id: entry.conception.conception_id,
        title: entry.conception.title,
        statement: String(entry.conception.statement ?? '').slice(0, 160),
        score: Math.round(entry.score * 1000) / 1000,
      })),
    }
  }
  return { ok: true, target: best.conception }
}

/**
 * Copy a conception with only the supplied scalar/array fields changed.
 *
 * `allowed` bounds the reference fields: a feedback patch may not introduce a book
 * id or discipline id that the workspace does not contain, the same rule the
 * synthesis stages already enforce for cards.
 */
function applyPatch(conception, patch, allowed = null) {
  const next = { ...conception }
  const changed = []
  const dropped = []
  const referenceFields = { book_refs: allowed?.books, discipline_refs: allowed?.disciplines }
  for (const field of ACE_CONCEPTION_EDITABLE_FIELDS) {
    const value = patch?.[field]
    if (value === undefined) continue
    if (Array.isArray(value)) {
      let cleaned = [...new Set(value.map(item => String(item).trim()).filter(Boolean))]
      const permit = referenceFields[field]
      if (permit instanceof Set) {
        const kept = cleaned.filter(id => permit.has(id))
        for (const id of cleaned) if (!permit.has(id)) dropped.push(`${field}:${id}`)
        cleaned = kept
      }
      next[field] = cleaned
      changed.push(field)
      continue
    }
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed === '') continue
    if (field === 'category' && !ACE_CONCEPTION_CATEGORIES.includes(trimmed)) continue
    next[field] = trimmed
    changed.push(field)
  }
  return { next, changed, dropped }
}

/** Mark the parts of the workspace that depend on a changed conception. */
function markRefresh(next, conception) {
  const disciplines = new Set(conception.discipline_refs ?? [])
  next.discipline_maps = (next.discipline_maps ?? []).map(map => {
    if (disciplines.size === 0 || disciplines.has(map.discipline_id)) {
      return { ...map, needs_refresh: true }
    }
    return map
  })
  next.overall_framework = { ...(next.overall_framework ?? {}), needs_refresh: true, stale: true }
  return next
}

/** Validate model-provided refs against the current source map. */
function mergeRefs(existing, incoming, allowed) {
  const kept = [...new Set([...(existing ?? []), ...(incoming ?? [])])].filter(id => allowed.has(id))
  const dropped = (incoming ?? []).filter(id => !allowed.has(id))
  return { refs: kept, dropped }
}

/** Append the feedback record and return the public response. */
async function publish(root, next, input) {
  const versionBefore = input.current.workspace_version ?? null
  const committed = await commitWorkspace(root, {
    current: next,
    run_id: next.run_id ?? null,
    mode: 'feedback',
    note: input.note,
    source_map: undefined,
  })
  const record = {
    operation: input.operation,
    feedback: input.feedback ?? null,
    target_ids: input.target_ids ?? [],
    rationale: input.rationale ?? null,
    patch: input.patch ?? null,
    diff: input.diff ?? null,
    version_before: versionBefore,
    version_after: committed.version,
    operator: input.operator ?? null,
    warnings: input.warnings ?? [],
  }
  await appendFeedbackRecord(root, record)
  return {
    ok: true,
    operation: input.operation,
    version: committed.version,
    previous_version: versionBefore,
    conception: input.conception ?? null,
    diff: input.diff ?? null,
    warnings: input.warnings ?? [],
    feedback_record: record,
    message: input.message ?? null,
  }
}

/**
 * Apply one feedback operation to the current workspace.
 *
 * @param {object} context `{ root, config, llm, chat, modelLabel }`.
 * @param {object} args `{ operation, feedback, target_id?, target_ids?, version? }`.
 * @returns {Promise<object>}
 */
export async function applySynthesisFeedback(context, args = {}) {
  const root = context.root
  const operation = String(args.operation ?? '')
  if (!ACE_FEEDBACK_OPERATIONS.includes(operation)) {
    return failure('BAD_ARGUMENT', `operation 必须是 ${ACE_FEEDBACK_OPERATIONS.join(' / ')}`)
  }
  const workspace = await requireWorkspace(root)
  if (!workspace.ok) return workspace.response
  const current = workspace.current
  const feedback = String(args.feedback ?? '').trim()
  const operator = typeof args.operator === 'string' && args.operator.trim() !== '' ? args.operator.trim() : null

  if (operation === 'suggest') {
    if (feedback === '') return failure('BAD_ARGUMENT', 'suggest 需要 feedback：写下成员的建议原文')
    await appendFeedbackRecord(root, {
      operation: 'suggest',
      feedback,
      target_ids: Array.isArray(args.target_ids) ? args.target_ids : (typeof args.target_id === 'string' ? [args.target_id] : []),
      version_before: current.workspace_version ?? null,
      version_after: current.workspace_version ?? null,
      operator,
      applied: false,
    })
    return {
      ok: true,
      operation: 'suggest',
      recorded: true,
      version: current.workspace_version ?? null,
      message: '建议已记录；当前观念未改变。需要立即修改时用 operation=apply。',
    }
  }

  if (operation === 'restore') {
    const version = Number(args.version)
    if (!Number.isSafeInteger(version) || version < 1) return failure('BAD_ARGUMENT', 'restore 需要整数 version（历史版本号）')
    try {
      const restored = await restoreWorkspaceVersion(root, version, { feedback, operator })
      await appendFeedbackRecord(root, {
        operation: 'restore',
        feedback,
        target_ids: [],
        version_before: current.workspace_version ?? null,
        version_after: restored.version,
        restored_from: restored.restored_from,
        operator,
        applied: true,
      })
      return {
        ok: true,
        operation: 'restore',
        version: restored.version,
        restored_from: restored.restored_from,
        message: `已把 v${String(version).padStart(4, '0')} 恢复为新的当前版本 v${String(restored.version).padStart(4, '0')}；历史版本未被删除。`,
      }
    } catch (error) {
      return failure(String(error?.code ?? 'WORKSPACE_VERSION_NOT_FOUND'), String(error?.message ?? error))
    }
  }

  // apply / merge / archive need a resolved target.
  if (operation === 'merge') {
    const ids = Array.isArray(args.target_ids) ? args.target_ids.map(String) : []
    if (ids.length < 2) return failure('BAD_ARGUMENT', 'merge 需要 target_ids（至少两个观念 ID）')
    const missing = ids.filter(id => findById(current, id) === undefined)
    if (missing.length > 0) return failure('CONCEPTION_NOT_FOUND', `以下观念不存在：${missing.join(', ')}`)
    return mergeConceptions(context, current, { ids, feedback, operator, args })
  }

  const resolved = resolveFeedbackTarget(current, args)
  if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message, candidates: resolved.candidates ?? [] }
  const target = resolved.target

  if (operation === 'archive') {
    const next = structuredClone(current)
    const index = next.conceptions.findIndex(conception => conception.conception_id === target.conception_id)
    next.conceptions[index] = { ...next.conceptions[index], status: 'archived', version: (next.conceptions[index].version ?? 1) + 1, updated_at: new Date().toISOString() }
    markRefresh(next, target)
    return publish(root, next, {
      current,
      operation: 'archive',
      feedback,
      target_ids: [target.conception_id],
      conception: next.conceptions[index],
      diff: { before: { status: target.status ?? 'working' }, after: { status: 'archived' } },
      operator,
      note: `archive ${target.conception_id}`,
      message: `观念「${target.title}」已软归档；历史保留，可 restore 恢复。`,
    })
  }

  if (operation === 'apply') {
    if (feedback === '') return failure('BAD_ARGUMENT', 'apply 需要 feedback：说明要怎么修改')
    const model = createSynthesisChat(context)
    if (!model.available) return failure('MODEL_UNAVAILABLE', `当前宿主没有可用模型路由：${model.reason ?? 'ctx.llm 不可用'}`)
    const sourceMap = (await readSourceMap(root).catch(() => undefined)) ?? {}
    const allowedCards = new Set(Object.keys(sourceMap))
    const outcome = await buildFeedbackPatch(model.chat, {
      operation: 'apply',
      feedback,
      target,
      allowed_cards: [...allowedCards],
    }, { maxRetries: 1, timeoutMs: 120000, maxTokens: 3000 })
    if (outcome.ok !== true) return failure('MODEL_FAILED', `模型未能生成修改补丁：${outcome.error?.message ?? '未知错误'}`)
    const result = outcome.result
    // The patch is produced by a model; its reference fields are therefore subject to
    // the same "must already exist" rule as every synthesis stage.
    const allowedRefs = {
      books: new Set((current.book_dossiers ?? []).map(dossier => dossier.book_id)),
      disciplines: new Set((current.discipline_maps ?? []).map(map => map.discipline_id)),
    }
    const { next: patched, changed, dropped: droppedRefs } = applyPatch(target, result.patch, allowedRefs)
    if (changed.length === 0) {
      return failure('NO_PATCH', '模型没有给出任何有效字段修改；当前观念保持不变。请把意见写得更具体，或直接给出修改后的表述。')
    }
    const { refs, dropped } = mergeRefs(target.source_card_refs, result.source_card_refs, allowedCards)
    const warnings = [
      ...(result.warnings ?? []),
      ...(dropped.length > 0 ? [`以下来源引用不存在，已剔除：${dropped.join(', ')}`] : []),
      ...(droppedRefs.length > 0 ? [`以下书籍/学科引用不在当前工作区中，已剔除：${droppedRefs.join(', ')}`] : []),
    ]
    const next = structuredClone(current)
    const index = next.conceptions.findIndex(conception => conception.conception_id === target.conception_id)
    next.conceptions[index] = {
      ...patched,
      source_card_refs: refs,
      status: 'revised',
      version: (target.version ?? 1) + 1,
      updated_at: new Date().toISOString(),
      last_feedback: feedback.slice(0, 1000),
    }
    markRefresh(next, next.conceptions[index])
    const diff = {
      before: Object.fromEntries(changed.map(field => [field, target[field] ?? null])),
      after: Object.fromEntries(changed.map(field => [field, next.conceptions[index][field] ?? null])),
      changed_fields: changed,
      rationale: result.rationale ?? null,
    }
    return publish(root, next, {
      current,
      operation: 'apply',
      feedback,
      target_ids: [target.conception_id],
      conception: next.conceptions[index],
      diff,
      warnings,
      operator,
      patch: result.patch,
      rationale: result.rationale ?? null,
      note: `apply ${target.conception_id}：${changed.join(', ')}`,
      message: `观念「${target.title}」已修订为 v${next.conceptions[index].version}；旧版本仍可恢复。`,
    })
  }

  return failure('BAD_ARGUMENT', `不支持的 operation：${operation}`)
}

/** Merge several conceptions into one, archiving the originals. */
async function mergeConceptions(context, current, input) {
  const root = context.root
  const targets = input.ids.map(id => findById(current, id))
  const model = createSynthesisChat(context)
  if (!model.available) return failure('MODEL_UNAVAILABLE', `当前宿主没有可用模型路由：${model.reason ?? 'ctx.llm 不可用'}`)
  const sourceMap = (await readSourceMap(root).catch(() => undefined)) ?? {}
  const allowedCards = new Set(Object.keys(sourceMap))
  const outcome = await buildFeedbackPatch(model.chat, {
    operation: 'merge',
    feedback: input.feedback,
    target: targets[0],
    merge_targets: targets,
    allowed_cards: [...allowedCards],
  }, { maxRetries: 1, timeoutMs: 120000, maxTokens: 3000 })
  if (outcome.ok !== true) return failure('MODEL_FAILED', `模型未能生成合并结果：${outcome.error?.message ?? '未知错误'}`)
  const merged = outcome.result.merged
  // Local fallback so a merge never silently does nothing.
  const title = merged?.title || targets.map(target => target.title).join(' / ')
  const statement = merged?.statement || targets.map(target => target.statement).join('\n')
  const explanation = merged?.explanation || targets.map(target => target.explanation).filter(Boolean).join('\n')
  const category = merged?.category ?? 'cross_disciplinary'
  const keywords = [...new Set([...(merged?.keywords ?? []), ...targets.flatMap(target => target.keywords ?? [])])]
  const bookRefs = [...new Set([...(merged?.book_refs ?? []), ...targets.flatMap(target => target.book_refs ?? [])])]
  const disciplineRefs = [...new Set([...(merged?.discipline_refs ?? []), ...targets.flatMap(target => target.discipline_refs ?? [])])]
  const cardRefs = [...new Set([...(merged?.source_card_refs ?? []), ...targets.flatMap(target => target.source_card_refs ?? [])])].filter(id => allowedCards.has(id))
  const dropped = targets.flatMap(target => target.source_card_refs ?? []).filter(id => !allowedCards.has(id))
  const now = new Date().toISOString()
  const mergedConception = {
    conception_id: conceptionId(title, statement),
    title,
    statement,
    explanation,
    category: ACE_CONCEPTION_CATEGORIES.includes(category) ? category : 'cross_disciplinary',
    keywords,
    discipline_refs: disciplineRefs,
    book_refs: bookRefs,
    source_card_refs: cardRefs,
    status: 'working',
    version: 1,
    created_at: now,
    updated_at: now,
    merged_from: input.ids,
  }
  const next = structuredClone(current)
  const mergedIds = new Set(input.ids)
  next.conceptions = next.conceptions.map(conception => {
    if (!mergedIds.has(conception.conception_id)) return conception
    return { ...conception, status: 'archived', merged_into: mergedConception.conception_id, version: (conception.version ?? 1) + 1, updated_at: now }
  })
  next.conceptions.push(mergedConception)
  next.conception_relations = [...(next.conception_relations ?? [])]
  for (const id of input.ids) {
    next.conception_relations.push({
      relation_id: relationId(mergedConception.conception_id, id, 'derived_from'),
      from: mergedConception.conception_id,
      to: id,
      type: 'derived_from',
      note: '由成员发起的合并',
    })
  }
  markRefresh(next, mergedConception)
  const warnings = [
    ...(outcome.result.warnings ?? []),
    ...(dropped.length > 0 ? [`以下来源引用不存在，已剔除：${dropped.join(', ')}`] : []),
  ]
  return publish(root, next, {
    current,
    operation: 'merge',
    feedback: input.feedback ?? null,
    target_ids: input.ids,
    conception: mergedConception,
    diff: {
      merged_ids: input.ids,
      merged_into: mergedConception.conception_id,
      rationale: outcome.result.rationale ?? null,
    },
    warnings,
    operator: input.operator ?? null,
    note: `merge ${input.ids.join(' + ')}`,
    message: `已合并 ${input.ids.length} 个观念为「${mergedConception.title}」；原观念软归档，历史保留。`,
  })
}
