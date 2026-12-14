/**
 * One resolver for "which model does this knowledge base use".
 *
 * The plugin used to have two answers. The panel saved the user's choice in
 * `<kb>/config/panel.json` and used it for panel-started jobs; every tool built its
 * chat from the deployment config `correction.model`, whose default is
 * `deepseek-flash`. A user who chose `gpt-5.6-sol` in the panel therefore still got
 * `deepseek-flash` inside a session, and nothing in the output said so. The panel's
 * cloud route (OpenAI-compatible endpoint) was not even reachable from a tool: the
 * `provider` argument only allowed `dsh` / `ollama`.
 *
 * Precedence, first *usable* candidate wins:
 *   1. an explicit request (`provider` / `model` tool arguments);
 *   2. the panel's choice — the user pressed the button, so it outranks deployment
 *      defaults;
 *   3. `config.learning.provider` / `config.learning.model` (explicit deployment choice);
 *   4. `config.correction.provider` / `config.correction.model` (historical behaviour);
 *   5. the built-in `deepseek-account` / `deepseek-flash`.
 *
 * A choice the user actually made (1 or 2) is never silently replaced: if it cannot
 * be built — missing endpoint, missing/undecryptable key, no host LLM service — the
 * result is a failure with the reason, because learning with a different model than
 * the one on screen is exactly the bug this module exists to remove.
 *
 * @module humanities-kb/lib/learn/model-route
 */

import path from 'node:path'

import { readJson } from '../core/fsx.js'
import { buildChat } from './providers.js'
import { loadSecret, hasSecret } from '../security/credentials.js'

/** The route used when nothing else is configured (unchanged historical default). */
export const DEFAULT_LEARNING_ROUTE = Object.freeze({ provider: 'deepseek-account', model: 'deepseek-flash' })

/** Stable failure codes so tools can branch instead of matching Chinese prose. */
export const MODEL_ROUTE_ERRORS = Object.freeze({
  NOT_CONFIGURED: 'MODEL_ROUTE_NOT_CONFIGURED',
  NO_CREDENTIAL: 'MODEL_ROUTE_NO_CREDENTIAL',
  NO_LLM: 'MODEL_ROUTE_NO_LLM',
})

/** The only providers the panel can express as a user choice. */
const PANEL_PROVIDERS = new Set(['openai', 'ollama'])

/** Where the panel stores the user's visible model choice. */
export function panelConfigPath(root) {
  return path.join(String(root ?? ''), 'config', 'panel.json')
}

/**
 * Read the panel's stored model choice.
 * @param {string} root knowledge-base root.
 * @returns {Promise<null|{provider: string|null, local_model: string, cloud_model: string, cloud_base_url: string}>}
 */
export async function readPanelChoice(root) {
  const stored = await readJson(panelConfigPath(root)).catch(() => undefined)
  if (stored === null || stored === undefined || typeof stored !== 'object') return null
  const cloud = stored.cloud !== null && typeof stored.cloud === 'object' ? stored.cloud : {}
  const provider = String(stored.provider ?? '').trim()
  return {
    provider: PANEL_PROVIDERS.has(provider) ? provider : null,
    local_model: String(stored.model ?? '').trim(),
    cloud_model: String(cloud.model ?? '').trim(),
    cloud_base_url: String(cloud.baseURL ?? '').trim(),
  }
}

/**
 * Turn the panel's stored choice into a route candidate.
 *
 * `null` means "the panel never picked a model" — a different state from "picked one
 * that cannot be built". Only the second one is allowed to fail the resolution.
 */
export function panelChoiceToRoute(panel) {
  if (panel === null || panel === undefined) return null
  if (panel.provider === 'openai' && panel.cloud_model !== '') {
    return { kind: 'openai', model: panel.cloud_model, baseURL: panel.cloud_base_url, source: 'panel' }
  }
  if (panel.provider === 'ollama' && panel.local_model !== '') {
    return { kind: 'ollama', model: panel.local_model, source: 'panel' }
  }
  return null
}

/** The deployment-config route: `learning.*` first, then `correction.*`, then default. */
export function configRoute(config) {
  const learning = config?.learning ?? {}
  const correction = config?.correction ?? {}
  const learningModel = typeof learning.model === 'string' ? learning.model.trim() : ''
  const learningProvider = typeof learning.provider === 'string' ? learning.provider.trim() : ''
  const correctionModel = typeof correction.model === 'string' ? correction.model.trim() : ''
  const correctionProvider = typeof correction.provider === 'string' ? correction.provider.trim() : ''
  const routeProvider = learningProvider !== '' ? learningProvider : (correctionProvider !== '' ? correctionProvider : DEFAULT_LEARNING_ROUTE.provider)
  const model = learningModel !== '' ? learningModel : (correctionModel !== '' ? correctionModel : DEFAULT_LEARNING_ROUTE.model)
  return {
    kind: 'dsh',
    routeProvider,
    model,
    source: learningModel !== '' ? 'config.learning' : (correctionModel !== '' ? 'config.correction' : 'default'),
  }
}

