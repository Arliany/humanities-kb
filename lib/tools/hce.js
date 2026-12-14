/**
 * HCE Phase 4 Harness tools.
 *
 * Three tools, one capability each:
 *   - hce_think            范围受限的 Phase 4 认知分析（真实模型、dry-run）
 *   - hce_think_status     list / get / cancel
 *   - hce_think_candidates 只读候选摘要
 *
 * This module deliberately does not import the HCE object store for writes. The
 * only write path is `runPhase4()` itself, which persists Run/Candidate reports.
 *
 * @module humanities-kb/lib/tools/hce
 */

import { HkbError } from '../core/errors.js'
import { DEFAULT_LIMITS, HARD_LIMITS } from '../hce/phase4/constants.js'
import {
  runPhase4, listPhase4Runs, getPhase4RunReport, cancelPhase4Run, listPhase4Candidates,
} from '../hce/phase4/index.js'
import { buildChat } from '../learn/providers.js'
import { HCE_TOOL_CODES, HCE_MODES, MODE_STAGES } from './hce-constants.js'

const REF_GROUPS = {
  books: 'book', chapters: 'chapter', cards: 'knowledge_card', concepts: 'hce_concept',
  claims: 'epistemic_claim', schemas: 'ideational_schema', theories: 'hce_theory',
  lenses: 'hce_lens', mechanisms: 'hce_mechanism', structures: 'hce_structure', frameworks: 'hce_framework',
}

/** Tool-layer caps are stricter than HCE hard limits; user requests above them fail. */
const TOOL_CAPS = Object.freeze({
  max_sources: 10,
  max_theories: 3,
  max_lenses: 3,
  max_applications: 3,
  max_bridges: 3,
  max_framework_candidates: 1,
  max_model_calls: 12,
  max_context_chars: 30000,
  model_timeout_ms: 60000,
})

function fail(code, message, details = {}) {
  return new HkbError(code, message, details)
}

function asRefs(values, refType, label) {
  if (values === undefined) return []
  if (!Array.isArray(values)) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `${label} 必须是字符串数组`)
  return values.map(value => {
    if (typeof value === 'string') return { ref_type: refType, ref_id: value }
    if (value !== null && typeof value === 'object' && typeof value.ref_id === 'string') {
      if (value.ref_type !== undefined && value.ref_type !== refType) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `${label} 不接受 ref_type=${value.ref_type}`)
      return { ref_type: refType, ref_id: value.ref_id }
    }
    throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `${label} 含非法引用`)
  })
}

