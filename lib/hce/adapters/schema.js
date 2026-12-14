/**
 * Read-only adapter for the ten-layer ideational schema.
 *
 * An HCE framework cites `schema_id`; it never copies the ten layers. The old
 * schema stays the authoritative reading of one body of thought, and its own
 * layer/relation whitelists are left untouched.
 *
 * @module humanities-kb/lib/hce/adapters/schema
 */

import { readJson, readText, sha256 } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'

/** Resolve one `ideational_schema` reference. */
export async function resolveSchema(context, id) {
  const file = layout(context.root).schemaFile(id)
  const text = await readText(file)
  if (text === undefined) return { status: 'missing', target: null, revision: null }
  const structure = await readJson(file)
  if (structure === undefined) return { status: 'missing', target: null, revision: null }
  return {
    status: 'resolved',
    target: {
      schema_id: structure.schema_id ?? id,
      title: structure.title ?? null,
      version: structure.version ?? null,
      status: structure.status ?? null,
    },
    revision: sha256(text),
  }
}
