/**
 * humanities-kb — deep reading knowledge base for the humanities.
 *
 * The plugin only does two things at load time: normalize its configuration and
 * register the `hkb_*` tools. Everything heavy (PDF parsing, OCR, indexing,
 * export) happens inside a tool call, so loading the plugin cannot slow the host
 * down or touch the disk.
 *
 * Tool visibility: with `toolScope: preset` (the default) the tools are visible
 * only in sessions that selected the `humanities` Agent preset. That keeps a
 * fifteen-tool surface out of unrelated coding sessions.
 *
 * @module humanities-kb
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizeConfig } from './lib/core/config.js'
import { bindRoot, resolveDeploymentRoot, rootIdentity, sameRoot } from './lib/core/root.js'
import { acquireProcessLock, releaseProcessLock } from './lib/core/process-lock.js'
import { buildTools } from './lib/tools/index.js'

export const name = 'humanities-kb'
export const inject = ['tools']

/**
 * Tools that only read state; they may run concurrently inside one step.
 *
 * This list must stay honest: several tools take an `action` that writes (epistemic
 * claims, practice cases, genealogy edges, meta approvals, review grades, maintenance
 * actions), and marking them concurrency-safe lets two calls in one step overwrite
 * each other. Anything that can write is out of this set.
 */
const READ_ONLY = new Set([
  'hkb_book_list',
  'hkb_book_inspect',
  'hkb_knowledge_get',
  'hkb_knowledge_search',
  'hkb_linguistic_search',
  'hkb_source_trace',
  'hkb_status',
  'hkb_concept_compare',
  'hkb_schema_get',
  'hkb_schema_validate',
  // The observatory only reads stored run statistics; it never calls a model.
  'hkb_observatory',
  'hce_think_candidates',
  // The workspace reader only reads; status/pause/resume/cancel stays out because
  // one tool both reads and writes job state.
  'hce_synthesis_get',
])

/** Per-tool wall-clock budget: parsing, OCR and import are legitimately slow. */
const TIMEOUTS = {
  hkb_book_import: 900000,
  hkb_import: 900000,
  hkb_ocr_page: 300000,
  hkb_ocr_book: 3600000,
  hkb_export: 600000,
  hkb_quality_check: 180000,
  hkb_learn_next: 120000,
  hkb_auto_learn: 120000,
  hkb_learning: 60000,
  hkb_concept_compare: 180000,
  hkb_schema_build: 180000,
  hkb_context_packet: 180000,
  // MLF: status/proposals are cheap, but a Comprehensive run reads the whole library
  // and can legitimately take minutes on a large knowledge base.
  hkb_mlf: 900000,
  hkb_observatory: 60000,
  hce_think: 720000,
  hce_think_status: 60000,
  hce_think_candidates: 60000,
  // Corpus synthesis returns a job id immediately; the background runner does the
  // long work. `get` stays short; feedback may call the model once.
  hce_synthesize_all: 60000,
  // Repair returns after its read-only preflight + job submission; the background
  // runner owns the long part, so the tool call itself stays short.
  hce_rebuild_book_dossier: 60000,
  hce_synthesis_status: 60000,
  hce_synthesis_get: 30000,
  hce_synthesis_feedback: 180000,
  default: 120000,
}

/**
 * Mount the plugin.
 * @param {object} ctx Cordis context (must expose `ctx.tools`).
 * @param {object} [rawConfig] the bundle row's config mapping.
 */
