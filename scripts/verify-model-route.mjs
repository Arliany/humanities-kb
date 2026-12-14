/**
 * Live verification: does a session actually resolve to the model the panel shows?
 *
 * Runs against the real knowledge base and the real OS credential store. It does NOT
 * call the completion API (no tokens, no fabricated "it works"), but it does prove:
 *   1. the resolver picks the panel's model over the deployment default;
 *   2. the decrypted key + endpoint + model name really are accepted by the provider
 *      (a read-only /models probe);
 *   3. the resulting chat function is callable.
 */

import path from 'node:path'

import { readPanelChoice, resolveLearningRoute, describeLearningRoute } from '../lib/learn/model-route.js'
import { loadSecret } from '../lib/security/credentials.js'
import { normalizeConfig } from '../lib/core/config.js'

const root = process.argv[2] ?? path.resolve(import.meta.dirname, '..', '..', 'humanities-kb-live')
const config = normalizeConfig({})
const out = []
const say = (id, ok, detail = '') => {
  out.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const panel = await readPanelChoice(root)
say('panel.json readable', panel !== null, JSON.stringify(panel))

const described = await describeLearningRoute({ root, config })
say('status view reports the panel route', described.provider === 'openai' && described.model === panel?.cloud_model, JSON.stringify(described))

const resolved = await resolveLearningRoute({ root, config, llm: undefined })
say('session route resolves without a DSH LLM service', resolved.ok === true, JSON.stringify({ ok: resolved.ok, label: resolved.label, source: resolved.source, code: resolved.code, message: resolved.message }))
if (resolved.ok === true) {
  say('session route equals panel choice', resolved.label === `openai:${panel?.cloud_model}`, String(resolved.label))
  say('route records its source', resolved.source === 'panel', String(resolved.source))
  say('chat is callable', typeof resolved.chat === 'function')
}

const secret = await loadSecret(root, 'cloud')
say('cloud key decrypts from the OS credential store', secret.ok === true, secret.ok ? '(key not printed)' : String(secret.reason))

if (secret.ok === true && panel?.provider === 'openai') {
  const url = `${panel.cloud_base_url.replace(/\/+$/, '')}/models`
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${secret.secret}` } })
    const text = await response.text()
    let ids = []
    try {
      const payload = JSON.parse(text)
      ids = (payload.data ?? []).map(entry => String(entry.id ?? ''))
    } catch { /* non-JSON body is reported below */ }
    say('provider accepts key at the configured endpoint', response.ok, `HTTP ${response.status} · ${ids.length} models`)
    say('configured model exists at the provider', ids.includes(String(panel.cloud_model)), ids.includes(String(panel.cloud_model)) ? String(panel.cloud_model) : `模型列表里没有 ${panel.cloud_model}；前 8 个：${ids.slice(0, 8).join(', ')}`)
  } catch (error) {
    say('provider reachable', false, String(error?.message ?? error).slice(0, 200))
  }
}

const failed = out.filter(entry => !entry.ok)
console.log(`\nLIVE-ROUTE ${failed.length === 0 ? 'OK' : 'FAILED'} (${out.length - failed.length}/${out.length})`)
if (failed.length > 0) process.exitCode = 1
