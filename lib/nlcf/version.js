/**
 * NLCF / TLCM version identity.
 *
 * Every learning job snapshot records these strings plus a package hash, so a run can
 * always answer "which language-comprehension version produced this chapter?" — the
 * first of the release questions in the taskbook (§40.1).
 *
 * TLCM lives **inside** NLCF and is not a discipline reading protocol. The separate
 * module boundary is what lets a discipline Worker question an NLCF output against the
 * original text without being able to rewrite NLCF rules.
 *
 * @module humanities-kb/lib/nlcf/version
 */

/** Natural Language Comprehension Foundation package version. */
export const NLCF_VERSION = 'nlcf/2.0.0'

/** Three-Layer Comprehension Model version. */
export const TLCM_VERSION = 'tlcm/1.0.0'

/** The versioned data contract between NLCF and every discipline Worker. */
export const CONTRACT_VERSION = 'nlcf-output/1.0'

/** Layers every execution must *attempt*, in order. */
export const NLCF_LAYERS = Object.freeze(['surface', 'deep', 'pragmatic'])

/**
 * Layer status vocabulary from the contract.
 *
 * `partial` is added by the chapter-level aggregation (2.0.1 repair): a layer that
 * succeeded on some passages and failed on others must say so, instead of being
 * relabelled `success` (which would fake a failed layer as delivered, contradicting
 * §2.5/§8 of the repair taskbook).
 */
export const LAYER_STATUSES = Object.freeze(['success', 'partial', 'failed', 'not_applicable'])

/** Whole-output status vocabulary. */
export const OUTPUT_STATUSES = Object.freeze(['complete', 'partial', 'unavailable'])

/** Chinese labels used by the observatory and the panel. */
export const LAYER_LABELS = Object.freeze({
  surface: '表层语言事实',
  deep: '深层意义结构',
  pragmatic: '语用功能与推理',
})

/**
 * Describe the NLCF package actually in force.
 * @param {object} [mlf] result of `loadActiveMlf` (optional).
 * @returns {object} version descriptor with a stable hash.
 */
export function nlcfPackage(mlf) {
  return {
    nlcf_version: NLCF_VERSION,
    tlcm_version: TLCM_VERSION,
    contract_version: CONTRACT_VERSION,
    methods_version: mlf?.versions?.methods?.version ?? null,
    methods_hash: mlf?.versions?.methods?.hash ?? null,
    capabilities_version: mlf?.versions?.capabilities?.version ?? null,
    capabilities_hash: mlf?.versions?.capabilities?.hash ?? null,
  }
}