export function normalizeToolRequest(args = {}) {
  const allowed = new Set(['mode', 'research_question', 'scope', 'focus_snapshot_ref', 'limits', 'request_id'])
  const unknown = Object.keys(args).filter(key => !allowed.has(key))
  if (unknown.length > 0) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `不接受参数：${unknown.join(', ')}；dry_run/policy/commit 由工具层强制`)
  if (!HCE_MODES.includes(args.mode)) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `mode 必须是 ${HCE_MODES.join(' / ')}`)
  const researchQuestion = typeof args.research_question === 'string' ? args.research_question.trim() : ''
  if (researchQuestion.length < 4 || researchQuestion.length > 2000) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, 'research_question 长度必须 4–2000')
  if (args.scope === null || typeof args.scope !== 'object' || Array.isArray(args.scope)) throw fail(HCE_TOOL_CODES.SCOPE_EMPTY, '必须提供显式 scope 对象')
  const allowedScopeKeys = new Set([...Object.keys(REF_GROUPS), 'allow_cross_book', 'discipline_filter', 'exclusions'])
  const unknownScope = Object.keys(args.scope).filter(key => !allowedScopeKeys.has(key))
  if (unknownScope.length > 0) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `scope 不接受字段：${unknownScope.join(', ')}`)
  const scope = {}
  scope.books = Array.isArray(args.scope.books) ? args.scope.books.map(String) : []
  for (const [group, refType] of Object.entries(REF_GROUPS)) {
    if (group === 'books') continue
    scope[group] = asRefs(args.scope[group], refType, `scope.${group}`)
  }
  scope.allow_cross_book = args.scope.allow_cross_book === true
  scope.discipline_filter = Array.isArray(args.scope.discipline_filter) ? args.scope.discipline_filter.map(String) : []
  scope.exclusions = Array.isArray(args.scope.exclusions) ? args.scope.exclusions.map(String) : []
  const locatorCount = Object.keys(REF_GROUPS).reduce((sum, group) => sum + scope[group].length, 0)
  if (locatorCount === 0) throw fail(HCE_TOOL_CODES.SCOPE_EMPTY, '至少需要一个显式 locator（book/chapter/card/concept/claim/schema/HCE 对象）')
  for (const group of Object.keys(REF_GROUPS)) {
    if (scope[group].length > TOOL_CAPS.max_sources && group !== 'books') throw fail(HCE_TOOL_CODES.SCOPE_TOO_LARGE, `${group} 数量超过工具上限`)
  }
  if (scope.books.length > 10) throw fail(HCE_TOOL_CODES.SCOPE_TOO_LARGE, 'books 超过工具上限 10')

  const limits = {}
  for (const [key, cap] of Object.entries(TOOL_CAPS)) {
    const requested = args.limits?.[key]
    const base = Math.min(DEFAULT_LIMITS[key] ?? cap, cap, HARD_LIMITS[key] ?? cap)
    if (requested === undefined) { limits[key] = base; continue }
    if (!Number.isSafeInteger(requested) || requested < 1) throw fail(HCE_TOOL_CODES.LIMIT_EXCEEDED, `limits.${key} 必须是正整数`)
    if (requested > cap) throw fail(HCE_TOOL_CODES.LIMIT_EXCEEDED, `limits.${key}=${requested} 超过工具上限 ${cap}；不静默截断`)
    limits[key] = Math.min(requested, HARD_LIMITS[key] ?? requested)
  }
  if (args.limits !== undefined) {
    const unknown = Object.keys(args.limits).filter(key => !(key in TOOL_CAPS))
    if (unknown.length > 0) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, `未知 limits 字段：${unknown.join(', ')}`)
  }
  return {
    request_id: args.request_id ?? null,
    mode: args.mode,
    research_question: researchQuestion,
    scope,
    focus_snapshot_ref: typeof args.focus_snapshot_ref === 'string' ? args.focus_snapshot_ref : null,
    limits,
    stages: MODE_STAGES[args.mode],
    dry_run: true,
    policy: {
      interpret_with_model: true,
      require_adversarial_review: true,
      auto_publish: false,
      allow_cross_book: scope.allow_cross_book === true,
    },
    locator_count: locatorCount,
  }
}

/** Construct the HCE chat adapter from the host LLM service; never pass `llm` as chat. */
export function createHceChat(context) {
  // A route resolved at the tool boundary wins: the panel's choice, not a hidden
  // deployment default, decides which model does the analysis.
  if (typeof context?.chat === 'function') {
    return { chat: context.chat, label: String(context.modelLabel ?? 'injected-chat') }
  }
  const llm = context?.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
    throw fail(HCE_TOOL_CODES.MODEL_UNAVAILABLE, '当前宿主没有可用 LLM 服务（ctx.llm），不能执行 HCE 模型分析')
  }
  const correction = context?.config?.correction ?? {}
  const provider = correction.provider ?? 'deepseek-account'
  const model = correction.model ?? 'deepseek-flash'
  let chat
  try {
    chat = buildChat({ provider: 'dsh', routeProvider: provider, model }, { llm })
  } catch (error) {
    throw fail(HCE_TOOL_CODES.MODEL_UNAVAILABLE, String(error?.message ?? error))
  }
  return { chat, label: `${provider}:${model}` }
}

function errorSummary(errors) {
  return (errors ?? []).slice(0, 20).map(error => {
    if (typeof error === 'string') return { message: error }
    const raw = String(error.code ?? '')
    const code = /MODEL_TIMEOUT/.test(raw) ? HCE_TOOL_CODES.MODEL_TIMEOUT
      : /MODEL_(FAILED|UNAVAILABLE|INVALID_JSON)/.test(raw) ? HCE_TOOL_CODES.MODEL_FAILED
        : raw || null
    return { code, message: String(error.message ?? '').slice(0, 400) }
  })
}

function candidateSummary(candidates) {
  const out = []
  for (const kind of ['theories', 'lenses', 'frameworks']) {
    for (const entry of candidates?.[kind] ?? []) {
      const validation = entry.validation ?? {}
      const object = entry.object ?? {}
      out.push({
        candidate_id: entry.candidate_key ?? object.object_id ?? null,
        object_id: object.object_id ?? null,
        object_type: object.object_type ?? null,
        title: object.title ?? null,
        candidate_status: validation.candidate_status ?? null,
        suggested_lifecycle_status: validation.suggested_lifecycle_status ?? null,
        publish_eligible: validation.publish_eligible === true,
        errors: (validation.errors ?? []).length,
        warnings: (validation.warnings ?? []).length,
        error_summary: errorSummary(validation.errors).slice(0, 3),
        source_refs: (object.source_refs ?? []).length,
        claim_refs: (object.claim_refs ?? []).length,
        evidence_refs: (object.evidence_refs ?? []).length,
      })
    }
  }
  return out
}

