/**
 * Structured errors for humanities-kb.
 *
 * Every failure the module reports carries a stable machine code plus a
 * human-readable message and optional details, so a tool result can say what
 * actually went wrong instead of collapsing to "failed".
 *
 * @module humanities-kb/lib/core/errors
 */

/** Stable failure codes. Adding a code is fine; renaming one breaks callers. */
export const CODES = Object.freeze({
  BAD_ARGUMENT: 'BAD_ARGUMENT',
  ROOT_UNRESOLVED: 'ROOT_UNRESOLVED',
  ROOT_MISMATCH: 'ROOT_MISMATCH',
  ROOT_UNWRITABLE: 'ROOT_UNWRITABLE',
  NOT_INITIALIZED: 'NOT_INITIALIZED',
  PATH_ESCAPE: 'PATH_ESCAPE',
  SECRET_PATH: 'SECRET_PATH',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  SOURCE_UNREADABLE: 'SOURCE_UNREADABLE',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  PARSE_FAILED: 'PARSE_FAILED',
  CHAPTER_NOT_FOUND: 'CHAPTER_NOT_FOUND',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INDEX_UNAVAILABLE: 'INDEX_UNAVAILABLE',
  EMBEDDING_UNAVAILABLE: 'EMBEDDING_UNAVAILABLE',
  OCR_UNAVAILABLE: 'OCR_UNAVAILABLE',
  OCR_FAILED: 'OCR_FAILED',
  LLM_UNAVAILABLE: 'LLM_UNAVAILABLE',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  GRANT_REQUIRED: 'GRANT_REQUIRED',
  EXPORT_FAILED: 'EXPORT_FAILED',
  DUPLICATE: 'DUPLICATE',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  // Linguistics cognitive support layer (additive; existing codes unchanged).
  LINGUISTICS_PROTOCOL_NOT_FOUND: 'LINGUISTICS_PROTOCOL_NOT_FOUND',
  LINGUISTICS_ANNOTATION_INVALID: 'LINGUISTICS_ANNOTATION_INVALID',
  LINGUISTICS_EVIDENCE_NOT_FOUND: 'LINGUISTICS_EVIDENCE_NOT_FOUND',
  LINGUISTICS_SCHEMA_VERSION_UNSUPPORTED: 'LINGUISTICS_SCHEMA_VERSION_UNSUPPORTED',
})

/** Error type used across the module. */
export class HkbError extends Error {
  /**
   * @param {string} code stable code from {@link CODES}.
   * @param {string} message human-readable explanation.
   * @param {object} [details] extra facts for the caller (paths, ids, counts).
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'HkbError'
    this.code = code
    this.details = details ?? {}
  }

  /** Plain JSON projection for tool results. */
  toJSON() {
    return { ok: false, code: this.code, message: this.message, details: this.details }
  }
}

/**
 * Throw an {@link HkbError}.
 * @param {string} code stable code.
 * @param {string} message explanation.
 * @param {object} [details] extra facts.
 * @returns {never}
 */
export function fail(code, message, details) {
  throw new HkbError(code, message, details)
}

/**
 * Convert anything thrown into a stable failure shape.
 * @param {unknown} error caught value.
 * @returns {{ok: false, code: string, message: string, details: object}}
 */
export function toFailure(error) {
  if (error instanceof HkbError) return error.toJSON()
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof Error && typeof error.code === 'string' && error.code !== '' ? error.code : 'INTERNAL'
  return { ok: false, code, message, details: {} }
}
