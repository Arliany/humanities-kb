/**
 * PCD prompt/model seam.
 *
 * @module humanities-kb/lib/hce/pcd/model
 */

import fs from 'node:fs/promises'

import { callRcaChat, parseRcaJson } from '../rca/candidate-extractor.js'
import { PCD_CODES } from './constants.js'

const DIR = new URL('./prompts/', import.meta.url)
const cache = new Map()

export async function loadPcdPrompt(name) {
  if (cache.has(name)) return cache.get(name)
  const text = await fs.readFile(new URL(name, DIR), 'utf8')
  cache.set(name, text)
  return text
}

export async function callPcdModel(context, prompt, options = {}) {
  const maxChars = Number(options.maxContextChars ?? 60000)
  if (prompt.length > maxChars) return { ok: false, errors: [{ code: PCD_CODES.LIMIT_EXCEEDED, message: `prompt 超过上下文预算` }] }
  if (options.state !== undefined) {
    if (options.state.modelCalls >= options.state.maxModelCalls) return { ok: false, errors: [{ code: PCD_CODES.LIMIT_EXCEEDED, message: '模型调用达到上限' }] }
    options.state.modelCalls += 1
  }
  try {
    const response = await callRcaChat(context, prompt, { timeoutMs: options.timeoutMs, signal: options.signal, purpose: options.purpose ?? 'pcd' })
    return { ok: true, parsed: parseRcaJson(response.text), errors: [] }
  } catch (error) {
    return { ok: false, errors: [{ code: error?.code ?? PCD_CODES.MODEL_FAILED, message: String(error?.message ?? error).slice(0, 500) }] }
  }
}

export function refKey(ref) { return `${ref?.ref_type}:${ref?.ref_id}` }