function scopeSummary(scope) {
  return Object.fromEntries(Object.keys(REF_GROUPS).map(group => [group, scope[group]?.length ?? 0]))
}

function mapHceError(error) {
  if (error === null || typeof error !== 'object') return error
  const code = String(error.code ?? '')
  const mapped = code === 'P4_SCOPE_EMPTY' || code === 'RCA_SCOPE_EMPTY' ? HCE_TOOL_CODES.SCOPE_EMPTY
    : code === 'P4_SCOPE_TOO_LARGE' || code === 'RCA_SCOPE_TOO_LARGE' ? HCE_TOOL_CODES.SCOPE_TOO_LARGE
      : code === 'P4_REFERENCE_UNRESOLVED' || code === 'RCA_REFERENCE_UNRESOLVED' ? HCE_TOOL_CODES.REFERENCE_UNRESOLVED
        : code === 'P4_LIMIT_EXCEEDED' ? HCE_TOOL_CODES.LIMIT_EXCEEDED
          : /MODEL_TIMEOUT/.test(code) ? HCE_TOOL_CODES.MODEL_TIMEOUT
            : /MODEL_(FAILED|UNAVAILABLE|INVALID_JSON)/.test(code) ? HCE_TOOL_CODES.MODEL_FAILED
              : /CANCELLED/.test(code) ? HCE_TOOL_CODES.CANCELLED
                : code
  if (mapped === code) return error
  return fail(mapped, String(error.message ?? error), error.details ?? {})
}

/**
 * Execute hce_think against an already-open base context.
 * @param {object} context `{ root, index, config, llm, signal? }`.
 * @param {object} args tool arguments.
 */
export async function runHceThink(context, args) {
  const request = normalizeToolRequest(args)
  const model = createHceChat(context)
  const hceContext = {
    ...context,
    chat: model.chat,
    rcaChat: model.chat,
    modelLabel: model.label,
    signal: context.signal,
  }
  let result
  try {
    result = await runPhase4(hceContext, {
      request_id: request.request_id,
      scope: request.scope,
      research_question: request.research_question,
      focus_snapshot_ref: request.focus_snapshot_ref,
      limits: request.limits,
      policy: request.policy,
      stages: request.stages,
      dry_run: true,
    })
  } catch (error) {
    throw mapHceError(error)
  }
  const candidates = candidateSummary(result.candidates)
  const comparison = result.candidates?.comparison ?? null
  return {
    ok: result.ok !== false && result.status !== 'failed',
    run_id: result.run_id ?? null,
    status: result.status ?? 'failed',
    mode: request.mode,
    research_question: request.research_question,
    stages: request.stages,
    scope_summary: scopeSummary(request.scope),
    scope_resolved: request.scope,
    model: { label: model.label },
    limits: request.limits,
    policy: request.policy,
    counts: result.counts ?? {},
    candidate_summary: candidates,
    comparison_summary: comparison === null ? null : {
      ok: comparison.ok,
      method: comparison.method,
      shared_observations: comparison.shared_observations?.length ?? 0,
      conclusion_differences: comparison.conclusion_differences?.length ?? 0,
      premise_differences: comparison.premise_differences?.length ?? 0,
      incompatible: comparison.incompatible?.length ?? 0,
      not_comparable: comparison.not_comparable?.length ?? 0,
    },
    warnings: errorSummary(result.warnings),
    errors: errorSummary(result.errors),
    dry_run: true,
    formal_objects_committed: false,
    academic_benchmark_status: 'not_completed',
    framework_caveat: request.mode === 'framework_exploration'
      ? 'Framework 只是探索性候选；真实文本双审阅者人工学术基准尚未完成，不得作为正式整体认识论结论。'
      : null,
    report_ref: result.report_ref ?? (result.run_id === undefined ? null : `reports/hce/phase4-runs/${result.run_id}/summary.md`),
  }
}

