/**
 * Read-only adapter for genealogical influence edges.
 *
 * Influence, inheritance and critique stay in `genealogy.jsonl` with their E1–E5
 * grades. An HCE relation may *reference* such an edge, but it may not restate
 * influence with one of its own relation types — that would let a comparison
 * sneak into history.
 *
 * @module humanities-kb/lib/hce/adapters/genealogy
 */

import { readJsonl, sha256 } from '../../core/fsx.js'
import { layout } from '../../core/paths.js'

/** Resolve one `genealogy_edge` reference. */
export async function resolveGenealogyEdge(context, id) {
  const records = await readJsonl(layout(context.root).genealogy)
  const edge = records.find(record => record.edge_id === id)
  if (edge === undefined) return { status: 'missing', target: null, revision: null }
  return {
    status: 'resolved',
    target: {
      edge_id: edge.edge_id,
      from: edge.from ?? null,
      to: edge.to ?? null,
      type: edge.type ?? null,
      evidence_grade: edge.evidence_grade ?? null,
    },
    revision: sha256(JSON.stringify(edge)),
  }
}
