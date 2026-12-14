/**
 * Read-only adapter for linguistic annotation units.
 *
 * Units live inside a card's `语言学分析` block, so resolving `la_…` means
 * reading the owning card and parsing that block. The unit is not promoted to a
 * concept or a relation here: that conversion needs its own extraction and
 * evidence review in a later phase.
 *
 * @module humanities-kb/lib/hce/adapters/linguistics
 */

import path from 'node:path'

import { readText, sha256, walkFiles } from '../../core/fsx.js'
import { readCardFile } from '../../knowledge/store.js'
import { parseLinguisticAnnotations } from '../../linguistics/annotation.js'

const CARD_DIRS = ['concepts', 'arguments', 'close-readings', 'chapter-notes', 'book-overviews']

/**
 * Build (once per context) the map of annotation units across all cards.
 * Cached on the context object so a validation of twenty references does not
 * re-read the same cards twenty times.
 */
export async function linguisticUnitMap(context) {
  if (context.__hceLinguisticUnits instanceof Map) return context.__hceLinguisticUnits
  const map = new Map()
  for (const dir of CARD_DIRS) {
    const root = path.join(context.root, 'knowledge', dir)
    const files = await walkFiles(root, { extensions: ['.md'], maxFiles: 20000 })
    for (const file of files) {
      const card = await readCardFile(file).catch(() => undefined)
      if (card === undefined) continue
      const parsed = parseLinguisticAnnotations(card.body ?? '')
      for (const unit of parsed.units ?? []) {
        if (typeof unit?.unit_id === 'string') {
          map.set(unit.unit_id, { unit, card_id: card.meta?.id ?? path.basename(file, '.md') })
        }
      }
    }
  }
  context.__hceLinguisticUnits = map
  return map
}

/** Resolve one `linguistic_unit` reference. */
export async function resolveLinguisticUnit(context, id) {
  const map = await linguisticUnitMap(context)
  const hit = map.get(id)
  if (hit === undefined) return { status: 'missing', target: null, revision: null }
  return {
    status: 'resolved',
    target: { unit_id: id, card_id: hit.card_id, unit_type: hit.unit?.unit_type ?? null },
    revision: sha256(JSON.stringify(hit.unit)),
  }
}
