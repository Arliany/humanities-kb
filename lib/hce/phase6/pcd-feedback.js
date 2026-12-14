/**
 * Phase 6 PCD feedback: candidate events only, never a formal Gap.
 *
 * @module humanities-kb/lib/hce/phase6/pcd-feedback
 */

import { PHASE6_CODES } from './constants.js'

const MAP = {
  counterexample: 'counterexample_gap',
  explanatory_failure: 'explanatory_gap',
  theory_conflict: 'theory_conflict',
  evidence_gap: 'evidence_gap',
  transfer_failure: 'knowledge_transfer_gap',
}

export function buildPcdFeedbackCandidates(signals, execution) {
  const candidates = []
  const errors = []
  for (const [index, signal] of (signals ?? []).entries()) {
    const gapType = MAP[signal.kind]
    if (gapType === undefined) { errors.push({ code: PHASE6_CODES.OBSERVATION_INVALID, message: `未知 PCD 回流类型：${signal.kind}` }); continue }
    candidates.push({
      event_key: `pcd_event_${execution.execution_id}_${index + 1}`,
      event_type: 'gap_candidate_event',
      candidate_gap_type: gapType,
      description: signal.description ?? '',
      execution_ref: { ref_type: 'research_execution', ref_id: execution.execution_id },
      evidence_candidate_refs: signal.evidence_candidate_refs ?? [],
      requires_phase5_decision: true,
      approved: false,
    })
  }
  return { ok: errors.length === 0, candidates, errors, note: '只进入 Phase 5 候选队列；不得直接创建或批准 Research Gap。' }
}
