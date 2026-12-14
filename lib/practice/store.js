/**
 * Practice transfer lab: applying a theory without turning it into a prescription.
 *
 * The specification's rule for application is procedural: diagnose the situation,
 * check whether the theory's object/level/period/epistemic stance actually match,
 * map concepts onto observable clues, design something testable, and carry the
 * ethics and the feedback along. A case that skips a step is not "incomplete"; it
 * is an invalid application, and this module refuses to mark it ready.
 *
 * @module humanities-kb/lib/practice/store
 */

import { CODES, HkbError } from '../core/errors.js'
import { ensureDir, readJson, writeJson, listDir } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { shortHash } from '../core/ids.js'

/** Stages in order; each one depends on the previous. */
export const STAGES = Object.freeze(['frame', 'fit', 'design', 'log', 'review'])

/** Field requirements per stage. Each entry is [field, label]. */
const REQUIRED = Object.freeze({
  frame: [
    ['problem', '问题描述：到底要理解、解释、设计、干预还是评价'],
    ['phenomena', '现象与症状：可观察到的表现'],
    ['mechanism_hypothesis', '机制假设：你认为背后在发生什么（明确标为假设）'],
    ['normative_concerns', '规范性关切：谁受损、什么算更好（可与机制假设分开）'],
    ['context', '情境：时间、地点、制度、文化、行动者、资源与权力关系'],
    ['user_goal', '使用者目标'],
  ],
  fit: [
    ['candidates', '至少两个候选理论（含一个替代解释）'],
    ['selected', '选定理论与理由'],
    ['mismatch', '对象/层级/时期/认识论立场不匹配之处（写明而不是掩饰）'],
  ],
  design: [
    ['concept_mapping', '概念映射：理论概念对应本情境中的什么，需要什么证据才能确认'],
    ['mechanism_map', '机制映射：从条件到结果的路径'],
    ['methods', '方法：按理论范式与问题性质选择（不得默认量化）'],
    ['assumptions', '可检验的假设或行动方案（含预期机制与前提）'],
    ['ethics', '伦理风险、潜在伤害与受影响群体'],
    ['verification', '如何验证与反馈（什么结果会让你修改判断）'],
  ],
  log: [
    ['observed', '实际观察到的结果'],
    ['counterexamples', '反例与意外后果'],
    ['feedback', '受影响群体的反馈（如有）'],
    ['ethics_notes', '实际发生的伦理问题'],
  ],
})

/** Discipline-specific mechanical misuses the specification forbids (§16.4). */
const MECHANICAL_MISUSE = [
  {
    discipline: 'philosophy',
    test: design => /应当|应该|必须|义务/.test(String(design?.assumptions ?? '')) && !/价值前提|规范前提|价值判断/.test(String(design?.assumptions ?? '') + String(design?.ethics ?? '')),
    why: '哲学/政治哲学的规范建议必须公开价值前提，不能把规范论证伪装成经验事实',
  },
  {
    discipline: 'literature',
    test: design => /样本|数据|代表性/.test(String(design?.methods ?? '')) && !/文本|细读|叙述|形式/.test(String(design?.methods ?? '')),
    why: '文学/美学不可把作品简化为社会现象的证据样本；方法须保留文本形式与解释多义性',
  },
  {
    discipline: 'history',
    test: design => /当代|现代概念/.test(String(design?.concept_mapping ?? '')) && !/时代差异|语境|不可直接套用/.test(String(design?.concept_mapping ?? '')),
    why: '历史/思想史必须尊重时间语境，不可用当代概念直接覆盖过去',
  },
  {
    discipline: 'economics',
    test: design => /模型|均衡|效率/.test(String(design?.mechanism_map ?? '')) && !/假设|外部效度|制度条件/.test(String(design?.mechanism_map ?? '') + String(design?.verification ?? '')),
    why: '经济学应用须明确模型假设与外部效度，不得把模型结论无条件推广',
  },
]

/** Create a case id from the problem statement. */
export function caseId(problem) {
  return `case_${shortHash(String(problem ?? '').trim().slice(0, 120))}`
}

/** A case id is a path segment; anything else must never reach the filesystem. */
const CASE_ID_PATTERN = /^case_[A-Za-z0-9]{6,64}$/

/** Read one case. */
export async function getCase(root, id) {
  const key = String(id ?? '').trim()
  if (!CASE_ID_PATTERN.test(key)) {
    throw new HkbError(CODES.BAD_ARGUMENT, `case_id 格式非法：${id}`, {
      rule: 'case_id 形如 case_ 加字母数字摘要（通常由系统生成）',
    })
  }
  return readJson(layout(root).applicationCase(key))
}

