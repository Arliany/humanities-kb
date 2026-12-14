/**
 * Probe 3 (raw HTTP): does `response_format: {type:'json_object'}` — which
 * `chatOpenAI` adds to EVERY request — cause the 502 on this provider/model, even
 * when the caller does not want JSON?
 *
 *   A short prompt + json_object  vs  B short prompt without it
 *   C ask prompt + json_object    vs  D ask prompt without it
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { loadSecret } from '../lib/security/credentials.js'

const live = path.resolve(import.meta.dirname, '..', '..', 'humanities-kb-live')
const panel = JSON.parse(await fs.readFile(path.join(live, 'config', 'panel.json'), 'utf8'))
const credential = await loadSecret(live, 'cloud')
const url = `${String(panel.cloud.baseURL).replace(/\/+$/, '')}/chat/completions`
const model = String(panel.cloud.model)

const send = async (label, prompt, jsonMode) => {
  const body = {
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1,
    max_tokens: 400,
    ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
  }
  const started = Date.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential.secret}` },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  console.log(JSON.stringify({ label, jsonMode, status: response.status, ms: Date.now() - started, body: text.slice(0, 140) }))
}

const askPrompt = '只能依据以下材料回答，并在句末用 [E1] 标注来源。\n材料：\n[E1] 知识边界由制度实践与语言实践共同维持。\n问题：知识边界为什么不是自然事实？'

await send('A: short + json_object', '只回答一个词：可以。', true)
await send('B: short, no response_format', '只回答一个词：可以。', false)
await send('C: ask + json_object', askPrompt, true)
await send('D: ask, no response_format', askPrompt, false)
await send('E: ask + json_object (repeat)', askPrompt, true)
