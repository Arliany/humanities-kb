/**
 * Reading-protocol resolution for the linguistics cognitive support layer.
 *
 * The plugin already ships six discipline protocols and reads them from the
 * knowledge base first, then from `config-templates/protocols/`. This module adds
 * the optional `linguistics` protocol without changing that lookup order for the
 * existing six: callers that pass no protocol id keep using the book's
 * `primary_discipline`, so old learning paths behave exactly as before.
 *
 * A protocol is resolved **once** at task creation and carried as a snapshot
 * (`{ id, hash, text, source }`). The worker must consume the snapshot, not the
 * live file, so a chapter learned after the user edits the protocol still uses
 * the rules that were shown when the task was created.
 *
 * @module humanities-kb/lib/linguistics/protocol
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { CODES, HkbError } from '../core/errors.js'
import { exists, readText, writeAtomic } from '../core/fsx.js'
import { layout } from '../core/paths.js'

/** Disciplines the importer accepts; their protocol behaviour must not change. */
export const DEFAULT_DISCIPLINES = Object.freeze([
  'philosophy',
  'literature',
  'political_science',
  'economics',
  'social_science',
  'interdisciplinary',
])

/** The one protocol this integration adds. */
export const LINGUISTICS_PROTOCOL_ID = 'linguistics'

/** Every protocol id a caller may explicitly request. */
export const PROTOCOL_IDS = Object.freeze([...DEFAULT_DISCIPLINES, LINGUISTICS_PROTOCOL_ID])

/** Shipped template directory (protocols are copied into the KB on init). */
export const PROTOCOL_TEMPLATE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'config-templates',
  'protocols',
)

/** True for protocols that are not part of the original six. */
export function isExtensionProtocol(protocolId) {
  return typeof protocolId === 'string' && protocolId !== '' && !DEFAULT_DISCIPLINES.includes(protocolId)
}

/**
 * Normalize a protocol id supplied by a caller.
 * @param {unknown} value raw value.
 * @returns {string|null} trimmed id, or null when absent.
 */
export function normalizeProtocolId(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text === '' ? null : text
}

/** Canonical text used for the content hash (line endings and trailing space only). */
export function canonicalProtocolText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n+$/, '')
}

/** SHA-256 over the canonical protocol text. */
export function protocolHash(text) {
  return createHash('sha256').update(canonicalProtocolText(text)).digest('hex')
}

/** Absolute template path for one protocol id. */
export function protocolTemplatePath(protocolId) {
  return path.join(PROTOCOL_TEMPLATE_DIR, `${protocolId}.md`)
}

/** Path of the user-editable protocol copy inside one knowledge base. */
export function protocolFile(root, protocolId) {
  return layout(root).protocol(protocolId)
}

/**
 * Copy shipped protocol templates into a knowledge base on first init.
 *
 * Never overwrites an existing file: a user-edited protocol is the authoritative
 * version for that library. This mirrors the old hard-coded six-id loop and
 * simply includes `linguistics` in the same set.
 *
 * @param {string} root knowledge-base root.
 * @returns {Promise<string[]>} ids actually copied.
 */
export async function ensureProtocolTemplates(root) {
  const copied = []
  for (const id of PROTOCOL_IDS) {
    const target = protocolFile(root, id)
    if (await exists(target)) continue
    const text = await readText(protocolTemplatePath(id))
    if (text === undefined) continue
    await writeAtomic(target, text)
    copied.push(id)
  }
  return copied
}

/**
 * Resolve one protocol into a snapshot.
 *
 * Lookup order is unchanged from the pre-existing learning workers: the KB copy
 * (`config/protocols/<id>.md`) wins, the shipped template is the fallback. An
 * unknown id, or a known id with neither copy nor template, fails with a stable
 * code instead of silently teaching the generic five-line reminder.
 *
 * @param {object} input `{ root, requestedProtocolId }`.
 * @returns {Promise<{ok: true, id: string, text: string, hash: string, source: 'knowledge-base'|'template', extension: boolean}>}
 */
export async function resolveLinguisticsProtocol({ root, requestedProtocolId }) {
  const id = normalizeProtocolId(requestedProtocolId)
  if (id === null) {
    throw new HkbError(CODES.BAD_ARGUMENT, 'protocol_id 不能为空：省略该参数即沿用书籍学科协议', {
      allowed: PROTOCOL_IDS,
    })
  }
  if (!PROTOCOL_IDS.includes(id)) {
    throw new HkbError(CODES.LINGUISTICS_PROTOCOL_NOT_FOUND, `没有这个阅读协议：${id}`, {
      allowed: PROTOCOL_IDS,
      how_to: '使用 philosophy / literature / political_science / economics / social_science / interdisciplinary / linguistics 之一',
    })
  }
  const stored = await readText(protocolFile(root, id))
  if (stored !== undefined && stored.trim() !== '') {
    return { ok: true, id, version: 1, text: stored, hash: protocolHash(stored), source: 'knowledge-base', extension: isExtensionProtocol(id) }
  }
  const template = await readText(protocolTemplatePath(id))
  if (template !== undefined && template.trim() !== '') {
    return { ok: true, id, version: 1, text: template, hash: protocolHash(template), source: 'template', extension: isExtensionProtocol(id) }
  }
  throw new HkbError(CODES.LINGUISTICS_PROTOCOL_NOT_FOUND, `协议 ${id} 既不在知识库 config/protocols，也没有随插件模板`, {
    expected_kb_copy: protocolFile(root, id),
    expected_template: protocolTemplatePath(id),
  })
}

/**
 * Compact, non-secret protocol identity for job records and tool results.
 * @param {object|null} snapshot result of {@link resolveLinguisticsProtocol}.
 */
export function protocolMeta(snapshot) {
  if (snapshot === null || snapshot === undefined) return null
  return { id: snapshot.id, version: snapshot.version ?? 1, hash: snapshot.hash, source: snapshot.source, extension: snapshot.extension === true }
}