/** All cases, newest first. */
export async function listCases(root) {
  const entries = await listDir(layout(root).applicationCasesDir)
  const out = []
  for (const entry of entries.filter(candidate => candidate.isFile() && candidate.name.endsWith('.json'))) {
    const record = await readJson(layout(root).applicationCase(entry.name.replace(/\.json$/, '')))
    if (record !== undefined) out.push(record)
  }
  return out.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
}

/** Validate one stage payload against its requirements. */
function validateStage(stage, payload) {
  const errors = []
  for (const [field, label] of REQUIRED[stage]) {
    const value = payload?.[field]
    if (value === undefined || value === null) {
      errors.push(`缺少 ${field}：${label}`)
      continue
    }
    if (typeof value === 'string' && value.trim().length < 8) errors.push(`${field} 太短：${label}`)
    if (Array.isArray(value) && value.length === 0) errors.push(`${field} 不能为空：${label}`)
  }
  if (stage === 'fit' && Array.isArray(payload?.candidates)) {
    if (payload.candidates.length < 2) errors.push('fit 至少需要两个候选理论：只给一个等于没有评估适配度')
    const alternative = payload.candidates.some(candidate => typeof candidate === 'object' && candidate.role === 'alternative')
    if (!alternative) errors.push('fit 的候选里必须有一个明确标为 role:"alternative" 的替代解释')
  }
  // Applications may cite the claims they put to work (§20.11); a malformed id is
  // caught here so a typo cannot silently detach the case from the epistemic layer.
  if (payload?.claim_ids !== undefined) {
    if (!Array.isArray(payload.claim_ids)) errors.push('claim_ids 必须是数组')
    else {
      for (const id of payload.claim_ids) {
        if (!/^clm_[A-Za-z0-9]{6,64}$/.test(String(id))) errors.push(`claim_ids 含非法 id：${id}`)
      }
    }
  }
  return errors
}

/**
 * Advance or edit a case.
 * @param {object} context `{ root, index }`.
 * @param {object} input `{ action, case_id?, stage payloads }`.
 */
export async function applyCase(context, input) {
  const { root } = context
  const action = String(input.action ?? '').trim()
  if (!STAGES.includes(action)) {
    throw new HkbError(CODES.BAD_ARGUMENT, `action 必须是 ${STAGES.join(' / ')} 或 get`)
  }
  const existing = typeof input.case_id === 'string' && input.case_id !== '' ? await getCase(root, input.case_id) : undefined
  if (typeof input.case_id === 'string' && input.case_id !== '' && existing === undefined) {
    throw new HkbError(CODES.ITEM_NOT_FOUND, `找不到实践案例：${input.case_id}`)
  }
  const caseRecord = existing ?? {
    case_id: null,
    created_at: new Date().toISOString(),
    source_note: input.source_note ?? null,
    stages: {},
    status: 'draft',
    history: [],
  }

  // Stage order is a dependency chain: fit before design, design before log.
  if (action !== 'frame') {
    const needed = STAGES.slice(0, STAGES.indexOf(action)).filter(stage => stage !== 'review')
    const missing = needed.filter(stage => caseRecord.stages[stage] === undefined)
    if (missing.length > 0) {
      throw new HkbError(CODES.VALIDATION_FAILED, `不能跳到 ${action}：缺少前置阶段 ${missing.join(', ')}`, {
        how_to: '按 frame → fit → design → log 顺序推进；每一步都要求先完成上一个',
      })
    }
  }

  if (action === 'review') {
    if (typeof input.case_id !== 'string' || input.case_id === '') {
      throw new HkbError(CODES.BAD_ARGUMENT, 'review 需要 case_id：复核针对一个既有案例')
    }
    return reviewCase(root, caseRecord, input)
  }

  const payload = input[action] ?? (input.stage_payload ?? {})
  const errors = validateStage(action, payload)
  if (errors.length > 0) {
    throw new HkbError(CODES.VALIDATION_FAILED, `${action} 阶段未通过校验`, { problems: errors })
  }
  // Cited claims must exist: a case that "applies a theory" through claim ids that
  // point nowhere is worse than one that cites nothing.
  if (Array.isArray(payload.claim_ids) && payload.claim_ids.length > 0) {
    const { listClaims } = await import('../epistemic/store.js')
    const known = new Set((await listClaims(root, {})).map(claim => claim.claim_id))
    const missing = payload.claim_ids.map(String).filter(id => !known.has(id))
    if (missing.length > 0) {
      throw new HkbError(CODES.VALIDATION_FAILED, '案例引用了不存在的主张', {
        missing,
        how_to: '先用 hkb_epistemic action=claim_add 记录主张，再把返回的 claim_id 填进 claim_ids',
      })
    }
  }

  // Mechanical-misuse checks apply once a design exists.
  if (action === 'design') {
    const disciplines = (caseRecord.stages.fit?.selected?.disciplines ?? input.disciplines ?? []).map(String)
    const violations = []
    for (const rule of MECHANICAL_MISUSE) {
      if (!disciplines.includes(rule.discipline)) continue
      if (rule.test(payload)) violations.push({ discipline: rule.discipline, why: rule.why })
    }
    if (violations.length > 0) {
      throw new HkbError(CODES.VALIDATION_FAILED, '检测到学科禁止的机械套用', { violations })
    }
  }

  caseRecord.stages[action] = { ...payload, saved_at: new Date().toISOString() }
  // The id is derived from the framed problem, not from a possibly-missing field:
  // deriving from an empty string gave every such case the same id.
  if (caseRecord.case_id === null || caseRecord.case_id === undefined) {
    caseRecord.case_id = caseId(caseRecord.stages.frame?.problem ?? input.problem)
  }
  caseRecord.status = action === 'log' ? 'closed_loop' : action === 'design' ? 'designed' : action === 'fit' ? 'fit_checked' : 'framed'
  caseRecord.updated_at = new Date().toISOString()
  caseRecord.history.push({ at: caseRecord.updated_at, action, note: input.note ?? null })

  await ensureDir(layout(root).applicationCasesDir)
  await writeJson(layout(root).applicationCase(caseRecord.case_id), caseRecord)
  return { ok: true, case_id: caseRecord.case_id, status: caseRecord.status, stage: action, saved: true }
}

