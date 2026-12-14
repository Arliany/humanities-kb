/**
 * Local control panel for the humanities knowledge base.
 *
 * A single-page HTTP server with no dependencies: open it in any browser, upload
 * books, press "开始自动学习", watch chapters turn into draft cards. It talks to the
 * knowledge base directly through `lib/`, so it does not need a DSH session.
 *
 *   node panel/server.mjs --kb <path> [--port 7860] [--model qwen3:8b] [--open]
 */

import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout, ensureLayout } from '../lib/core/paths.js'
import { writeAtomic, ensureDir, exists, readJson, readText } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { importBooks, readChapterText } from '../lib/ingest/import.js'
import { getCard, saveCard, deleteCard, listVersions } from '../lib/knowledge/store.js'
import { reviewCard } from '../lib/knowledge/quality.js'
import { listClaims, saveClaim } from '../lib/epistemic/store.js'
import { exportKnowledgeBase } from '../lib/export/pack.js'
import { previewArchive, importArchive } from '../lib/ingest/import-package.js'
import { planPurge, executePurge, listTrash, restoreTrash, emptyTrash, DELETABLE_MODULES, protectedNote } from '../lib/maintenance/purge.js'
import { canonicalPath } from '../lib/core/root.js'
import { acquireProcessLock, releaseProcessLock } from '../lib/core/process-lock.js'
import { storeSecret, loadSecret, deleteSecret, hasSecret, secureStoreSupported } from '../lib/security/credentials.js'
import { submitAutoLearn, cancelAutoLearn } from '../lib/learn/job-runner.js'
import { ACTIVE_STATUSES, jobSummary, latestJob, recoverJobs } from '../lib/learn/job-store.js'
import { leaseStats } from '../lib/learn/lease-store.js'
import { latestLiveTrace, liveTrace, readTraceEvents, readTraceSummary } from '../lib/learn/perf-trace.js'
import { probeEmbedding } from '../lib/infra/ollama.js'
import { detectEmbeddingState, ensureProfile } from '../lib/search/embedding-profile.js'
import { runAutoLearn } from '../lib/learn/worker.js'
import { auditChapters, coverage } from '../lib/learning/state.js'
import { listOllamaModels } from '../lib/learn/providers.js'
import { detectVisionRouter, resolveOcrEngine, describeVisionRouter } from '../lib/ocr/engine.js'
import { listShortChapterBooks, unlockAllPending, unlockPending, buildVisionPlan } from '../lib/ocr/unlock.js'
import { scanOcrTargets, invalidateOcrTargetCache } from '../lib/ocr/targets.js'
import { startOcrJob, controlOcrJob, ocrJobDetail } from '../lib/ocr/runner.js'
import * as ocrJobs from '../lib/ocr/job-store.js'
import { coverageLedger, renderLedgerReport } from '../lib/pages/ledger.js'
import {
  classificationVersion,
  listRecycleBin,
  pageIdOf,
  readPageStates,
  removeNoiseClassification,
  restorePage,
  writePageStates,
} from '../lib/pages/state.js'
import { invalidateLearningViews } from '../lib/pages/view.js'
import { classifyPage, classifyPageFromChapter } from '../lib/pages/rules.js'
import { computeMilestones } from '../lib/learn/timeline.js'
import { dispatchView, latestDispatchState } from '../lib/learn/dispatch.js'
import { lockStats } from '../lib/core/lock.js'
import * as natural from '../lib/panel/natural.js'
import { parsePageQuery, paginationOf, sortRows } from '../lib/panel/paging.js'
import { sweepAll } from '../lib/pages/sweep.js'
import { handleMlfRequest } from './mlf-routes.mjs'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.join(MODULE_DIR, '..')

function parseArgs(argv) {
  const args = { port: 7860, host: '127.0.0.1', model: 'qwen3:8b', ollama: 'http://127.0.0.1:11434', open: false, kb: null, kbSource: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => argv[index + 1]
    if (arg === '--kb') { args.kb = next(); args.kbSource = 'cli:--kb' }
    else if (arg === '--port') args.port = Number(next())
    else if (arg === '--host') args.host = next()
    else if (arg === '--model') args.model = next()
    else if (arg === '--ollama') args.ollama = next()
    else if (arg === '--open') args.open = true
  }
  if (args.kb === null || String(args.kb).trim() === '') {
    const fromEnv = process.env.HKB_ROOT
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      args.kb = fromEnv.trim()
      args.kbSource = 'env:HKB_ROOT'
    } else {
      // Standalone panel has no tools to share a root with; make the fallback
      // explicit in logs instead of silent.
      args.kb = path.join(ROOT_DIR, '..', 'humanities-kb-live')
      args.kbSource = 'cli-default'
    }
  }
  return args
}

const config = normalizeConfig({})
const MODEL = { endpoint: null, name: null }
const PANEL = { file: null, data: { provider: 'ollama', model: '', cloud: { baseURL: 'https://api.deepseek.com/v1', apiKey: '', model: 'deepseek-chat' } } }
/** Where the panel's root came from (host binding, HKB_ROOT, --kb, cli-default). */
let PANEL_SOURCE = 'panel-cli'
/** Cached authoritative embedding probe (network calls are expensive). */
const EMBED = { at: 0, probe: null }

/**
 * Probe the configured embedding model, caching the result briefly.
 * @param {boolean} [force] bypass the cache (explicit refresh).
 */
async function embeddingProbe(force = false) {
  if (force !== true && EMBED.probe !== null && Date.now() - EMBED.at < 60000) return EMBED.probe
  const probe = await probeEmbedding(config.embedding)
  EMBED.at = Date.now()
  EMBED.probe = probe
  return probe
}

/**
 * Short-lived, single-flight caches for the expensive read-only aggregates.
 *
 * `/api/status` is polled by the page and each call used to rescan the page ledger
 * (~7 s on the production library) and OCR targets (~2 s). With a 2 s poll that
 * piled up dozens of overlapping 100 s+ requests and made the whole panel sluggish.
 * The caches do not change what is reported; they stop the panel from recomputing
 * the same read-only aggregates on every poll. Writes that change page/OCR state
 * call `invalidateStatusCaches()`.
 */
const STATUS_CACHE = { root: null, at: 0, payload: null, inflight: null }
const LEDGER_CACHE = { root: null, at: 0, value: null, inflight: null }
const OCR_SCAN_CACHE = { root: null, at: 0, value: null, inflight: null }
// Status itself must reflect writes that happen outside the panel (the learning
// runner, CLI tools) on the next poll, so it is *not* TTL-cached: concurrent polls
// share one in-flight computation, while the expensive read-only sub-aggregates
// (page ledger, OCR targets) keep their own short TTL caches.
const STATUS_TTL_MS = 0
const LEDGER_TTL_MS = 30000
const OCR_SCAN_TTL_MS = 30000
let STATUS_GEN = 0

function invalidateStatusCaches() {
  STATUS_GEN += 1
  STATUS_CACHE.at = 0
  STATUS_CACHE.payload = null
  LEDGER_CACHE.at = 0
  LEDGER_CACHE.value = null
  OCR_SCAN_CACHE.at = 0
  OCR_SCAN_CACHE.value = null
}

async function statusCached(root) {
  const now = Date.now()
  if (STATUS_CACHE.root === root && STATUS_CACHE.payload !== null && now - STATUS_CACHE.at < STATUS_TTL_MS) return STATUS_CACHE.payload
  if (STATUS_CACHE.root === root && STATUS_CACHE.inflight !== null) return STATUS_CACHE.inflight
  const gen = STATUS_GEN
  const promise = statusPayload(root).then(payload => {
    if (gen === STATUS_GEN) {
      STATUS_CACHE.root = root
      STATUS_CACHE.at = Date.now()
      STATUS_CACHE.payload = payload
    }
    STATUS_CACHE.inflight = null
    return payload
  }, error => {
    STATUS_CACHE.inflight = null
    throw error
  })
  STATUS_CACHE.root = root
  STATUS_CACHE.inflight = promise
  return promise
}

async function cachedLedger(root, index) {
  const now = Date.now()
  if (LEDGER_CACHE.root === root && LEDGER_CACHE.value !== null && now - LEDGER_CACHE.at < LEDGER_TTL_MS) return LEDGER_CACHE.value
  if (LEDGER_CACHE.root === root && LEDGER_CACHE.inflight !== null) return LEDGER_CACHE.inflight
  const gen = STATUS_GEN
  const promise = coverageLedger(root, index).then(value => {
    if (gen === STATUS_GEN) {
      LEDGER_CACHE.root = root
      LEDGER_CACHE.at = Date.now()
      LEDGER_CACHE.value = value
    }
    LEDGER_CACHE.inflight = null
    return value
  }, error => {
    LEDGER_CACHE.inflight = null
    throw error
  })
  LEDGER_CACHE.root = root
  LEDGER_CACHE.inflight = promise
  return promise
}

async function cachedOcrScan(root, index) {
  const now = Date.now()
  if (OCR_SCAN_CACHE.root === root && OCR_SCAN_CACHE.value !== null && now - OCR_SCAN_CACHE.at < OCR_SCAN_TTL_MS) return OCR_SCAN_CACHE.value
  if (OCR_SCAN_CACHE.root === root && OCR_SCAN_CACHE.inflight !== null) return OCR_SCAN_CACHE.inflight
  const gen = STATUS_GEN
  const promise = scanOcrTargets({ root, index }).then(value => {
    if (gen === STATUS_GEN) {
      OCR_SCAN_CACHE.root = root
      OCR_SCAN_CACHE.at = Date.now()
      OCR_SCAN_CACHE.value = value
    }
    OCR_SCAN_CACHE.inflight = null
    return value
  }, error => {
    OCR_SCAN_CACHE.inflight = null
    throw error
  })
  OCR_SCAN_CACHE.root = root
  OCR_SCAN_CACHE.inflight = promise
  return promise
}

