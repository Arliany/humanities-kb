/**
 * Review plan: spaced repetition over the knowledge base's own cards.
 *
 * The schedule is deliberately plain — a card returns when it is due, and grades
 * move its interval. The point is not competitive SRS tuning; it is that a
 * knowledge base nobody revisits decays into an archive.
 *
 * A card that failed source verification is still scheduled: "needs_review" is a
 * state of the card, not a reason to stop looking at it.
 *
 * @module humanities-kb/lib/review/plan
 */

import path from 'node:path'
import { CODES, HkbError } from '../core/errors.js'
import { readJson, writeJson, ensureDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { withFileLock } from '../core/lock.js'

/** Grades a reader may give. */
export const GRADES = Object.freeze(['again', 'hard', 'good', 'easy'])

const DAY_MS = 86400000
const DEFAULT_EASE = 2.5

function planFile(root) {
  return path.join(layout(root).root, 'learning-state', 'review-plan.json')
}

/** Read the plan (empty when absent). */
export async function readPlan(root) {
  return (await readJson(planFile(root))) ?? { updated_at: null, items: {} }
}

/** Persist the plan. Callers must already hold the file lock. */
async function persistPlan(root, plan) {
  const file = planFile(root)
  await ensureDir(path.dirname(file))
  const next = { ...plan, updated_at: new Date().toISOString() }
  await writeJson(file, next)
  return next
}

/** Due bucket used for reporting. */
function bucketOf(dueAt, now) {
  const diff = dueAt - now
  if (diff <= 0) return 'due'
  if (diff <= 1 * DAY_MS) return 'today'
  if (diff <= 7 * DAY_MS) return 'week'
  return 'later'
}

/**
 * Reconcile the plan with the current cards: add new ones, drop deleted ones.
 * @returns {Promise<{added: number, removed: number, total: number}>}
 */
export async function syncPlan(context) {
  const { root, index } = context
  const file = planFile(root)
  // Read-modify-write must happen inside the lock: two tools grading at once
  // would otherwise both read the old plan and the second write would win.
  return withFileLock(file, async () => {
    const plan = await readPlan(root)
    const now = Date.now()
    const cards = index.listItems({})
    const seen = new Set()
    let added = 0
    for (const card of cards) {
      const id = card.id ?? card.item_id
      if (typeof id !== 'string' || id === '') continue
      seen.add(id)
      if (plan.items[id] !== undefined) continue
      plan.items[id] = {
        item_id: id,
        title: card.title ?? null,
        type: card.type ?? null,
        due_at: now,
        interval_days: 0,
        ease: DEFAULT_EASE,
        reps: 0,
        lapses: 0,
        last_grade: null,
        added_at: new Date(now).toISOString(),
        history: [],
      }
      added += 1
    }
    let removed = 0
    for (const id of Object.keys(plan.items)) {
      if (seen.has(id)) continue
      delete plan.items[id]
      removed += 1
    }
    await persistPlan(root, plan)
    return { added, removed, total: Object.keys(plan.items).length }
  })
}

/**
 * Cards due now, oldest-due first.
 * @param {object} options `{ limit, includeNeedsReview }`.
 */
export async function dueItems(context, options = {}) {
  const { root } = context
  await syncPlan(context)
  const plan = await readPlan(root)
  const now = Date.now()
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, options.limit) : 20
  const items = Object.values(plan.items)
    .filter(item => item.due_at <= now)
    .sort((a, b) => a.due_at - b.due_at)
    .slice(0, limit)
  const enriched = []
  for (const item of items) {
    const card = context.index.getItem(item.item_id)
    enriched.push({
      item_id: item.item_id,
      title: item.title,
      type: item.type,
      due_at: new Date(item.due_at).toISOString(),
      overdue_days: Math.floor((now - item.due_at) / DAY_MS),
      reps: item.reps,
      lapses: item.lapses,
      ease: Number(item.ease.toFixed(2)),
      review_status: card?.review_status ?? null,
      confidence: card?.confidence ?? null,
      excerpt: typeof card?.body_preview === 'string' ? card.body_preview.slice(0, 120) : null,
    })
  }
  return { ok: true, due: enriched, count: enriched.length }
}