/**
 * Review a case against the specification's success criteria (§16.5): success is
 * not "the theory sounds plausible" but whether the problem got clearer, the
 * theory choice is argued, evidence supports the judgment, alternatives were
 * considered, limits and ethics are explicit, and feedback can revise the假设.
 */
async function reviewCase(root, caseRecord, input) {
  const problems = []
  const warnings = []
  const stages = caseRecord.stages
  for (const stage of ['frame', 'fit', 'design', 'log']) {
    if (stages[stage] === undefined) problems.push(`缺少 ${stage} 阶段：不能在没有该阶段的情况下判定应用成功`)
  }
  if (stages.fit !== undefined) {
    const mismatch = String(stages.fit.mismatch ?? '')
    if (!/不匹配|错配|不适用|部分适用/.test(mismatch)) warnings.push('适配评估没有指出任何不匹配之处：通常意味着没有真的评估')
  }
  if (stages.design !== undefined) {
    if (!/反例|替代解释|竞争/.test(JSON.stringify(stages.design))) warnings.push('设计阶段没有留下反例或替代解释的位置')
    if (!/伦理|伤害|受影响/.test(String(stages.design.ethics ?? ''))) problems.push('缺少伦理风险说明')
  }
  if (stages.log !== undefined && String(stages.log.counterexamples ?? '').trim().length < 8) {
    warnings.push('反馈记录里没有反例：闭环不等于符合预期')
  }
  // A designed-but-never-delivered application has no effect evidence. Its design
  // may be complete, but "ready" would claim more than the record supports.
  if (stages.log !== undefined) {
    const feedback = String(stages.log.feedback ?? '')
    if (/没有真实|无真实|未实际|未实施|未授课|自测代替|以自测|待补齐|尚未检验/.test(feedback)) {
      warnings.push('反馈显示未真实实施：设计可以完备，但效果不得判为已验证（结论止于 ready_with_caveats）')
    }
  }
  if (stages.design !== undefined && !/若.*则|如果.*就|判据|失败则/.test(String(stages.design.verification ?? ''))) {
    warnings.push('验证方式没有写明「什么结果会让你修改判断」：这使反馈无法修正假设')
  }
  // §20.11: an application should name the claims it puts to work; otherwise the
  // practice never touches the epistemic layer and the loop stays open.
  const citedClaims = ['frame', 'fit', 'design', 'log'].flatMap(stage => (Array.isArray(stages[stage]?.claim_ids) ? stages[stage].claim_ids : []))
  if (citedClaims.length === 0) {
    warnings.push('案例没有引用任何主张（claim_ids 为空）：理论应用与认识论评估脱钩，复核无法判断它依据的是哪条命题')
  }
  const verdict = problems.length === 0 ? (warnings.length === 0 ? 'ready' : 'ready_with_caveats') : 'not_ready'
  caseRecord.status = verdict === 'not_ready' ? 'needs_work' : 'reviewed'
  caseRecord.review = { at: new Date().toISOString(), verdict, problems, warnings, reviewer_note: input.note ?? null }
  caseRecord.updated_at = new Date().toISOString()
  await ensureDir(layout(root).applicationCasesDir)
  await writeJson(layout(root).applicationCase(caseRecord.case_id), caseRecord)
  return { ok: verdict !== 'not_ready', case_id: caseRecord.case_id, verdict, problems, warnings }
}

/** Checklist for one discipline, shown when framing an application. */
export function misuseChecklist() {
  return MECHANICAL_MISUSE.map(rule => ({ discipline: rule.discipline, why: rule.why }))
}