/** Persist only non-secret panel settings; the key lives in the OS credential store. */
async function persistPanel(root) {
  const legacyPlainKey = PANEL.data.cloud.legacy_plain_key === true
  const payload = {
    provider: PANEL.data.provider,
    model: PANEL.data.model,
    learning: {
      // null = follow the plugin config `learning.maxWorkers`; a number is a panel
      // override, always 1–6.
      max_workers: Number.isSafeInteger(PANEL.data.learning?.max_workers) ? PANEL.data.learning.max_workers : null,
    },
    cloud: {
      baseURL: PANEL.data.cloud.baseURL,
      model: PANEL.data.cloud.model,
      has_key: String(PANEL.data.cloud.apiKey ?? '') !== '',
      key_ref: 'cloud',
      // A failed migration must not be erased by an unrelated save: keep the old
      // value so the user can retry, and let export refuse until it is resolved.
      ...(legacyPlainKey ? { apiKey: PANEL.data.cloud.apiKey, legacy_plain_key: true } : {}),
    },
  }
  await writeAtomic(PANEL.file, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/**
 * Load panel settings, migrating any legacy plaintext key into the credential store.
 * If migration fails the plaintext is NOT silently dropped: the panel reports the
 * reason and export refuses to package the library until it is resolved.
 */
async function loadPanelConfig(root) {
  PANEL.file = path.join(root, 'config', 'panel.json')
  const stored = await readJson(PANEL.file)
  const cloud = stored?.cloud ?? {}
  let apiKey = ''
  let credentialError = null
  let legacyPlainKey = false
  let migrated = false
  const legacy = String(cloud.apiKey ?? '')
  if (legacy !== '') {
    const written = await storeSecret(root, legacy, 'cloud')
    if (written.ok) {
      apiKey = legacy
      migrated = true
    } else {
      apiKey = legacy
      legacyPlainKey = true
      credentialError = `旧明文密钥无法迁入系统凭据存储：${written.reason}`
    }
  } else if (cloud.has_key === true || (await hasSecret(root, 'cloud'))) {
    const loaded = await loadSecret(root, 'cloud')
    if (loaded.ok) apiKey = loaded.secret
    else credentialError = `无法从系统凭据存储读取密钥：${loaded.reason}`
  }
  PANEL.data = {
    provider: stored?.provider === 'openai' ? 'openai' : 'ollama',
    model: String(stored?.model ?? ''),
    learning: {
      max_workers: Number.isSafeInteger(stored?.learning?.max_workers) && stored.learning.max_workers >= 1 && stored.learning.max_workers <= 6
        ? stored.learning.max_workers
        : null,
    },
    cloud: {
      baseURL: String(cloud.baseURL ?? PANEL.data.cloud.baseURL),
      apiKey,
      model: String(cloud.model ?? PANEL.data.cloud.model),
      credential_error: credentialError,
      legacy_plain_key: legacyPlainKey,
      secure_store: secureStoreSupported(),
    },
  }
  if (stored !== undefined && (migrated || legacyPlainKey)) {
    if (migrated) await persistPanel(root)
    else {
      // Keep the file for a retry, but mark it so export refuses to leak it.
      await writeAtomic(PANEL.file, `${JSON.stringify({ ...stored, cloud: { ...cloud, has_key: true, key_ref: 'cloud', legacy_plain_key: true } }, null, 2)}\n`)
    }
  }
  return PANEL.data
}

/** Save panel settings; a non-empty apiKey is encrypted first, never written plain. */
async function savePanelConfig(root, patch) {
  const cloudPatch = patch?.cloud ?? {}
  let apiKey = PANEL.data.cloud.apiKey
  const replacingKey = typeof cloudPatch.apiKey === 'string' && cloudPatch.apiKey !== ''
  if (replacingKey) {
    const written = await storeSecret(root, cloudPatch.apiKey, 'cloud')
    if (!written.ok) throw new Error(`无法安全保存 API Key（${written.reason}）；为避免明文落盘，已拒绝保存`)
    apiKey = cloudPatch.apiKey
  }
  PANEL.data = {
    ...PANEL.data,
    ...patch,
    cloud: {
      ...PANEL.data.cloud,
      ...cloudPatch,
      apiKey,
      // Only a successful key write clears a legacy/error state; an unrelated save
      // (e.g. auto-selecting a local model) must not erase the pending plaintext key.
      credential_error: replacingKey ? null : (PANEL.data.cloud.credential_error ?? null),
      legacy_plain_key: replacingKey ? false : PANEL.data.cloud.legacy_plain_key === true,
    },
  }
  if (!replacingKey && patch?.cloud?.apiKey === '') {
    // Explicit empty means "keep the stored secret"; only revoke clears it.
    PANEL.data.cloud.apiKey = apiKey
  }
  await persistPanel(root)
  return PANEL.data
}

/**
 * The chat function + label for the panel's currently selected model.
 *
 * This goes through the same resolver the in-session tools use
 * (`lib/learn/model-route.js`), so "the model I picked in the panel" and "the model a
 * session learns with" cannot drift apart again. The panel's own key is passed in
 * directly: it was just saved, and re-decrypting it would add a failure mode without
 * proving anything.
 */
async function selectedModel(root, choice = PANEL.data) {
  const override = choice.provider === 'openai'
    ? { provider: 'openai', model: String(choice.cloud?.model ?? '').trim(), baseURL: String(choice.cloud?.baseURL ?? '').trim() }
    : { provider: 'ollama', model: String(choice.model ?? '').trim(), endpoint: MODEL.endpoint }
  if (override.model === '') throw new Error(choice.provider === 'openai' ? '还没有填写云端模型名' : '还没有选择本地模型')
  const { resolveLearningRoute } = await import('../lib/learn/model-route.js')
  const route = await resolveLearningRoute({
    root,
    config,
    override,
    resolveSecret: async () => (String(choice.cloud?.apiKey ?? '') !== ''
      ? { ok: true, secret: choice.cloud.apiKey }
      : { ok: false, reason: '还没有填写云端 API key' }),
  })
  if (route.ok !== true) throw new Error(route.message)
  return { provider: route.provider, label: route.label, chat: route.chat, source: route.source }
}

/**
 * Effective learning concurrency: panel override → plugin config → 4.
 * The panel value is persisted in `config/panel.json`; the plugin config stays the
 * authority when no override exists.
 */
function effectiveMaxWorkers() {
  const override = PANEL.data.learning?.max_workers
  if (Number.isSafeInteger(override) && override >= 1 && override <= 6) return override
  const configured = config?.learning?.maxWorkers
  return Number.isSafeInteger(configured) ? Math.max(1, Math.min(6, configured)) : 4
}

/** True when a learning job is actively writing (recovered stale markers excluded). */
async function learningBusy(root) {
  await recoverJobs(root).catch(() => {})
  const job = await latestJob(root).catch(() => null)
  return job !== null && job !== undefined && ACTIVE_STATUSES.includes(job.status)
}

/* ------------------------------------------------------------------- paging */

/** Allowed page sizes: a free-form size would let a client ask for "everything". */
// Paging/validation helpers live in lib/panel/paging.js so they can be tested
// directly and reused by any future list endpoint.

/**
 * What the learning job is doing right now, in user words.
 *
 * Distinguishing "starting" / "claiming" / "reading" / "waiting for the model" /
 * "nothing to learn" is the whole point: "worker is slow" was never actionable.
 */
function dispatcherView(job, timeline, extra = {}) {
  const milestones = computeMilestones(timeline)
  const running = extra.runningChapters ?? []
  const queued = extra.queuedAll ?? []
  // Live dispatch state is written by the runner, not inferred here. When it says the
  // job is waiting for a specific resource, that sentence wins: "running" without a
  // reason is exactly the state the user reported as a hang.
  const live = extra.liveDispatch === undefined || extra.liveDispatch === null
    ? null
    : dispatchView(extra.liveDispatch)
  let stage = 'idle'
  let text = '当前没有学习任务'
  const status = job?.status ?? null
  if (status === 'queued') {
    stage = 'starting'
    text = '学习任务已保存，正在启动学习引擎'
  } else if (job?.running === true || ['running', 'cancel_requested'].includes(status)) {
    if (running.length > 0) {
      const first = running[0]
      stage = 'reading'
      text = `正在理解《${first.book_title ?? '未命名书籍'}》的「${first.chapter_title ?? first.chapter_id ?? '章节'}」`
    } else if (live !== null && live.dispatch_wait_reason !== 'none' && live.dispatch_wait_reason !== 'no_eligible_work') {
      stage = 'waiting'
      text = live.dispatch_wait_sentence ?? '正在等待资源释放'
    } else if (queued.length > 0) {
      stage = 'claiming'
      text = `正在领取章节（本轮还有 ${queued.length} 章排队）`
    } else if (live !== null && (live.eligible_chapters ?? 0) > 0) {
      stage = 'claiming'
      text = `有 ${live.eligible_chapters} 章可以学习，正在领取`
    } else {
      stage = 'waiting'
      text = live?.dispatch_wait_sentence ?? '当前没有符合条件的待学习章节'
    }
  } else if (job?.needs_recovery === true) {
    stage = 'needs_recovery'
    text = '上次学习被中断，可以继续（已完成章节保留）'
  } else if (status === 'completed') {
    stage = 'done'
    text = '上一轮学习已完成'
  } else if (status === 'cancelled') {
    stage = 'cancelled'
    text = '上一轮学习已停止，已完成章节保留'
  } else if (status === 'failed') {
    stage = 'failed'
    text = '上一轮学习失败，可查看原因后继续'
  }
  return {
    stage,
    text,
    // Configured value is known even without a job (it is a setting); the active
    // count is only meaningful while a job runs.
    workers_configured: job?.max_workers ?? extra.configured ?? null,
    workers_active: job?.workers_active ?? 0,
    workers_waiting: live?.workers_waiting ?? 0,
    running_chapters: running.length,
    queued_chapters: queued.length,
    milestones: milestones.stages,
    total_ms: milestones.total_ms,
    timeline: Array.isArray(timeline) ? timeline.slice(-40) : [],
    // Derived scheduling health: healthy | waiting | stalled_suspected | recovery_required
    dispatch_health: live?.dispatch_health ?? null,
    dispatch_wait_reason: live?.dispatch_wait_reason ?? null,
    dispatch_wait_ms: live?.dispatch_wait_ms ?? null,
    dispatch_wait_since: live?.dispatch_wait_since ?? null,
    dispatch_last_progress_at: live?.dispatch_last_progress_at ?? null,
    dispatch_diagnostic_code: live?.dispatch_diagnostic_code ?? null,
    dispatch_wait_sentence: live?.dispatch_wait_sentence ?? null,
    eligible_chapters: live?.eligible_chapters ?? null,
    claim_attempts: live?.claim_attempts ?? null,
    claim_successes: live?.claim_successes ?? null,
    claim_blocked_by_lock: live?.claim_blocked_by_lock ?? null,
    waiting_resource_type: live?.waiting_resource_type ?? null,
    waiting_resource_key: live?.waiting_resource_key ?? null,
    waiting_owner_type: live?.waiting_owner_type ?? null,
    waiting_owner_job_id: live?.waiting_owner_job_id ?? null,
    next_step: describeNextStep(stage, live),
  }
}

/**
 * Plain-language next step. Recovery advice must never tell the user to delete a lock
 * file: an active holder's lock is not a stale artefact.
 */
function describeNextStep(stage, live) {
  if (live?.dispatch_health === 'stalled_suspected') {
    return '已超过 30 秒没有领取进展：成果已保留，请查看“技术详情”里的诊断快照；不要手动删除锁文件。'
  }
  if (live?.dispatch_health === 'waiting') {
    return '正在等待资源释放，系统会自动重试；无需取消任务，也不会重复调用模型。'
  }
  if (stage === 'waiting' && (live?.eligible_chapters ?? 0) === 0) {
    return '确实没有可学习章节：其余章节已学习、需复核、尚未完成 OCR 或不符合学习条件。'
  }
  if (stage === 'done') return '可以直接开始下一轮学习。'
  return null
}

/* --------------------------------------------------------------- knowledge base */

async function ensureKbReady(root) {
  await ensureLayout(root)
  await ensureKb(root)
  // Copy the six discipline protocols on first use, never overwriting user edits.
  const protocolDir = path.join(ROOT_DIR, 'config-templates', 'protocols')
  for (const entry of await fs.readdir(protocolDir).catch(() => [])) {
    if (!entry.endsWith('.md')) continue
    const target = layout(root).protocol(entry.replace(/\.md$/, ''))
    if (await exists(target)) continue
    const text = await readText(path.join(protocolDir, entry))
    if (text !== undefined) await writeAtomic(target, text)
  }
  return root
}

async function statusPayload(root) {
  const index = await openIndex(root)
  try {
    // Completion is defined once, in lib/learning/state.js, and reused here: the
    // panel must never disagree with hkb_status about how far a book has got.
    const covered = coverage(index)
    const coverageByBook = new Map(covered.books.map(book => [book.book_id, book]))
    const books = index.listBooks().map(book => {
      const chapters = index.listChapters(book.book_id)
      const audit = auditChapters(chapters)
      const summary = coverageByBook.get(book.book_id)
      return {
        book_id: book.book_id,
        title: book.title,
        discipline: book.primary_discipline ?? null,
        edition: book.edition ?? null,
        chapters: audit.total,
        learnable: audit.learnable,
        learned: audit.learned,
        pending: audit.pending,
        invalid: audit.invalid,
        invalid_reasons: audit.invalid_reasons,
        analyzed: audit.by_state.analyzed ?? 0,
        done: audit.by_state.qa_passed ?? 0,
        completion: Math.round((summary?.completion ?? 0) * 100),
      }
    })
    const items = index.listItems({})
    const cards = items.slice(0, 10).map(card => ({
      id: card.id,
      type: card.type,
      title: card.title,
      review_status: card.review_status,
      confidence: card.confidence,
      model: (card.tags ?? []).find(tag => String(tag).startsWith('model:'))?.slice(6) ?? null,
      updated_at: card.updated_at,
    }))
    // 未学章节 is what the learning queue can still pick up; 无效章节 (cover, copyright,
    // blank, unparsable) is reported apart so the two are never added together.
    const totals = books.reduce((sum, book) => ({
      chapters: sum.chapters + book.chapters,
      learnable: sum.learnable + book.learnable,
      learned: sum.learned + book.learned,
      pending: sum.pending + book.pending,
      invalid: sum.invalid + book.invalid,
    }), { chapters: 0, learnable: 0, learned: 0, pending: 0, invalid: 0 })
    const invalidReasons = {}
    for (const book of books) {
      for (const [reason, count] of Object.entries(book.invalid_reasons ?? {})) {
        invalidReasons[reason] = (invalidReasons[reason] ?? 0) + count
      }
    }
    const jobState = await panelJob(root)
    const probe = await embeddingProbe()
    const embedding = await detectEmbeddingState({ root, index, config, probe })
    // OCR work is counted per *page*, not per "short chapter": a 260-page chapter
    // whose first 120 pages produced text still has 140 pages to unlock.
    const ocrScan = await cachedOcrScan(root, index).catch(() => ({ books: [], book_count: 0, chapters: 0, pages: 0, uncovered_pages: 0 }))
    const scannedChapters = ocrScan.chapters
    const scannedList = ocrScan.books
      .map(entry => ({ book_id: entry.book_id, title: entry.title, chapters: entry.chapters.length, pages: entry.chapters.reduce((sum, chapter) => sum + (chapter.missing_pages ?? 0), 0) + (entry.uncovered_pages ?? 0) }))
      .sort((a, b) => b.pages - a.pages)
    const waitingBooks = books
      .filter(book => (book.pending ?? 0) > 0)
      .sort((a, b) => b.pending - a.pending)
      .map(book => ({ book_id: book.book_id, title: book.title, pending: book.pending, learned: book.learned, learnable: book.learnable }))
    const jobChapters = Array.isArray(jobState.chapters) ? jobState.chapters : []
    const runningChapters = jobChapters
      .filter(entry => entry.status === 'running')
      .map(entry => ({ book_id: entry.book_id ?? null, book_title: entry.book_title ?? null, chapter_id: entry.chapter_id ?? null, chapter_title: entry.chapter_title ?? null }))
    const settled = new Set(jobChapters.filter(entry => ['completed', 'failed', 'skipped', 'already_learned', 'cancelled'].includes(entry.status)).map(entry => entry.chapter_id))
    const queuedAll = (jobState.planned ?? [])
      .filter(entry => settled.has(entry.chapter_id) !== true && runningChapters.some(running => running.chapter_id === entry.chapter_id) !== true)
      .map(entry => ({ book_id: entry.book_id ?? null, book_title: entry.book_title ?? null, chapter_id: entry.chapter_id ?? null, chapter_title: entry.chapter_title ?? null }))
    const queuedChapters = queuedAll.slice(0, 12)
    const vision = await detectVisionRouter()
    // Live dispatch state comes from the runner (single source of truth), never from
    // UI-side inference. `dispatch` keeps the timeline view for backwards compatibility.
    const liveDispatch = latestDispatchState('learning')
    const liveOcrDispatch = latestDispatchState('ocr')
    const dispatch = dispatcherView(jobState, jobState.timeline, { runningChapters, queuedAll, configured: effectiveMaxWorkers(), liveDispatch })
    // Latest durable OCR job + page ledger (coverage proof for "全部解锁").
    const latestOcrJob = (await ocrJobs.listOcrJobs(root, { limit: 1 }).catch(() => ({ items: [] }))).items[0] ?? null
    const ocrLedger = await cachedLedger(root, index).catch(() => null)
    // Noise: the recycle bin is a view over the authoritative per-book files.
    const noiseBin = await listRecycleBin(root, index, { limit: 1 }).catch(() => ({ total: 0, items: [] }))
    let noiseCandidates = 0
    for (const book of books) {
      const states = await readPageStates(root, book.book_id).catch(() => new Map())
      for (const state of states.values()) if (state.content_classification === 'noise_candidate') noiseCandidates += 1
    }
    return {
      ok: true,
      kb_root: root,
      root_canonical: canonicalPath(root),
      root_source: PANEL_SOURCE,
      kb_id: (await readJson(layout(root).config))?.kb_id ?? null,
      model: MODEL.name,
      ollama: MODEL.endpoint,
      counts: {
        books: books.length,
        chapters: totals.chapters,
        cards: items.length,
        learned: totals.learned,
        pending: totals.pending,
        invalid: totals.invalid,
        learnable: totals.learnable,
        invalid_reasons: invalidReasons,
        scanned: scannedChapters,
        scanned_pages: ocrScan.pages,
        scanned_books: ocrScan.book_count,
        scanned_list: scannedList,
      },
      ocr: {
        ...OCR,
        job: latestOcrJob,
        // Same rule as learning: the runner publishes the reason it is waiting.
        // A vision plan that is waiting for the session agent is *not* "running OCR".
        dispatch: liveOcrDispatch !== null
          ? dispatchView(liveOcrDispatch)
          : (OCR.mode === 'vision-plan'
            ? {
              dispatch_health: 'waiting',
              dispatch_wait_reason: 'agent_session',
              dispatch_wait_ms: null,
              dispatch_wait_since: null,
              dispatch_wait_sentence: '正在等待会话智能体完成视觉转写；OCR 未在执行',
              dispatch_diagnostic_code: 'VISION_PLAN_WAITING_FOR_AGENT',
            }
            : null),
        ledger: ocrLedger === null ? null : { total_pdf_pages: ocrLedger.total_pdf_pages, target_pages: ocrLedger.target_pages, buckets: ocrLedger.buckets, equation_ok: ocrLedger.equation_ok, conclusion: ocrLedger.conclusion },
        targets: { books: ocrScan.book_count, chapters: ocrScan.chapters, pages: ocrScan.pages, uncovered_pages: ocrScan.uncovered_pages },
        vision_router: { available: vision.available, version: vision.version, hint: describeVisionRouter(vision) },
      },
      noise: { recycle_total: noiseBin.total, candidate_total: noiseCandidates },
      books,
      cards,
      model_choice: { provider: PANEL.data.provider, model: PANEL.data.provider === 'openai' ? PANEL.data.cloud.model : PANEL.data.model, cloud_configured: String(PANEL.data.cloud.apiKey ?? '') !== '', cloud_credential_error: PANEL.data.cloud.credential_error ?? null, cloud_legacy_plain_key: PANEL.data.cloud.legacy_plain_key === true, secure_store: PANEL.data.cloud.secure_store === true },
      job: jobState,
      queue_requested: jobState.running,
      learning: {
        max_workers: effectiveMaxWorkers(),
        max_workers_range: [1, 6],
        panel_override: Number.isSafeInteger(PANEL.data.learning?.max_workers) ? PANEL.data.learning.max_workers : null,
        active_workers: jobState.workers_active ?? latestLiveTrace()?.workers?.active ?? 0,
        leases: jobState.job_id === null ? null : await leaseStats(root, jobState.job_id).catch(() => null),
        perf: latestLiveTrace(),
        // Weighted completion from chapter states (analyzed 0.75, qa_passed 1).
        completion: Math.round((covered.completion ?? 0) * 100),
        completion_counts: { learnable: totals.learnable, learned: totals.learned, pending: totals.pending, invalid: totals.invalid },
        waiting_books: waitingBooks,
        running_chapters: runningChapters,
        queued_chapters: queuedChapters,
        queued_total: queuedAll.length,
        dispatch,
        dispatch_live: liveDispatch === null ? null : dispatchView(liveDispatch),
        // Lock manager diagnostics: who holds what now, and the observed wait/hold
        // distributions. Keys are sanitised by dispatch.sanitizeResourceKey elsewhere;
        // the raw lock snapshot exposes kinds and labels only.
        locks: lockStats(),
        vision_router: { available: vision.available, version: vision.version, hint: describeVisionRouter(vision) },
      },
      embedding,
    }
  } finally {
    index.close?.()
  }
}

/* ---------------------------------------------------------------- import / learn */

async function importFile(root, filePath, discipline, edition) {
  const index = await openIndex(root)
  try {
    const report = await importBooks({ root, config, index, options: { path: filePath, discipline: discipline || undefined, edition: edition || undefined } })
    const imported = report.results ?? []
    return { ok: report.ok !== false, imported: imported.length, results: imported.map(item => ({ file: item.file, ok: item.ok, book_id: item.book_id, title: item.title, chapters: item.chapters, warnings: item.warnings })) }
  } finally {
    index.close?.()
  }
}

const JOB = { running: false, requested: 0, model: null, startedAt: null, finishedAt: null, total: 0, done: 0, results: [], log: [], error: null, current: null, phase: null }
const OCR = {
  running: false,
  // `mode` is what is actually happening: local OCR executes, vision only plans
  // page images for the agent session to transcribe.
  mode: null,
  engine: null,
  requested_engine: null,
  fallback_reason: null,
  scope: 'all',
  startedAt: null,
  finishedAt: null,
  pages: 0,
  chapters: 0,
  total_chapters: 0,
  scanned_books: 0,
  log: [],
  error: null,
  result: null,
  plan: null,
  vision: { available: false, version: null, hint: null },
}

/**
 * OCR-unlock scanned chapters in the background.
 *
 * Scope `all` walks every pending chapter once (no 40-page restarts); scope
 * `batch` keeps the old per-book budget for people who want small runs.
 *
 * Engine `vision` renders pages and writes a transcription plan instead of
 * recognising them locally, because `vision_ocr` lives in the agent session. When
 * dsh-vision-router is not installed the request falls back to local OCR and says
 * so in `fallback_reason`.
 *
 * @param {string} root knowledge base root.
 * @param {object} options `{ scope, engine, maxPages, books, pagesPerChapter }`.
 */
async function startOcr(root, options = {}) {
  const detection = await detectVisionRouter()
  const resolved = resolveOcrEngine(options.engine, detection)
  const scope = options.scope === 'batch' ? 'batch' : 'all'
  const maxPages = Number.isSafeInteger(options.maxPages) ? Math.max(1, Math.min(400, options.maxPages)) : 40
  const books = Number.isSafeInteger(options.books) ? Math.max(1, Math.min(10, options.books)) : 2
  const pagesPerChapter = Number.isSafeInteger(options.pagesPerChapter) ? Math.max(1, Math.min(120, options.pagesPerChapter)) : 120
  const vision = { available: detection.available, version: detection.version, hint: describeVisionRouter(detection) }

  // Local OCR runs as a durable, resumable job. The HTTP request only persists it and
  // returns the job id; nothing in this handler waits for pages to be recognised.
  if (resolved.mode !== 'plan') {
    const index = await openIndex(root)
    try {
      const started = await startOcrJob({ root, index, config }, {
        scope,
        engine: resolved.engine === 'vision' ? 'windows' : 'windows',
        dpi: config?.ocr?.unlockDpi,
        bookIds: Array.isArray(options.books) ? options.books : undefined,
      })
      if (started.ok !== true) {
        return {
          ok: false,
          message: started.message ?? 'OCR 任务未能启动',
          code: started.code,
          ocr_job_id: started.job_id ?? null,
          existing: started.job ?? null,
          mode: 'local-ocr',
          engine: resolved.engine,
          scope,
          vision,
        }
      }
      invalidateOcrTargetCache(root)
      invalidateStatusCaches()
      return {
        ok: true,
        accepted: true,
        mode: 'local-ocr',
        engine: resolved.engine,
        requested_engine: resolved.requested,
        scope,
        fallback_reason: resolved.reason,
        ocr_job_id: started.job_id,
        job: started.job ?? null,
        vision,
        note: `已创建持久化 OCR 任务 ${started.job_id}：逐页处理、每页写检查点，可暂停/继续；完成状态由页数账本判定，不以“接口返回成功”为准`,
      }
    } finally {
      index.close?.()
    }
  }

  // Vision branch: render pages and hand a transcription plan to the agent session.
  if (OCR.running) return { ok: false, message: '已有视觉转写计划在生成' }
  OCR.running = true
  OCR.mode = resolved.mode
  OCR.engine = resolved.engine
  OCR.requested_engine = resolved.requested
  OCR.fallback_reason = resolved.reason
  OCR.scope = scope
  OCR.startedAt = new Date().toISOString()
  OCR.finishedAt = null
  OCR.pages = 0
  OCR.chapters = 0
  OCR.total_chapters = 0
  OCR.scanned_books = 0
  OCR.log = []
  OCR.error = null
  OCR.result = null
  OCR.plan = null
  OCR.vision = vision
  ;(async () => {
    const index = await openIndex(root)
    try {
      const progress = event => {
        if (event.phase === 'render') {
          OCR.pages += 1
          OCR.log.push(`渲染待转写页：第 ${event.page} 页`)
        } else if (event.phase === 'ocr') {
          OCR.pages += 1
          OCR.log.push(`OCR 第 ${event.page}/${event.total} 页`)
        } else if (event.phase === 'chapter_done') {
          OCR.chapters += 1
          const label = event.book_title ? `《${event.book_title}》` : ''
          OCR.log.push(`${label}章节 ${String(event.chapter_id ?? '').slice(-8)}：${event.status}（${event.text_chars} 字）`)
        }
        if (OCR.log.length > 200) OCR.log = OCR.log.slice(-200)
      }
      const plan = await buildVisionPlan(
        { root, index, config },
        {
          maxBooks: Number.isSafeInteger(options.books) ? Math.max(1, Math.min(10, options.books)) : 5,
          minChars: 200,
          onProgress: progress,
        },
      )
      OCR.plan = { plan_path: plan.plan_path, pages: plan.pages.length, skipped: plan.skipped?.length ?? 0 }
      OCR.result = { mode: 'vision-plan', pages_rendered: plan.pages_rendered, skipped: plan.skipped ?? [], instructions: plan.instructions }
      OCR.finishedAt = new Date().toISOString()
      OCR.log.push(`视觉转写任务已生成：${plan.pages.length} 页待转写（计划：${plan.plan_path}）`)
    } catch (error) {
      OCR.error = String(error?.message ?? error)
      OCR.finishedAt = new Date().toISOString()
    } finally {
      OCR.running = false
      index.close?.()
    }
  })()
  return {
    ok: true,
    accepted: true,
    mode: resolved.mode,
    engine: resolved.engine,
    requested_engine: resolved.requested,
    scope,
    fallback_reason: resolved.reason,
    max_pages: scope === 'batch' ? maxPages : null,
    books,
    vision,
    note: '视觉 OCR：正在渲染页面并生成转写计划；渲染完成后由会话智能体用 vision_ocr 转写并写回',
  }
}



async function startLearn(root, count, maxWorkers) {
  let model
  try {
    model = await selectedModel(root)
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
  const submitted = await submitAutoLearn(
    { root, config, chat: model.chat, modelLabel: model.label, provider: model.provider },
    { count, provider: model.provider, modelLabel: model.label, maxWorkers },
  )
  if (submitted.accepted !== true) {
    return { ok: false, message: submitted.message ?? '已有学习任务在跑', existing: submitted.existing }
  }
  return { ok: true, submitted, job: await panelJob(root) }
}

/** Panel view of the durable job record (the in-memory JOB is no longer the truth). */
async function panelJob(root) {
  const job = await latestJob(root).catch(() => null)
  if (job === null || job === undefined) {
    return { running: false, status: null, job_id: null, total: 0, done: 0, failed: 0, log: [], current: null, error: null, finishedAt: null, needs_recovery: false, timeline: [], workers_active: 0, max_workers: null }
  }
  const summary = jobSummary(job)
  return {
    running: ACTIVE_STATUSES.includes(job.status),
    status: job.status,
    job_id: job.job_id,
    total: job.total ?? 0,
    done: job.done ?? 0,
    failed: job.failed ?? 0,
    skipped: job.skipped ?? 0,
    log: summary.log ?? [],
    current: job.current ?? null,
    // The full chapter list (book/chapter titles + status) is what lets the panel
    // say which chapters are being learned and which are still queued.
    chapters: Array.isArray(job.chapters) ? job.chapters.slice(-60) : [],
    planned: Array.isArray(job.planned) ? job.planned.slice(0, 40) : [],
    created_at: job.created_at ?? null,
    started_at: job.started_at ?? null,
    // Dispatch evidence: ten milestones with timestamps + the live worker count.
    timeline: Array.isArray(job.timeline) ? job.timeline : [],
    workers_active: job.workers_active ?? 0,
    max_workers: job.max_workers ?? job.request?.max_workers ?? null,
    error: job.last_error ?? null,
    finishedAt: job.finished_at ?? null,
    needs_recovery: job.needs_recovery === true,
  }
}

/* --------------------------------------------------------------------- multipart */

function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '')
  if (match === null) return []
  const boundary = `--${match[1] ?? match[2]}`
  const parts = []
  const raw = buffer.toString('latin1')
  // Multipart headers are UTF-8 bytes but the preview string above is latin1, so a
  // Chinese filename arrives as mojibake unless it is decoded back.
  const decodeHeader = value => Buffer.from(String(value ?? ''), 'latin1').toString('utf8')
  const segments = raw.split(boundary)
  for (const segment of segments) {
    if (segment === '' || segment === '--\r\n' || segment.startsWith('--')) continue
    const headerEnd = segment.indexOf('\r\n\r\n')
    if (headerEnd < 0) continue
    const headerText = segment.slice(0, headerEnd)
    const bodyText = segment.slice(headerEnd + 4, segment.lastIndexOf('\r\n'))
    const nameMatch = /name="([^"]+)"/i.exec(headerText)
    const fileMatch = /filename="([^"]*)"/i.exec(headerText)
    const decodedHeader = decodeHeader(headerText)
    const decodedFile = /filename="([^"]*)"/i.exec(decodedHeader)
    parts.push({
      name: decodeHeader(nameMatch?.[1] ?? ''),
      filename: decodedFile?.[1] ?? decodeHeader(fileMatch?.[1] ?? ''),
      data: Buffer.from(bodyText, 'latin1'),
      headers: decodedHeader,
    })
  }
  return parts
}

