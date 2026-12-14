/**
 * Deterministic ETSD pattern detectors.
 *
 * @module humanities-kb/lib/hce/etsd/topology
 */

import { detectBranching } from './branching.js'
import { detectChain } from './chain.js'
import { detectConditionalStructures } from './conditional.js'
import { detectContradictions } from './contradiction.js'
import { detectConvergence } from './convergence.js'
import { detectFeedbackLoops } from './feedback-loop.js'
import { detectMultiLevel } from './multi-level.js'
import { detectNetwork } from './network.js'

const DETECTORS = Object.freeze({
  chain: detectChain,
  branching: detectBranching,
  convergence: detectConvergence,
  feedback_loop: detectFeedbackLoops,
  conditional_structure: detectConditionalStructures,
  multi_level: detectMultiLevel,
  network: detectNetwork,
  contradictory_structure: detectContradictions,
})

/**
 * Run selected detectors over one graph.
 * @param {object} graph buildEtsdGraph result.
 * @param {object} options `{ patternTypes, maxPatterns, maxDepth, allowCrossScope }`.
 */
export function detectPatterns(graph, options = {}) {
  const selected = Array.isArray(options.patternTypes) && options.patternTypes.length > 0
    ? options.patternTypes
    : Object.keys(DETECTORS)
  const perDetector = {}
  const patterns = []
  const skipped = []
  for (const patternType of selected) {
    const detector = DETECTORS[patternType]
    if (detector === undefined) {
      skipped.push({ pattern_type: patternType, reason: 'unknown_detector' })
      continue
    }
    const found = detector(graph, {
      maxDepth: options.maxDepth,
      maxPatterns: options.maxPatterns,
      allowCrossScope: options.allowCrossScope,
    })
    perDetector[patternType] = found.length
    patterns.push(...found)
  }
  const limited = patterns.slice(0, Math.max(1, options.maxPatterns ?? 100))
  return {
    patterns: limited,
    per_detector: perDetector,
    skipped,
    truncated: patterns.length > limited.length,
    total_detected: patterns.length,
  }
}