function summarizeRun(run) {
  return {
    run_id: run.run_id,
    status: run.status,
    created_at: run.created_at,
    updated_at: run.updated_at,
    finished_at: run.finished_at ?? null,
    request_id: run.request_id ?? null,
    research_question: run.request?.research_question ?? null,
    stages: run.stages ?? run.request?.stages ?? null,
    counts: run.counts ?? {},
    model_calls: run.model_calls ?? 0,
    report_ref: `reports/hce/phase4-runs/${run.run_id}/summary.md`,
  }
}

/** hce_think_status: list is read-only; get/cancel trace by run id. */
export async function runHceThinkStatus(context, args = {}) {
  const action = args.action ?? 'list'
  if (!['list', 'get', 'cancel'].includes(action)) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, 'action 必须是 list/get/cancel')
  if (action === 'list') {
    const limit = Math.max(1, Math.min(50, Number.isSafeInteger(args.limit) ? args.limit : 10))
    const runs = await listPhase4Runs(context.root)
    return { ok: true, action, total: runs.length, runs: runs.slice(0, limit).map(summarizeRun) }
  }
  if (typeof args.run_id !== 'string' || args.run_id.trim() === '') throw fail(HCE_TOOL_CODES.RUN_NOT_FOUND, 'get/cancel 需要 run_id')
  if (action === 'get') {
    const report = await getPhase4RunReport(context, args.run_id)
    if (report.ok !== true) throw fail(HCE_TOOL_CODES.RUN_NOT_FOUND, report.errors?.[0]?.message ?? 'Run 不存在')
    return { ok: true, action, run: summarizeRun(report.run), report_ref: report.report_ref }
  }
  const cancelled = await cancelPhase4Run(context, args.run_id)
  if (cancelled.ok !== true) throw fail(HCE_TOOL_CODES.RUN_NOT_FOUND, cancelled.errors?.[0]?.message ?? 'Run 不存在')
  return { ok: true, action, run_id: args.run_id, status: cancelled.status }
}

/** hce_think_candidates: read-only candidate summaries. */
export async function runHceThinkCandidates(context, args = {}) {
  if (typeof args.run_id !== 'string' || args.run_id.trim() === '') throw fail(HCE_TOOL_CODES.RUN_NOT_FOUND, 'run_id 必填')
  if (args.kind !== undefined && !['theory', 'lens', 'framework'].includes(args.kind)) throw fail(HCE_TOOL_CODES.INVALID_ARGUMENT, 'kind 必须是 theory/lens/framework')
  const limit = Math.max(1, Math.min(50, Number.isSafeInteger(args.limit) ? args.limit : 20))
  const result = await listPhase4Candidates(context, args.run_id, args.kind === undefined ? {} : { kind: args.kind })
  if (result.ok !== true) throw fail(HCE_TOOL_CODES.RUN_NOT_FOUND, 'Run 不存在或候选不可读')
  const candidates = result.candidates.slice(0, limit).map(entry => {
    const object = entry.object ?? {}
    const validation = entry.validation ?? {}
    return {
      candidate_id: entry.candidate_key ?? null,
      object_id: object.object_id ?? null,
      object_type: object.object_type ?? null,
      title: object.title ?? null,
      lifecycle_status: object.lifecycle_status ?? null,
      candidate_status: validation.candidate_status ?? null,
      suggested_lifecycle_status: validation.suggested_lifecycle_status ?? null,
      publish_eligible: validation.publish_eligible === true,
      errors: errorSummary(validation.errors),
      warnings: errorSummary(validation.warnings).slice(0, 10),
      source_refs: object.source_refs ?? [],
      claim_refs: object.claim_refs ?? [],
      evidence_refs: object.evidence_refs ?? [],
    }
  })
  return { ok: true, run_id: args.run_id, kind: args.kind ?? null, count: candidates.length, candidates }
}

