/**
 * Phase 6 HCE review adapter (reference items only).
 *
 * @module humanities-kb/lib/hce/phase6/review-adapter
 */

import { createHash } from 'node:crypto'

import { getHceObject } from '../store.js'
import { PHASE6_CODES } from './constants.js'

export function reviewIdentity(object) {
  const hash = createHash('sha256').update(JSON.stringify(object.data ?? {})).digest('hex').slice(0, 16)
  return `${object.object_type}:${object.object_id}@v${object.object_version}#${hash}`
}

export async function buildReviewItems(context, refs) {
  const items = []
  const errors = []
  for (const ref of refs ?? []) {
    const type = String(ref.ref_type ?? '').replace(/^hce_/, '')
    const object = await getHceObject(context.root, type, ref.ref_id)
    if (object === undefined || object.lifecycle_status === 'withdrawn') { errors.push({ code: PHASE6_CODES.REFERENCE_UNRESOLVED, message: `review ref 无法解析：${ref.ref_id}` }); continue }
    items.push({
      review_ref_type: ref.ref_type,
      review_ref_id: ref.ref_id,
      object_version: object.object_version,
      content_hash: reviewIdentity(object).split('#')[1],
      review_identity: reviewIdentity(object),
      reason: '研究执行关联对象，需要长期复核',
    })
  }
  return { ok: errors.length === 0, items, errors }
}