/**
 * Grade one card and move its schedule.
 * @param {object} input `{ item_id, grade, note }`.
 */
export async function gradeItem(context, input) {
  const { root } = context
  const itemId = String(input.item_id ?? '').trim()
  const grade = String(input.grade ?? '').trim()
  if (!GRADES.includes(grade)) throw new HkbError(CODES.BAD_ARGUMENT, `grade 必须是 ${GRADES.join(' / ')}`)
  await syncPlan(context)
  const file = planFile(root)
  return withFileLock(file, async () => {
    const plan = await readPlan(root)
    const item = plan.items[itemId]
    if (item === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `复习计划里没有这张卡：${itemId}（先 hkb_review action=sync）`)

    const now = Date.now()
    const before = { interval_days: item.interval_days, ease: Number(item.ease.toFixed(2)), due_at: new Date(item.due_at).toISOString() }
    if (grade === 'again') {
      item.reps = 0
      item.lapses += 1
      item.interval_days = 1
      item.ease = Math.max(1.3, item.ease - 0.2)
    } else if (grade === 'hard') {
      item.reps += 1
      item.interval_days = Math.max(1, Math.round(Math.max(1, item.interval_days) * 1.2))
      item.ease = Math.max(1.3, item.ease - 0.15)
    } else if (grade === 'good') {
      item.reps += 1
      item.interval_days = item.interval_days === 0 ? 1 : Math.round(item.interval_days * item.ease)
    } else {
      item.reps += 1
      item.interval_days = Math.max(2, Math.round(Math.max(1, item.interval_days) * item.ease * 1.3))
      item.ease = item.ease + 0.15
    }
    item.last_grade = grade
    item.due_at = now + item.interval_days * DAY_MS
    item.history.push({ at: new Date(now).toISOString(), grade, note: input.note ?? null, interval_days: item.interval_days })
    if (item.history.length > 50) item.history = item.history.slice(-50)
    await persistPlan(root, plan)
    return {
      ok: true,
      item_id: itemId,
      grade,
      before,
      after: {
        interval_days: item.interval_days,
        ease: Number(item.ease.toFixed(2)),
        due_at: new Date(item.due_at).toISOString(),
        reps: item.reps,
        lapses: item.lapses,
      },
    }
  })
}

/**
 * Plan statistics: due buckets and the weakest cards.
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ sync }` — report paths pass `sync: false` so a
 *   dashboard render never rewrites learning state.
 */
export async function reviewStats(context, options = {}) {
  const { root } = context
  if (options.sync !== false) await syncPlan(context)
  const plan = await readPlan(root)
  const now = Date.now()
  const buckets = { due: 0, today: 0, week: 0, later: 0 }
  const items = Object.values(plan.items)
  for (const item of items) buckets[bucketOf(item.due_at, now)] += 1
  const weak = items
    .filter(item => item.lapses > 0)
    .sort((a, b) => b.lapses - a.lapses || a.ease - b.ease)
    .slice(0, 10)
    .map(item => ({ item_id: item.item_id, title: item.title, lapses: item.lapses, ease: Number(item.ease.toFixed(2)), due_at: new Date(item.due_at).toISOString() }))
  const neverGraded = items.filter(item => item.reps === 0 && item.lapses === 0).length
  return {
    ok: true,
    total: items.length,
    buckets,
    never_graded: neverGraded,
    weak_items: weak,
    next_due: items.length === 0 ? null : new Date(Math.min(...items.map(item => item.due_at))).toISOString(),
    hint: buckets.due === 0 ? '当前没有到期卡；继续学习新章节或用 action=due 查看计划' : `${buckets.due} 张卡到期`,
  }
}
