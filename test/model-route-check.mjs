/**
 * Model-route checks: one answer to "which model does this knowledge base use".
 *
 * The bug these checks lock down: the panel saved the user's model choice in
 * `<kb>/config/panel.json`, but every tool built its chat from the deployment config
 * `correction.model`, so a panel configured with `gpt-5.6-sol` still learned with
 * `deepseek-flash` inside a session. Two configs, two answers, no visible warning.
 *
 * The contract after the fix:
 *   1. precedence is request → panel → config.learning.* → config.correction.* → default;
 *   2. a choice the user actually made is never silently replaced — a broken panel
 *      choice fails loudly with the reason;
 *   3. a job label such as `openai:gpt-5.6-sol` can be reconstructed for resume.
 *
 *   node test/model-route-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import {
  DEFAULT_LEARNING_ROUTE,
  resolveLearningRoute,
  describeLearningRoute,
  readPanelChoice,
  routeForLabel,
} from '../lib/learn/model-route.js'
import { normalizeConfig } from '../lib/core/config.js'

const root = path.join(os.tmpdir(), `hkb-model-route-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

/** A host LLM stub: enough for buildChat({provider:'dsh'}) to succeed. */
const fakeLlm = {
  stream: () => ({
    [Symbol.asyncIterator]() {
      let done = false
      return {
        async next() {
          if (done) return { done: true, value: undefined }
          done = true
          return { done: false, value: { type: 'text-delta', text: '{"ok":true}' } }
        },
        async return() { return { done: true, value: undefined } },
      }
    },
  }),
}

const okSecret = async () => ({ ok: true, secret: 'test-key' })
const noSecret = async () => ({ ok: false, reason: '凭据文件为空' })

async function writePanel(payload) {
  await fs.mkdir(path.join(root, 'config'), { recursive: true })
  if (payload === null) {
    await fs.rm(path.join(root, 'config', 'panel.json'), { force: true })
    return
  }
  await fs.writeFile(path.join(root, 'config', 'panel.json'), JSON.stringify(payload), 'utf8')
}

/** A deployment config with no learning-specific route (the historical shape). */
const legacyConfig = normalizeConfig({ correction: { provider: 'deepseek-account', model: 'deepseek-flash' } })

