/**
 * DeepSeek text correction for suspect OCR pages.
 *
 * This is the only outbound model call in the module. It sends OCR text — never
 * page images — and it is gated twice: only pages flagged `suspect` by local
 * rules are submitted, and a per-run page cap plus a daily token budget bound
 * the spend. Pages above the budget are left in the pending report instead of
 * being silently skipped.
 *
 * @module humanities-kb/lib/infra/correction
 */

import { CODES, fail } from '../core/errors.js'

/** Prompt kept deliberately narrow: fix transcription, do not rewrite. */
const SYSTEM_PROMPT = [
  'You repair OCR output from a scanned book page.',
  'Rules:',
  '- Return only the corrected page text, no commentary, no markdown fences.',
  '- Fix misrecognised characters, broken line joins, wrong full-width/half-width forms, and misplaced footnote markers.',
  '- Keep the author\'s wording. Do not paraphrase, summarise, modernise, or add sentences.',
  '- Keep paragraph breaks; merge hyphen-only line breaks; do not insert headings that are not present.',
  '- If a span is unreadable, keep the original characters rather than inventing text.',
].join('\n')

/**
 * Ask the configured LLM route to correct one page of OCR text.
 * @param {object} deps `{ llm }` where `llm` is the Cordis LLM service.
 * @param {object} settings `{provider, model, maxCharsPerPage}`.
 * @param {string} ocrText raw OCR text of one page.
 * @param {object} [context] book/page hints added as a user-message preamble.
 * @returns {Promise<{corrected: string, model: string, provider: string, inputTokens: number, outputTokens: number}>}
 */
export async function correctOcrPage(deps, settings, ocrText, context = {}) {
  const llm = deps?.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
    fail(CODES.LLM_UNAVAILABLE, 'no LLM service is available in this host, so OCR correction cannot run')
  }
  if (settings?.enabled === false) {
    fail(CODES.LLM_UNAVAILABLE, 'OCR correction is disabled by configuration')
  }
  const limit = Number.isSafeInteger(settings?.maxCharsPerPage) ? settings.maxCharsPerPage : 6000
  const clipped = String(ocrText ?? '').slice(0, limit)
  if (clipped.trim() === '') {
    return { corrected: '', model: String(settings?.model ?? ''), provider: String(settings?.provider ?? ''), inputTokens: 0, outputTokens: 0 }
  }
  const preamble = [
    context.title === undefined ? '' : `Book: ${context.title}`,
    context.page === undefined ? '' : `PDF page: ${context.page}`,
    context.lang === undefined ? '' : `OCR language: ${context.lang}`,
    'Correct the following OCR text.',
  ]
    .filter(line => line !== '')
    .join('\n')

  let inputTokens = 0
  let outputTokens = 0
  let text = ''
  const stream = llm.stream({
    provider: String(settings.provider),
    model: String(settings.model),
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text: `${preamble}\n\n<<<OCR\n${clipped}\nOCR>>>` }] }],
    maxTokens: Math.min(4096, Math.max(512, Math.ceil(clipped.length / 2))),
    temperature: 0,
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'usage') {
      inputTokens += chunk.usage?.inputTokens ?? 0
      outputTokens += chunk.usage?.outputTokens ?? 0
    } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      fail(CODES.LLM_UNAVAILABLE, `LLM call failed: ${chunk.reason.failure?.message ?? 'unknown failure'}`, { code: chunk.reason.failure?.code })
    }
  }
  return {
    corrected: text.trim(),
    model: String(settings.model),
    provider: String(settings.provider),
    inputTokens,
    outputTokens,
  }
}
