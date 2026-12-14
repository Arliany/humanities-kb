/**
 * The `nlcf-output/1.0` contract: validate, normalize and summarize.
 *
 * This is the narrow waist between the language-comprehension layer and every
 * discipline reading Worker (D6, D7). Two design points matter:
 *
 *  - **Unknown versions are an error, never a silent guess.** A Worker that receives a
 *    newer contract must say so, because misreading a changed field would corrupt the
 *    discipline reading without any visible failure.
 *  - **A missing or broken layer degrades that layer, not the whole output.** D9
 *    requires all three layers to be attempted and a partial result to be labelled
 *    truthfully; a single failed layer must not become "NLCF unavailable".
 *
 * @module humanities-kb/lib/nlcf/contract
 */

import {
  CONTRACT_VERSION,
  LAYER_STATUSES,
  LAYER_LABELS,
  NLCF_LAYERS,
  NLCF_VERSION,
  OUTPUT_STATUSES,
  TLCM_VERSION,
} from './version.js'

function stringList(value, limit = 20) {
  if (!Array.isArray(value)) return []
  return value
    .map(item => {
      if (typeof item === 'string') return item.trim()
      if (item !== null && typeof item === 'object') return String(item.text ?? item.note ?? item.summary ?? '').trim()
      return ''
    })
    .filter(item => item !== '')
    .slice(0, limit)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize one layer.
 * @param {unknown} raw model-supplied layer.
 * @param {string} name layer name.
 * @returns {{status: string, summary: string, alternative_analyses: string[], function_hypotheses: string[], observations: string[], warnings: string[]}}
 */
export function normalizeLayer(raw, name) {
  const layer = isObject(raw) ? raw : {}
  const declared = String(layer.status ?? '')
  let status = LAYER_STATUSES.includes(declared) ? declared : 'failed'
  const summary = String(layer.summary ?? '').trim()
  // A layer that claims success but carries no summary did not actually deliver
  // anything a discipline Worker could use; treat it as failed rather than as an
  // empty success that silently removes a comprehension layer.
  if (status === 'success' && summary === '') status = 'failed'
  const warnings = stringList(layer.warnings, 10)
  if (status === 'failed' && declared !== 'failed') {
    warnings.push(`${LAYER_LABELS[name] ?? name}：模型未给出可用的 ${name} 结果`)
  }
  return {
    status,
    summary,
    alternative_analyses: stringList(layer.alternative_analyses, 8),
    function_hypotheses: stringList(layer.function_hypotheses, 8),
    observations: stringList(layer.observations, 12),
    warnings,
  }
}

/**
 * Validate and normalize a raw NLCF output.
 *
 * @param {unknown} input raw object (model reply or stored snapshot).
 * @param {object} [options] `{ bookId, chapterId, strictVersion }`.
 * @returns {{ok: boolean, output: object, errors: string[], warnings: string[]}}
 */
export function validateNlcfOutput(input, options = {}) {
  const errors = []
  const warnings = []
  if (!isObject(input)) {
    return {
      ok: false,
      errors: ['NLCF 输出不是对象'],
      warnings,
      output: emptyNlcfOutput({ status: 'unavailable', warnings: ['输出不是对象'] }),
    }
  }
  const contractVersion = String(input.contract_version ?? '')
  if (contractVersion !== CONTRACT_VERSION) {
    // Explicit compatibility error: never interpret unknown fields silently.
    errors.push(`contract_version 不兼容：收到 ${contractVersion || '(缺失)'}，本 Worker 只接受 ${CONTRACT_VERSION}`)
  }
  const status = OUTPUT_STATUSES.includes(String(input.status)) ? String(input.status) : 'partial'
  const layersRaw = isObject(input.layers) ? input.layers : {}
  const layers = {}
  const missing = []
  for (const name of NLCF_LAYERS) {
    if (!isObject(layersRaw[name])) {
      missing.push(name)
      layers[name] = { status: 'failed', summary: '', alternative_analyses: [], function_hypotheses: [], observations: [], warnings: [`缺少 ${name} 层输出`] }
      continue
    }
    layers[name] = normalizeLayer(layersRaw[name], name)
  }
  if (missing.length > 0) warnings.push(`TLCM 三层未全部返回：缺少 ${missing.join('、')}（按该层失败处理）`)

  const evidenceRefs = (Array.isArray(input.evidence_refs) ? input.evidence_refs : [])
    .filter(isObject)
    .slice(0, 20)
    .map(ref => ({
      book_id: String(options.bookId ?? ref.book_id ?? ''),
      chapter_id: String(options.chapterId ?? ref.chapter_id ?? ''),
      pdf_page: Number.isSafeInteger(ref.pdf_page) ? ref.pdf_page : null,
      anchor_snippet: String(ref.anchor_snippet ?? '').trim(),
      layer: NLCF_LAYERS.includes(String(ref.layer)) ? String(ref.layer) : null,
    }))
    .filter(ref => ref.anchor_snippet !== '')

  const successfulLayers = NLCF_LAYERS.filter(name => layers[name].status === 'success')
  // Trust the layers over the declared status: a declared `complete` with two failed
  // layers must not reach the discipline reading as a complete analysis.
  const derived = successfulLayers.length === NLCF_LAYERS.length
    ? 'complete'
    : successfulLayers.length > 0
      ? 'partial'
      : 'unavailable'
  if (status === 'complete' && derived !== 'complete') warnings.push(`模型声明 status=complete，但只有 ${successfulLayers.length} 层成功；按 ${derived} 处理`)

  const output = {
    contract_version: CONTRACT_VERSION,
    nlcf_version: String(input.nlcf_version ?? NLCF_VERSION),
    tlcm_version: String(input.tlcm_version ?? TLCM_VERSION),
    status: derived,
    declared_status: status,
    layers,
    ambiguities: stringList(input.ambiguities, 12),
    uncertainties: stringList(input.uncertainties, 12),
    evidence_refs: evidenceRefs,
    warnings: [...warnings, ...stringList(input.warnings, 12)],
    layer_attempts: NLCF_LAYERS.map(name => ({ layer: name, status: layers[name].status })),
  }
  if (output.nlcf_version !== NLCF_VERSION) {
    const note = `输出声明的 NLCF 版本 ${output.nlcf_version} 与本机 ${NLCF_VERSION} 不一致（可继续，但需记录）`
    warnings.push(note)
    // The prompt/panel read `output.warnings`; a version mismatch that only exists in
    // the returned validation object would never be visible to the discipline Worker.
    output.warnings.push(note)
  }
  return { ok: errors.length === 0, output, errors, warnings }
}

/**
 * The object handed to the discipline Worker when NLCF could not run.
 *
 * It is a real contract object with `status: unavailable`, not `null`: the discipline
 * prompt can then say "NLCF 不可用，按降级方式阅读" instead of silently pretending the
 * layer never existed.
 */
export function emptyNlcfOutput(options = {}) {
  const reason = String(options.reason ?? '').trim()
  const warnings = [...(Array.isArray(options.warnings) ? options.warnings : [])]
  if (reason !== '') warnings.push(reason)
  return {
    contract_version: CONTRACT_VERSION,
    nlcf_version: NLCF_VERSION,
    tlcm_version: TLCM_VERSION,
    status: 'unavailable',
    declared_status: 'unavailable',
    layers: Object.fromEntries(NLCF_LAYERS.map(name => [name, {
      status: 'failed',
      summary: '',
      alternative_analyses: [],
      function_hypotheses: [],
      observations: [],
      warnings: [reason === '' ? 'NLCF 未运行' : reason],
    }])),
    ambiguities: [],
    uncertainties: [],
    evidence_refs: [],
    warnings,
    layer_attempts: NLCF_LAYERS.map(name => ({ layer: name, status: 'failed' })),
  }
}

/** Summarize layer outcomes for the observatory. Never includes free-form reasoning. */
export function summarizeLayers(output) {
  const summary = { attempted: 0, success: 0, partial: 0, failed: 0, not_applicable: 0 }
  for (const name of NLCF_LAYERS) {
    const layer = output?.layers?.[name]
    if (layer === undefined) continue
    summary.attempted += 1
    if (layer.status === 'success') summary.success += 1
    else if (layer.status === 'partial') summary.partial += 1
    else if (layer.status === 'not_applicable') summary.not_applicable += 1
    else summary.failed += 1
  }
  return summary
}

/** Compact per-layer excerpt stored for diagnostics (bounded, never a full log). */
export function layerExcerpts(output, maxChars = 240) {
  const out = {}
  for (const name of NLCF_LAYERS) {
    const layer = output?.layers?.[name]
    if (layer === undefined) continue
    out[name] = {
      status: layer.status,
      summary: String(layer.summary ?? '').slice(0, maxChars),
      alternatives: (layer.alternative_analyses ?? []).slice(0, 3),
      functions: (layer.function_hypotheses ?? []).slice(0, 3),
    }
  }
  return out
}

export { CONTRACT_VERSION, NLCF_LAYERS, OUTPUT_STATUSES, LAYER_STATUSES }
