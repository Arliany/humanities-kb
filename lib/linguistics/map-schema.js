/**
 * Map linguistic analysis onto the **existing** ten-layer ideational schema.
 *
 * The L0–L7 analysis model answers "how do I analyse this text?"; the ten schema
 * layers answer "how is a body of thought organised?". They are different
 * questions, so this module only maps material into existing layer ids. It never
 * adds, renames or replaces a schema layer.
 *
 * @module humanities-kb/lib/linguistics/map-schema
 */

import { SCHEMA_LAYERS } from '../schema/model.js'

/** The eight analysis layers from the learning guideline (not schema layers). */
export const LINGUISTIC_LAYERS = Object.freeze([
  { id: 'L0', label: '证据层', schema_layers: ['methods_evidence', 'concepts'] },
  { id: 'L1', label: '形式层', schema_layers: ['concepts', 'context'] },
  { id: 'L2', label: '词汇与语义层', schema_layers: ['concepts'] },
  { id: 'L3', label: '组合层', schema_layers: ['concepts', 'mechanisms'] },
  { id: 'L4', label: '语用与话语层', schema_layers: ['context', 'mechanisms'] },
  { id: 'L5', label: '认知组织层', schema_layers: ['concepts', 'theories', 'mechanisms'] },
  { id: 'L6', label: '社会文化与历时层', schema_layers: ['context', 'traditions', 'application_boundary'] },
  { id: 'L7', label: '元理论层', schema_layers: ['meta_theory', 'theories', 'debates'] },
])

/** Which existing layers a unit type can feed. Values are subsets of SCHEMA_LAYERS. */
export const UNIT_TYPE_LAYERS = Object.freeze({
  expression: ['concepts', 'context'],
  lexeme: ['concepts'],
  sense: ['concepts', 'context'],
  construction: ['concepts', 'mechanisms'],
  frame: ['concepts', 'mechanisms', 'theories'],
  frame_element: ['concepts', 'mechanisms'],
  metaphor_mapping: ['concepts', 'theories', 'mechanisms'],
  metonymy_mapping: ['concepts', 'mechanisms'],
  pragmatic_inference: ['context', 'mechanisms'],
  discourse_pattern: ['context', 'traditions', 'application_boundary'],
  theory_concept: ['meta_theory', 'theories', 'debates'],
})

const VALID_LAYERS = new Set(SCHEMA_LAYERS.map(layer => layer.id))

/**
 * Map units (or a whole annotation object) onto existing schema layers.
 *
 * @param {object|object[]} input annotations object `{ units }` or units array.
 * @returns {{by_layer: object, unmapped: object[], layers_touched: string[], note: string}}
 */
export function mapLinguisticAnalysisToSchemaLayers(input) {
  const units = Array.isArray(input) ? input : Array.isArray(input?.units) ? input.units : []
  const byLayer = {}
  const unmapped = []
  for (const unit of units) {
    const base = UNIT_TYPE_LAYERS[unit?.unit_type] ?? []
    const layers = new Set(base.filter(layer => VALID_LAYERS.has(layer)))
    if (layers.size === 0) {
      unmapped.push({ unit_id: unit?.unit_id ?? null, unit_type: unit?.unit_type ?? null, reason: '未知 unit_type，未映射到任何既有图式层' })
      continue
    }
    if (Array.isArray(unit.evidence_refs) && unit.evidence_refs.length > 0) layers.add('methods_evidence')
    if (unit.mechanism === 'metaphor' || unit.mechanism === 'metonymy') layers.add('mechanisms')
    if (unit.knowledge_kind === 'THEORETICAL_MODEL' || unit.knowledge_kind === 'AUTHOR_CLAIM') layers.add('theories')
    for (const layer of layers) {
      if (!byLayer[layer]) byLayer[layer] = []
      byLayer[layer].push({
        unit_id: unit.unit_id ?? null,
        unit_type: unit.unit_type ?? null,
        mechanism: unit.mechanism ?? null,
        knowledge_kind: unit.knowledge_kind ?? null,
        support_status: unit.support_status ?? null,
        expression: String(unit.expression ?? '').slice(0, 160),
        evidence_count: Array.isArray(unit.evidence_refs) ? unit.evidence_refs.length : 0,
      })
    }
  }
  return {
    by_layer: byLayer,
    unmapped,
    layers_touched: Object.keys(byLayer),
    note: '语言学分析只映射到既有十层；不新增图式层，也不把注释自动升级为已确立关系',
  }
}
