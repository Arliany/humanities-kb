/**
 * Phase 6 object review candidates: diff + approval required, never in-place.
 *
 * @module humanities-kb/lib/hce/phase6/object-review
 */

import { getHceObject } from '../store.js'
import { PHASE6_CODES } from './constants.js'

const CHANGE_TYPES = ['scope_restriction', 'claim_revision', 'new_counterexample', 'lens_limit_update', 'framework_disagreement_update', 'supersede_candidate', 'withdraw_candidate']

export async function proposeObjectReview(context, ref, changeType, diff) {
  if (!CHANGE_TYPES.includes(changeType)) throw Object.assign(new Error(`未知复核类型：${changeType}`), { code: PHASE6_CODES.REVIEW_INVALID })
  const type = String(ref.ref_type).replace(/^hce_/, '')
  const object = await getHceObject(context.root, type, ref.ref_id)
  if (object === undefined) throw Object.assign(new Error(`复核对象不存在：${ref.ref_id}`), { code: PHASE6_CODES.REFERENCE_UNRESOLVED })
  return {
    review_candidate_type: changeType,
    object_ref: ref,
    object_version: object.object_version,
    diff,
    status: 'proposed',
    requires_user_approval: true,
    applied: false,
    note: '不得原地覆盖已发布对象；用户批准后通过 HCE revise 创建新版本。',
  }
}