/* ------------------------------------------------------------------------- HTTP */

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>人文社科知识库 · 控制面板</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#1b1d21;--card:#fff;--border:#e3e6ea;--thbg:#f1f3f5;--muted:#8a919b;--bar:rgba(120,130,145,.2);--inbg:#fff;--inborder:#d7dbe0}
:root[data-theme="dark"]{--bg:#16181c;--fg:#e6e8eb;--card:#1e2126;--border:#2b3038;--thbg:#23272e;--muted:#9aa3ad;--bar:rgba(255,255,255,.14);--inbg:#262a31;--inborder:#39404a}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#16181c;--fg:#e6e8eb;--card:#1e2126;--border:#2b3038;--thbg:#23272e;--muted:#9aa3ad;--bar:rgba(255,255,255,.14);--inbg:#262a31;--inborder:#39404a}}
body{margin:0;padding:24px;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg)}
:root[data-embed="sidebar"] body{padding:12px;font-size:13px}
:root[data-embed="sidebar"] h1{font-size:16px}
:root[data-embed="sidebar"] .panel{padding:10px;margin-bottom:10px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px;padding-bottom:6px;border-bottom:1px solid var(--border)}
.muted{color:var(--muted)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.banner{margin-top:10px;padding:10px 12px;border-radius:8px;border:1px solid transparent;font-weight:600}
.banner.ok{background:rgba(46,160,67,.14);border-color:rgba(46,160,67,.5);color:#1a7f37}
:root[data-theme="dark"] .banner.ok{color:#7ee2a8}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]) .banner.ok{color:#7ee2a8}}
.banner.err{background:rgba(180,35,24,.12);border-color:rgba(180,35,24,.45);color:#b42318}
:root[data-theme="dark"] .banner.err{color:#ffb4a9}
.banner.warn{background:rgba(214,150,20,.14);border-color:rgba(214,150,20,.45);color:#8a5b00}
:root[data-theme="dark"] .banner.warn{color:#f0c25e}
.queue{margin-top:10px;padding:10px;border:1px dashed var(--inborder);border-radius:8px}
.queue b{display:block;margin:4px 0 2px}
.queue .row{font-size:13px;margin:2px 0}
.queue .row .tag{margin-right:6px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:12px}.card .n{font-size:22px;font-weight:600;display:block}.card .k{color:var(--muted);font-size:12px}
.panel{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:14px;margin-bottom:12px}
input,select,button{font:inherit;padding:7px 10px;border-radius:8px;border:1px solid var(--inborder);background:var(--inbg);color:var(--fg)}
button{cursor:pointer}button.primary{background:#2f6feb;color:#fff;border-color:#2f6feb}button.primary:disabled{opacity:.5;cursor:not-allowed}
table{width:100%;border-collapse:collapse;font-size:13px;background:var(--card)}th,td{padding:6px 8px;border-top:1px solid var(--border);text-align:left}th{background:var(--thbg)}
.bar{height:8px;border-radius:999px;background:var(--bar);overflow:hidden}.bar span{display:block;height:100%;background:#4f7cd1;transition:width .3s}
pre{background:#0f1115;color:#c9d1d9;padding:10px;border-radius:8px;max-height:260px;overflow:auto;font-size:12px;white-space:pre-wrap}
.tag{display:inline-block;padding:1px 7px;border-radius:999px;background:var(--bar);font-size:12px}
.tablewrap{overflow-x:auto}
.pager{display:flex;gap:8px;align-items:center;margin-top:8px;font-size:12px;color:var(--muted);flex-wrap:wrap}
.pager button{padding:3px 10px;font-size:12px}
.pager button:disabled{opacity:.45;cursor:not-allowed}
.mini{display:inline-block;width:64px;height:6px;margin-right:6px;border-radius:999px;background:var(--bar);overflow:hidden;vertical-align:middle}
.mini span{display:block;height:100%;background:#4f7cd1}
.modal-backdrop{position:fixed;inset:0;z-index:60;background:rgba(12,14,18,.55);display:flex;align-items:center;justify-content:center;padding:20px}
.modal{background:var(--card);color:var(--fg);border:1px solid var(--border);border-radius:12px;width:min(900px,100%);max-height:calc(100vh - 40px);overflow:auto;padding:16px;box-shadow:0 24px 64px rgba(0,0,0,.35)}
.modal-head{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.modal-head b{font-size:15px}
.modal-head .spacer{margin-left:auto}
.modal-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
.modal textarea{width:100%;height:300px;margin-top:8px;font-family:ui-monospace,Consolas,monospace;font-size:13px}
</style>
<script>try{var q=new URLSearchParams(location.search);var t=q.get('theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t;if(q.get('embed')==='sidebar')document.documentElement.dataset.embed='sidebar';}catch(e){}</script></head><body>
<h1>人文社科知识库 · 控制面板</h1>
<p class="muted">本机运行 · <span id="kbroot">—</span> · 模型 <b id="model">—</b></p>

<div class="grid" id="stats"></div>
<p class="muted" id="countNote" style="margin:6px 0 0"></p>

<h2>1. 上传书籍并导入</h2>
<div class="panel">
  <input type="file" id="file" accept=".pdf" multiple>
  <select id="discipline">
    <option value="">未分类</option>
    <option value="philosophy">哲学</option>
    <option value="literature">文学</option>
    <option value="political_science">政治学</option>
    <option value="economics">经济学</option>
    <option value="social_science">社会科学</option>
    <option value="interdisciplinary">跨学科</option>
  </select>
  <input id="edition" placeholder="版次（可选）" style="width:150px">
  <button class="primary" id="uploadBtn">上传并导入</button>
  <div id="uploadMsg" class="banner" hidden></div>
</div>

<h2>2. 学习模型</h2>
<div class="panel">
  <label>提供方
    <select id="provider">
      <option value="ollama">本地 Ollama</option>
      <option value="openai">云端（OpenAI 兼容）</option>
    </select>
  </label>
  <span id="localBox">
    <select id="localModel"></select>
    <span id="localHint" class="muted"></span>
  </span>
  <span id="cloudBox" style="display:none">
    <input id="cloudBase" placeholder="baseURL，如 https://api.deepseek.com/v1" style="width:290px">
    <input id="cloudModel" placeholder="模型名，如 deepseek-chat" style="width:170px">
    <input id="cloudKey" type="password" placeholder="API key（留空=不修改）" style="width:200px">
  </span>
  <button class="primary" id="saveModel">保存模型设置</button>
  <div id="modelMsg" class="muted" style="margin-top:8px"></div>
  <p class="muted">本地模型走 Ollama（无需 key）；云端走 OpenAI 兼容端点（DeepSeek 官方填 https://api.deepseek.com/v1 与 deepseek-chat）。选择会记在知识库的 config/panel.json。嵌入模型（bge-m3 等）不能做学习，已标注禁用。</p>
</div>

<h2>3. 自动学习</h2>
<div class="panel">
  <label>本轮章节数 <input type="number" id="count" value="1" min="1" max="20" style="width:70px"></label>
  <button class="primary" id="learnBtn">开始自动学习</button>
  <button id="learnStop" disabled title="当前章读完后停下；已产出的章节保留">停止学习</button>
  <span id="learnMsg" class="muted"></span>
  <div id="completionBox" style="margin-top:10px"></div>
  <div style="margin-top:8px" class="bar"><span id="progress" style="width:0%"></span></div>
  <div id="jobProgressText" class="muted"></div>
  <div class="queue" id="activity">
    <b>正在学习</b>
    <div id="nowLearning" class="row muted">现在没有正在阅读的章节。</div>
    <b>等待学习</b>
    <div id="waitingLearn" class="row muted">还没有待学习的书。</div>
    <b>本轮排队</b>
    <div id="queuedLearn" class="row muted">本轮没有排队章节。</div>
  </div>
  <div class="queue" id="dispatchBox">
    <b>当前在做什么</b>
    <div id="dispatchNow" class="row">当前没有学习任务。</div>
    <div id="dispatchWhy" class="row muted"></div>
    <details style="margin-top:6px"><summary class="muted">技术详情（派发时间线）</summary><pre id="dispatchTimeline">—</pre></details>
  </div>
  <div style="margin-top:12px">
    <div>待解锁：<b id="scannedInfo">—</b> 章 · <b id="scannedPages">—</b> 页 · <span id="scannedBooks" class="muted">—</span></div>
    <div style="margin-top:6px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
      <label>解锁范围
        <select id="ocrScope">
          <option value="all">全部待解锁页（一个持久化任务一次连续跑完到终态）</option>
          <option value="batch">分批（每本 40 页）</option>
        </select>
      </label>
      <label>OCR 引擎
        <select id="ocrEngine">
          <option value="auto">自动（默认本地 OCR）</option>
          <option value="windows">本地 Windows OCR</option>
          <option value="vision">视觉 OCR（借道 dsh-vision-router）</option>
        </select>
      </label>
      <button id="ocrBtn">OCR 解锁</button>
      <span id="ocrMsg" class="muted"></span>
    </div>
    <div id="ocrVisionHint" class="muted" style="margin-top:6px"></div>
    <div id="ocrPlan" class="muted" style="margin-top:6px"></div>
    <div id="ocrJobBox" style="margin-top:8px"></div>
    <details style="margin-top:6px"><summary class="muted">页数覆盖账本（判断是否真的全部完成）</summary><div id="ocrLedger" class="muted">还没有账本数据。</div></details>
  </div>
  <pre id="log">尚未开始。</pre>
  <p class="muted">自动学习产出的是「待复核草稿」：卡片 review_status=needs_review，章节状态=analyzed，不会被自动判为通过。引文逐字核对不过的直接丢弃。</p>
</div>

<h2>4. 知识库内容与纠错</h2>
<div class="panel">
  <div style="margin-bottom:8px">
    <select id="fType">
      <option value="">全部类型</option>
      <option value="chapter_note">章节笔记</option>
      <option value="concept">概念卡</option>
      <option value="argument">论证卡</option>
      <option value="close_reading">细读卡</option>
      <option value="book_overview">全书综合</option>
    </select>
    <select id="fReview">
      <option value="">全部复核状态</option>
      <option value="needs_review">待复核</option>
      <option value="pending">待审</option>
      <option value="passed">已通过</option>
    </select>
    <input id="fSearch" placeholder="按标题搜索" style="width:180px">
    <button id="reloadLib">刷新内容</button>
    <span id="libMsg" class="muted"></span>
  </div>
  <div style="margin-bottom:8px">
    <label style="margin-right:8px"><input type="checkbox" id="checkAll"> 全选当前筛选结果（跨页勾选）</label>
    <button id="batchApprove">批量通过</button>
    <button id="batchRevert">批量退回待复核</button>
    <span id="batchMsg" class="muted"></span>
  </div>
  <div class="tablewrap">
    <table><thead><tr><th style="width:28px"></th><th>标题</th><th>类型</th><th>复核</th><th>来源模型</th><th></th></tr></thead><tbody id="libCards"></tbody></table>
  </div>
  <div class="pager" id="cardsPager" data-pager="cards"></div>
</div>

<div class="modal-backdrop" id="editor" style="display:none">
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="edTitle">
    <div class="modal-head">
      <b id="edTitle">编辑知识卡</b>
      <span id="edMsg" class="muted"></span>
      <button type="button" id="edClose" class="spacer" title="关闭（Esc）">关闭</button>
    </div>
    <div class="modal-row">
      <input id="edTitleInput" style="flex:1;min-width:240px" placeholder="标题">
      <label>复核 <select id="edReview"><option value="needs_review">待复核</option><option value="pending">待审</option><option value="passed">已通过</option></select></label>
      <label>置信度 <select id="edConfidence"><option value="high">高</option><option value="medium">中</option><option value="low">低</option></select></label>
    </div>
    <textarea id="edBody"></textarea>
    <div class="modal-row" style="margin-top:10px">
      <button class="primary" id="edSave">保存修改</button>
      <button id="edRecheck">重新核对来源</button>
      <button id="edText">看原文</button>
      <button id="edDelete" style="color:#b42318">删除</button>
    </div>
    <pre id="edEvidence">（来源证据）</pre>
    <pre id="edSource" style="display:none"></pre>
  </div>
</div>

<div class="panel">
  <h2 style="margin-top:0">认识论主张（可改状态与模态）</h2>
  <div class="tablewrap">
    <table><thead><tr><th style="width:64px">编号</th><th>状态</th><th>模态</th><th></th></tr></thead><tbody id="libClaims"></tbody></table>
  </div>
  <div class="pager" id="claimsPager" data-pager="claims"></div>
</div>
<h2>5. 导出与迁移</h2>
<div class="panel">
  <button class="primary" id="exportBtn">导出知识库（zip）</button>
  <span id="exportMsg" class="muted"></span>
  <div style="margin-top:10px">
    <input type="file" id="importFile" accept=".zip">
    <button id="importPreview">预览迁移包</button>
    <button id="importMerge">合并导入到当前库</button>
    <span id="importMsg" class="muted"></span>
  </div>
  <pre id="importPlan" style="display:none"></pre>
  <p class="muted">迁移包含卡片、图式、谱系、实践案例、学习进度、策略与认识论记录，不含原始 PDF。跨设备恢复用 <code>hkb_import action=restore</code>（空目录新建库）；合并到已有库用本页「合并导入」，冲突会报告并另存归档副本。</p>
</div>

<h2>6. 书籍与进度</h2>
<div class="panel">
  <div class="tablewrap">
    <table><thead><tr><th>书（学科 · 版次）</th><th>章节</th><th>无效</th><th>已学</th><th>未学</th><th>已通过</th><th>完成度</th></tr></thead><tbody id="books"></tbody></table>
  </div>
  <div class="pager" id="booksPager" data-pager="books"></div>
  <p class="muted">无效章节＝封面、版权页、空白页、无文字层的扫描页与无法解析的页：不计入完成度，也不进入学习队列。完成度按章节状态加权（已分析 0.75、复核通过 1），所以它随学习进度变化。</p>
</div>

<h2>6.1 噪音页面回收站</h2>
<div class="panel">
  <p class="muted">这里的页面是「已检查过、不需要系统性理论学习」的书框内容：封面、版权页、空白页、装帧页、重复扫描页等。<b>原始 PDF 与 OCR 产物都不会被删除</b>，随时可以恢复；恢复后该页重新进入普通待办。分类记录保存在 <code>sources/&lt;book_id&gt;/page-state/</code>，清理运行态目录不会丢失。</p>
  <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px">
    <button id="noiseScan">识别书籍框架页（本地规则）</button>
    <button id="noiseReload">刷新回收站</button>
    <label class="muted">按书筛选 <select id="noiseBook"><option value="">全部书籍</option></select></label>
    <span id="noiseMsg" class="muted"></span>
  </div>
  <div class="tablewrap">
    <table><thead><tr><th>书籍</th><th>PDF 页码</th><th>判定理由</th><th>来源</th><th>置信度</th><th>OCR</th><th></th></tr></thead><tbody id="noiseRows"></tbody></table>
  </div>
  <div class="pager" id="noisePager" data-pager="noise"></div>
  <div id="noiseCandidates" class="muted" style="margin-top:10px"></div>
</div>

<h2>7. 最近知识卡</h2>
<div class="panel"><table><thead><tr><th>标题</th><th>类型</th><th>复核状态</th><th>置信度</th><th>来源模型</th></tr></thead><tbody id="cards"></tbody></table></div>

<h2>8. 学习性能监控</h2>
<div class="panel">
  <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <label>工作单元数量 <input type="number" id="perfWorkers" min="1" max="6" style="width:70px"></label>
    <button id="perfSaveWorkers">保存</button>
    <span id="perfWorkersMsg" class="muted"></span>
  </div>
  <div id="perfOverview" style="margin-top:12px"></div>
  <div id="perfStageNl" class="muted" style="margin-top:10px"></div>
  <div id="perfEstimate" class="muted" style="margin-top:6px"></div>
  <div id="perfErrors" style="margin-top:8px"></div>
  <details style="margin-top:10px">
    <summary class="muted">技术详情（工程字段、原始计时与状态码）</summary>
    <div class="grid" id="perfStats" style="margin-top:10px"></div>
    <div class="muted" id="perfTaskNote" style="margin-top:6px"></div>
    <div class="muted" id="perfStage" style="margin-top:8px"></div>
    <div class="muted" id="perfCounters" style="margin-top:8px"></div>
    <p class="muted" style="margin-top:8px">字段说明：queue_wait_ms 等待分配章节；claim_ms 领取章节；llm_latency_ms 模型理解；evidence_validation_ms 核对引文；card_file_write_ms 写卡；sqlite_index_ms 索引；embedding_ms 语义检索数据。</p>
  </details>
  <div style="margin-top:12px">
    <button id="perfLoad">加载每章明细（按耗时降序）</button>
    <span id="perfMsg" class="muted"></span>
  </div>
  <div class="tablewrap">
    <table><thead><tr><th>章节</th><th>结果</th><th>总耗时</th><th>模型理解</th><th>核对原文</th><th>写入知识卡</th><th>更新索引</th><th>语义检索</th><th>知识卡</th><th>重试 / 限流</th></tr></thead><tbody id="perfChapters"></tbody></table>
  </div>
  <div class="pager" id="perfPager" data-pager="perf"></div>
  <p class="muted">数据来自后台真实计数与计时；模型服务未返回 token 时显示「—」，不做估算。性能记录只含编号、计时与计数，不含提示词或正文。样本不足时不做平均与剩余时间估算。</p>
</div>

<h2>9. 数据管理（危险区）</h2>
<div class="panel">
  <p class="muted">删除默认进入回收站，可恢复；<b>原始 PDF 不会被删除</b>。策略版本、提案、审批与审计日志受治理保护，不在此处删除。</p>
  <div style="display:flex;gap:14px;flex-wrap:wrap">
    <label><input type="checkbox" data-module="books"> 已上传书籍</label>
    <label><input type="checkbox" data-module="cards"> 知识卡</label>
    <label><input type="checkbox" data-module="claims"> 认识论主张</label>
    <label><input type="checkbox" data-module="learned"> 已学习知识</label>
    <label><input type="checkbox" data-module="content"> 知识库内容（图式/谱系/实践/关系）</label>
  </div>
  <div style="margin-top:10px">
    范围
    <select id="purgeScope">
      <option value="all">全部（所选模块的全部内容）</option>
      <option value="book">指定书（book_id）</option>
      <option value="type">按卡片类型</option>
      <option value="review">按复核状态</option>
    </select>
    <input id="purgeBookId" placeholder="book_id" style="width:210px;display:none">
    <select id="purgeType" style="display:none">
      <option value="concept">概念卡</option><option value="argument">论证卡</option>
      <option value="close_reading">细读卡</option><option value="chapter_note">章节笔记</option>
      <option value="book_overview">全书综合</option>
    </select>
    <select id="purgeReview" style="display:none">
      <option value="needs_review">待复核</option><option value="pending">待审</option><option value="passed">已通过</option>
    </select>
  </div>
  <div style="margin-top:10px">
    <button id="purgePlanBtn">预览影响</button>
    <button id="purgeExecBtn" style="color:#b42318">执行删除</button>
    <input id="purgeConfirm" placeholder="输入知识库标识确认" style="width:240px">
    <span id="purgeMsg" class="muted"></span>
  </div>
  <pre id="purgePlan" style="display:none"></pre>
</div>
<div class="panel">
  <h2 style="margin-top:0">回收站</h2>
  <table><thead><tr><th>时间</th><th>模块</th><th>文件数</th><th>悬空引用</th><th></th></tr></thead><tbody id="trashRows"></tbody></table>
  <div style="margin-top:8px">
    <input id="trashConfirm" placeholder="输入知识库标识后清空" style="width:240px">
    <button id="trashEmptyBtn" style="color:#b42318">清空回收站</button>
    <span id="trashMsg" class="muted"></span>
  </div>
  <p class="muted">清空回收站才是真正删除；回收站不进入迁移包。</p>
</div>

<h2>10. 元学习与人类审批（2.0）</h2>
<div class="panel">
  <p class="muted">正式认知方法与能力只能由你在本页明确点击批准后发布。候选、实验与自评不会自动进入正式方法库；审批绑定提案 ID + 版本 + 内容哈希，内容变化后原批准自动失效。</p>
  <div id="mlfVersion" class="muted">正在读取 MLF 状态…</div>
  <div id="mlfCounts" style="margin-top:8px"></div>
  <div id="mlfWarnings" class="muted" style="margin-top:6px"></div>
  <div style="margin-top:10px">
    <button id="mlfRefresh">刷新</button>
    <button id="mlfComprehensiveBtn">运行 Comprehensive 全量综合</button>
    <button id="mlfSemanticBtn">语义综合（真实材料，最多 4 批）</button>
    <button id="mlfSelfEvalBtn">能力自评（不发布）</button>
    <span id="mlfActionMsg" class="muted"></span>
  </div>
  <div id="mlfComprehensive" class="muted" style="margin-top:6px"></div>
  <div id="mlfSemantic" class="muted" style="margin-top:6px"></div>
</div>

<div class="panel">
  <h2 style="margin-top:0">待审批提案</h2>
  <table><thead><tr><th>名称</th><th>类型</th><th>状态</th><th>来源数</th><th>提交时间</th><th>内容哈希</th><th>操作</th></tr></thead><tbody id="mlfProposalRows"></tbody></table>
  <div id="mlfDetail" style="margin-top:10px"></div>
</div>

<div class="panel">
  <h2 style="margin-top:0">当前正式方法（Active）</h2>
  <table><thead><tr><th>方法</th><th>层级</th><th>版本</th><th>来源</th></tr></thead><tbody id="mlfMethods"></tbody></table>
  <h2 style="margin-top:16px">当前正式能力</h2>
  <table><thead><tr><th>能力</th><th>版本</th><th>基础</th></tr></thead><tbody id="mlfCaps"></tbody></table>
</div>

<div class="panel">
  <h2 style="margin-top:0">版本历史与回滚</h2>
  <p class="muted">回滚只切换 Active 指针，不删除历史版本，也不会改写已经产生的知识卡。</p>
  <table><thead><tr><th>时间</th><th>动作</th><th>类型</th><th>包版本</th><th>目标</th><th>说明</th></tr></thead><tbody id="mlfActivations"></tbody></table>
  <div style="margin-top:10px">
    <select id="mlfRollbackSelect"></select>
    <button id="mlfRollbackBtn">回滚到所选版本</button>
    <span id="mlfRollbackMsg" class="muted"></span>
  </div>
</div>

<div class="panel">
  <h2 style="margin-top:0">总阅读协议与学科协议迁移</h2>
  <div id="mlfGeneral" class="muted"></div>
  <table style="margin-top:8px"><thead><tr><th>协议</th><th>状态</th><th>新增行</th><th>删除行</th></tr></thead><tbody id="mlfProtocolRows"></tbody></table>
  <p class="muted">被用户编辑过的协议不会被覆盖：只会写出 <code>.md.v2-template</code> 与差异报告，等待你确认。</p>
</div>

<h2>11. TLCM 语言理解观察台</h2>
<div class="panel">
  <p class="muted">只保存任务级统计、版本标识、三层状态与异常摘要；不保存逐句分析，不为显示数据调用模型。诊断只核对已保存摘要与原文字面，不重新执行模型。</p>
  <div id="obsSummary" class="muted">正在读取观察台…</div>
  <div style="margin-top:10px">
    <button id="obsRefresh">刷新</button>
    <button id="obsSampleBtn">诊断最近一次</button>
    <span id="obsMsg" class="muted"></span>
  </div>
  <div class="tablewrap" style="margin-top:10px">
    <table><thead><tr><th>时间</th><th>章节</th><th>状态</th><th>表层</th><th>深层</th><th>语用</th><th>引文(通过/拒收)</th><th>耗时</th><th></th></tr></thead><tbody id="obsRuns"></tbody></table>
  </div>
  <pre id="obsSample" style="display:none;white-space:pre-wrap"></pre>
</div>


<script>
/* ------------------------------------------------- 元学习审批 + 观察台（2.0） */
let mlfCache = { proposals: [], activations: [] };
async function loadMlf() {
  try {
    const data = await api('/api/mlf/summary');
    if (!data.ok) { document.getElementById('mlfVersion').textContent = '读取失败：' + (data.message ?? ''); return; }
    const s = data.status;
    document.getElementById('mlfVersion').textContent = '方法包 ' + s.versions.methods.version + '（' + s.versions.methods.origin + '） · 能力包 ' + s.versions.capabilities.version + ' · NLCF ' + (s.versions.nlcf.version ?? '—') + ' · 总协议 ' + (data.general_protocol.hash ? data.general_protocol.hash.slice(0, 12) : '缺失');
    const c = s.counts;
    document.getElementById('mlfCounts').innerHTML = [
      ['正式方法', c.methods_active], ['候选', c.candidates], ['实验中', c.experimental], ['待审批', c.pending_approval], ['已有审批', c.approvals], ['自评', c.self_evaluations]
    ].map(([k, v]) => '<span class="muted" style="margin-right:14px">' + k + '：<b>' + (v ?? 0) + '</b></span>').join('');
    document.getElementById('mlfWarnings').textContent = (s.warnings ?? []).length > 0 ? ('加载警告：' + s.warnings.slice(0, 3).join('；')) : '';
    document.getElementById('mlfMethods').innerHTML = (s.active.methods ?? []).map(m => '<tr><td>' + esc(m.name) + '<div class="muted">' + esc(m.method_id) + '</div></td><td>' + esc(m.layer) + '</td><td>' + esc(m.version) + '</td><td>' + esc(m.origin ?? '') + '</td></tr>').join('');
    document.getElementById('mlfCaps').innerHTML = (s.active.capabilities ?? []).map(c2 => '<tr><td>' + esc(c2.name) + '<div class="muted">' + esc(c2.capability_id) + '</div></td><td>' + esc(c2.version) + '</td><td>' + (c2.base ? '是（代码内置）' : '否（人工批准）') + '</td></tr>').join('');
    const general = data.general_protocol ?? {};
    document.getElementById('mlfGeneral').textContent = '总阅读协议：' + (general.hash ? ('v' + general.version + ' · ' + general.hash.slice(0, 12) + ' · 来源 ' + general.source) : '尚未建立（Worker 使用随插件模板）');
    try {
      const semantic = await api('/api/mlf/semantic-status');
      const completion = semantic?.state?.completion;
      document.getElementById('mlfSemantic').textContent = completion === undefined || completion === null
        ? '语义综合：尚未运行（资产盘点不等于理论综合）'
        : ('语义综合：' + (completion.completed_batches ?? 0) + '/' + (completion.planned_batches ?? 0) + ' 批完成，失败 ' + (completion.failed_batches ?? 0) + '；semantic_synthesis_complete=' + (completion.semantic_synthesis_complete === true ? 'true' : 'false'));
    } catch {
      document.getElementById('mlfSemantic').textContent = '语义综合状态不可读';
    }
    const migration = data.protocol_migration ?? {};
    document.getElementById('mlfProtocolRows').innerHTML = (migration.protocols ?? []).map(p => '<tr><td>' + esc(p.id) + '</td><td>' + esc(p.status) + '</td><td>' + (p.added_lines ?? '—') + '</td><td>' + (p.removed_lines ?? '—') + '</td></tr>').join('');
    const proposals = await api('/api/mlf/proposals?status=pending_approval');
    const needs = await api('/api/mlf/proposals?status=needs_research');
    mlfCache.proposals = [].concat(proposals.proposals ?? [], needs.proposals ?? []);
    renderMlfProposals();
    const activations = await api('/api/mlf/activations');
    mlfCache.activations = activations.activations ?? [];
    renderMlfActivations();
  } catch (error) {
    document.getElementById('mlfVersion').textContent = '读取失败：' + error;
  }
}
function renderMlfProposals() {
  const rows = mlfCache.proposals;
  document.getElementById('mlfProposalRows').innerHTML = rows.length === 0
    ? '<tr><td colspan="7" class="muted">没有待审批提案。Agent 提交候选后会出现在这里。</td></tr>'
    : rows.map(p => '<tr><td>' + esc(p.title || p.target_id) + '</td><td>' + esc(p.kind) + '</td><td>' + esc(p.status) + '</td><td>' + (p.source_refs ?? []).length + '</td><td>' + esc((p.submitted_at ?? '').slice(0, 19)) + '</td><td class="muted">' + esc((p.content_hash ?? '').slice(0, 12)) + '</td>'
      + '<td><button data-mlf="detail" data-id="' + esc(p.proposal_id) + '">查看</button> '
      + '<button data-mlf="decision" data-decision="approved" data-id="' + esc(p.proposal_id) + '" data-hash="' + esc(p.content_hash) + '">批准并发布</button> '
      + '<button data-mlf="decision" data-decision="deferred" data-id="' + esc(p.proposal_id) + '" data-hash="' + esc(p.content_hash) + '">暂缓</button> '
      + '<button data-mlf="decision" data-decision="needs_research" data-id="' + esc(p.proposal_id) + '" data-hash="' + esc(p.content_hash) + '">要求补充研究</button> '
      + '<button data-mlf="decision" data-decision="rejected" data-id="' + esc(p.proposal_id) + '" data-hash="' + esc(p.content_hash) + '">驳回</button></td></tr>').join('');
}
function renderMlfActivations() {
  const rows = mlfCache.activations;
  document.getElementById('mlfActivations').innerHTML = rows.length === 0
    ? '<tr><td colspan="6" class="muted">还没有激活记录：当前使用随代码发布的基础方法包。</td></tr>'
    : rows.slice(0, 30).map(a => '<tr><td>' + esc((a.at ?? '').slice(0, 19)) + '</td><td>' + esc(a.action) + '</td><td>' + esc(a.kind ?? '') + '</td><td>' + esc(a.bundle_version ?? a.to_version ?? '') + '</td><td>' + esc(a.target_id ?? '') + '</td><td class="muted">' + esc(a.note ?? '') + '</td></tr>').join('');
  const select = document.getElementById('mlfRollbackSelect');
  const options = rows.filter(a => a.action === 'activated' && a.bundle_version).map(a => a.kind + '|' + a.bundle_version);
  const unique = Array.from(new Set(options));
  select.innerHTML = unique.map(value => '<option value="' + esc(value) + '">' + esc(value.replace('|', ' / ')) + '</option>').join('');
}
async function showMlfProposal(id) {
  const data = await api('/api/mlf/proposal?id=' + encodeURIComponent(id));
  const host = document.getElementById('mlfDetail');
  if (!data.ok) { host.textContent = '读取失败：' + (data.message ?? ''); return; }
  const p = data.proposal;
  const content = p.content ?? {};
  host.innerHTML = '<details open><summary><b>' + esc(p.title || p.target_id) + '</b> · ' + esc(p.kind) + ' · ' + esc(p.status) + '</summary>'
    + '<p class="muted">提案 ' + esc(p.proposal_id) + ' · 目标 ' + esc(p.target_id) + ' · 版本 ' + esc(p.to_version) + ' · 内容哈希 <code>' + esc(p.content_hash) + '</code></p>'
    + '<p><b>风险与回滚：</b>' + esc(p.risk || '（未填写）') + '</p>'
    + '<p><b>与当前 Active 的差异：</b></p><ul>' + (p.diff_summary ?? []).map(d => '<li>' + esc(d) + '</li>').join('') + '</ul>'
    + '<p><b>理论来源（' + (p.source_refs ?? []).length + '）：</b></p><ul>' + (p.source_refs ?? []).map(s => '<li>' + esc(s.card_id || s.chapter_id || s.book_id || s.title) + ' · ' + esc(s.source_kind) + (s.source_missing ? '（待补充：库内无此材料）' : '') + '</li>').join('') + '</ul>'
    + '<p><b>测试：</b>' + esc(p.test_report ? JSON.stringify(p.test_report) : '（没有测试报告）') + '</p>'
    + '<p><b>方法步骤：</b></p><ol>' + (content.steps ?? []).map(s => '<li>' + esc(s) + '</li>').join('') + '</ol>'
    + '<p><b>不适用条件：</b>' + esc((content.not_applicable ?? []).join('；') || '（未填写）') + '</p>'
    + '<p><b>局限：</b>' + esc((content.limitations ?? []).join('；') || '（未填写）') + '</p>'
    + '<p class="muted">批准后：该方法进入 Active 方法包，之后的 Worker 任务会加载它；已产生的知识卡不会被改写。当前页面所示哈希 ' + esc((p.content_hash ?? '').slice(0, 12)) + '…</p>'
    + '</details>';
}
async function mlfDecision(id, decision, hash, button) {
  const labels = { approved: '批准并发布', rejected: '驳回', deferred: '暂缓', needs_research: '要求补充研究' };
  if (!window.confirm('确认' + (labels[decision] ?? decision) + '这个提案？只在你已阅读提案内容与来源后操作。')) return;
  button.disabled = true;
  const result = await api('/api/mlf/decision', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposal_id: id, decision, content_hash: hash, note: '面板审批' }) });
  document.getElementById('mlfActionMsg').textContent = result.ok ? ('已记录：' + (labels[decision] ?? decision) + (result.activated ? ('，当前方法包 ' + result.activated.bundle_version) : '')) : ('未生效：' + (result.message ?? ''));
  await loadMlf();
}
document.getElementById('mlfRefresh').addEventListener('click', loadMlf);
document.getElementById('mlfComprehensiveBtn').addEventListener('click', async () => {
  if (!window.confirm('运行 Comprehensive 全量综合？它会清点全库材料并生成候选方法（停在 needs_research，不会自动发布）。')) return;
  document.getElementById('mlfActionMsg').textContent = '综合运行中…';
  const result = await api('/api/mlf/comprehensive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ use_model: false }) });
  document.getElementById('mlfActionMsg').textContent = result.ok ? ('综合完成：候选 ' + (result.result.candidates ?? []).length + ' 个') : ('综合失败：' + (result.message ?? ''));
  document.getElementById('mlfComprehensive').textContent = result.ok ? ('报告：' + result.result.report_path) : '';
  await loadMlf();
});
document.getElementById('mlfSemanticBtn').addEventListener('click', async () => {
  if (!window.confirm('运行真实材料语义综合？它会调用模型，最多 4 个批次；结果只生成 needs_research 候选与报告，不会自动发布。')) return;
  document.getElementById('mlfActionMsg').textContent = '语义综合运行中…（可能要几分钟）';
  const result = await api('/api/mlf/comprehensive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ use_model: true, resume: true, max_batches: 4 }) });
  const completion = result.ok ? (result.result.completion ?? {}) : null;
  document.getElementById('mlfActionMsg').textContent = result.ok
    ? ('语义综合：' + (completion.completed_batches ?? 0) + '/' + (completion.semantic?.planned_batches ?? '?') + ' 批完成；完成标记 ' + (completion.semantic_synthesis_complete === true ? 'true' : 'false（partial）'))
    : ('语义综合失败：' + (result.message ?? ''));
  document.getElementById('mlfSemantic').textContent = result.ok ? ('报告：' + (completion.semantic?.report_path ?? '')) : '';
  await loadMlf();
});
document.getElementById('mlfSelfEvalBtn').addEventListener('click', async () => {
  document.getElementById('mlfActionMsg').textContent = '自评运行中…';
  const result = await api('/api/mlf/self-evaluate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ propose: false }) });
  document.getElementById('mlfActionMsg').textContent = result.ok ? ('自评已记录：' + result.result.evaluation.evaluation_id) : ('自评失败：' + (result.message ?? ''));
});
document.getElementById('mlfRollbackBtn').addEventListener('click', async () => {
  const value = document.getElementById('mlfRollbackSelect').value;
  if (!value) return;
  const [kind, version] = value.split('|');
  if (!window.confirm('回滚 ' + kind + ' 到 ' + version + '？只切换 Active 指针，历史版本与已产生知识卡不受影响。')) return;
  const result = await api('/api/mlf/rollback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, to_version: version, note: '面板回滚' }) });
  document.getElementById('mlfRollbackMsg').textContent = result.ok ? ('已回滚到 ' + result.to) : ('回滚失败：' + (result.message ?? ''));
  await loadMlf();
});
document.addEventListener('click', event => {
  const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-mlf]') : null;
  if (button === null) return;
  const action = button.getAttribute('data-mlf');
  const id = button.getAttribute('data-id');
  if (action === 'detail') { showMlfProposal(id); return; }
  const decision = button.getAttribute('data-decision');
  if (decision === null || decision === '') return;
  mlfDecision(id, decision, button.getAttribute('data-hash'), button);
});
async function loadObservatory() {
  try {
    const data = await api('/api/observatory/summary');
    if (!data.ok) { document.getElementById('obsSummary').textContent = '读取失败：' + (data.message ?? ''); return; }
    const s = data.summary;
    document.getElementById('obsSummary').innerHTML = '运行 ' + s.runs + ' 次 · 完整 ' + s.by_status.complete + ' / 部分 ' + s.by_status.partial + ' / 不可用 ' + s.by_status.unavailable
      + ' · 三层：表层 成功' + s.layers.surface.success + '/失败' + s.layers.surface.failed + '，深层 成功' + s.layers.deep.success + '/失败' + s.layers.deep.failed + '，语用 成功' + s.layers.pragmatic.success + '/失败' + s.layers.pragmatic.failed
      + ' · 引文通过 ' + s.evidence.verified + ' / 拒收 ' + s.evidence.rejected
      + (s.versions.length > 0 ? (' · 版本 ' + esc(s.versions[0])) : '')
      + ' · 不保存逐句分析：' + (s.per_sentence_storage === false ? '是' : '否');
    const runs = await api('/api/observatory/runs?limit=20');
    document.getElementById('obsRuns').innerHTML = (runs.runs ?? []).length === 0
      ? '<tr><td colspan="9" class="muted">还没有运行记录。启动学习任务后，NLCF 每章的统计会出现在这里。</td></tr>'
      : (runs.runs ?? []).map(r => '<tr><td>' + esc((r.at ?? '').slice(0, 19)) + '</td><td>' + esc((r.book_id ?? '') + ' / ' + (r.chapter_id ?? '')) + '</td><td>' + esc(r.status) + '</td><td>' + esc(r.layer_status?.surface ?? '') + '</td><td>' + esc(r.layer_status?.deep ?? '') + '</td><td>' + esc(r.layer_status?.pragmatic ?? '') + '</td><td>' + (r.evidence_verified ?? 0) + ' / ' + (r.evidence_rejected ?? 0) + '</td><td>' + (r.duration_ms ?? 0) + 'ms</td><td><button data-obs="' + esc(r.run_id) + '">诊断</button></td></tr>').join('');
  } catch (error) {
    document.getElementById('obsSummary').textContent = '读取失败：' + error;
  }
}
document.getElementById('obsRefresh').addEventListener('click', loadObservatory);
document.getElementById('obsSampleBtn').addEventListener('click', async () => {
  const result = await api('/api/observatory/sample');
  const host = document.getElementById('obsSample');
  host.style.display = 'block';
  host.textContent = result.ok ? JSON.stringify(result.sample, null, 2) : ('诊断失败：' + (result.message ?? ''));
});
document.addEventListener('click', async event => {
  const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-obs]') : null;
  if (button === null) return;
  const result = await api('/api/observatory/sample?run_id=' + encodeURIComponent(button.getAttribute('data-obs')));
  const host = document.getElementById('obsSample');
  host.style.display = 'block';
  host.textContent = result.ok ? JSON.stringify(result.sample, null, 2) : ('诊断失败：' + (result.message ?? ''));
});

const state = { jobRunning: false, books: [], cardRows: [], pages: { cards: 1, claims: 1, books: 1, perf: 1, noise: 1 }, totals: { cards: 0, claims: 0, books: 0, perf: 0, noise: 0 }, perfRows: [] };
const SELECTED = new Set();
const PAGE_SIZE = 12;
async function api(path, options) { const response = await fetch(path, options); return response.json(); }
function esc(value) { return String(value ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }

/* ---------------------------------------------------------------- paging */
function pageOf(key, total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, state.pages[key] ?? 1), pages);
  state.pages[key] = page;
  state.totals[key] = total;
  return { page, pages, start: (page - 1) * PAGE_SIZE };
}
function renderPager(key, total) {
  const host = document.getElementById(key + 'Pager');
  if (!host) return;
  const { page, pages } = pageOf(key, total);
  host.innerHTML = total <= PAGE_SIZE
    ? '<span>共 ' + total + ' 条</span>'
    : ('<button type="button" data-page="prev"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>'
      + '<span>第 ' + page + '/' + pages + ' 页 · 共 ' + total + ' 条</span>'
      + '<button type="button" data-page="next"' + (page >= pages ? ' disabled' : '') + '>下一页</button>');
}
const RERENDER = { cards: () => renderLibCards(), claims: () => renderLibClaims(), books: () => renderBooks(), noise: () => loadNoise(state.pages.noise), perf: () => loadPerf(state.pages.perf) };
document.addEventListener('click', event => {
  const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-page]') : null;
  if (button === null) return;
  const host = button.closest('[data-pager]');
  if (host === null) return;
  const key = host.getAttribute('data-pager');
  const step = button.getAttribute('data-page') === 'next' ? 1 : -1;
  const pages = Math.max(1, Math.ceil((state.totals[key] ?? 0) / PAGE_SIZE));
  state.pages[key] = Math.min(Math.max(1, (state.pages[key] ?? 1) + step), pages);
  if (RERENDER[key]) RERENDER[key]();
});
let REFRESH_INFLIGHT = false;
async function refresh() {
  // The status payload is expensive on a large library; never let the 8 s poll stack
  // another request on top of one that is still running.
  if (REFRESH_INFLIGHT) return;
  REFRESH_INFLIGHT = true;
  try {
    const data = await api('/api/status');
    document.getElementById('kbroot').textContent = data.kb_root;
    document.getElementById('model').textContent = data.model ?? '—';
    const c = data.counts;
    const learn = data.learning ?? {};
    const completion = Number.isFinite(learn.completion) ? learn.completion : 0;
    const completionCounts = learn.completion_counts ?? {};
    document.getElementById('stats').innerHTML = [
      ['书籍', c.books, ''],
      ['章节', c.chapters, ''],
      ['知识卡', c.cards, ''],
      ['学习完成度', completion + '%', '按章节状态加权：已分析 0.75、复核通过 1；分母只含可学习章节'],
      ['已学章节', c.learned, '已产出知识卡草稿（含复核通过）的章节'],
      ['未学章节', c.pending, '还有正文、尚未学习的章节：学习队列只从这些章节里取'],
      ['无效章节', c.invalid, '封面、版权页、空白页、无文字层的扫描页与无法解析的页：不计入完成度，也不进入学习队列'],
    ].map(([k, v, tip]) => '<div class="card"' + (tip ? ' title="' + esc(tip) + '"' : '') + '><span class="n">' + (v ?? 0) + '</span><span class="k">' + k + '</span></div>').join('');
    const countNote = document.getElementById('countNote');
    if (countNote) {
      const reasons = c.invalid_reasons ?? {};
      const labels = { front_matter: '封面/版权页/空白页', no_text: '无正文（扫描或空白页）', unparsable: '无法解析' };
      const detail = Object.keys(labels).filter(reason => (reasons[reason] ?? 0) > 0).map(reason => labels[reason] + ' ' + reasons[reason]).join(' · ');
      countNote.textContent = detail === '' ? '' : ('无效章节构成：' + detail + '；这些章节不计入完成度。');
    }
    const embed = data.embedding ?? {};
    const embedInfo = document.getElementById('embedInfo');
    if (embedInfo) {
      const configured = embed.profile?.model?.configured ?? embed.model?.configured_model ?? '—';
      const dimension = embed.model?.dimension ?? '—';
      const coverage = embed.index === undefined ? '—' : Math.round((embed.index.coverage ?? 0) * 100) + '%';
      embedInfo.textContent = '嵌入：' + (embed.status ?? '—') + ' · 检索：' + (embed.retrieval ?? '—') + ' · 模型 ' + configured + ' · 维度 ' + dimension + ' · 覆盖率 ' + coverage + (embed.model?.reason ? ' · ' + embed.model.reason : '');
    }
    const scannedInfo = document.getElementById('scannedInfo');
    if (scannedInfo) scannedInfo.textContent = String(c.scanned ?? 0);
    const scannedPages = document.getElementById('scannedPages');
    if (scannedPages) scannedPages.textContent = String(c.scanned_pages ?? 0);
    const scannedBooks = document.getElementById('scannedBooks');
    if (scannedBooks) {
      const list = Array.isArray(c.scanned_list) ? c.scanned_list : [];
      const pages = c.scanned_pages ?? 0;
      scannedBooks.textContent = list.length === 0
        ? '没有待解锁的书'
        : ('共 ' + pages + ' 页待处理 · 归属：' + list.slice(0, 6).map(entry => '《' + entry.title + '》' + (entry.pages ?? 0) + ' 页').join(' · ') + (list.length > 6 ? ' · 等 ' + list.length + ' 本' : ''));
    }
    const ocr = data.ocr ?? {};
    const ocrVision = ocr.vision_router ?? learn.vision_router ?? {};
    const engineSelect = document.getElementById('ocrEngine');
    if (engineSelect) {
      const visionOption = engineSelect.querySelector('option[value="vision"]');
      if (visionOption) visionOption.textContent = ocrVision.available === true ? '视觉 OCR（借道 dsh-vision-router）' : '视觉 OCR（未安装插件，回退本地）';
    }
    const visionHint = document.getElementById('ocrVisionHint');
    if (visionHint) {
      const parts = [];
      if (ocrVision.hint) parts.push(ocrVision.hint);
      if (engineSelect && engineSelect.value === 'vision') {
        parts.push(ocrVision.available === true
          ? '点击后只渲染页面并生成转写计划：在会话里用 vision_ocr 转写后按提示写回'
          : '未安装 dsh-vision-router：点击后会按默认本地 OCR 解锁');
      }
      visionHint.textContent = parts.join('；');
    }
    const ocrMsg = document.getElementById('ocrMsg');
    if (ocrMsg) {
      const engineLabel = ocr.mode === 'plan' ? '视觉转写计划' : '本地 OCR';
      const jobStatus = OCR_STATUS_TEXT[ocr.job?.status] ?? null;
      ocrMsg.textContent = ocr.running
        ? ('OCR 进行中（' + engineLabel + '）：' + (ocr.log ?? []).length + ' 条进度')
        : (jobStatus !== null && ocr.job
          ? ('OCR 任务：' + jobStatus)
          : (ocr.error
            ? ('上次 OCR 出错：' + ocr.error)
            : (ocr.finishedAt ? ('上次 OCR 完成：' + ((ocr.log ?? []).slice(-1)[0] ?? '')) : '')));
    }
    renderOcrJob(ocr);
    const planBox = document.getElementById('ocrPlan');
    if (planBox) {
      planBox.textContent = ocr.plan
        ? ('视觉转写计划：' + (ocr.plan.pages ?? 0) + ' 页待转写 · 计划文件 ' + (ocr.plan.plan_path ?? '') + ' · 用 vision_ocr 逐页转写后调用 hkb_ocr_book action=write_pages 写回')
        : (ocr.mode === 'plan' && ocr.fallback_reason ? ocr.fallback_reason : '');
    }
    const noiseNote = document.getElementById('noiseMsg');
    if (noiseNote && document.getElementById('noiseRows')?.children.length === 0) {
      noiseNote.textContent = '回收站 ' + (data.noise?.recycle_total ?? 0) + ' 页 · 待确认候选 ' + (data.noise?.candidate_total ?? 0) + ' 页';
    }
    state.books = Array.isArray(data.books) ? data.books : [];
    renderBooks();
    document.getElementById('cards').innerHTML = data.cards.length === 0
      ? '<tr><td colspan="5" class="muted">还没有知识卡。</td></tr>'
      : data.cards.map(card => '<tr><td>' + esc(card.title) + '</td><td>' + esc(card.type) + '</td><td><span class="tag">' + esc(card.review_status) + '</span></td><td>' + esc(card.confidence) + '</td><td>' + esc(card.model ?? '—') + '</td></tr>').join('');
    if (data.model_choice) {
      document.getElementById('model').textContent = data.model_choice.model || '—';
    }
    const job = data.job ?? {};
    state.jobRunning = job.running === true;
    const learnBtn = document.getElementById('learnBtn');
    if (learnBtn) learnBtn.disabled = state.jobRunning;
    const learnStop = document.getElementById('learnStop');
    if (learnStop) {
      learnStop.disabled = !state.jobRunning || job.status === 'cancel_requested';
      learnStop.textContent = job.status === 'cancel_requested' ? '正在停止…' : '停止学习';
    }
    // Whole-library completion, separate from this run's quota: the bar above shows
    // the run, this box shows how much of the shelf has actually been learned.
    const completionBox = document.getElementById('completionBox');
    if (completionBox) {
      const bar = '<div class="bar"><span style="width:' + completion + '%"></span></div>';
      const learnable = completionCounts.learnable ?? c.learnable ?? 0;
      const learned = completionCounts.learned ?? c.learned ?? 0;
      const pending = completionCounts.pending ?? c.pending ?? 0;
      const simple = learnable > 0 ? Math.round((learned / learnable) * 100) : 0;
      completionBox.innerHTML = bar + '<div class="muted" style="margin-top:6px">学习完成度 <b>' + completion + '%</b>（按章节状态加权）· 按章节计 ' + learned + '/' + learnable + ' 章（' + simple + '%）· 待学习 ' + pending + ' 章' + ((completionCounts.invalid ?? 0) > 0 ? ' · 无效 ' + completionCounts.invalid + ' 章（不计入）' : '') + '</div>';
    }
    const nowLearning = document.getElementById('nowLearning');
    if (nowLearning) {
      const running = Array.isArray(learn.running_chapters) ? learn.running_chapters : [];
      if (running.length > 0) {
        nowLearning.innerHTML = running.map(entry => esc('《' + (entry.book_title ?? entry.book_id ?? '?') + '》 · ' + (entry.chapter_title ?? entry.chapter_id ?? ''))).join('<br>');
        nowLearning.classList.remove('muted');
      } else if (job.running && job.current && job.current.book_title) {
        nowLearning.textContent = '《' + job.current.book_title + '》 · ' + (job.current.chapter_title ?? '');
        nowLearning.classList.remove('muted');
      } else if (job.running) {
        nowLearning.textContent = '准备中…（等 Worker 领到章节）';
        nowLearning.classList.remove('muted');
      } else {
        nowLearning.textContent = '现在没有正在阅读的章节。';
        nowLearning.classList.add('muted');
      }
    }
    const waiting = document.getElementById('waitingLearn');
    if (waiting) {
      const booksWaiting = Array.isArray(learn.waiting_books) ? learn.waiting_books : [];
      waiting.innerHTML = booksWaiting.length === 0
        ? '还没有待学习的书。'
        : booksWaiting.slice(0, 8).map(book => esc('《' + book.title + '》待学 ' + book.pending + ' 章（已学 ' + book.learned + '/' + book.learnable + '）')).join('<br>');
    }
    const queued = document.getElementById('queuedLearn');
    if (queued) {
      const list = Array.isArray(learn.queued_chapters) ? learn.queued_chapters : [];
      queued.innerHTML = list.length === 0
        ? '本轮没有排队章节。'
        : list.map(entry => esc('《' + (entry.book_title ?? '?') + '》 · ' + (entry.chapter_title ?? entry.chapter_id ?? ''))).join('<br>');
    }
    if (job.total > 0) {
      document.getElementById('progress').style.width = Math.min(100, Math.round((job.done / job.total) * 100)) + '%';
      const progressText = document.getElementById('jobProgressText');
      if (progressText) progressText.textContent = '本轮：已处理 ' + job.done + '/' + job.total + ' 章' + (job.failed ? '（失败 ' + job.failed + '）' : '');
      document.getElementById('learnMsg').textContent = job.running
        ? (job.status === 'cancel_requested' ? '正在停止：当前章读完后停下…' : '学习中…')
        : (job.error ? '出错：' + job.error : '本轮完成 ' + job.done + '/' + job.total);
      document.getElementById('log').textContent = (job.log ?? []).join('\\n') || '尚无日志。';
    } else if (job.job_id) {
      const progressText = document.getElementById('jobProgressText');
      if (progressText) progressText.textContent = '本轮没有可学习章节（可能都学完了，或都是无正文页面）。';
      document.getElementById('log').textContent = (job.log ?? []).join('\\n') || '尚无日志。';
    }
    renderPerf(data.learning, job);
  } catch (error) {
    document.getElementById('learnMsg').textContent = '无法连接服务：' + error;
  } finally {
    REFRESH_INFLIGHT = false;
  }
}
/* ---------------------------------------------------- 书籍与进度 (paged) */
function renderBooks() {
  const host = document.getElementById('books');
  const rows = state.books;
  if (rows.length === 0) {
    host.innerHTML = '<tr><td colspan="7" class="muted">还没有书，先上传一本。</td></tr>';
    renderPager('books', 0);
    return;
  }
  const { start } = pageOf('books', rows.length);
  host.innerHTML = rows.slice(start, start + PAGE_SIZE).map(book => {
    const percent = Math.max(0, Math.min(100, Number(book.completion) || 0));
    const sub = [book.discipline || '未分类', book.edition || null].filter(Boolean).join(' · ');
    return '<tr>'
      + '<td>' + esc(book.title) + '<div class="muted">' + esc(sub) + '</div></td>'
      + '<td>' + book.chapters + '</td>'
      + '<td' + ((book.invalid ?? 0) > 0 ? ' title="' + esc(invalidReasonText(book.invalid_reasons)) + '"' : '') + '>' + (book.invalid ?? 0) + '</td>'
      + '<td>' + (book.learned ?? 0) + '</td>'
      + '<td>' + (book.pending ?? 0) + '</td>'
      + '<td>' + (book.done ?? 0) + '</td>'
      + '<td><span class="mini"><span style="width:' + percent + '%"></span></span>' + percent + '%</td>'
      + '</tr>';
  }).join('');
  renderPager('books', rows.length);
}
function invalidReasonText(reasons) {
  const labels = { front_matter: '封面/版权页/空白页', no_text: '无正文（扫描或空白页）', unparsable: '无法解析' };
  const parts = Object.keys(labels).filter(reason => ((reasons ?? {})[reason] ?? 0) > 0).map(reason => labels[reason] + ' ' + reasons[reason]);
  return parts.length === 0 ? '封面、版权页、空白页与无法解析的页' : parts.join(' · ');
}
/* ---------------------------------------------- 学习性能监控 (Phase 1) */
function msText(value) {
  return Number.isFinite(value) ? Math.round(value) + ' ms' : '—';
}
/** MM-DD HH:mm for a job timestamp; empty when unknown. */
function shortTime(iso) {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const pad = value => String(value).padStart(2, '0');
  return pad(at.getMonth() + 1) + '-' + pad(at.getDate()) + ' ' + pad(at.getHours()) + ':' + pad(at.getMinutes());
}
/**
 * Natural-language task line. The raw job id used to sit in this card and read like
 * an error code; the id still exists, but as a muted note under the grid.
 */
function taskText(job) {
  if (!job || !job.job_id) return '当前没有学习任务';
  const labels = { queued: '排队中', running: '进行中', cancel_requested: '正在停止', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断', needs_recovery: '待恢复' };
  const label = labels[job.status] ?? '进行中';
  const total = Number(job.total ?? 0);
  const done = Number(job.done ?? 0);
  const progress = total > 0 ? '（已处理 ' + done + '/' + total + ' 章）' : '';
  const started = shortTime(job.started_at ?? job.created_at);
  return '自动学习 · ' + label + progress + (started ? ' · ' + started + ' 开始' : '');
}
function outcomeText(value) {
  const labels = { committed: '已产出', failed: '失败', skipped: '跳过', cancelled: '已取消', already_learned: '已学过' };
  return labels[value] ?? (value ?? '—');
}
/**
 * Default view: what the system is doing, how far it is, why it is waiting.
 * Internal field names live only inside the "技术详情" disclosure.
 */
function renderPerf(learning, job) {
  const perf = learning && learning.perf ? learning.perf : null;
  const workersInput = document.getElementById('perfWorkers');
  if (workersInput && document.activeElement !== workersInput) workersInput.value = learning?.max_workers ?? 4;
  const dispatch = learning?.dispatch ?? {};
  const configured = dispatch.workers_configured ?? learning?.max_workers ?? '—';
  const active = dispatch.workers_active ?? learning?.active_workers ?? 0;
  const lines = [];
  lines.push(['现在在做什么', dispatch.text ?? '当前没有学习任务']);
  lines.push(['工作单元', '已设置 ' + configured + ' 个 · 正在运行 ' + active + ' 个'
    + ((dispatch.workers_waiting ?? 0) > 0 ? ' · 等待资源 ' + dispatch.workers_waiting + ' 个' : '')]);
  if (job?.job_id) lines.push(['本轮进度', '已完成 ' + (job.done ?? 0) + ' / ' + (job.total ?? 0) + ' 章' + ((job.failed ?? 0) > 0 ? ' · 失败 ' + job.failed + ' 章' : '')]);
  if ((dispatch.running_chapters ?? 0) > 0) lines.push(['正在理解', dispatch.running_chapters + ' 章正在阅读']);
  if ((dispatch.queued_chapters ?? 0) > 0) lines.push(['等待领取', dispatch.queued_chapters + ' 章排队中']);
  // Claim accounting: "claim=0" on its own used to mean nothing. These counters are
  // produced by the scheduler, so "no eligible chapter" and "blocked" are separable.
  if (dispatch.claim_attempts !== null && dispatch.claim_attempts !== undefined) {
    lines.push(['领取统计', '尝试 ' + dispatch.claim_attempts + ' 次 · 成功 ' + (dispatch.claim_successes ?? 0) + ' 次'
      + ' · 无可学章节 ' + (dispatch.claim_no_eligible ?? 0) + ' 次'
      + ((dispatch.claim_blocked_by_lock ?? 0) > 0 ? ' · 被锁挡住 ' + dispatch.claim_blocked_by_lock + ' 次' : '')
      + (dispatch.eligible_chapters === null || dispatch.eligible_chapters === undefined ? '' : ' · 当前可学 ' + dispatch.eligible_chapters + ' 章')]);
  }
  if (dispatch.dispatch_wait_sentence) lines.push(['等待原因', dispatch.dispatch_wait_sentence]);
  if (dispatch.next_step) lines.push(['下一步', dispatch.next_step]);
  lines.push(['模型服务', '并发上限由模型服务单独控制；工作单元等待模型时不算卡住']);
  document.getElementById('perfOverview').innerHTML = lines
    .map(([key, value]) => '<div class="card" style="margin-bottom:8px"><span class="k">' + esc(key) + '</span><span class="n" style="font-size:15px">' + esc(value) + '</span></div>')
    .join('');
  const stageNl = document.getElementById('perfStageNl');
  if (stageNl) {
    const stages = perf ? [
      ['模型理解一章', perf.stages?.llm_latency_ms],
      ['核对原文引文', perf.stages?.evidence_validation_ms],
      ['写入知识卡', perf.stages?.card_file_write_ms],
      ['更新检索索引', perf.stages?.sqlite_index_ms],
    ] : [];
    stageNl.textContent = stages.length === 0
      ? '还没有性能数据：开始一次自动学习后这里会出现分阶段耗时。'
      : stages.map(([label, stage]) => {
        const samples = perf?.committed_chapters ?? 0;
        if (samples < 3 || !Number.isFinite(stage?.average)) return label + '：样本不足，暂不估算';
        return label + '平均约 ' + (Math.round(stage.average / 100) / 10) + ' 秒';
      }).join(' · ');
  }
  const estimate = document.getElementById('perfEstimate');
  if (estimate) estimate.textContent = perf ? ('剩余时间：' + (function () {
    const rate = perf.throughput_chapters_per_minute;
    const backlog = Math.max(0, (job?.total ?? 0) - (job?.done ?? 0));
    if (backlog === 0) return '本轮没有待完成章节';
    if (!Number.isFinite(rate) || rate <= 0 || (perf.committed_chapters ?? 0) < 3) return '样本不足，暂不估算剩余时间';
    const minutes = backlog / rate;
    return '按当前速度估算还需约 ' + Math.max(1, Math.round(minutes * 0.7)) + '–' + Math.max(2, Math.round(minutes * 1.4)) + ' 分钟（' + backlog + ' 章）';
  })()) : '';
  const errors = document.getElementById('perfErrors');
  if (errors) {
    errors.innerHTML = (job?.failed ?? 0) > 0
      ? '<div class="banner warn">有 ' + job.failed + ' 章未能完成：' + esc(job.error ?? '查看技术详情中的失败原因') + '；可重试，已完成章节不会重做。</div>'
      : '';
  }
  // ---- technical details (collapsed) ----------------------------------
  const cards = [
    ['max_workers', learning?.max_workers ?? '—'],
    ['workers_active', active],
    ['job_status', job?.status ?? '—'],
    ['committed_chapters / quota', perf ? (perf.committed_chapters ?? 0) + ' / ' + (job?.total ?? '—') : '—'],
    ['chapters_per_minute', perf?.throughput_chapters_per_minute ?? '—'],
    ['total_llm_requests', perf ? perf.total_llm_requests : '—'],
    ['total_input_tokens', perf && perf.total_input_tokens !== null ? perf.total_input_tokens : '—'],
    ['total_output_tokens', perf && perf.total_output_tokens !== null ? perf.total_output_tokens : '—'],
    ['retry_count / rate_limit_count', perf ? (perf.total_retry_count ?? 0) + ' / ' + (perf.total_rate_limit_count ?? 0) : '—'],
    ['dedupe_before_llm', perf?.dedupe_before_llm ?? 0],
    ['batches.count / average_size', perf ? (perf.batches?.count ?? 0) + ' / ' + (perf.batches?.average_size ?? 0) : '—'],
    ['embedding new/cached/failed_pending', perf ? (perf.embedding?.new ?? 0) + '/' + (perf.embedding?.cached ?? 0) + '/' + (perf.embedding?.failed_pending ?? 0) : '—'],
  ];
  document.getElementById('perfStats').innerHTML = cards
    .map(([key, value]) => '<div class="card"' + (key === 'job_status' && job?.job_id ? ' title="任务编号 ' + esc(job.job_id) + '"' : '') + '><span class="n" style="font-size:16px">' + esc(value) + '</span><span class="k">' + esc(key) + '</span></div>')
    .join('');
  const taskNote = document.getElementById('perfTaskNote');
  if (taskNote) taskNote.textContent = job?.job_id ? ('任务编号：' + job.job_id + '（用于排查与续跑，可忽略）') : '';
  const stages = perf ? [
    ['queue_wait_ms', perf.stages.queue_wait_ms], ['claim_ms', perf.stages.claim_ms], ['llm_latency_ms', perf.stages.llm_latency_ms],
    ['evidence_validation_ms', perf.stages.evidence_validation_ms], ['card_file_write_ms', perf.stages.card_file_write_ms],
    ['sqlite_index_ms', perf.stages.sqlite_index_ms], ['embedding_ms', perf.stages.embedding_ms],
  ] : [];
  document.getElementById('perfStage').textContent = stages.length === 0
    ? '还没有性能数据。'
    : '分阶段累计：' + stages.map(([name, stage]) => name + ' ' + msText(stage?.total) + (stage?.p95 !== null && stage?.p95 !== undefined ? '（p95 ' + msText(stage.p95) + '）' : '')).join(' · ');
  const leases = learning?.leases;
  document.getElementById('perfCounters').textContent = leases === null || leases === undefined
    ? ''
    : 'leases live ' + (leases.live ?? 0) + ' · staged ' + (leases.staged ?? 0) + ' · expired ' + (leases.expired ?? 0);
  // Dispatch timeline (milliseconds between named milestones).
  const timelineNote = document.getElementById('dispatchTimeline');
  if (timelineNote) {
    const marks = dispatch.timeline ?? job?.timeline ?? [];
    if (marks.length === 0) {
      timelineNote.textContent = '还没有派发时间线。';
    } else {
      const stamp = entry => shortTime(entry.at) + '  ' + (entry.label ?? entry.event);
      timelineNote.textContent = marks.map(stamp).join('\\n') + '\\n\\n各阶段耗时（毫秒）：' + JSON.stringify(dispatch.milestones ?? {}, null, 2);
    }
  }
  const dispatchNow = document.getElementById('dispatchNow');
  if (dispatchNow) dispatchNow.textContent = dispatch.text ?? '当前没有学习任务。';
  const dispatchWhy = document.getElementById('dispatchWhy');
  if (dispatchWhy) {
    dispatchWhy.textContent = job?.running === true
      ? '工作单元等待领取章节与等待模型可用是两种不同状态：前者说明没有可领章节，后者说明模型服务繁忙；界面分别显示。'
      : '';
  }
}

/** Fetch one page of per-chapter performance (server-side paging). */
async function loadPerf(page) {
  const msg = document.getElementById('perfMsg');
  if (msg) msg.textContent = '读取中…';
  try {
    const data = await api('/api/learning/perf?page=' + encodeURIComponent(page) + '&page_size=12&sort_by=total_duration_ms&sort_order=desc');
    if (data.ok !== true) { if (msg) msg.textContent = '读取失败：' + (data.message ?? '未知错误'); return; }
    state.perfRows = data.chapters ?? [];
    state.pages.perf = data.pagination?.page ?? 1;
    state.totals.perf = data.pagination?.total_items ?? 0;
    const rows = state.perfRows;
    document.getElementById('perfChapters').innerHTML = rows.length === 0
      ? '<tr><td colspan="10" class="muted">还没有章节性能记录。</td></tr>'
      : rows.map(row => '<tr>'
        + '<td>' + esc((row.book_title ? '《' + row.book_title + '》· ' : '') + (row.chapter_title ?? row.chapter_id)) + '</td>'
        + '<td>' + esc(outcomeText(row.outcome)) + '</td>'
        + '<td>' + msText(row.total_duration_ms) + '</td>'
        + '<td>' + msText(row.llm_latency_ms) + '</td>'
        + '<td>' + msText(row.evidence_validation_ms) + '</td>'
        + '<td>' + msText(row.card_file_write_ms) + '</td>'
        + '<td>' + msText(row.sqlite_index_ms) + '</td>'
        + '<td>' + msText(row.embedding_ms) + '</td>'
        + '<td>' + (row.card_count ?? 0) + '</td>'
        + '<td>' + (row.retry_count ?? 0) + ' / ' + (row.rate_limit_count ?? 0) + '</td>'
        + '</tr>').join('');
    renderPager('perf', state.totals.perf);
    if (msg) {
      const natural = data.natural ?? {};
      const parts = [natural.throughput ?? '', natural.remaining ?? ''].filter(text => text !== '' && text !== undefined);
      msg.textContent = '共 ' + (data.chapters_total ?? 0) + ' 章' + (parts.length > 0 ? ' · ' + parts.join(' · ') : '') + '（数据源：' + (data.source === 'memory' ? '内存快照' : '磁盘记录') + '）';
    }
    const stageHost = document.getElementById('perfStageNl');
    const sentences = data.natural?.stages ?? [];
    if (stageHost && sentences.length > 0) stageHost.textContent = sentences.map(entry => entry.sentence).join(' · ');
    const errHost = document.getElementById('perfErrors');
    const errors = data.natural?.errors ?? [];
    if (errHost) {
      errHost.innerHTML = errors.length === 0 ? '' : errors.map(entry => '<div class="banner warn">' + esc((entry.chapter_title ?? entry.chapter_id) + '：' + entry.reason + '；' + entry.next) + '</div>').join('');
    }
  } catch (error) {
    if (msg) msg.textContent = '读取失败：' + error;
  }
}
document.getElementById('perfSaveWorkers').addEventListener('click', async () => {
  const value = Number(document.getElementById('perfWorkers').value);
  const message = document.getElementById('perfWorkersMsg');
  if (!Number.isInteger(value) || value < 1 || value > 6) { message.textContent = '工作单元数量必须是 1–6 的整数'; return; }
  message.textContent = '保存中…';
  try {
    const saved = await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ maxWorkers: value }) });
    message.textContent = saved.ok ? ('已保存，当前生效 ' + saved.max_workers + ' 个工作单元（对下一个任务生效）') : ('保存失败：' + (saved.message ?? ''));
    refresh();
  } catch (error) {
    message.textContent = '保存失败：' + error;
  }
});
document.getElementById('perfLoad').addEventListener('click', () => loadPerf(1));

/* ---------------------------------------------------- noise recycle bin */
async function loadNoise(page) {
  const msg = document.getElementById('noiseMsg');
  if (msg) msg.textContent = '读取中…';
  try {
    const book = document.getElementById('noiseBook')?.value ?? '';
    const query = '?page=' + encodeURIComponent(page) + '&page_size=12' + (book === '' ? '' : '&book_id=' + encodeURIComponent(book));
    const data = await api('/api/noise' + query);
    if (data.ok !== true) { if (msg) msg.textContent = '读取失败：' + (data.message ?? '未知错误'); return; }
    state.pages.noise = data.pagination?.page ?? 1;
    state.totals.noise = data.pagination?.total_items ?? 0;
    const rows = data.items ?? [];
    document.getElementById('noiseRows').innerHTML = rows.length === 0
      ? '<tr><td colspan="7" class="muted">回收站是空的：已确认的噪音页面会出现在这里。</td></tr>'
      : rows.map(row => '<tr>'
        + '<td>' + esc(row.book_title ?? row.book_id) + '</td>'
        + '<td>第 ' + esc(row.pdf_physical_page_number) + ' 页</td>'
        + '<td>' + esc(row.classification_reason ?? '—') + '</td>'
        + '<td>' + esc(row.classification_source === 'user' ? '用户确认' : '规则判定') + '</td>'
        + '<td>' + esc(Number.isFinite(row.classification_confidence) ? Math.round(row.classification_confidence * 100) + '%' : '—') + '</td>'
        + '<td>' + esc(row.ocr_status ?? '—') + '</td>'
        + '<td><button data-noise="restore" data-page-id="' + esc(row.page_id) + '">恢复</button> '
        + '<button data-noise="remove" data-page-id="' + esc(row.page_id) + '">移除分类</button></td>'
        + '</tr>').join('');
    renderPager('noise', state.totals.noise);
    if (msg) msg.textContent = '回收站共 ' + state.totals.noise + ' 页（原始 PDF 与 OCR 产物都保留）';
    const select = document.getElementById('noiseBook');
    if (select && select.options.length <= 1 && Array.isArray(data.books)) {
      for (const entry of data.books) {
        const option = document.createElement('option');
        option.value = entry.book_id;
        option.textContent = entry.title ?? entry.book_id;
        select.appendChild(option);
      }
    }
    const candidateHost = document.getElementById('noiseCandidates');
    if (candidateHost) {
      const candidates = data.candidates ?? [];
      candidateHost.innerHTML = candidates.length === 0
        ? ''
        : ('<b>待确认的噪音候选</b>（规则不够确定，需要你确认；确认前仍按普通页面看待）'
          + candidates.slice(0, 20).map(entry => '<div class="row" style="margin-top:6px">《' + esc(entry.book_title ?? entry.book_id) + '》第 ' + esc(entry.pdf_physical_page_number) + ' 页 · ' + esc(entry.classification_reason ?? '') + ' <button data-noise="confirm" data-page-id="' + esc(entry.page_id) + '">确认为噪音</button> <button data-noise="learnable" data-page-id="' + esc(entry.page_id) + '">标为可学习</button></div>').join(''));
    }
  } catch (error) {
    if (msg) msg.textContent = '读取失败：' + error;
  }
}
document.getElementById('noiseReload').addEventListener('click', () => loadNoise(1));
document.getElementById('noiseBook').addEventListener('change', () => loadNoise(1));
document.getElementById('noiseScan').addEventListener('click', async () => {
  const msg = document.getElementById('noiseMsg');
  if (msg) msg.textContent = '正在用本地规则检查各书的书框页（封面、版权页、空白页）…';
  try {
    const result = await api('/api/noise/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    if (msg) msg.textContent = result.ok === true
      ? ('已检查 ' + result.books + ' 本书：确认噪音 ' + result.confirmed + ' 页，待确认候选 ' + result.candidates + ' 页。')
      : ('识别失败：' + (result.message ?? '未知错误'));
    loadNoise(1);
  } catch (error) {
    if (msg) msg.textContent = '识别失败：' + error;
  }
});
document.addEventListener('click', async event => {
  const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-noise]') : null;
  if (button === null) return;
  const action = button.getAttribute('data-noise');
  const pageId = button.getAttribute('data-page-id');
  const msg = document.getElementById('noiseMsg');
  button.disabled = true;
  try {
    if (action === 'restore') {
      const result = await api('/api/noise/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_id: pageId }) });
      if (msg) msg.textContent = result.ok === true ? '已恢复该页，正在从回收站移出' : ('恢复失败：' + (result.message ?? ''));
    } else if (action === 'remove') {
      const result = await api('/api/noise/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_id: pageId }) });
      if (msg) msg.textContent = result.ok === true ? '已移除分类（原始 PDF 与 OCR 产物未删除）' : ('操作失败：' + (result.message ?? ''));
    } else {
      const classification = action === 'learnable' ? 'learnable' : 'noise_confirmed';
      const result = await api('/api/noise/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page_id: pageId, classification }) });
      if (msg) msg.textContent = result.ok === true ? '已记录你的分类决定' : ('操作失败：' + (result.message ?? ''));
    }
    loadNoise(state.pages.noise);
    refresh();
  } catch (error) {
    if (msg) msg.textContent = '操作失败：' + error;
  } finally {
    button.disabled = false;
  }
});

/* --------------------------------------------------------------- OCR job */
const OCR_BUCKET_TEXT = {
  text_layer_available: '已有文字层（无需 OCR）',
  noise_excluded: '已确认噪音（按你的决定排除）',
  ocr_succeeded: 'OCR 成功',
  ocr_low_quality: '质量不足',
  ocr_failed: '处理失败',
  ocr_pending: '等待处理',
  ocr_running: '正在处理',
  manual_attention: '需要人工处理',
};
const OCR_STATUS_TEXT = {
  queued: '已排队', running: '正在处理', paused: '已暂停', cancel_requested: '正在停止',
  cancelled: '已停止', interrupted: '已中断（可继续）', completed: '全部完成',
  completed_with_issues: '完成但有需要处理的页', coverage_incomplete: '覆盖统计不完整', failed: '任务失败',
};
function renderOcrJob(ocr) {
  const host = document.getElementById('ocrJobBox');
  if (!host) return;
  const job = ocr?.job ?? null;
  if (job === null) { host.innerHTML = '<span class="muted">还没有 OCR 任务。</span>'; }
  else {
    const status = OCR_STATUS_TEXT[job.status] ?? job.status;
    const attempts = job.attempts ?? {};
    const totals = job.totals ?? {};
    const buttons = ['running', 'queued'].includes(job.status)
      ? '<button data-ocr-action="pause" data-job-id="' + esc(job.ocr_job_id) + '">暂停</button> <button data-ocr-action="cancel" data-job-id="' + esc(job.ocr_job_id) + '">停止</button>'
      : (['paused', 'interrupted', 'failed', 'cancelled'].includes(job.status)
        ? '<button data-ocr-action="resume" data-job-id="' + esc(job.ocr_job_id) + '">继续</button>'
        : '');
    host.innerHTML = '<div>OCR 任务 <code>' + esc(job.ocr_job_id) + '</code>：<b>' + esc(status) + '</b> · 已处理 ' + esc(attempts.pages ?? 0) + ' 页 · 成功 ' + esc(attempts.pages_ocr_succeeded ?? 0) + ' · 低质量 ' + esc(attempts.pages_low_quality ?? 0) + ' · 失败 ' + esc(attempts.pages_failed ?? 0) + ' · 待人工 ' + esc(attempts.pages_manual ?? 0) + ' ' + buttons + '</div>'
      + (totals.equation_ok === false ? '<div class="banner err">页数账本不相等：任务不得显示“全部完成”。</div>' : '');
  }
  const ledger = ocr?.ledger ?? null;
  const ledgerHost = document.getElementById('ocrLedger');
  if (ledgerHost && ledger) {
    const buckets = ledger.buckets ?? {};
    const rows = Object.keys(OCR_BUCKET_TEXT).map(key => OCR_BUCKET_TEXT[key] + '：' + (buckets[key] ?? 0));
    const sum = Object.keys(OCR_BUCKET_TEXT).reduce((total, key) => total + (buckets[key] ?? 0), 0);
    ledgerHost.innerHTML = '<div>' + rows.join(' · ') + '</div><div>合计 ' + sum + ' / 全库总页数 ' + (ledger.total_pdf_pages ?? 0) + (ledger.equation_ok === true ? ' · 账本相等 ✔' : ' · 账本不相等 ✘') + '</div><div>本次 OCR 目标页：' + (ledger.target_pages ?? 0) + '（目标页数不是总页数）</div>';
  }
}
document.addEventListener('click', async event => {
  const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-ocr-action]') : null;
  if (button === null) return;
  const action = button.getAttribute('data-ocr-action');
  const jobId = button.getAttribute('data-job-id');
  const msg = document.getElementById('ocrMsg');
  button.disabled = true;
  try {
    const result = await api('/api/ocr/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_id: jobId, action }) });
    if (msg) msg.textContent = result.ok === true ? ({ pause: '已请求暂停：当前页完成后停下', resume: '已继续该任务', cancel: '已请求停止' }[action] ?? '已提交') : ('操作失败：' + (result.message ?? ''));
    refresh();
  } catch (error) {
    if (msg) msg.textContent = '操作失败：' + error;
  } finally {
    button.disabled = false;
  }
});

document.getElementById('uploadBtn').addEventListener('click', async () => {
  const input = document.getElementById('file');
  const box = document.getElementById('uploadMsg');
  box.hidden = false;
  if (!input.files.length) { box.className = 'banner warn'; box.textContent = '先选至少一个 PDF 文件。'; return; }
  const form = new FormData();
  for (const file of input.files) form.append('files', file, file.name);
  form.append('discipline', document.getElementById('discipline').value);
  form.append('edition', document.getElementById('edition').value);
  document.getElementById('uploadBtn').disabled = true;
  box.className = 'banner';
  box.textContent = '上传并导入中（大文件需要几十秒）…';
  try {
    const data = await api('/api/upload', { method: 'POST', body: form });
    const results = Array.isArray(data.results) ? data.results : [];
    const imported = Number(data.imported ?? 0);
    const failed = results.filter(entry => entry.ok !== true && entry.skipped !== true).length;
    const skipped = results.filter(entry => entry.skipped === true).length;
    if (imported > 0) {
      box.className = 'banner ok';
      // Count only: the requirement is "how many succeeded", not a book list.
      box.textContent = '✓ 成功上传 ' + imported + ' 本书'
        + (failed > 0 ? '，失败 ' + failed + ' 本' : '')
        + (skipped > 0 ? '（另有 ' + skipped + ' 本已在库中，未重复导入）' : '');
    } else {
      box.className = 'banner err';
      box.textContent = '导入失败：' + (data.message ?? (failed > 0 ? '这 ' + failed + ' 本都没有导入成功' : '没有可导入的 PDF'));
    }
  } catch (error) {
    box.className = 'banner err';
    box.textContent = '上传失败：' + error;
  } finally {
    document.getElementById('uploadBtn').disabled = false;
    refresh();
  }
});
document.getElementById('learnBtn').addEventListener('click', async () => {
  const count = Number(document.getElementById('count').value) || 1;
  document.getElementById('learnBtn').disabled = true;
  document.getElementById('log').textContent = '已提交，模型在逐章阅读（每章可能需要几十秒）…';
  const result = await api('/api/learn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ count }) });
  if (result.ok !== true) {
    document.getElementById('learnMsg').textContent = '未启动：' + (result.message ?? '');
    document.getElementById('learnBtn').disabled = false;
  }
  refresh();
});
document.getElementById('learnStop').addEventListener('click', async () => {
  const msg = document.getElementById('learnMsg');
  if (!window.confirm('停止自动学习？当前章读完后停下，已产出的章节保留，稍后可续跑。')) return;
  const button = document.getElementById('learnStop');
  button.disabled = true;
  msg.textContent = '正在请求停止…';
  try {
    const result = await api('/api/learn/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    msg.textContent = result.ok === true
      ? (result.note ?? '已请求停止：当前章读完后停下，已产出的章节保留')
      : ('未能停止：' + (result.message ?? '当前没有运行中的任务'));
  } catch (error) {
    msg.textContent = '停止请求失败：' + error;
  }
  refresh();
});
document.getElementById('ocrBtn').addEventListener('click', async () => {
  const button = document.getElementById('ocrBtn');
  const msg = document.getElementById('ocrMsg');
  const scope = document.getElementById('ocrScope').value;
  const engine = document.getElementById('ocrEngine').value;
  const body = { scope, engine };
  if (scope === 'batch') { body.max_pages = 40; body.books = 2; }
  button.disabled = true;
  msg.textContent = engine === 'vision' ? '正在检查视觉 OCR 分支…' : '已提交，后台 OCR 中…';
  try {
    const result = await api('/api/ocr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (result.ok !== true) {
      msg.textContent = '未启动：' + (result.message ?? '');
    } else if (result.mode === 'plan') {
      msg.textContent = '视觉 OCR：正在渲染页面并生成转写计划，完成后按提示用 vision_ocr 转写…';
    } else if (result.ocr_job_id) {
      msg.textContent = '已创建持久化 OCR 任务 ' + result.ocr_job_id + (result.fallback_reason ? '（' + result.fallback_reason + '）' : '') + '：逐页处理并写检查点，可暂停/继续；是否真的全部完成以页数账本为准。';
    } else {
      msg.textContent = '已提交 OCR 任务，进度见上方。';
    }
  } catch (error) {
    msg.textContent = '启动失败：' + error;
  } finally {
    button.disabled = false;
    refresh();
  }
});
async function loadModels() {
  try {
    const data = await api('/api/models');
    const select = document.getElementById('localModel');
    const chosen = data.selected?.provider === 'ollama' ? data.selected.model : '';
    const options = (data.ollama ?? []).map(model => {
      const label = model.id + (model.chat ? '' : '（嵌入模型，不能学习）');
      return '<option value="' + esc(model.id) + '"' + (model.chat ? '' : ' disabled') + (model.id === chosen ? ' selected' : '') + '>' + esc(label) + '</option>';
    });
    select.innerHTML = options.join('') || '<option value="">（未检测到本地模型）</option>';
    document.getElementById('localHint').textContent = data.ollama_error ? '（Ollama 不可用：' + data.ollama_error + '）' : (data.ollama ?? []).filter(model => model.chat).length + ' 个可聊模型';
    document.getElementById('cloudBase').value = data.cloud?.baseURL ?? '';
    document.getElementById('cloudModel').value = data.cloud?.model ?? '';
    document.getElementById('cloudKey').placeholder = data.cloud?.has_key ? 'API key（已保存，留空不改）' : 'API key';
    document.getElementById('provider').value = data.selected?.provider === 'openai' ? 'openai' : 'ollama';
    document.getElementById('cloudBox').style.display = data.selected?.provider === 'openai' ? '' : 'none';
    document.getElementById('localBox').style.display = data.selected?.provider === 'openai' ? 'none' : '';
    if (data.selected?.provider === 'openai') document.getElementById('model').textContent = data.selected.model || '—';
  } catch (error) {
    document.getElementById('modelMsg').textContent = '读取模型列表失败：' + error;
  }
}
document.getElementById('provider').addEventListener('change', () => {
  const cloud = document.getElementById('provider').value === 'openai';
  document.getElementById('cloudBox').style.display = cloud ? '' : 'none';
  document.getElementById('localBox').style.display = cloud ? 'none' : '';
});
document.getElementById('saveModel').addEventListener('click', async () => {
  const provider = document.getElementById('provider').value;
  const body = {
    provider,
    model: document.getElementById('localModel').value,
    baseURL: document.getElementById('cloudBase').value,
    cloudModel: document.getElementById('cloudModel').value,
    apiKey: document.getElementById('cloudKey').value,
  };
  document.getElementById('modelMsg').textContent = '保存中…';
  try {
    const saved = await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    document.getElementById('modelMsg').textContent = '已保存：' + (saved.selected?.model ?? '') + (saved.cloud_has_key ? '（云端 key 已保存）' : '');
    document.getElementById('cloudKey').value = '';
    loadModels();
  } catch (error) {
    document.getElementById('modelMsg').textContent = '保存失败：' + error;
  }
});
let LIB = { cards: [], claims: [], books: [] };
let EDITING = null;

async function loadLibrary() {
  try {
    LIB = await api('/api/library');
    renderLibCards();
    renderLibClaims();
    document.getElementById('libMsg').textContent = '共 ' + LIB.cards.length + ' 张卡 / ' + LIB.claims.length + ' 条主张';
  } catch (error) {
    document.getElementById('libMsg').textContent = '读取知识库失败：' + error;
  }
}
function renderLibCards() {
  const type = document.getElementById('fType').value;
  const review = document.getElementById('fReview').value;
  const search = document.getElementById('fSearch').value.trim();
  const rows = LIB.cards.filter(card =>
    (type === '' || card.type === type) &&
    (review === '' || card.review_status === review) &&
    (search === '' || String(card.title ?? '').includes(search)));
  state.cardRows = rows;
  if (rows.length === 0) {
    document.getElementById('libCards').innerHTML = '<tr><td colspan="6" class="muted">没有匹配的知识卡。</td></tr>';
    renderPager('cards', 0);
  } else {
    const { start } = pageOf('cards', rows.length);
    document.getElementById('libCards').innerHTML = rows.slice(start, start + PAGE_SIZE).map(card => '<tr><td><input type="checkbox" data-check="' + esc(card.id) + '"' + (SELECTED.has(card.id) ? ' checked' : '') + '></td><td>' + esc(card.title) + '</td><td>' + esc(card.type) + '</td><td><span class="tag">' + esc(card.review_status) + '</span></td><td>' + esc(card.model ?? '—') + '</td><td><button data-edit="' + esc(card.id) + '">编辑</button></td></tr>').join('');
    for (const button of document.querySelectorAll('#libCards [data-edit]')) {
      button.addEventListener('click', () => openCard(button.getAttribute('data-edit')));
    }
    renderPager('cards', rows.length);
  }
  // Selection survives paging; "全选" then means "everything matching the filter",
  // which is what a reviewer expects before running a batch.
  const checkAll = document.getElementById('checkAll');
  if (checkAll) checkAll.checked = rows.length > 0 && rows.every(card => SELECTED.has(card.id));
}
let OPEN_CLAIMS = new Set();
function claimOptions(selected, values) {
  return values.map(value => '<option value="' + value + '"' + (value === selected ? ' selected' : '') + '>' + value + '</option>').join('');
}
function renderLibClaims() {
  const statuses = ['supported_under_applicable_standard', 'provisionally_supported', 'contested', 'hypothesis_or_unverified', 'unsupported_by_present_material', 'contradicted_by_available_evidence', 'undetermined_or_unclassifiable', 'not_assessable_from_current_material'];
  const modalities = ['necessary', 'contingent', 'possible', 'probabilistic', 'counterfactual', 'unknown'];
  if (LIB.claims.length === 0) {
    document.getElementById('libClaims').innerHTML = '<tr><td colspan="4" class="muted">还没有主张。</td></tr>';
    renderPager('claims', 0);
    return;
  }
  const { start } = pageOf('claims', LIB.claims.length);
  const html = [];
  LIB.claims.slice(start, start + PAGE_SIZE).forEach((claim, offset) => {
    const index = start + offset;
    const open = OPEN_CLAIMS.has(claim.claim_id);
    const label = '#' + (index + 1);
    html.push('<tr><td><button data-claim-toggle="' + esc(claim.claim_id) + '" title="' + esc(claim.claim_id) + '">' + label + '</button></td>' +
      '<td><span class="tag">' + esc(claim.epistemic_status) + '</span></td>' +
      '<td>' + esc(claim.modality) + '</td>' +
      '<td><button data-claim-toggle="' + esc(claim.claim_id) + '">' + (open ? '收起' : '展开') + '</button></td></tr>');
    if (!open) return;
    html.push('<tr data-claim-detail="' + esc(claim.claim_id) + '"><td colspan="4">' +
      '<div style="margin-bottom:6px"><b>' + label + '</b> [' + esc(claim.claim_type) + '] ' + esc(claim.claim_text) + '</div>' +
      '<div class="muted" style="margin-bottom:6px">主张 ID：' + esc(claim.claim_id) + (claim.confidence ? ' · 置信度 ' + esc(claim.confidence) : '') + '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
      '<label>状态 <select data-claim-status="' + esc(claim.claim_id) + '">' + claimOptions(claim.epistemic_status, statuses) + '</select></label>' +
      '<label>模态 <select data-claim-modality="' + esc(claim.claim_id) + '">' + claimOptions(claim.modality, modalities) + '</select></label>' +
      '<input data-claim-reason="' + esc(claim.claim_id) + '" value="' + esc(claim.uncertainty_reason ?? '') + '" placeholder="缺什么材料/哪两件事分不开" style="width:260px">' +
      '<button data-claim-save="' + esc(claim.claim_id) + '">保存</button>' +
      '</div></td></tr>');
  });
  document.getElementById('libClaims').innerHTML = html.join('');
  renderPager('claims', LIB.claims.length);
  for (const button of document.querySelectorAll('#libClaims [data-claim-toggle]')) {
    button.addEventListener('click', () => {
      const id = button.getAttribute('data-claim-toggle');
      if (OPEN_CLAIMS.has(id)) OPEN_CLAIMS.delete(id); else OPEN_CLAIMS.add(id);
      renderLibClaims();
    });
  }
  for (const button of document.querySelectorAll('#libClaims [data-claim-save]')) {
    button.addEventListener('click', async () => {
      const id = button.getAttribute('data-claim-save');
      const status = document.querySelector('[data-claim-status="' + id + '"]').value;
      const modality = document.querySelector('[data-claim-modality="' + id + '"]').value;
      const reason = document.querySelector('[data-claim-reason="' + id + '"]').value;
      const result = await api('/api/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, patch: { epistemic_status: status, modality, uncertainty_reason: reason }, change_reason: '面板纠错' }) });
      document.getElementById('libMsg').textContent = result.ok ? '主张已更新：' + id : '保存失败：' + (result.message ?? JSON.stringify(result.details ?? ''));
      loadLibrary();
    });
  }
}
/* ------------------------------------------------------- card editor (modal) */
let LAST_FOCUS = null;
function openEditor() {
  LAST_FOCUS = document.activeElement;
  document.getElementById('editor').style.display = 'flex';
  try { document.body.style.overflow = 'hidden'; } catch (error) { /* iframe-less environments */ }
  const input = document.getElementById('edTitleInput');
  if (input) { input.focus(); input.select(); }
}
function closeEditor() {
  document.getElementById('editor').style.display = 'none';
  EDITING = null;
  try { document.body.style.overflow = ''; } catch (error) { /* ignore */ }
  if (LAST_FOCUS && typeof LAST_FOCUS.focus === 'function') { try { LAST_FOCUS.focus(); } catch (error) { /* ignore */ } }
}
document.getElementById('edClose').addEventListener('click', closeEditor);
document.getElementById('editor').addEventListener('click', event => {
  // Clicking the backdrop dismisses; clicking inside the dialog does not.
  if (event.target === document.getElementById('editor')) closeEditor();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && EDITING) { event.preventDefault(); closeEditor(); }
});
async function openCard(id) {
  const data = await api('/api/card?id=' + encodeURIComponent(id));
  if (!data.ok) { document.getElementById('libMsg').textContent = data.message; return; }
  EDITING = id;
  document.getElementById('edTitle').textContent = '编辑：' + id;
  document.getElementById('edTitleInput').value = data.card.meta.title ?? '';
  document.getElementById('edBody').value = data.card.body ?? '';
  document.getElementById('edReview').value = data.card.meta.review_status ?? 'needs_review';
  document.getElementById('edConfidence').value = data.card.meta.confidence ?? 'low';
  const evidence = (data.card.meta.evidence ?? []).map(entry => (entry.book_id ?? '?') + ' / ' + (entry.chapter_id ?? '?') + ' p.' + (entry.pdf_page ?? '?') + '  ' + (entry.anchor_snippet ?? ''));
  document.getElementById('edEvidence').textContent = evidence.join('\\n') || '（没有来源证据）';
  document.getElementById('edSource').style.display = 'none';
  document.getElementById('edMsg').textContent = '版本 ' + (data.card.meta.version ?? '?');
  document.getElementById('edMsg').dataset.book = (data.card.meta.book_ids ?? [])[0] ?? '';
  document.getElementById('edMsg').dataset.chapter = (data.card.meta.chapter_ids ?? [])[0] ?? '';
  openEditor();
}
document.getElementById('reloadLib').addEventListener('click', loadLibrary);
function checkedCardIds() {
  // Drop ids that no longer exist (deleted in another tab, or after a reload).
  const known = new Set(LIB.cards.map(card => card.id));
  return [...SELECTED].filter(id => known.has(id));
}
document.getElementById('libCards').addEventListener('change', event => {
  const box = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-check]') : null;
  if (box === null) return;
  if (box.checked) SELECTED.add(box.getAttribute('data-check'));
  else SELECTED.delete(box.getAttribute('data-check'));
  const checkAll = document.getElementById('checkAll');
  if (checkAll) checkAll.checked = (state.cardRows ?? []).length > 0 && state.cardRows.every(card => SELECTED.has(card.id));
});
document.getElementById('checkAll').addEventListener('change', event => {
  const ids = (state.cardRows ?? []).map(card => card.id);
  if (event.target.checked) ids.forEach(id => SELECTED.add(id));
  else ids.forEach(id => SELECTED.delete(id));
  renderLibCards();
});
async function runBatchReview(action) {
  const ids = checkedCardIds();
  const msg = document.getElementById('batchMsg');
  if (ids.length === 0) { msg.textContent = '先勾选要处理的卡片。'; return }
  if (action === 'approve' && !confirm('对选中的 ' + ids.length + ' 张卡执行质量核对并通过？核对未通过的会保留并报告。')) return;
  msg.textContent = '处理中…';
  try {
    const result = await api('/api/review/batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, action }) });
    const failures = (result.results ?? []).filter(entry => !entry.ok);
    msg.textContent = (action === 'approve' ? '批量通过：' : '批量退回：') + '成功 ' + result.succeeded + ' 张，未通过 ' + result.failed + ' 张'
      + (failures.length > 0 ? '（' + failures.slice(0, 3).map(entry => (entry.title ?? entry.id) + '：' + (entry.message ?? entry.problems?.join('；') ?? '校验未过')).join('；') + '）' : '');
    loadLibrary();
  } catch (error) {
    msg.textContent = '批量处理失败：' + error;
  }
}
document.getElementById('batchApprove').addEventListener('click', () => runBatchReview('approve'));
document.getElementById('batchRevert').addEventListener('click', () => runBatchReview('revert'));
document.getElementById('fType').addEventListener('change', () => { state.pages.cards = 1; renderLibCards(); });
document.getElementById('fReview').addEventListener('change', () => { state.pages.cards = 1; renderLibCards(); });
document.getElementById('fSearch').addEventListener('input', () => { state.pages.cards = 1; renderLibCards(); });
document.getElementById('edSave').addEventListener('click', async () => {
  if (!EDITING) return;
  const result = await api('/api/card', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    id: EDITING,
    patch: {
      title: document.getElementById('edTitleInput').value,
      body: document.getElementById('edBody').value,
      review_status: document.getElementById('edReview').value,
      confidence: document.getElementById('edConfidence').value,
    },
  }) });
  document.getElementById('edMsg').textContent = result.ok ? ('已保存，版本 ' + result.version) : ('未通过校验：' + (result.errors ?? []).slice(0, 3).join('；'));
  loadLibrary();
});
document.getElementById('edRecheck').addEventListener('click', async () => {
  if (!EDITING) return;
  const result = await api('/api/card/recheck', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: EDITING }) });
  const report = result.report ?? {};
  document.getElementById('edMsg').textContent = '核对结果：' + (report.verdict ?? '?') + '，来源核验率 ' + Math.round((report.verified_ratio ?? 0) * 100) + '%' + ((report.problems ?? []).length ? '；问题：' + report.problems.slice(0, 2).join('；') : '');
  loadLibrary();
});
document.getElementById('edText').addEventListener('click', async () => {
  const box = document.getElementById('edMsg');
  const bookId = box.dataset.book;
  const chapterId = box.dataset.chapter;
  const data = await api('/api/chapter?book_id=' + encodeURIComponent(bookId) + '&chapter_id=' + encodeURIComponent(chapterId));
  document.getElementById('edSource').textContent = data.text || '（没有正文）';
  document.getElementById('edSource').style.display = '';
});
document.getElementById('edDelete').addEventListener('click', async () => {
  if (!EDITING) return;
  if (!confirm('删除这张卡及其全部历史版本？此操作不可恢复。')) return;
  const result = await api('/api/card/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: EDITING }) });
  document.getElementById('edMsg').textContent = result.ok ? ('已删除：' + result.removed.join('、')) : '删除失败：' + (result.message ?? '');
  if (result.ok) { SELECTED.delete(EDITING); closeEditor(); }
  loadLibrary();
});
document.getElementById('exportBtn').addEventListener('click', async () => {
  document.getElementById('exportMsg').textContent = '导出中…';
  try {
    const result = await api('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'knowledge_only' }) });
    if (!result.ok) { document.getElementById('exportMsg').textContent = '导出失败：' + (result.message ?? JSON.stringify(result.verification ?? result)); return; }
    document.getElementById('exportMsg').innerHTML = '已生成 ' + result.file + '（' + result.file_count + ' 个文件，' + Math.round((result.bytes ?? 0) / 1024) + ' KB）· <a href="' + result.download + '">下载</a>';
  } catch (error) {
    document.getElementById('exportMsg').textContent = '导出失败：' + error;
  }
});
document.getElementById('importPreview').addEventListener('click', async () => {
  const input = document.getElementById('importFile');
  if (!input.files.length) { document.getElementById('importMsg').textContent = '先选一个迁移包。'; return; }
  const form = new FormData();
  form.append('file', input.files[0], input.files[0].name);
  document.getElementById('importMsg').textContent = '读取迁移包…';
  try {
    const result = await api('/api/import?mode=preview', { method: 'POST', body: form });
    document.getElementById('importPlan').style.display = '';
    document.getElementById('importPlan').textContent = JSON.stringify(result.preview ?? result, null, 2);
    document.getElementById('importMsg').textContent = result.ok ? '预览完成（未写入）' : ('预览失败：' + (result.message ?? ''));
  } catch (error) {
    document.getElementById('importMsg').textContent = '预览失败：' + error;
  }
});
document.getElementById('importMerge').addEventListener('click', async () => {
  const input = document.getElementById('importFile');
  if (!input.files.length) { document.getElementById('importMsg').textContent = '先选一个迁移包。'; return; }
  if (!confirm('把迁移包合并进当前知识库？冲突条目会保留当前版本，归档侧副本另存。')) return;
  const form = new FormData();
  form.append('file', input.files[0], input.files[0].name);
  document.getElementById('importMsg').textContent = '合并导入中…';
  try {
    const result = await api('/api/import?mode=merge', { method: 'POST', body: form });
    document.getElementById('importMsg').textContent = result.ok
      ? ('合并完成：写入 ' + result.written + ' 个文件，冲突 ' + result.conflicts + ' 条')
      : ('导入失败：' + (result.message ?? ''));
    loadLibrary();
  } catch (error) {
    document.getElementById('importMsg').textContent = '导入失败：' + error;
  }
});
/* ---------------------------------------------------------- danger zone */
function purgeModules() {
  return [...document.querySelectorAll('[data-module]:checked')].map(box => box.getAttribute('data-module'));
}
function purgeScope() {
  const mode = document.getElementById('purgeScope').value;
  if (mode === 'book') return { book_id: document.getElementById('purgeBookId').value.trim() };
  if (mode === 'type') return { type: document.getElementById('purgeType').value };
  if (mode === 'review') return { review_status: document.getElementById('purgeReview').value };
  return { all: true };
}
document.getElementById('purgeScope').addEventListener('change', () => {
  const mode = document.getElementById('purgeScope').value;
  document.getElementById('purgeBookId').style.display = mode === 'book' ? '' : 'none';
  document.getElementById('purgeType').style.display = mode === 'type' ? '' : 'none';
  document.getElementById('purgeReview').style.display = mode === 'review' ? '' : 'none';
});
document.getElementById('purgePlanBtn').addEventListener('click', async () => {
  const modules = purgeModules();
  const msg = document.getElementById('purgeMsg');
  if (modules.length === 0) { msg.textContent = '先勾选要删除的模块。'; return }
  msg.textContent = '正在计算影响…';
  const result = await api('/api/purge/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modules, scope: purgeScope() }) });
  const plan = result.plan ?? {};
  document.getElementById('purgePlan').style.display = '';
  document.getElementById('purgePlan').textContent = JSON.stringify({ blockers: plan.blockers, impact: plan.impact, dangling_preview: plan.dangling_preview?.slice(0, 10), confirm_token: plan.confirm_token }, null, 2);
  msg.textContent = plan.blockers?.length ? ('不能执行：' + plan.blockers.map(entry => entry.message).join('；')) : '预览完成（未写入任何内容）';
});
document.getElementById('purgeExecBtn').addEventListener('click', async () => {
  const modules = purgeModules();
  const msg = document.getElementById('purgeMsg');
  if (modules.length === 0) { msg.textContent = '先勾选要删除的模块。'; return }
  const confirmValue = document.getElementById('purgeConfirm').value.trim();
  if (!confirmValue) { msg.textContent = '请在确认框输入知识库标识。'; return }
  if (!window.confirm('确认执行删除？内容会移入回收站，原始 PDF 不会删除。')) return;
  msg.textContent = '执行中…';
  const result = await api('/api/purge/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modules, scope: purgeScope(), confirm: confirmValue }) });
  if (!result.ok) {
    msg.textContent = '未执行：' + ((result.blockers ?? []).map(entry => entry.message).join('；') || result.message || '未知原因');
    return;
  }
  msg.textContent = '已删除：书 ' + (result.deleted?.books ?? 0) + ' 本、卡 ' + (result.deleted?.cards ?? 0) + ' 张、主张 ' + (result.deleted?.claims ?? 0) +
    ' 条、章节 ' + (result.deleted?.learned_chapters ?? 0) + '；回收站条目 ' + result.entry_id + '；悬空引用 ' + (result.dangling_count ?? 0) + ' 处（已列出，未自动修改）';
  if (result.dangling?.length) {
    document.getElementById('purgePlan').style.display = '';
    document.getElementById('purgePlan').textContent = JSON.stringify(result.dangling, null, 2);
  }
  loadTrash(); loadLibrary(); refresh();
});
async function loadTrash() {
  const data = await api('/api/trash');
  const rows = data.entries ?? [];
  document.getElementById('trashRows').innerHTML = rows.length === 0
    ? '<tr><td colspan="5" class="muted">回收站为空。</td></tr>'
    : rows.map(entry => '<tr><td>' + esc(entry.at) + '</td><td>' + esc((entry.modules ?? []).join(',')) + '</td><td>' + (entry.trashed_files ?? 0) + '</td><td>' + (entry.dangling ?? 0) + '</td><td><button data-restore="' + esc(entry.entry_id) + '">恢复</button></td></tr>').join('');
  for (const button of document.querySelectorAll('#trashRows [data-restore]')) {
    button.addEventListener('click', async () => {
      const result = await api('/api/trash/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entry_id: button.getAttribute('data-restore') }) });
      document.getElementById('trashMsg').textContent = result.ok ? ('已恢复 ' + result.restored_files + ' 个文件') : ('恢复失败：' + (result.message ?? ''));
      loadTrash(); loadLibrary(); refresh();
    });
  }
}
document.getElementById('trashEmptyBtn').addEventListener('click', async () => {
  const confirmValue = document.getElementById('trashConfirm').value.trim();
  if (!window.confirm('清空回收站将永久删除其中的文件，无法恢复。继续？')) return;
  const result = await api('/api/trash/empty', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: confirmValue }) });
  document.getElementById('trashMsg').textContent = result.ok ? ('已清空 ' + result.emptied + ' 个条目') : ('未清空：' + (result.message ?? ''));
  loadTrash();
});
loadTrash();
loadLibrary();
loadMlf();
loadObservatory();
loadModels();
loadNoise(1);
refresh();
setInterval(refresh, 8000);
</script></body></html>`

function json(response, code, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // The DSH settings page probes this endpoint from another origin.
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  })
  response.end(body)
}

async function readBody(request, limit = 200 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > limit) throw new Error('上传内容超过 200MB 限制')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function createServer(root) {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
    try {
      // v2.0 governance + observatory API. Returns false for every other path.
      if (await handleMlfRequest({ root, request, response, url, json, readBody })) return
      if (request.method === 'GET' && url.pathname === '/api/health') {
        const kbConfig = await readJson(layout(root).config).catch(() => undefined)
        json(response, 200, {
          ok: true,
          app: 'humanities-kb-panel',
          kb_root: root,
          root_canonical: canonicalPath(root),
          kb_id: kbConfig?.kb_id ?? null,
          root_source: PANEL_SOURCE,
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/library') {
        const index = await openIndex(root)
        try {
          const books = index.listBooks().map(book => ({
            book_id: book.book_id,
            title: book.title,
            discipline: book.primary_discipline ?? null,
            edition: book.edition ?? null,
            chapters: index.listChapters(book.book_id).map(chapter => ({ chapter_id: chapter.chapter_id, title: chapter.title, status: chapter.status, pdf_pages: chapter.pdf_pages })),
          }))
          const cards = index.listItems({}).map(card => ({
            id: card.id,
            type: card.type,
            title: card.title,
            review_status: card.review_status ?? 'pending',
            confidence: card.confidence ?? null,
            model: (card.tags ?? []).find(tag => String(tag).startsWith('model:'))?.slice(6) ?? null,
            book_ids: card.book_ids ?? [],
            updated_at: card.updated_at ?? null,
          }))
          const claims = (await listClaims(root)).map(claim => ({
            claim_id: claim.claim_id,
            claim_text: claim.claim_text,
            claim_type: claim.claim_type,
            epistemic_status: claim.epistemic_status,
            modality: claim.modality,
            uncertainty_reason: claim.uncertainty_reason ?? null,
            confidence: claim.confidence ?? null,
          }))
          json(response, 200, { ok: true, books, cards, claims })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/card') {
        const id = String(url.searchParams.get('id') ?? '').trim()
        if (id === '') { json(response, 400, { ok: false, message: '缺少 id' }); return }
        const index = await openIndex(root)
        try {
          const versions = await listVersions(root, id).catch(() => [])
          const card = await getCard({ root, index }, id).catch(() => undefined)
          if (card === undefined) { json(response, 404, { ok: false, message: '没有这张卡' }); return }
          json(response, 200, { ok: true, card, versions })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/card') {
        const body = JSON.parse((await readBody(request, 4 * 1024 * 1024)).toString('utf8') || '{}')
        const id = String(body.id ?? '').trim()
        if (id === '') { json(response, 400, { ok: false, message: '缺少 id' }); return }
        const index = await openIndex(root)
        try {
          const current = await getCard({ root, index }, id)
          if (current === undefined) { json(response, 404, { ok: false, message: '没有这张卡' }); return }
          const patch = body.patch ?? {}
          // Start from the stored metadata and override only what the editor owns. A
          // hand-built whitelist silently erased every field it forgot (discipline,
          // aliases, definition, …) on each panel save; spreading the current meta
          // keeps unknown/future frontmatter fields intact.
          const merged = {
            ...current.meta,
            id,
            type: current.meta.type,
            title: typeof patch.title === 'string' && patch.title.trim() !== '' ? patch.title.trim() : current.meta.title,
            body: typeof patch.body === 'string' ? patch.body : current.body,
            confidence: typeof patch.confidence === 'string' ? patch.confidence : current.meta.confidence,
            confidence_reason: typeof patch.confidence_reason === 'string' ? patch.confidence_reason : current.meta.confidence_reason,
            review_status: typeof patch.review_status === 'string' ? patch.review_status : current.meta.review_status,
            uncertainty_reason: typeof patch.uncertainty_reason === 'string' ? patch.uncertainty_reason : current.meta.uncertainty_reason,
          }
          const result = await saveCard({ root, index, config }, merged)
          json(response, result.ok ? 200 : 400, { ok: result.ok, item_id: result.item_id, version: result.version, errors: result.errors, warnings: result.warnings, review_status: result.review_status })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/purge/plan') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const index = await openIndex(root)
        try {
          const plan = await planPurge({ root, index, config, busy: (await learningBusy(root)) || OCR.running }, { modules: body.modules, scope: body.scope })
          json(response, 200, { ok: plan.blockers.length === 0, plan, protected: protectedNote() })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/purge/execute') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const index = await openIndex(root)
        try {
          const plan = await planPurge({ root, index, config, busy: (await learningBusy(root)) || OCR.running }, { modules: body.modules, scope: body.scope })
          if (plan.blockers.length > 0) { json(response, 409, { ok: false, blockers: plan.blockers, plan }); return }
          const result = await executePurge({ root, index, config, busy: (await learningBusy(root)) || OCR.running }, plan, { confirm: body.confirm, actor: 'panel' })
          invalidateStatusCaches()
          json(response, result.ok ? 200 : 409, result)
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/trash') {
        json(response, 200, { ok: true, entries: await listTrash(root), protected: protectedNote() })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/trash/restore') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const index = await openIndex(root)
        try {
          const result = await restoreTrash({ root, index, config, busy: (await learningBusy(root)) || OCR.running }, body.entry_id)
          json(response, result.ok ? 200 : 409, result)
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/trash/empty') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        // Same BUSY guard as the other destructive routes: an active learning/OCR run
        // may still reference files the bin holds.
        const busy = (await learningBusy(root).catch(() => false)) || OCR.running === true
        const result = await emptyTrash(root, body.confirm, { busy })
        json(response, result.ok ? 200 : 400, result)
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/review/batch') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const action = body.action === 'revert' ? 'revert' : 'approve'
        const ids = Array.isArray(body.ids)
          ? body.ids.filter(id => typeof id === 'string' && id.trim() !== '').slice(0, 300)
          : []
        if (ids.length === 0) { json(response, 400, { ok: false, message: '没有选中任何卡片' }); return }
        const index = await openIndex(root)
        const results = []
        try {
          for (const id of ids) {
            const card = await getCard({ root, index, config }, id).catch(() => undefined)
            if (card === undefined) { results.push({ id, ok: false, message: '没有这张卡' }); continue }
            if (action === 'revert') {
              const saved = await saveCard({ root, index, config }, {
                ...card.meta, id, type: card.meta.type, title: card.meta.title, body: card.body, review_status: 'needs_review',
              })
              results.push({ id, title: card.meta.title, ok: saved.ok === true, review_status: saved.review_status, errors: (saved.errors ?? []).slice(0, 3) })
              continue
            }
            // Approve runs the same quality gate as single-card review; a failing card
            // is reported instead of being silently flipped to passed.
            const report = await reviewCard({ root, index, config }, id).catch(error => ({ verdict: 'fail', problems: [String(error?.message ?? error)] }))
            if (report.verdict === 'fail') {
              results.push({ id, title: card.meta.title, ok: false, message: '质量核对未通过', problems: (report.problems ?? []).slice(0, 3) })
              continue
            }
            const saved = await saveCard({ root, index, config }, {
              ...card.meta, id, type: card.meta.type, title: card.meta.title, body: card.body, review_status: 'passed',
            })
            results.push({ id, title: card.meta.title, ok: saved.ok === true && saved.review_status === 'passed', review_status: saved.review_status, verdict: report.verdict, warnings: (report.warnings ?? []).slice(0, 2), errors: (saved.errors ?? []).slice(0, 3) })
          }
        } finally {
          index.close?.()
        }
        json(response, 200, {
          ok: results.every(entry => entry.ok),
          action,
          requested: ids.length,
          succeeded: results.filter(entry => entry.ok).length,
          failed: results.filter(entry => !entry.ok).length,
          results,
        })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/card/delete') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const id = String(body.id ?? '').trim()
        if (id === '') { json(response, 400, { ok: false, message: '缺少 id' }); return }
        const index = await openIndex(root)
        try {
          const result = await deleteCard({ root, index }, id)
          json(response, 200, result)
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/card/recheck') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const id = String(body.id ?? '').trim()
        if (id === '') { json(response, 400, { ok: false, message: '缺少 id' }); return }
        const index = await openIndex(root)
        try {
          const report = await reviewCard({ root, index, config }, id)
          json(response, 200, { ok: true, report })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/claim') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const id = String(body.id ?? '').trim()
        const claims = await listClaims(root)
        const current = claims.find(claim => claim.claim_id === id)
        if (current === undefined) { json(response, 404, { ok: false, message: '没有这条主张' }); return }
        const patch = body.patch ?? {}
        try {
          const saved = await saveClaim({ root }, {
            ...current,
            claim_id: id,
            epistemic_status: typeof patch.epistemic_status === 'string' ? patch.epistemic_status : current.epistemic_status,
            modality: typeof patch.modality === 'string' ? patch.modality : current.modality,
            modality_basis: typeof patch.modality_basis === 'string' ? patch.modality_basis : current.modality_basis,
            uncertainty_reason: typeof patch.uncertainty_reason === 'string' ? patch.uncertainty_reason : current.uncertainty_reason,
            confidence: typeof patch.confidence === 'string' ? patch.confidence : current.confidence,
            confidence_reason: typeof patch.confidence_reason === 'string' ? patch.confidence_reason : current.confidence_reason,
            change_reason: String(body.change_reason ?? '界面纠错').slice(0, 200),
          })
          json(response, 200, { ok: true, claim: saved.claim })
        } catch (error) {
          json(response, 400, { ok: false, message: String(error?.message ?? error), details: error?.details ?? null })
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/export') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const profile = body.profile === 'full_archive' ? 'full_archive' : 'knowledge_only'
        const index = await openIndex(root)
        try {
          const report = await exportKnowledgeBase({ root, index, config }, { profile, outputDir: path.join(root, 'exports') })
          json(response, report.ok ? 200 : 500, {
            ok: report.ok,
            profile,
            file: path.basename(report.archive ?? ''),
            bytes: report.bytes ?? null,
            file_count: report.file_count ?? null,
            verification: report.verification ?? null,
            download: `/api/export/download?name=${encodeURIComponent(path.basename(report.archive ?? ''))}`,
            note: report.ok ? '导出完成，已在 exports/ 下生成 zip；可下载后拷到另一台设备用 hkb_import 恢复' : '导出校验未通过，未视为成功',
          })
        } catch (error) {
          json(response, 500, { ok: false, message: String(error?.message ?? error) })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/export/download') {
        const name = path.basename(String(url.searchParams.get('name') ?? ''))
        const file = path.join(root, 'exports', name)
        if (name === '' || !file.startsWith(path.join(root, 'exports')) || !(await exists(file))) {
          json(response, 404, { ok: false, message: '没有这个导出文件' })
          return
        }
        const data = await fs.readFile(file)
        response.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': data.length,
          'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"`,
          'Access-Control-Allow-Origin': '*',
        })
        response.end(data)
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/import') {
        const mode = String(url.searchParams.get('mode') ?? 'preview')
        const buffer = await readBody(request)
        const parts = parseMultipart(buffer, request.headers['content-type'])
        const filePart = parts.find(part => part.filename !== null && part.filename !== '')
        if (filePart === undefined) { json(response, 400, { ok: false, message: '没有收到 zip 文件' }); return }
        const inbox = path.join(root, 'inbox')
        await ensureDir(inbox)
        const target = path.join(inbox, path.basename(filePart.filename).replace(/[\\/:*?"<>|]/g, '_'))
        await fs.writeFile(target, filePart.data)
        if (mode === 'preview') {
          const preview = await previewArchive(target, { root })
          json(response, 200, { ok: true, mode: 'preview', archive: path.basename(target), preview })
          return
        }
        const index = await openIndex(root)
        try {
          const report = await importArchive({ root, index, config }, { archive: target, mode: 'merge', embed: false })
          invalidateOcrTargetCache(root)
          invalidateStatusCaches()
          json(response, 200, {
            ok: report.ok,
            mode: 'merge',
            written: report.written_files ?? 0,
            identical: report.identical_files ?? 0,
            conflicts: report.conflict_count ?? 0,
            conflict_dir: report.conflict_dir ?? null,
            report_path: report.report_path ?? null,
            note: '合并导入完成；冲突条目保留目标版本，归档侧副本在 conflicts 目录',
          })
        } catch (error) {
          json(response, 400, { ok: false, message: String(error?.message ?? error), details: error?.details ?? null })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/chapter') {
        const bookId = String(url.searchParams.get('book_id') ?? '')
        const chapterId = String(url.searchParams.get('chapter_id') ?? '')
        const text = await readChapterText(root, bookId, chapterId).catch(() => '')
        json(response, 200, { ok: true, book_id: bookId, chapter_id: chapterId, text: String(text ?? '').slice(0, 20000) })
        return
      }
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        response.end(HTML)
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/status') {
        json(response, 200, await statusCached(root))
        return
      }
      // Learning-performance read-only view. The in-process trace snapshot is the
      // fast path; the JSONL is only parsed when a specific job is requested.
      if (request.method === 'GET' && url.pathname === '/api/learning/perf') {
        const jobState = await panelJob(root).catch(() => null)
        const requested = String(url.searchParams.get('job_id') ?? '').trim()
        const jobId = requested !== '' ? requested : (jobState?.job_id ?? null)
        // Whitelisted sorting + validated paging. `limit`/`offset` stay as aliases so
        // existing callers do not break, but they cannot ask for more than 50 rows.
        const sortable = ['total_duration_ms', 'llm_latency_ms', 'evidence_validation_ms', 'card_file_write_ms', 'sqlite_index_ms', 'embedding_ms', 'card_count', 'retry_count']
        let paging = parsePageQuery(url, { defaultSize: 12, sortable })
        if (paging.ok !== true) {
          const legacyLimit = Number(url.searchParams.get('limit') ?? NaN)
          const legacyOffset = Number(url.searchParams.get('offset') ?? NaN)
          if (url.searchParams.get('limit') === null) {
            json(response, 400, { ok: false, message: paging.message })
            return
          }
          if (!Number.isSafeInteger(legacyLimit) || legacyLimit < 1 || legacyLimit > 50) {
            json(response, 400, { ok: false, message: 'limit 必须是 1–50 的整数' })
            return
          }
          const offset = Number.isSafeInteger(legacyOffset) && legacyOffset >= 0 ? legacyOffset : 0
          paging = { ok: true, page: Math.floor(offset / legacyLimit) + 1, pageSize: legacyLimit, offset, sortBy: null, sortOrder: 'desc' }
        }
        if (jobId === null) {
          json(response, 200, {
            ok: true, job_id: null, source: 'none', current: latestLiveTrace(), summary: null,
            chapters: [], chapters_total: 0, batches: 0, embedding: { new: 0, cached: 0, failed_pending: 0 },
            pagination: paginationOf(0, 0, paging.pageSize),
            natural: { overview: [], stages: [], errors: [], dispatch: dispatcherView(jobState, jobState?.timeline) },
          })
          return
        }
        const memory = liveTrace(jobId)
        const summary = memory ?? (await readTraceSummary(root, jobId).catch(() => undefined)) ?? null
        const events = await readTraceEvents(root, jobId)
        const chapterEvents = events.filter(event => event.kind === 'chapter')
        // The job's plan already carries labels; prefer them over raw ids so the
        // panel table is readable without a second index lookup.
        const labels = new Map((jobState?.planned ?? []).map(entry => [entry.chapter_id, entry]))
        const allChapters = chapterEvents.map(event => ({
          chapter_id: event.chapter_id,
          chapter_title: labels.get(event.chapter_id)?.chapter_title ?? null,
          book_id: event.book_id,
          book_title: labels.get(event.chapter_id)?.book_title ?? null,
          worker_id: event.worker_id,
          outcome: event.outcome,
          llm_request_count: event.llm_request_count,
          input_tokens: event.input_tokens,
          output_tokens: event.output_tokens,
          llm_latency_ms: event.llm_latency_ms,
          evidence_validation_ms: event.evidence_validation_ms,
          card_file_write_ms: event.card_file_write_ms,
          sqlite_index_ms: event.sqlite_index_ms,
          embedding_ms: event.embedding_ms,
          total_duration_ms: event.total_duration_ms,
          card_count: event.card_count,
          evidence_verified: event.evidence_verified,
          evidence_rejected: event.evidence_rejected,
          retry_count: event.retry_count,
          rate_limit_count: event.rate_limit_count,
          dedupe_before_llm: event.dedupe_before_llm === true,
        }))
        const sorted = paging.sortBy === null
          ? sortRows(allChapters, 'total_duration_ms', 'desc', 'chapter_id')
          : sortRows(allChapters, paging.sortBy, paging.sortOrder, 'chapter_id')
        const chapters = sorted.slice(paging.offset, paging.offset + paging.pageSize)
        const embedding = events.filter(event => event.kind === 'embedding').reduce((acc, event) => ({
          new: acc.new + (event.new ?? 0),
          cached: acc.cached + (event.cached ?? 0),
          failed_pending: acc.failed_pending + (event.failed_pending ?? 0),
        }), { new: 0, cached: 0, failed_pending: 0 })
        const failedRows = allChapters.filter(row => row.outcome === 'failed').slice(0, 20).map(row => ({
          chapter_id: row.chapter_id,
          chapter_title: row.chapter_title,
          ...natural.errorAdvice({ reason: row.reason ?? '', code: row.reason_code ?? '' }),
        }))
        json(response, 200, {
          ok: true,
          job_id: jobId,
          source: memory === undefined ? 'disk' : 'memory',
          current: memory ?? null,
          summary,
          chapters,
          chapters_total: chapterEvents.length,
          batches: events.filter(event => event.kind === 'batch').length,
          embedding,
          pagination: paginationOf(chapterEvents.length, paging.offset, paging.pageSize),
          natural: {
            overview: natural.buildOverviewLines({ job: jobState, dispatch: dispatcherView(jobState, jobState?.timeline, { configured: effectiveMaxWorkers() }), perf: summary }),
            stages: natural.buildStageSentences(summary?.stages, { samples: summary?.committed_chapters ?? 0 }),
            errors: failedRows,
            throughput: natural.throughputSentence(summary),
            remaining: natural.remainingEstimate(summary, Math.max(0, (jobState?.total ?? 0) - (jobState?.done ?? 0))),
            dispatch: dispatcherView(jobState, jobState?.timeline, { configured: effectiveMaxWorkers() }),
          },
        })
        return
      }
      // ---- noise page recycle bin --------------------------------------
      if (request.method === 'GET' && url.pathname === '/api/noise') {
        const paging = parsePageQuery(url, { defaultSize: 12, sortable: ['updated_at', 'pdf_physical_page_number', 'book_id'] })
        if (paging.ok !== true) { json(response, 400, { ok: false, message: paging.message }); return }
        const index = await openIndex(root)
        try {
          const bookFilter = String(url.searchParams.get('book_id') ?? '').trim()
          // Read the derived list once, then page it here: the recycle bin is built
          // from per-book files, so slicing before the caller's sort would page the
          // wrong order. `all: true` is bounded by the number of confirmed pages.
          const bin = await listRecycleBin(root, index, {
            all: true,
            bookId: bookFilter === '' ? undefined : bookFilter,
            sort: paging.sortBy === 'pdf_physical_page_number' ? 'page' : 'time',
          })
          const sorted = paging.sortBy === null ? bin.items : sortRows(bin.items, paging.sortBy, paging.sortOrder)
          const pageItems = sorted.slice(paging.offset, paging.offset + paging.pageSize)
          const candidates = []
          if (pageItems.length === 0 && paging.offset === 0) {
            // Show what is waiting for confirmation so an empty bin is not a dead end.
            for (const book of index.listBooks()) {
              const states = await readPageStates(root, book.book_id)
              for (const state of states.values()) {
                if (state.content_classification !== 'noise_candidate') continue
                if (candidates.length >= 50) break
                candidates.push({
                  page_id: state.page_id,
                  book_id: state.book_id,
                  book_title: book.title,
                  pdf_physical_page_number: state.pdf_physical_page_number,
                  classification_reason: state.classification_reason,
                  classification_confidence: state.classification_confidence,
                })
              }
            }
          }
          json(response, 200, {
            ok: true,
            items: pageItems,
            candidates,
            books: index.listBooks().map(book => ({ book_id: book.book_id, title: book.title })),
            pagination: paginationOf(bin.total, paging.offset, paging.pageSize),
          })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/noise/restore') {
        const body = JSON.parse((await readBody(request, 256 * 1024)).toString('utf8') || '{}')
        const pageId = String(body.page_id ?? '')
        const parsed = pageId.split(':')
        if (parsed.length !== 2) { json(response, 400, { ok: false, message: 'page_id 必须是 <book_id>:<page>' }); return }
        try {
          await restorePage(root, parsed[0], pageId, { actor: 'user', reason: '用户从噪音页面回收站恢复' })
          await invalidateLearningViews(root, parsed[0]).catch(() => {})
          invalidateOcrTargetCache(root)
          invalidateStatusCaches()
          json(response, 200, { ok: true, page_id: pageId, note: '已恢复该页的分类；已确认噪音不再排除' })
        } catch (error) {
          json(response, 409, { ok: false, message: String(error?.message ?? error) })
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/noise/remove') {
        const body = JSON.parse((await readBody(request, 256 * 1024)).toString('utf8') || '{}')
        const pageId = String(body.page_id ?? '')
        const parsed = pageId.split(':')
        if (parsed.length !== 2) { json(response, 400, { ok: false, message: 'page_id 必须是 <book_id>:<page>' }); return }
        try {
          await removeNoiseClassification(root, parsed[0], pageId, { actor: 'user', reason: '用户从回收站移除分类（未恢复为可学习）' })
          await invalidateLearningViews(root, parsed[0]).catch(() => {})
          invalidateOcrTargetCache(root)
          invalidateStatusCaches()
          json(response, 200, { ok: true, page_id: pageId, note: '已移除噪音分类；原始 PDF 与 OCR 产物未删除' })
        } catch (error) {
          json(response, 409, { ok: false, message: String(error?.message ?? error) })
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/noise/confirm') {
        const body = JSON.parse((await readBody(request, 256 * 1024)).toString('utf8') || '{}')
        const pageId = String(body.page_id ?? '')
        const parsed = pageId.split(':')
        if (parsed.length !== 2) { json(response, 400, { ok: false, message: 'page_id 必须是 <book_id>:<page>' }); return }
        const page = Number(parsed[1])
        if (!Number.isSafeInteger(page) || page < 1) { json(response, 400, { ok: false, message: '页码不合法' }); return }
        const record = await writePageStates(root, parsed[0], [{
          pdfPage: page,
          content_classification: body.classification === 'learnable' ? 'learnable' : 'noise_confirmed',
          classification_reason: String(body.reason ?? '用户确认'),
          audit_event: 'page_noise_confirmed',
        }], { actor: 'user', source: 'user', reason: '用户确认分类', force: true })
        await invalidateLearningViews(root, parsed[0]).catch(() => {})
        invalidateOcrTargetCache(root)
        invalidateStatusCaches()
        json(response, 200, { ok: true, page_id: pageId, state: record?.[0] ?? null })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/noise/scan') {
        const body = JSON.parse((await readBody(request, 256 * 1024)).toString('utf8') || '{}')
        const index = await openIndex(root)
        try {
          const result = await sweepAll({ root, index }, { dryRun: body.dry_run === true })
          invalidateStatusCaches()
          json(response, 200, result)
        } finally {
          index.close?.()
        }
        return
      }
      // ---- OCR jobs ----------------------------------------------------
      if (request.method === 'GET' && url.pathname === '/api/ocr/jobs') {
        const paging = parsePageQuery(url, { defaultSize: 12, sortable: ['created_at', 'status'] })
        if (paging.ok !== true) { json(response, 400, { ok: false, message: paging.message }); return }
        const listed = await ocrJobs.listOcrJobs(root, { all: true })
        const sorted = paging.sortBy === null ? listed.items : sortRows(listed.items, paging.sortBy, paging.sortOrder, 'ocr_job_id')
        json(response, 200, {
          ok: true,
          items: sorted.slice(paging.offset, paging.offset + paging.pageSize).map(job => ({
            ocr_job_id: job.ocr_job_id,
            status: job.status,
            scope: job.scope,
            engine: job.engine,
            created_at: job.created_at,
            updated_at: job.updated_at,
            totals: job.totals ?? null,
            attempts: job.attempts ?? null,
          })),
          pagination: paginationOf(listed.total, paging.offset, paging.pageSize),
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/ocr/job') {
        const jobId = String(url.searchParams.get('job_id') ?? '').trim()
        const index = await openIndex(root)
        try {
          const id = jobId === '' ? (await ocrJobs.listOcrJobs(root, { limit: 1 })).items[0]?.ocr_job_id : jobId
          if (id === undefined) { json(response, 200, { ok: true, job: null }); return }
          const detail = await ocrJobDetail(root, index, id, { limit: 50 })
          json(response, detail.ok === true ? 200 : 404, detail)
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/ocr/control') {
        const body = JSON.parse((await readBody(request, 256 * 1024)).toString('utf8') || '{}')
        const action = String(body.action ?? '')
        if (!['pause', 'resume', 'cancel'].includes(action)) { json(response, 400, { ok: false, message: 'action 只能是 pause / resume / cancel' }); return }
        const jobId = String(body.job_id ?? '').trim()
        const id = jobId === '' ? (await ocrJobs.listOcrJobs(root, { limit: 1 })).items[0]?.ocr_job_id : jobId
        if (id === undefined) { json(response, 404, { ok: false, message: '没有可控制的 OCR 任务' }); return }
        const index = await openIndex(root)
        try {
          const result = await controlOcrJob({ root, index, config }, id, action)
          invalidateStatusCaches()
          json(response, result.ok === true ? 200 : 409, result)
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/ocr/ledger') {
        const index = await openIndex(root)
        try {
          const ledger = await cachedLedger(root, index)
          json(response, 200, {
            ok: true,
            scanned_at: ledger.scanned_at,
            books: ledger.books,
            total_pdf_pages: ledger.total_pdf_pages,
            target_pages: ledger.target_pages,
            buckets: ledger.buckets,
            equation_ok: ledger.equation_ok,
            conclusion: ledger.conclusion,
            per_book: ledger.per_book.map(book => ({ book_id: book.book_id, title: book.title, total_pdf_pages: book.total_pdf_pages, buckets: book.buckets, equation_ok: book.equation_ok })),
          })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/credentials/revoke') {
        const removed = await deleteSecret(root, 'cloud')
        PANEL.data.cloud.apiKey = ''
        PANEL.data.cloud.credential_error = null
        PANEL.data.cloud.legacy_plain_key = false
        await persistPanel(root)
        json(response, 200, { ok: true, revoked: removed.ok, has_key: false })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/embedding/probe') {
        const probe = await embeddingProbe(true)
        const { profile, changed } = await ensureProfile(root, config, probe, { pluginVersion: '0.1.0' })
        invalidateStatusCaches()
        const index = await openIndex(root)
        try {
          const state = await detectEmbeddingState({ root, index, config, probe })
          json(response, 200, { ok: true, changed, probe, profile, state })
        } finally {
          index.close?.()
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/ocr') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const result = await startOcr(root, {
          scope: body.scope,
          engine: body.engine,
          maxPages: body.max_pages,
          books: body.books,
          pagesPerChapter: body.pages_per_chapter,
        })
        json(response, result.ok ? 200 : 409, result)
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/upload') {
        const buffer = await readBody(request)
        const parts = parseMultipart(buffer, request.headers['content-type'])
        const discipline = (parts.find(part => part.name === 'discipline')?.data.toString('utf8') ?? '').trim()
        const edition = (parts.find(part => part.name === 'edition')?.data.toString('utf8') ?? '').trim()
        const files = parts.filter(part => part.filename !== null && part.filename !== '')
        if (files.length === 0) { json(response, 400, { ok: false, message: '没有收到文件' }); return }
        const inbox = path.join(root, 'inbox')
        await ensureDir(inbox)
        const imported = []
        for (const part of files) {
          const safeName = path.basename(part.filename).replace(/[\\/:*?"<>|]/g, '_')
          const target = path.join(inbox, safeName)
          await fs.writeFile(target, part.data)
          const result = await importFile(root, target, discipline, edition)
          imported.push(...(result.results ?? []))
        }
        invalidateOcrTargetCache(root)
        invalidateStatusCaches()
        json(response, 200, { ok: imported.every(item => item.ok), imported: imported.filter(item => item.ok).length, results: imported })
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/models') {
        let ollama = []
        let ollamaError = null
        try {
          ollama = await listOllamaModels(MODEL.endpoint)
        } catch (error) {
          ollamaError = String(error?.message ?? error)
        }
        json(response, 200, {
          ok: true,
          ollama,
          ollama_error: ollamaError,
          selected: { provider: PANEL.data.provider, model: PANEL.data.provider === 'openai' ? PANEL.data.cloud.model : PANEL.data.model },
          cloud: {
            baseURL: PANEL.data.cloud.baseURL,
            model: PANEL.data.cloud.model,
            has_key: String(PANEL.data.cloud.apiKey ?? '') !== '',
            hint: 'OpenAI 兼容端点；DeepSeek 官方用 https://api.deepseek.com/v1 与 deepseek-chat',
          },
        })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/config') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const patch = {}
        if (body.provider !== undefined) patch.provider = body.provider === 'openai' ? 'openai' : 'ollama'
        if (typeof body.model === 'string') patch.model = body.model
        if (body.baseURL !== undefined || body.cloudModel !== undefined || body.apiKey !== undefined) {
          patch.cloud = {
            baseURL: typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? body.baseURL.trim() : PANEL.data.cloud.baseURL,
            model: typeof body.cloudModel === 'string' && body.cloudModel.trim() !== '' ? body.cloudModel.trim() : PANEL.data.cloud.model,
            apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
          }
        }
        if (body.maxWorkers !== undefined) {
          if (body.maxWorkers === null) {
            patch.learning = { max_workers: null }
          } else if (Number.isSafeInteger(body.maxWorkers) && body.maxWorkers >= 1 && body.maxWorkers <= 6) {
            patch.learning = { max_workers: body.maxWorkers }
          } else {
            json(response, 400, { ok: false, message: '并行 Worker 数必须是 1–6 的整数' })
            return
          }
        }
        const saved = await savePanelConfig(root, patch)
        invalidateStatusCaches()
        json(response, 200, {
          ok: true,
          selected: { provider: saved.provider, model: saved.provider === 'openai' ? saved.cloud.model : saved.model },
          max_workers: effectiveMaxWorkers(),
          cloud_has_key: String(saved.cloud.apiKey) !== '',
        })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/learn') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const count = Math.min(20, Math.max(1, Number(body.count) || 1))
        const requestedWorkers = body.max_workers
        const maxWorkers = Number.isSafeInteger(requestedWorkers) && requestedWorkers >= 1 && requestedWorkers <= 6
          ? requestedWorkers
          : effectiveMaxWorkers()
        // Recover stale markers first: a crashed process must not block the panel with
        // a permanent 409 while the tool entry can submit fine.
        await recoverJobs(root).catch(() => {})
        const current = await panelJob(root)
        if (current.running) { json(response, 409, { ok: false, message: '已有任务在跑', job_id: current.job_id, job: current }); return }
        // Validate the model choice before submitting, so a broken route is a 400 with
        // a reason instead of a job that fails on its first chapter.
        try {
          await selectedModel(root)
        } catch (error) {
          json(response, 400, { ok: false, message: String(error?.message ?? error) })
          return
        }
        try {
          const result = await startLearn(root, count, maxWorkers)
          json(response, result.ok ? 200 : 409, result)
        } catch (error) {
          json(response, 500, { ok: false, message: String(error?.message ?? error) })
        }
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/learn/cancel') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        await recoverJobs(root).catch(() => {})
        const current = await panelJob(root)
        const jobId = String(body.job_id ?? current.job_id ?? '').trim()
        if (jobId === '') { json(response, 409, { ok: false, message: '当前没有可停止的学习任务' }); return }
        const cancelled = await cancelAutoLearn(root, jobId)
        json(response, cancelled.ok ? 200 : 409, {
          ...cancelled,
          job_id: jobId,
          note: cancelled.ok === true ? '已请求停止：当前章读完后停下，已产出的章节保留' : undefined,
        })
        return
      }
      if (request.method === 'POST' && url.pathname === '/api/scan') {
        const body = JSON.parse((await readBody(request, 1024 * 1024)).toString('utf8') || '{}')
        const dir = String(body.dir ?? '').trim()
        if (dir === '' || !(await exists(dir))) { json(response, 400, { ok: false, message: '目录不存在' }); return }
        const result = await importFile(root, dir, String(body.discipline ?? ''), String(body.edition ?? ''))
        json(response, 200, result)
        return
      }
      json(response, 404, { ok: false, message: '未知路径' })
    } catch (error) {
      json(response, 500, { ok: false, message: String(error?.message ?? error) })
    }
  })
}

/**
 * Start the panel server. Exported so the DSH host plugin can start it on load,
 * which is what removes the "remember to open a URL" step.
 * @param {object} options `{ kb, port, host, model, ollama, open }`.
 * @returns {Promise<{url: string, server: import('node:http').Server, root: string}>}
 */
export async function startPanelServer(options = {}) {
  const args = { ...parseArgs([]), ...options }
  const root = canonicalPath(authPath(args.kb))
  PANEL_SOURCE = String(options.rootSource ?? args.kbSource ?? 'panel-cli')
  MODEL.endpoint = args.ollama
  MODEL.name = args.model
  await ensureKbReady(root)
  // One writer per knowledge base: the host holds the lock and passes
  // skipProcessLock; a standalone panel acquires it itself.
  let processLock = null
  if (options.skipProcessLock !== true) {
    const kbConfig = await readJson(layout(root).config).catch(() => undefined)
    processLock = await acquireProcessLock(root, { kbId: kbConfig?.kb_id ?? null })
    if (processLock.ok !== true) {
      throw new Error(`另一个进程正在写该知识库（${processLock.reason ?? processLock.code}）；面板未启动`)
    }
  }
  const panelSettings = await loadPanelConfig(root)
  // First run: default to the first chat-capable local model, never an embedding one.
  if (String(panelSettings.model ?? '') === '') {
    try {
      const models = await listOllamaModels(args.ollama)
      const firstChat = models.find(model => model.chat)
      if (firstChat !== undefined) {
        panelSettings.model = firstChat.id
        await savePanelConfig(root, { model: firstChat.id })
      }
    } catch {
      // Ollama may be down; the panel will show the error and offer the cloud route.
    }
  }
  let modelReady = false
  try {
    const models = await listOllamaModels(args.ollama)
    modelReady = models.some(model => model.chat && model.id === panelSettings.model)
  } catch {
    modelReady = false
  }
  const server = createServer(root)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(args.port, args.host, () => {
      server.off('error', reject)
      resolve()
    })
  }).catch(error => {
    // Port taken by someone else: say so plainly instead of a silent failure.
    if (processLock?.ok === true) releaseProcessLock(processLock.lock).catch(() => {})
    if (error?.code === 'EADDRINUSE') {
      throw new Error(`端口 ${args.port} 已被占用（可能已有面板在跑，或被别的程序占用）`)
    }
    throw error
  })
  if (processLock?.ok === true) {
    server.on('close', () => {
      releaseProcessLock(processLock.lock).catch(() => {})
    })
  }
  // Warm the expensive read-only aggregates (page ledger + OCR targets) in the
  // background so the first page load does not pay ~10 s on a large library.
  statusCached(root).catch(() => {})
  const url = `http://${args.host}:${args.port}`
  console.log(`[hkb-panel] ${url}`)
  console.log(`[hkb-panel] kb=${root}`)
  console.log(`[hkb-panel] root_source=${PANEL_SOURCE} kb_id=${(await readJson(layout(root).config).catch(() => undefined))?.kb_id ?? 'uninitialised'}`)
  console.log(`[hkb-panel] provider=${panelSettings.provider} model=${panelSettings.provider === 'openai' ? panelSettings.cloud.model : panelSettings.model} ready=${modelReady}`)
  console.log('[hkb-panel] 面板常驻于此进程；关闭它即停止面板，知识库数据不受影响。')
  if (args.open) {
    const opener = process.platform === 'win32' ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }) : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    opener.unref()
  }
  server.on('error', error => {
    console.error(`[hkb-panel] 运行错误：${error.message}`)
  })
  return { url, server, root }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  startPanelServer(parseArgs(process.argv.slice(2))).catch(error => {
    console.error(`[hkb-panel] ${String(error?.message ?? error)}`)
    process.exitCode = 1
  })
}

/** Accept both `--kb C:\\x` and a bare path; guard against a missing value. */
function authPath(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : path.join(ROOT_DIR, '..', 'humanities-kb-live')
}
