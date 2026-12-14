/**
 * Constants and bounded defaults for the HCE Auto-Conception Engine (ACE).
 *
 * V1.0 is deliberately a *derived* layer: it reads knowledge cards and writes a
 * versioned working workspace. It never edits a card, never publishes a formal
 * HCE Theory/Lens/Framework, and never claims that a model-produced conception is
 * an author statement.
 *
 * Every number here is a hard ceiling the tool layer clamps to, so a model cannot
 * ask for an unbounded context, an unbounded number of model calls, or an
 * unbounded per-call timeout by inventing a tool argument.
 *
 * @module humanities-kb/lib/hce/corpus-synthesis/constants
 */

/** Schema identifiers written into the persisted artefacts. */
export const ACE_WORKSPACE_SCHEMA = 'ace-workspace/1.0.0'
export const ACE_RUN_SCHEMA = 'ace-run/1.0.0'
export const ACE_JOB_SCHEMA = 'ace-job/1.0.0'
export const ACE_INVENTORY_SCHEMA = 'ace-inventory/1.0.0'
/** One intermediate node of a hierarchical book dossier. */
export const ACE_BOOK_DOSSIER_PART_SCHEMA = 'ace-book-dossier-part/1.0.0'
/**
 * Algorithm version of the hierarchical partition. It is part of every node id and
 * of the final dossier fingerprint: an algorithm change must not silently reuse a
 * dossier built by the old partition.
 *
 * v2 — merge input is compressed per field (a child digest used to be large
 * enough that only two children fit one prompt, which collapsed the fan-in to 2
 * and left the tree with 14 unmerged tops). v1 artifacts must not be reused.
 */
export const ACE_DOSSIER_STRATEGY_VERSION = 'hierarchical-dossier-v2'

/** Ordered pipeline. A stage is only marked complete after its product is on disk. */
export const ACE_STAGES = Object.freeze([
  'inventory',
  'batch_analysis',
  'book_dossiers',
  'discipline_maps',
  'cross_disciplinary',
  'overall_conceptions',
  'workspace_commit',
])

/** Chinese labels used by status output and the run summary. */
export const ACE_STAGE_LABELS = Object.freeze({
  inventory: '全库清点',
  batch_analysis: '知识卡分批分析',
  book_dossiers: '单书认知档案',
  discipline_maps: '学科认知地图',
  cross_disciplinary: '跨学科综合',
  overall_conceptions: '整体观念生成',
  workspace_commit: '工作区版本保存',
})

/** A job with one of these statuses has (or may still have) a live writer. */
export const ACE_ACTIVE_STATUSES = Object.freeze(['queued', 'running'])

/** Terminal or quiescent statuses. `paused` has no writer until resumed. */
export const ACE_JOB_STATUSES = Object.freeze([
  'queued',
  'running',
  'paused',
  'interrupted',
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
])

/** A finished run may still be resumed when it stopped short of full coverage. */
export const ACE_RESUMABLE_STATUSES = Object.freeze(['paused', 'interrupted', 'failed', 'cancelled', 'completed_with_warnings'])

export const ACE_MODES = Object.freeze(['auto', 'full', 'incremental'])

/** Conception categories. `working_hypothesis` is explicitly exploratory. */
export const ACE_CONCEPTION_CATEGORIES = Object.freeze([
  'foundational',
  'disciplinary',
  'cross_disciplinary',
  'working_hypothesis',
])

/** Conception lifecycle. History is never physically deleted. */
export const ACE_CONCEPTION_STATUSES = Object.freeze(['working', 'suggested', 'revised', 'archived'])

/** Relation vocabulary. "Related" is not a single undifferentiated bucket. */
export const ACE_RELATION_TYPES = Object.freeze([
  'relates_to',
  'supports',
  'extends',
  'contrasts_with',
  'part_of',
  'derived_from',
])

export const ACE_FEEDBACK_OPERATIONS = Object.freeze(['suggest', 'apply', 'merge', 'archive', 'restore'])

/** Fields a feedback patch (or the merge builder) may change. */
export const ACE_CONCEPTION_EDITABLE_FIELDS = Object.freeze([
  'title',
  'statement',
  'explanation',
  'category',
  'keywords',
  'discipline_refs',
  'book_refs',
])

/**
 * Hard limits. `default` is used when the caller is silent; `max` is a refusal,
 * not a silent truncation: a request above the cap is a tool error.
 */
