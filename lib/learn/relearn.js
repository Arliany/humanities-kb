/**
 * Controlled re-review / re-learning entry (§10 P2-5).
 *
 * The chapter fingerprint deliberately excludes MLF/NLCF method versions, so a version
 * upgrade never silently re-learns the whole library. The cost of that decision is that
 * the user needs an explicit way to say "these chapters should be read again". This
 * module provides it without deleting anything:
 *
 *  - a plan is computed from real filters (book / chapter / card state / NLCF degraded
 *    state / method version / partial text coverage) and shows the chapter count, the
 *    number of Jobs and an estimated model-call count *before* anything runs;
 *  - applying a plan requires the plan id in the confirmation string, so a stale or
 *    accidental call cannot start a re-read;
 *  - old cards are kept; the new result is written as an additional card tagged with
 *    the re-learn plan;
 *  - nothing is triggered implicitly: no fingerprint change, no automatic full-library
 *    re-learning.
 *
 * @module humanities-kb/lib/learn/relearn
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { readText, readJson, writeJson, ensureDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'

/** Plan file for one re-learn plan. */
function planFile(root, planId) {
  return path.join(layout(root).root, 'learning-state', 'relearn-plans', `${planId}.json`)
}

/** Read the per-chapter last log line from the append-only learning log. */
async function latestChapterLogs(root) {
  const file = path.join(layout(root).root, 'learning-state', 'auto-learn.jsonl')
  const text = await readText(file)
  if (text === undefined || text.trim() === '') return new Map()
  const latest = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const entry = JSON.parse(line)
      if (typeof entry?.chapter_id === 'string') latest.set(entry.chapter_id, entry)
    } catch {
      // A corrupt legacy line must not stop the plan; it is simply not a filter match.
    }
  }
  return latest
}

/** Estimated calls for one chapter: NLCF + reading, plus the synthesis call if segmented. */
export function estimateChapterCalls(chapter, { nlcfBudget = 6000 } = {}) {
  const chars = Number.isSafeInteger(chapter?.text_chars) ? chapter.text_chars : 0
  if (chars <= nlcfBudget) return 2
  const passages = Math.ceil(chars / nlcfBudget)
  return passages * 2 + 1
}

/**
 * Build a re-learn plan. Never writes cards, never starts a Job.
 *
 * @param {object} context `{ root, index }`.
 * @param {object} [filters] `{ book_id, chapter_id, card_status, nlcf_status, method_version, coverage_status, limit }`.
 * @returns {Promise<object>} plan with chapters, estimates and a confirmation token.
 */
