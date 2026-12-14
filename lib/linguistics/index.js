/**
 * Linguistics cognitive support layer: protocol resolution, versioned card
 * annotations, validation, task classification, schema mapping and retrieval.
 *
 * This module is deliberately a **domain layer**, not a second knowledge base:
 * it owns no storage, adds no card type, no schema layer and no relation type.
 * Every write still goes through `knowledge/store.js`; every retrieval still goes
 * through `search/hybrid.js`.
 *
 * @module humanities-kb/lib/linguistics
 */

export {
  DEFAULT_DISCIPLINES,
  LINGUISTICS_PROTOCOL_ID,
  PROTOCOL_IDS,
  PROTOCOL_TEMPLATE_DIR,
  canonicalProtocolText,
  ensureProtocolTemplates,
  isExtensionProtocol,
  normalizeProtocolId,
  protocolFile,
  protocolHash,
  protocolMeta,
  protocolTemplatePath,
  resolveLinguisticsProtocol,
} from './protocol.js'

export {
  ANALYSIS_ORIGINS,
  ANNOTATION_SCHEMA_VERSION,
  ANNOTATION_SECTION,
  CONFIDENCE_LABELS,
  KNOWLEDGE_KINDS,
  MARKER_BEGIN,
  MARKER_END,
  MECHANISMS,
  SUPPORT_STATUSES,
  UNIT_TYPES,
  deriveUnitId,
  normalizeExpression,
  normalizeLinguisticUnit,
  parseLinguisticAnnotations,
  serializeAnnotationBlock,
  summarizeAnnotations,
  summarizeUnits,
  upsertAnnotationSection,
} from './annotation.js'

export {
  annotationErrorLines,
  annotationWarningLines,
  validateLinguisticAnnotations,
} from './validate.js'

export {
  LINGUISTIC_TASK_KEYWORDS,
  LINGUISTIC_TASK_LAYER_PRIORITY,
  LINGUISTIC_TASK_TYPES,
  classifyLinguisticTask,
  isLinguisticTaskType,
  resolveTaskLayers,
} from './classify.js'

export {
  LINGUISTIC_LAYERS,
  UNIT_TYPE_LAYERS,
  mapLinguisticAnalysisToSchemaLayers,
} from './map-schema.js'

export {
  ANNOTATABLE_CARD_TYPES,
  LINGUISTIC_FILTERS,
  recallLinguisticCandidates,
} from './retrieve.js'