export const ACE_LIMITS = Object.freeze({
  max_workers: Object.freeze({ default: 2, min: 1, max: 4 }),
  batch_max_chars: Object.freeze({ default: 18000, min: 2000, max: 60000 }),
  batch_max_cards: Object.freeze({ default: 30, min: 1, max: 200 }),
  long_card_part_chars: Object.freeze({ default: 8000, min: 1000, max: 20000 }),
  max_retries: Object.freeze({ default: 2, min: 0, max: 5 }),
  model_timeout_ms: Object.freeze({ default: 120000, min: 5000, max: 600000 }),
  max_model_calls: Object.freeze({ default: 400, min: 1, max: 2000 }),
  max_workspace_items: Object.freeze({ default: 400, min: 1, max: 5000 }),
  // A book dossier prompt is switched to the hierarchical path above this many
  // characters (measured on the fully rendered prompt, never estimated from a
  // card count). 20k characters leaves room for the reply inside a 128k context
  // while keeping each model call focused on a traceable slice of the book.
  dossier_max_input_chars: Object.freeze({ default: 20000, min: 4000, max: 60000 }),
  // Merge prompts may need a different ceiling from leaf prompts: a merge input is
  // several child summaries, and a leaf-sized ceiling can make the fan-in collapse
  // to 1. Falls back to dossier_max_input_chars when unset.
  dossier_merge_max_input_chars: Object.freeze({ default: 60000, min: 4000, max: 60000 }),
  dossier_max_merge_depth: Object.freeze({ default: 6, min: 2, max: 10 }),
})

/** Prompt files, one per structured stage. */
export const ACE_PROMPTS = Object.freeze({
  batch: 'analyze-card-batch.md',
  dossier: 'build-book-dossier.md',
  dossier_part: 'build-book-dossier-part.md',
  dossier_merge: 'merge-book-dossier-parts.md',
  discipline: 'build-discipline-map.md',
  cross: 'cross-disciplinary-synthesis.md',
  overall: 'build-overall-conceptions.md',
  feedback: 'apply-feedback.md',
})

/** Unassigned cards and unknown disciplines stay visible instead of disappearing. */
export const ACE_UNASSIGNED = '__unassigned__'
export const ACE_UNKNOWN_DISCIPLINE = 'unknown'

/**
 * Clamp one numeric option to its hard limit.
 * @param {string} key option name.
 * @param {unknown} value caller-supplied value.
 * @param {number} [fallback] value used when the caller is silent or invalid.
 * @returns {number}
 */
export function clampOption(key, value, fallback) {
  const spec = ACE_LIMITS[key]
  if (spec === undefined) throw new Error(`未知 ACE 配置项：${key}`)
  const base = Number.isSafeInteger(fallback) ? fallback : spec.default
  if (!Number.isSafeInteger(value)) return Math.max(spec.min, Math.min(spec.max, base))
  if (value < spec.min || value > spec.max) {
    const error = new Error(`${key}=${value} 超出允许范围 ${spec.min}–${spec.max}；不静默截断`)
    error.code = 'BAD_ARGUMENT'
    throw error
  }
  return value
}

/**
 * Resolve every option with bounded defaults.
 * @param {object} [input] tool request.
 * @param {object} [config] plugin config (may carry `ace` overrides).
 * @returns {object} resolved options.
 */
export function resolveSynthesisOptions(input = {}, config = {}) {
  const configured = config?.ace ?? {}
  const merged = { ...configured, ...input }
  const options = {
    max_workers: clampOption('max_workers', merged.max_workers),
    batch_max_chars: clampOption('batch_max_chars', merged.batch_max_chars),
    batch_max_cards: clampOption('batch_max_cards', merged.batch_max_cards),
    long_card_part_chars: clampOption('long_card_part_chars', merged.long_card_part_chars),
    max_retries: clampOption('max_retries', merged.max_retries),
    model_timeout_ms: clampOption('model_timeout_ms', merged.model_timeout_ms),
    max_model_calls: clampOption('max_model_calls', merged.max_model_calls),
    max_workspace_items: clampOption('max_workspace_items', merged.max_workspace_items),
    dossier_max_input_chars: clampOption('dossier_max_input_chars', merged.dossier_max_input_chars),
    dossier_merge_max_input_chars: clampOption('dossier_merge_max_input_chars', merged.dossier_merge_max_input_chars, Number.isSafeInteger(merged.dossier_max_input_chars) ? merged.dossier_max_input_chars : undefined),
    dossier_max_merge_depth: clampOption('dossier_max_merge_depth', merged.dossier_max_merge_depth),
  }
  // A single part must fit in one batch or the split is meaningless.
  if (options.long_card_part_chars > options.batch_max_chars) options.long_card_part_chars = options.batch_max_chars
  return options
}