const THINK_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    mode: { type: 'string', enum: [...HCE_MODES], description: '分析模式；comparative_study 至少需要两个完整 Lens，framework_exploration 只是探索性候选。' },
    research_question: { type: 'string', minLength: 4, maxLength: 2000, description: '本次研究的问题焦点；不是证据，不能扩大 scope。' },
    scope: {
      type: 'object',
      properties: {
        books: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        chapters: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        cards: { type: 'array', items: { type: 'string' }, maxItems: 100 },
        concepts: { type: 'array', items: { type: 'string' }, maxItems: 100 },
        claims: { type: 'array', items: { type: 'string' }, maxItems: 100 },
        schemas: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        theories: { type: 'array', items: { type: 'string' }, maxItems: 30 },
        lenses: { type: 'array', items: { type: 'string' }, maxItems: 30 },
        mechanisms: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        structures: { type: 'array', items: { type: 'string' }, maxItems: 50 },
        frameworks: { type: 'array', items: { type: 'string' }, maxItems: 30 },
        allow_cross_book: { type: 'boolean', default: false, description: '只有用户明确要求跨书分析时才设为 true。' },
        discipline_filter: { type: 'array', items: { type: 'string' }, maxItems: 20 },
        exclusions: { type: 'array', items: { type: 'string' }, maxItems: 50 },
      },
      additionalProperties: false,
    },
    focus_snapshot_ref: { type: 'string' },
    limits: {
      type: 'object',
      properties: {
        max_sources: { type: 'integer', minimum: 1, maximum: 10 },
        max_theories: { type: 'integer', minimum: 1, maximum: 3 },
        max_lenses: { type: 'integer', minimum: 1, maximum: 3 },
        max_applications: { type: 'integer', minimum: 1, maximum: 3 },
        max_bridges: { type: 'integer', minimum: 1, maximum: 3 },
        max_framework_candidates: { type: 'integer', minimum: 1, maximum: 1 },
        max_model_calls: { type: 'integer', minimum: 1, maximum: 12 },
        max_context_chars: { type: 'integer', minimum: 1000, maximum: 30000 },
        model_timeout_ms: { type: 'integer', minimum: 5000, maximum: 60000 },
      },
      additionalProperties: false,
    },
  },
  required: ['mode', 'research_question', 'scope'],
  additionalProperties: false,
})

/**
 * Build the three HCE tools bound to an open-base `run()` wrapper.
 * @param {object} plugin plugin instance.
 * @param {object} helpers `{ run, requireBase, jsonOutput }` from lib/tools/index.js.
 */
export function buildHceTools(plugin, helpers) {
  const { run, requireBase, jsonOutput } = helpers
  const wrapped = handler => run(plugin, async context => {
    await requireBase(context.root)
    const signal = context.exec?.signal ?? context.exec?.abortSignal
    return handler({ ...context, signal })
  })
  // Resolve the model route once, at the tool boundary: panel choice first, then the
  // deployment route. A route that cannot be built is an error, not a silent swap.
  const withRoute = async context => {
    const { resolveLearningRoute } = await import('../learn/model-route.js')
    const route = await resolveLearningRoute({ root: context.root, config: context.config, llm: context.llm })
    if (route.ok !== true) throw fail(HCE_TOOL_CODES.MODEL_UNAVAILABLE, route.message)
    return { ...context, chat: route.chat, modelLabel: route.label, modelRoute: route.route }
  }
  return [
    {
      name: 'hce_think',
      description: '调用 HCE Phase 4 对指定材料做理论画像、认知透镜、独立透镜比较或跨学科框架探索。必须给出 book/chapter/card/concept/claim/schema 或既有 HCE 对象作为范围；不用于普通事实检索（用 hkb_ask）。默认 dry-run，只生成候选与报告，不提交正式 Theory/Lens/Framework；会调用真实模型并写入 Run/Candidate/Report 运行文件。',
      parameters: THINK_PARAMETERS,
      output: jsonOutput('HCE 运行摘要、候选摘要、证据/验证状态与 Run ID'),
      execute: wrapped(async context => runHceThink(await withRoute(context), context.args)),
    },
    {
      name: 'hce_think_status',
      description: '查询 HCE Phase 4 运行：list 列出最近运行，get 按 Run ID 查看状态，cancel 请求取消。cancel 会修改 Run 状态，因此本工具整体按非只读处理。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'cancel'], default: 'list' },
          run_id: { type: 'string', description: 'get/cancel 必填。' },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: jsonOutput('运行列表或单次运行状态'),
      execute: wrapped(async context => runHceThinkStatus(context, context.args)),
    },
    {
      name: 'hce_think_candidates',
      description: '只读查看某次 HCE Phase 4 运行的 Theory/Lens/Framework 候选与验证摘要。候选只是待审阅结果，不是用户批准或正式发布。',
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string' },
          kind: { type: 'string', enum: ['theory', 'lens', 'framework'] },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        },
        required: ['run_id'],
        additionalProperties: false,
      },
      output: jsonOutput('候选摘要、验证错误/警告、ref 与 evidence 计数'),
      execute: wrapped(async context => runHceThinkCandidates(context, context.args)),
    },
  ]
}