export async function buildRelearnPlan(context, filters = {}) {
  const { root, index } = context
  const limit = Number.isSafeInteger(filters.limit) ? Math.max(1, Math.min(20, filters.limit)) : 20
  const logs = await latestChapterLogs(root)
  const items = index.listItems({})
  const cardsByChapter = new Map()
  for (const item of items) {
    for (const chapterId of item.chapter_ids ?? []) {
      if (!cardsByChapter.has(chapterId)) cardsByChapter.set(chapterId, [])
      cardsByChapter.get(chapterId).push({ id: item.id, type: item.type, review_status: item.review_status ?? null, tags: item.tags ?? [] })
    }
  }
  const activeMlf = await import('../mlf/governance.js').then(module => module.loadActiveMlf(root)).catch(() => undefined)
  const activeMethodVersion = activeMlf?.versions?.methods?.version ?? null
  const candidates = []
  for (const book of index.listBooks()) {
    if (filters.book_id !== undefined && String(filters.book_id) !== book.book_id) continue
    for (const chapter of index.listChapters(book.book_id)) {
      if (filters.chapter_id !== undefined && String(filters.chapter_id) !== chapter.chapter_id) continue
      if (chapter.status === 'unparsable') continue
      const log = logs.get(chapter.chapter_id) ?? null
      const cards = cardsByChapter.get(chapter.chapter_id) ?? []
      const cardStatus = filters.card_status === undefined
        ? null
        : cards.some(card => card.review_status === filters.card_status)
      if (cardStatus === false) continue
      const nlcfStatus = log?.nlcf?.status ?? null
      if (filters.nlcf_status !== undefined && nlcfStatus !== filters.nlcf_status) continue
      const coverageStatus = log?.text_coverage?.status ?? (log === null ? null : 'complete')
      if (filters.coverage_status !== undefined && coverageStatus !== filters.coverage_status) continue
      const methodVersion = log?.mlf_versions?.methods?.version ?? null
      if (filters.method_version === 'stale') {
        if (methodVersion === null || activeMethodVersion === null || methodVersion === activeMethodVersion) continue
      } else if (filters.method_version !== undefined && methodVersion !== filters.method_version) continue
      if (filters.card_status === undefined && filters.nlcf_status === undefined && filters.coverage_status === undefined && filters.method_version === undefined && filters.book_id === undefined && filters.chapter_id === undefined) {
        // Without any filter the plan would be "re-learn everything": refuse instead of
        // offering a foot-gun that looks like a routine action.
        return { ok: false, code: 'FILTER_REQUIRED', message: '复核/重学计划至少需要一个筛选条件（book_id/chapter_id/card_status/nlcf_status/method_version/coverage_status）；不允许无筛选全库重学' }
      }
      candidates.push({
        book_id: book.book_id,
        book_title: book.title,
        chapter_id: chapter.chapter_id,
        chapter_title: chapter.title,
        chapter_status: chapter.status ?? 'pending',
        text_chars: chapter.text_chars ?? 0,
        card_count: cards.length,
        card_review: cards.reduce((acc, card) => {
          const key = card.review_status ?? 'unknown'
          acc[key] = (acc[key] ?? 0) + 1
          return acc
        }, {}),
        nlcf_status: nlcfStatus,
        coverage_status: coverageStatus,
        method_version: methodVersion,
        estimated_calls: estimateChapterCalls(chapter),
        last_learned_at: log?.at ?? null,
      })
    }
  }
  const selected = candidates.slice(0, limit)
  const planId = `rlp_${createHash('sha256').update(JSON.stringify({ filters, chapters: selected.map(entry => entry.chapter_id) })).digest('hex').slice(0, 16)}`
  const plan = {
    schema_version: 'hkb-relearn-plan/1.0',
    plan_id: planId,
    created_at: new Date().toISOString(),
    filters: { ...filters },
    active_method_version: activeMethodVersion,
    chapters: selected,
    counts: {
      chapters: selected.length,
      skipped_by_limit: Math.max(0, candidates.length - selected.length),
      jobs: selected.length === 0 ? 0 : Math.ceil(selected.length / 20),
      estimated_calls: selected.reduce((sum, entry) => sum + (entry.estimated_calls ?? 0), 0),
      estimated_chars: selected.reduce((sum, entry) => sum + (entry.text_chars ?? 0), 0),
    },
    confirmation: `relearn:${planId}`,
    note: candidates.length > selected.length
      ? `一次计划最多 20 章（当前命中 ${candidates.length} 章，已截取前 ${selected.length} 章）。请用 book_id/chapter_id 或其它筛选取更细范围，再生成下一批计划。旧卡片保留。`
      : '这是一次受控复核：旧卡片保留；应用后新成果作为新卡片写入，并打上本次计划的标签。默认不启动任何任务。',
    applied_at: null,
  }
  return { ok: true, plan }
}

/** Persist a plan (called by the tool before returning it). */
export async function saveRelearnPlan(root, plan) {
  const file = planFile(root, plan.plan_id)
  await ensureDir(path.dirname(file))
  await writeJson(file, plan)
  return file
}

/** Read a plan by id. */
export async function readRelearnPlan(root, planId) {
  return readJson(planFile(root, String(planId))).catch(() => undefined)
}

/**
 * Apply a saved plan: start one controlled Job over its chapters.
 *
 * @param {object} context `{ root, config, chat, modelLabel, provider, index }`.
 * @param {object} input `{ planId, confirmation }`.
 */
export async function applyRelearnPlan(context, input = {}) {
  const plan = await readRelearnPlan(context.root, input.planId)
  if (plan === undefined) return { ok: false, code: 'NOT_FOUND', message: `找不到复核计划 ${input.planId}` }
  if (String(input.confirmation ?? '') !== plan.confirmation) {
    return { ok: false, code: 'CONFIRMATION_REQUIRED', message: `应用复核计划必须逐字确认：confirmation=${plan.confirmation}`, plan }
  }
  if (plan.applied_at !== null) return { ok: false, code: 'ALREADY_APPLIED', message: `该计划已于 ${plan.applied_at} 应用；重新生成计划可再次复核`, plan }
  const { submitAutoLearn } = await import('./job-runner.js')
  const submitted = await submitAutoLearn(context, {
    count: Math.max(1, Math.min(20, plan.chapters.length)),
    chapterIds: plan.chapters.map(entry => entry.chapter_id),
    forceRelearn: true,
    planId: plan.plan_id,
    maxWorkers: input.maxWorkers,
    provider: context.provider,
    modelLabel: context.modelLabel,
  })
  const next = { ...plan, applied_at: new Date().toISOString(), job_id: submitted.job_id ?? null }
  await saveRelearnPlan(context.root, next)
  return { ...submitted, plan: { plan_id: next.plan_id, applied_at: next.applied_at, job_id: next.job_id, chapters: next.chapters.length }, note: '复核任务已提交：旧卡片保留，新成果作为附加卡片写入' }
}