/**
 * An explicit request wins when it names a model, or when it names the DSH route
 * (whose model still comes from the deployment config). A bare `openai`/`ollama`
 * provider with no model cannot build anything and is ignored on purpose.
 */
export function requestRoute(override, config) {
  const spec = override ?? {}
  const provider = String(spec.provider ?? '').trim()
  const model = String(spec.model ?? '').trim()
  const base = configRoute(config)
  // `provider:"dsh"` names the *route kind*, not a DSH provider id: keep the
  // deployment's provider (deepseek-account by default).
  const routeProvider = provider === '' || provider === 'dsh' ? base.routeProvider : provider
  if (model === '') {
    // A bare DSH provider is still a request: "use the DSH route", with the
    // deployment's model name. A bare openai/ollama choice cannot build anything.
    if (provider === '' || provider === 'ollama' || provider === 'openai') return null
    return { kind: 'dsh', routeProvider, model: base.model, source: 'request' }
  }
  if (provider === 'ollama') return { kind: 'ollama', model, endpoint: spec.endpoint, source: 'request' }
  if (provider === 'openai') return { kind: 'openai', model, baseURL: String(spec.baseURL ?? '').trim(), source: 'request' }
  return { kind: 'dsh', routeProvider, model, source: 'request' }
}

/** Candidate de-duplication: the same route twice is noise in the failure trail. */
function routeKey(candidate) {
  return `${candidate.kind}|${candidate.routeProvider ?? ''}|${candidate.model}|${candidate.baseURL ?? ''}`
}

/**
 * Build one candidate, or say precisely why it cannot be used.
 * @returns {Promise<{ok: boolean, provider?: string, label?: string, chat?: Function, code?: string, message?: string}>}
 */
async function materialize(candidate, deps) {
  if (candidate.kind === 'ollama') {
    if (candidate.model === '') return { ok: false, code: MODEL_ROUTE_ERRORS.NOT_CONFIGURED, message: '还没有选择本地模型' }
    const spec = { provider: 'ollama', model: candidate.model, endpoint: candidate.endpoint ?? 'http://127.0.0.1:11434' }
    return { ok: true, provider: 'ollama', label: `ollama:${candidate.model}`, chat: buildChat(spec) }
  }
  if (candidate.kind === 'openai') {
    if (candidate.model === '') return { ok: false, code: MODEL_ROUTE_ERRORS.NOT_CONFIGURED, message: '还没有填写云端模型名' }
    const baseURL = String(candidate.baseURL ?? '').trim()
    if (baseURL === '') {
      return { ok: false, code: MODEL_ROUTE_ERRORS.NOT_CONFIGURED, message: `云端模型 ${candidate.model} 缺少 baseURL：先在面板填写 OpenAI 兼容端点` }
    }
    // `inspectOnly` (status view) must stay cheap, but "no key was ever saved" is the
    // common failure and is visible without decrypting: check the file, skip DPAPI.
    if (deps.inspectOnly === true) {
      if (!(await deps.hasSecret(deps.root, 'cloud'))) {
        return {
          ok: false,
          code: MODEL_ROUTE_ERRORS.NO_CREDENTIAL,
          message: `面板选中的云端模型是 ${candidate.model}，但还没保存云端 API key：在面板填好密钥后重试，或改选本地模型`,
        }
      }
      return { ok: true, provider: 'openai', label: `openai:${candidate.model}`, chat: null }
    }
    const secret = await deps.resolveSecret(deps.root, 'cloud')
    if (secret?.ok !== true) {
      return {
        ok: false,
        code: MODEL_ROUTE_ERRORS.NO_CREDENTIAL,
        message: `面板选中的云端模型是 ${candidate.model}，但读不到云端 API key（${secret?.reason ?? '未知原因'}）：请在面板重新保存密钥，或改选本地模型`,
      }
    }
    const spec = { provider: 'openai', model: candidate.model, baseURL, apiKey: secret.secret }
    return {
      ok: true,
      provider: 'openai',
      label: `openai:${candidate.model}`,
      chat: buildChat(spec),
    }
  }
  // DSH account route: needs the host LLM service, never a fabricated one.
  if (deps.llm === undefined || deps.llm === null || typeof deps.llm.stream !== 'function') {
    return {
      ok: false,
      code: MODEL_ROUTE_ERRORS.NO_LLM,
      message: `解析到 DSH 账号路由 ${candidate.routeProvider}:${candidate.model}，但当前宿主没有可用 LLM 服务（ctx.llm）`,
    }
  }
  if (deps.inspectOnly === true) {
    return { ok: true, provider: 'dsh', label: `${candidate.routeProvider}:${candidate.model}`, chat: null }
  }
  return {
    ok: true,
    provider: 'dsh',
    label: `${candidate.routeProvider}:${candidate.model}`,
    chat: buildChat({ provider: 'dsh', model: candidate.model, routeProvider: candidate.routeProvider }, { llm: deps.llm }),
  }
}