async function main() {
  await fs.mkdir(root, { recursive: true })

  // ── 1. The panel's choice wins over the deployment default ────────────────
  await writePanel({
    provider: 'openai',
    model: 'qwen3:8b',
    cloud: { baseURL: 'https://example.invalid/v1', model: 'gpt-5.6-sol', has_key: true },
  })
  const panel = await readPanelChoice(root)
  check('panel choice is read from config/panel.json', panel?.provider === 'openai' && panel?.cloud_model === 'gpt-5.6-sol', JSON.stringify(panel))
  const fromPanel = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm, resolveSecret: okSecret })
  check('panel openai route beats config.correction', fromPanel.ok === true && fromPanel.label === 'openai:gpt-5.6-sol', JSON.stringify(fromPanel.route ?? fromPanel))
  check('panel route reports its source', fromPanel.source === 'panel', String(fromPanel.source))
  check('panel route carries a callable chat', typeof fromPanel.chat === 'function')

  // ── 2. A broken user choice must fail loudly, never downgrade silently ────
  const brokenKey = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm, resolveSecret: noSecret })
  check('missing cloud key fails instead of using deepseek-flash', brokenKey.ok === false && brokenKey.code === 'MODEL_ROUTE_NO_CREDENTIAL', JSON.stringify({ ok: brokenKey.ok, code: brokenKey.code }))
  check('failure explains what to do', /面板/.test(String(brokenKey.message ?? '')), String(brokenKey.message ?? '').slice(0, 120))

  // ── 3. No panel choice: config.learning.* outranks config.correction.* ────
  await writePanel(null)
  const learningConfig = normalizeConfig({ learning: { provider: 'deepseek-account', model: 'my-learning-model' }, correction: { model: 'deepseek-flash' } })
  const fromLearning = await resolveLearningRoute({ root, config: learningConfig, llm: fakeLlm })
  check('config.learning.model is honoured', fromLearning.label === 'deepseek-account:my-learning-model', String(fromLearning.label))
  check('config.learning names its source', fromLearning.source === 'config.learning', String(fromLearning.source))
  check('normalizeConfig keeps learning.model', learningConfig.learning.model === 'my-learning-model', JSON.stringify(learningConfig.learning))
  check('normalizeConfig keeps learning.provider', learningConfig.learning.provider === 'deepseek-account', JSON.stringify(learningConfig.learning))

  // ── 4. Neither: the documented historical default still applies ───────────
  const fallback = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm })
  check('config.correction remains the fallback', fallback.label === `${DEFAULT_LEARNING_ROUTE.provider}:deepseek-flash`, String(fallback.label))
  check('fallback names config.correction', fallback.source === 'config.correction', String(fallback.source))

  // ── 5. An explicit request argument outranks the panel ────────────────────
  await writePanel({ provider: 'openai', model: 'qwen3:8b', cloud: { baseURL: 'https://example.invalid/v1', model: 'gpt-5.6-sol' } })
  const requested = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm, override: { provider: 'ollama', model: 'qwen3:14b' }, resolveSecret: okSecret })
  check('explicit request wins over panel', requested.label === 'ollama:qwen3:14b', String(requested.label))
  check('explicit request names its source', requested.source === 'request', String(requested.source))

  // A request that only names the provider+model inherits the panel's endpoint.
  const bareOpenai = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm, override: { provider: 'openai', model: 'gpt-5.6-sol' }, resolveSecret: okSecret })
  check('bare openai request inherits the panel endpoint', bareOpenai.ok === true && bareOpenai.label === 'openai:gpt-5.6-sol', JSON.stringify({ ok: bareOpenai.ok, label: bareOpenai.label, message: bareOpenai.message }))

  // `provider:"dsh"` means "the DSH route", never a provider literally named dsh.
  const bareDsh = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm, override: { provider: 'dsh' }, resolveSecret: okSecret })
  check('bare dsh request keeps the deployment route + model', bareDsh.ok === true && bareDsh.label === 'deepseek-account:deepseek-flash' && bareDsh.source === 'request', JSON.stringify({ label: bareDsh.label, source: bareDsh.source }))

  // ── 6. Panel local-model choice ───────────────────────────────────────────
  await writePanel({ provider: 'ollama', model: 'qwen3:8b', cloud: { baseURL: '', model: '' } })
  const local = await resolveLearningRoute({ root, config: legacyConfig, llm: fakeLlm })
  check('panel ollama choice resolves', local.ok === true && local.label === 'ollama:qwen3:8b', String(local.label))

  // ── 7. Resume: rebuild the route a finished job recorded ─────────────────
  await writePanel({ provider: 'openai', model: '', cloud: { baseURL: 'https://example.invalid/v1', model: 'gpt-5.6-sol', has_key: true } })
  const resumedOpenai = await routeForLabel({ root, config: legacyConfig, llm: fakeLlm, label: 'openai:gpt-5.6-sol', resolveSecret: okSecret })
  check('resume of an openai job stays on openai', resumedOpenai.ok === true && resumedOpenai.provider === 'openai' && resumedOpenai.model === 'gpt-5.6-sol', JSON.stringify(resumedOpenai.route ?? resumedOpenai))
  const resumedDsh = await routeForLabel({ root, config: legacyConfig, llm: fakeLlm, label: 'deepseek-account:deepseek-flash', resolveSecret: okSecret })
  check('resume of a dsh job stays on dsh', resumedDsh.provider === 'dsh' && resumedDsh.model === 'deepseek-flash', String(resumedDsh.label))
  const resumedOllama = await routeForLabel({ root, config: legacyConfig, llm: fakeLlm, label: 'ollama:qwen3:8b', resolveSecret: okSecret })
  check('resume of an ollama job stays on ollama', resumedOllama.provider === 'ollama' && resumedOllama.model === 'qwen3:8b', String(resumedOllama.label))

  // ── 8. describeLearningRoute: what the user is told, without building chat ─
  await writePanel({ provider: 'openai', model: '', cloud: { baseURL: 'https://example.invalid/v1', model: 'gpt-5.6-sol' } })
  const described = await describeLearningRoute({ root, config: legacyConfig, hasSecret: async () => true })
  check('describe reports the panel route', described.provider === 'openai' && described.model === 'gpt-5.6-sol', JSON.stringify(described))
  check('describe reports source + readiness', described.source === 'panel' && described.ready === true, JSON.stringify(described))
  check('describe never exposes a secret', !JSON.stringify(described).includes('test-key'))
  const describedNoKey = await describeLearningRoute({ root, config: legacyConfig })
  check('status sees a missing cloud key without decrypting', describedNoKey.ready === false && describedNoKey.code === 'MODEL_ROUTE_NO_CREDENTIAL', JSON.stringify(describedNoKey))

  // ── 9. Host without an LLM service must not pretend it has one ───────────
  await writePanel(null)
  const noLlm = await resolveLearningRoute({ root, config: legacyConfig })
  check('dsh route without ctx.llm fails honestly', noLlm.ok === false && noLlm.code === 'MODEL_ROUTE_NO_LLM', JSON.stringify({ ok: noLlm.ok, code: noLlm.code }))
  const describedDsh = await describeLearningRoute({ root, config: legacyConfig })
  check('status does not claim a ready dsh route without ctx.llm', describedDsh.ready === false && describedDsh.code === 'MODEL_ROUTE_NO_LLM', JSON.stringify(describedDsh))
}

await main()
  .catch(error => check('model-route suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nMODEL-ROUTE ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