/** Tools every session may call, regardless of agent preset. */
const GLOBAL_TOOLS = new Set(['hkb_ask'])

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const plugin = { ctx, config }
  const definitions = buildTools(plugin)
  const options = config.toolScope === 'preset' ? { when: presetGate(ctx, 'humanities') } : undefined

  // One plugin instance binds exactly one library. The panel, the tools and the
  // learning worker all read this binding, so no entry point can drift to another
  // directory and create a second, invisible knowledge base.
  const pluginDir = path.dirname(fileURLToPath(import.meta.url))
  let binding = null
  try {
    binding = resolveDeploymentRoot({
      envRoot: process.env.HKB_ROOT,
      configured: config.root,
      pluginDefault: path.join(pluginDir, '..', 'humanities-kb-live'),
      cwd: process.cwd(),
    })
    bindRoot(binding)
    try {
      ctx.logger?.info?.(`[humanities-kb] 知识库 ${binding.root}（来源 ${binding.source}）`)
    } catch {
      // Logging is best effort.
    }
  } catch (error) {
    try {
      ctx.logger?.warn?.(`[humanities-kb] 知识库根目录未确定：${String(error?.message ?? error)}`)
    } catch {
      // Logging is best effort.
    }
  }

  for (const definition of definitions) {
    // The knowledge-answer interface stays available in every session; the rest of
    // the reading workflow remains scoped to the humanities preset.
    const scoped = GLOBAL_TOOLS.has(definition.name) ? undefined : options
    ctx.tools.register(
      {
        ...definition,
        timeoutMs: TIMEOUTS[definition.name] ?? TIMEOUTS.default,
        isConcurrencySafe: () => READ_ONLY.has(definition.name),
      },
      scoped,
    )
  }

  // Start the management panel with the host, so the settings page has something to
  // render without the user opening a URL by hand. Failure is loud but never fatal:
  // the tools keep working even when the port is taken.
  startPanel(ctx, config, binding).catch(error => {
    try {
      ctx.logger?.warn?.(`[humanities-kb] 面板未启动：${String(error?.message ?? error)}`)
    } catch {
      // Logging is best-effort.
    }
  })

  // A learning job or a corpus-synthesis job that is still running when the plugin
  // unloads must not look completed after restart: mark it interrupted so a later
  // resume can continue from the last checkpoint.
  if (binding !== null && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      import('./lib/learn/job-store.js')
        .then(store => store.markActiveInterrupted(binding.root))
        .catch(() => {})
      import('./lib/hce/corpus-synthesis/job-store.js')
        .then(store => store.markActiveInterrupted(binding.root))
        .catch(() => {})
    })
  }
}

/**
 * Bring up the local panel (idempotent): reuse a panel that is already answering,
 * otherwise start one in this process.
 * @param {object} ctx Cordis context.
 * @param {object} config normalized plugin config.
 */
async function startPanel(ctx, config, binding) {
  const port = Number.isInteger(config.panelPort) ? config.panelPort : 7860
  if (binding === null || binding === undefined) {
    throw new Error('知识库根目录未确定（见上一条日志）：不启动面板，避免面板指向另一个库')
  }
  // Fill the identity once the library exists, so mismatch reports carry kb_id.
  const identity = await rootIdentity(binding.root).catch(() => null)
  if (identity?.initialised === true) bindRoot({ ...binding, kbId: identity.kb_id })
  // Reuse an already-running panel before touching the writer lock. A standalone
  // panel (start-panel.cmd) or a host that has not exited yet holds that lock
  // itself, so acquiring first would refuse to start for no reason 鈥?and the user
  // would see a working window plus a confusing "another process is writing" log.
  const health = await fetch(`http://127.0.0.1:${port}/api/health`).then(response => (response.ok ? response.json() : null)).catch(() => null)
  if (health?.app === 'humanities-kb-panel') {
    if (!sameRoot(health.kb_root ?? '', binding.root)) {
      throw new Error(`端口 ${port} 上的面板指向 ${health.kb_root}，与本插件的知识库 ${binding.root} 不一致`)
    }
    return
  }
  // One writer per knowledge base: the host holds the process lock; a second
  // process (another DSH instance or standalone panel) is refused with the holder.
  const lock = await acquireProcessLock(binding.root, { kbId: identity?.kb_id ?? null })
  if (lock.ok !== true) {
    throw new Error(`另一个进程正在写该知识库（${lock.reason ?? lock.code}）`)
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { releaseProcessLock(lock.lock).catch(() => {}) })
  const { startPanelServer } = await import('./panel/server.mjs')
  const started = await startPanelServer({ kb: binding.root, port, rootSource: binding.source, skipProcessLock: true })
  if (typeof ctx.effect === 'function') ctx.effect(() => () => started.server.close())
}

/**
 * Build a step-time visibility predicate for one preset id.
 *
 * When the preset registry is unavailable (older host, or the session cannot be
 * resolved) the tools stay visible rather than disappearing: losing the whole
 * tool surface is a worse failure than showing it in an extra session.
 */
function presetGate(ctx, presetId) {
  return async context => {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx.agentPresets
      if (service === undefined || service === null || typeof service.presetForSession !== 'function') return true
      const session = context?.agent?.session
      if (session === undefined) return true
      // `await` is safe for a plain boolean and required if the host exposes an
      // async lookup; without it a Promise never equals the preset id and every
      // tool would silently disappear.
      return (await service.presetForSession(session)) === presetId
    } catch {
      return true
    }
  }
}