/**
 * Resolve the learning route for one knowledge base.
 *
 * @param {object} options `{ root, config, llm, override?, resolveSecret?, inspectOnly? }`.
 *   `override` is `{ provider?, model?, endpoint?, baseURL?, apiKey? }` from tool arguments.
 *   `resolveSecret` is injectable so checks do not need the OS credential store.
 * @returns {Promise<object>} on success `{ok:true, provider, model, label, chat, source, route}`;
 *   on failure `{ok:false, code, message, source, tried}`.
 */
export async function resolveLearningRoute(options = {}) {
  const root = options.root
  const config = options.config
  const deps = {
    root,
    llm: options.llm,
    inspectOnly: options.inspectOnly === true,
    resolveSecret: typeof options.resolveSecret === 'function' ? options.resolveSecret : loadSecret,
    hasSecret: typeof options.hasSecret === 'function' ? options.hasSecret : hasSecret,
  }

  const candidates = []
  const panelChoice = await readPanelChoice(root)
  const requested = requestRoute(options.override, config)
  if (requested !== null && requested.kind === 'openai' && String(requested.baseURL ?? '').trim() === '') {
    // A bare `provider:"openai"` request means "the endpoint the panel already saved";
    // only the model name is being overridden.
    requested.baseURL = String(panelChoice?.cloud_base_url ?? '')
  }
  if (requested !== null) candidates.push(requested)
  const panel = panelChoiceToRoute(panelChoice)
  if (panel !== null) candidates.push(panel)
  candidates.push(configRoute(config))

  const seen = new Set()
  const notes = []
  for (const candidate of candidates) {
    const key = routeKey(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    const built = await materialize(candidate, deps)
    if (built.ok === true) {
      return {
        ok: true,
        provider: built.provider,
        model: candidate.model,
        label: built.label,
        chat: built.chat,
        source: candidate.source,
        route: { provider: built.provider, model: candidate.model, label: built.label, source: candidate.source },
        notes,
      }
    }
    // A route the caller or the panel asked for is a promise to the user. Falling
    // through to a different model here is the defect, not the fallback.
    if (candidate.source === 'request' || candidate.source === 'panel') {
      return { ok: false, code: built.code, message: built.message, source: candidate.source, tried: routeKey(candidate), notes }
    }
    notes.push({ source: candidate.source, message: built.message })
  }
  const last = notes[notes.length - 1]
  return {
    ok: false,
    code: last?.message?.includes('ctx.llm') === true ? MODEL_ROUTE_ERRORS.NO_LLM : MODEL_ROUTE_ERRORS.NOT_CONFIGURED,
    message: last?.message ?? '没有可用的学习模型路由',
    source: 'none',
    notes,
  }
}

/**
 * Describe the effective route without building a chat or touching the keychain.
 * Used by `hkb_status` so "which model will learn" is inspectable, not guesswork.
 */
export async function describeLearningRoute(options = {}) {
  const resolved = await resolveLearningRoute({ ...options, inspectOnly: true })
  if (resolved.ok !== true) {
    return { ok: false, provider: null, model: null, label: null, source: resolved.source ?? 'none', ready: false, code: resolved.code, message: resolved.message }
  }
  return { ok: true, provider: resolved.provider, model: resolved.model, label: resolved.label, source: resolved.source, ready: true }
}

/**
 * Rebuild the route a durable job recorded (`request.modelLabel`), so resume cannot
 * silently drift to another model — or, worse, send a cloud model name to the DSH
 * account route. An unparseable/empty label resolves fresh.
 */
export async function routeForLabel(options = {}) {
  const label = String(options.label ?? '').trim()
  if (label === '') return resolveLearningRoute(options)
  if (label.startsWith('ollama:')) {
    return resolveLearningRoute({ ...options, override: { provider: 'ollama', model: label.slice('ollama:'.length) } })
  }
  if (label.startsWith('openai:')) {
    // A label carries the model but not the endpoint; the panel is the only place
    // that knows it, so a cloud job stays on its own endpoint after a restart.
    const panel = await readPanelChoice(options.root)
    const baseURL = String(panel?.cloud_base_url ?? '').trim()
    return resolveLearningRoute({ ...options, override: { provider: 'openai', model: label.slice('openai:'.length), baseURL } })
  }
  const at = label.indexOf(':')
  if (at > 0) {
    return resolveLearningRoute({ ...options, override: { provider: label.slice(0, at), model: label.slice(at + 1) } })
  }
  return resolveLearningRoute({ ...options, override: { model: label } })
}
