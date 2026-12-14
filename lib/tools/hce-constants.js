/**
 * HCE Harness tool constants (centralized; no scattered string codes).
 *
 * @module humanities-kb/lib/tools/hce-constants
 */

export const HCE_MODES = Object.freeze(['theory_profile', 'lens_study', 'comparative_study', 'framework_exploration'])

export const MODE_STAGES = Object.freeze({
  theory_profile: ['theory'],
  lens_study: ['theory', 'lens'],
  comparative_study: ['theory', 'lens', 'application', 'comparison'],
  framework_exploration: ['theory', 'lens', 'application', 'comparison', 'bridge', 'framework'],
})

export const HCE_TOOL_CODES = Object.freeze({
  INVALID_ARGUMENT: 'HCE_INVALID_ARGUMENT',
  NOT_INITIALIZED: 'HCE_NOT_INITIALIZED',
  MODEL_UNAVAILABLE: 'HCE_MODEL_UNAVAILABLE',
  MODEL_FAILED: 'HCE_MODEL_FAILED',
  MODEL_TIMEOUT: 'HCE_MODEL_TIMEOUT',
  SCOPE_EMPTY: 'HCE_SCOPE_EMPTY',
  SCOPE_TOO_LARGE: 'HCE_SCOPE_TOO_LARGE',
  REFERENCE_UNRESOLVED: 'HCE_REFERENCE_UNRESOLVED',
  LIMIT_EXCEEDED: 'HCE_LIMIT_EXCEEDED',
  RUN_NOT_FOUND: 'HCE_RUN_NOT_FOUND',
  CANCELLED: 'HCE_CANCELLED',
})
