/**
 * HCE Auto-Conception Engine (ACE) Harness tools.
 *
 * Five tools, one capability each:
 *   - hce_synthesize_all      start a full/incremental whole-library synthesis (returns a job id)
 *   - hce_rebuild_book_dossier  repair one oversized book's dossier from a historical run
 *   - hce_synthesis_status    list / get / pause / resume / cancel
 *   - hce_synthesis_get       read the versioned overall-conception workspace
 *   - hce_synthesis_feedback  record or apply a member's natural-language correction
 *
 * `hce_think` keeps its old, deliberately bounded role. These tools are the
 * whole-library entry point, so they never take a book/card locator.
 *
 * @module humanities-kb/lib/tools/corpus-synthesis
 */

import { CODES, HkbError } from '../core/errors.js'
import {
  submitSynthesisJob,
  submitBookRepairJob,
  resumeSynthesisJob,
  pauseSynthesisJob,
  cancelSynthesisJob,
  synthesisStatus,
  listSynthesisJobs,
} from '../hce/corpus-synthesis/runner.js'
import { readWorkspaceSafe, listWorkspaceVersions, readWorkspaceVersion } from '../hce/corpus-synthesis/workspace-store.js'
import { retrieveConceptions } from '../hce/corpus-synthesis/retrieval.js'
import { applySynthesisFeedback } from '../hce/corpus-synthesis/feedback.js'
import { ACE_FEEDBACK_OPERATIONS, ACE_STAGE_LABELS } from '../hce/corpus-synthesis/constants.js'

/** Throw a structured failure from a builder result. */
function fail(code, message, details = {}) {
  return new HkbError(code, message, details)
}

/** Truncate a long text but say so, so the agent knows how to fetch the rest. */
function clip(value, max = 1200) {
  const text = String(value ?? '')
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true }
}

function conceptionView(conception, options = {}) {
  const statement = clip(conception.statement, options.statementChars ?? 1200)
  return {
    conception_id: conception.conception_id,
    title: conception.title,
    statement: statement.text,
    statement_truncated: statement.truncated,
    explanation: clip(conception.explanation, 800).text,
    category: conception.category ?? null,
    keywords: conception.keywords ?? [],
    discipline_refs: conception.discipline_refs ?? [],
    book_refs: conception.book_refs ?? [],
    source_card_refs: conception.source_card_refs ?? [],
    status: conception.status ?? 'working',
    version: conception.version ?? 1,
    created_at: conception.created_at ?? null,
    updated_at: conception.updated_at ?? null,
    merged_from: conception.merged_from ?? null,
  }
}

/**
 * Execute hce_synthesize_all against an open base context.
 * @param {object} context `{ root, config, llm, chat?, args }`.
 */
export async function runSynthesizeAll(context, args = {}) {
  const result = await submitSynthesisJob(
    { root: context.root, config: context.config, llm: context.llm, chat: context.chat, modelLabel: context.modelLabel },
    {
      mode: args.mode ?? 'auto',
      max_workers: args.max_workers,
      max_retries: args.max_retries,
      max_model_calls: args.max_model_calls,
    },
  )
  if (result.ok === false) throw fail(result.code ?? 'SYNTHESIS_FAILED', result.message ?? '综合任务启动失败', result.details ?? {})
  if (result.accepted === false) return result
  return {
    ...result,
    notes: [
      '任务在后台运行，不会占用本次工具调用。',
      '用 hce_synthesis_status action=get 查询进度；pause/resume/cancel 可控制任务。',
      '完成后用 hce_synthesis_get view=overview 查看整体观念。',
    ],
  }
}

/** Execute hce_rebuild_book_dossier. */
export async function runRebuildBookDossier(context, args = {}) {
  const result = await submitBookRepairJob(
    { root: context.root, config: context.config, llm: context.llm, chat: context.chat, modelLabel: context.modelLabel },
    {
      book_title: args.book_title,
      book_id: args.book_id,
      source_run_id: args.source_run_id,
      max_workers: args.max_workers,
      max_retries: args.max_retries,
      max_model_calls: args.max_model_calls,
      dossier_max_input_chars: args.dossier_max_input_chars,
      dossier_merge_max_input_chars: args.dossier_merge_max_input_chars,
    },
  )
  if (result.ok === false) {
    throw fail(result.code ?? 'REPAIR_FAILED', result.message ?? '书级档案修复启动失败', {
      preflight: result.preflight ?? null,
      candidates: result.preflight?.candidates ?? null,
    })
  }
  if (result.accepted === false) return result
  return {
    ...result,
    notes: [
      '预检已通过：历史批次被复用，本任务不会重新执行该书的卡片学习。',
      '任务在后台运行；用 hce_synthesis_status action=get 查询进度，可 pause/resume/cancel。',
      '中间节点写入新 run 的 book-dossier-parts.jsonl，最终档案写入 book-dossiers.jsonl 与新的工作区版本。',
    ],
  }
}

/** Execute hce_synthesis_status. */
export async function runSynthesisStatus(context, args = {}) {
  const action = String(args.action ?? 'list')
  if (!['list', 'get', 'pause', 'resume', 'cancel'].includes(action)) throw fail(CODES.BAD_ARGUMENT, 'action 必须是 list/get/pause/resume/cancel')
  if (action === 'list') {
    return listSynthesisJobs(context.root, args.limit)
  }
  if (typeof args.job_id !== 'string' || args.job_id.trim() === '') {
    if (action === 'get') return synthesisStatus(context.root, undefined)
    throw fail(CODES.BAD_ARGUMENT, `${action} 需要 job_id`)
  }
  const jobId = args.job_id.trim()
  if (action === 'get') return synthesisStatus(context.root, jobId)
  if (action === 'pause') {
    const result = await pauseSynthesisJob(context.root, jobId)
    if (result.ok !== true) throw fail(CODES.BAD_ARGUMENT, result.message ?? '暂停失败', { job_id: jobId })
    return { ok: true, action, job_id: jobId, message: '已在安全检查点请求暂停：当前批次完成后停止，已完成批次保留', job: (await synthesisStatus(context.root, jobId)).job }
  }
  if (action === 'resume') {
    const result = await resumeSynthesisJob({ root: context.root, config: context.config, llm: context.llm, chat: context.chat, modelLabel: context.modelLabel }, jobId)
    if (result.ok !== true) throw fail(result.code ?? 'RESUME_FAILED', result.message ?? '恢复失败', result.existing ? { existing: result.existing } : {})
    return { ...result, action }
  }
  const result = await cancelSynthesisJob(context.root, jobId)
  if (result.ok !== true) throw fail(CODES.BAD_ARGUMENT, result.message ?? '取消失败', { job_id: jobId })
  return { ok: true, action, job_id: jobId, message: '已请求取消：当前批次完成后停止，已完成结果保留并可 resume', status: result.job?.status ?? null }
}

/** Execute hce_synthesis_get. */
export async function runSynthesisGet(context, args = {}) {
  const root = context.root
  const view = String(args.view ?? 'overview')
  if (!['overview', 'concept', 'discipline', 'book', 'search'].includes(view)) throw fail(CODES.BAD_ARGUMENT, 'view 必须是 overview/concept/discipline/book/search')
  const safe = await readWorkspaceSafe(root)
  if (safe.available !== true) {
    throw fail('WORKSPACE_MISSING', `还没有整体观念工作区（${safe.reason}）。请先调用 hce_synthesize_all 启动全库综合。`)
  }
  const current = safe.current
  const limit = Math.max(1, Math.min(50, Number.isSafeInteger(args.limit) ? args.limit : 10))

  if (view === 'overview') {
    const versions = await listWorkspaceVersions(root).catch(() => [])
    const framework = current.overall_framework ?? {}
    return {
      ok: true,
      available: true,
      view,
      workspace: {
        workspace_id: current.workspace_id ?? null,
        workspace_version: current.workspace_version ?? null,
        generation_status: current.generation_status ?? null,
        updated_at: current.updated_at ?? null,
        run_id: current.run_id ?? null,
        mode: current.mode ?? null,
        kb_id: current.kb_id ?? null,
        versions_available: versions.length,
        latest_versions: versions.slice(0, 5),
      },
      coverage: current.coverage ?? {},
      counts: {
        book_dossiers: (current.book_dossiers ?? []).length,
        discipline_maps: (current.discipline_maps ?? []).length,
        conceptions: (current.conceptions ?? []).length,
        conception_relations: (current.conception_relations ?? []).length,
        open_questions: (current.open_questions ?? []).length,
      },
      overall_framework: {
        title: framework.title ?? null,
        overview: clip(framework.overview, 1500).text,
        narrative: clip(framework.narrative, 1500).text,
        tree: framework.tree ?? [],
        needs_refresh: framework.needs_refresh === true,
        stale: framework.stale === true,
      },
      disciplines: (current.discipline_maps ?? []).map(map => ({ discipline_id: map.discipline_id, discipline_label: map.discipline_label, books: (map.book_refs ?? []).length, needs_refresh: map.needs_refresh === true })),
      top_conceptions: (current.conceptions ?? []).filter(conception => conception.status !== 'archived').slice(0, limit).map(conception => conceptionView(conception, { statementChars: 300 })),
      open_questions: (current.open_questions ?? []).slice(0, 20),
      warnings: (current.warnings ?? []).slice(-20),
      stale_source_refs: (current.stale_source_refs ?? []).slice(0, 20),
    }
  }

  if (view === 'search') {
    const query = String(args.query ?? '').trim()
    if (query === '') throw fail(CODES.BAD_ARGUMENT, 'view=search 需要 query')
    const found = await retrieveConceptions(root, query, { limit })
    return { ok: true, available: true, view, query, workspace_version: found.version, count: found.items.length, conceptions: found.items }
  }

  const id = String(args.id ?? '').trim()
  if (id === '') throw fail(CODES.BAD_ARGUMENT, `view=${view} 需要 id`)

  if (view === 'concept') {
    const conception = (current.conceptions ?? []).find(entry => entry.conception_id === id)
    if (conception === undefined) throw fail(CODES.ITEM_NOT_FOUND, `找不到观念 ${id}`, { workspace_version: current.workspace_version })
    const relations = (current.conception_relations ?? []).filter(relation => relation.from === id || relation.to === id)
    return {
      ok: true,
      available: true,
      view,
      workspace_version: current.workspace_version,
      conception: conceptionView(conception, { statementChars: 6000 }),
      relations: relations.map(relation => ({ relation_id: relation.relation_id, from: relation.from, to: relation.to, type: relation.type, note: relation.note ?? null })),
    }
  }

  if (view === 'discipline') {
    const map = (current.discipline_maps ?? []).find(entry => entry.discipline_id === id)
    if (map === undefined) throw fail(CODES.ITEM_NOT_FOUND, `找不到学科地图 ${id}`, { known: (current.discipline_maps ?? []).map(entry => entry.discipline_id) })
    return { ok: true, available: true, view, workspace_version: current.workspace_version, discipline: map }
  }

  const dossier = (current.book_dossiers ?? []).find(entry => entry.book_id === id)
  if (dossier === undefined) throw fail(CODES.ITEM_NOT_FOUND, `找不到书籍档案 ${id}`, { known: (current.book_dossiers ?? []).map(entry => entry.book_id).slice(0, 50) })
  return { ok: true, available: true, view, workspace_version: current.workspace_version, book: dossier }
}

/** Execute hce_synthesis_feedback. */
export async function runSynthesisFeedback(context, args = {}) {
  const operation = String(args.operation ?? '')
  if (!ACE_FEEDBACK_OPERATIONS.includes(operation)) throw fail(CODES.BAD_ARGUMENT, `operation 必须是 ${ACE_FEEDBACK_OPERATIONS.join(' / ')}`)
  const result = await applySynthesisFeedback(
    { root: context.root, config: context.config, llm: context.llm, chat: context.chat, modelLabel: context.modelLabel },
    {
      operation,
      feedback: args.feedback,
      target_id: args.target_id,
      target_ids: args.target_ids,
      version: args.version,
    },
  )
  if (result.ok !== true) {
    throw fail(result.code ?? 'FEEDBACK_FAILED', result.message ?? '反馈修正失败', result.candidates ? { candidates: result.candidates } : (result.details ?? {}))
  }
  return {
    ...result,
    next: operation === 'suggest' ? '建议已记录。' : '用 hce_synthesis_get 检查新版本；旧版本仍在 manifest 中可 restore。',
  }
}

const SYNTHESIZE_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['auto', 'full', 'incremental'], default: 'auto', description: 'auto：无工作区时全量、有工作区时增量；full：全部重建但保留旧版本；incremental：只处理新增/变化的卡片及其下游。' },
    max_workers: { type: 'integer', minimum: 1, maximum: 4, description: '并发模型批次数，默认 2。' },
    max_retries: { type: 'integer', minimum: 0, maximum: 5, description: '单个批次 JSON 失败后的重试次数，默认 2。' },
    max_model_calls: { type: 'integer', minimum: 1, maximum: 2000, description: '本次任务的模型调用总预算，默认 400；耗尽后停止并保留已完成结果。' },
    root: { type: 'string', description: '知识库根目录（省略用当前绑定）。' },
  },
  additionalProperties: false,
})

const REBUILD_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    book_title: { type: 'string', description: '目标书名，按历史与当前 inventory 做规范化精确匹配（忽略尾部括号中的编者/来源注记）；匹配到多本时必须改用 book_id。' },
    source_run_id: { type: 'string', description: '历史运行 ID（ace_run_<时间戳>_<6位>），只读复用该运行的批次结果；不接受文件路径。' },
    book_id: { type: 'string', description: '书名的匹配不唯一或需要显式指定时使用。' },
    max_workers: { type: 'integer', minimum: 1, maximum: 3, description: '并发模型节点数，默认 2。' },
    max_retries: { type: 'integer', minimum: 0, maximum: 5, description: '单个节点失败后的重试次数，默认 2。' },
    max_model_calls: { type: 'integer', minimum: 1, maximum: 2000, default: 240, description: '本次修复的模型调用预算，默认 240；只用于分段档案、层级合并和必要下游综合，不用于重新学习卡片。' },
    dossier_max_input_chars: { type: 'integer', minimum: 4000, maximum: 60000, description: '叶节点档案 prompt 的字符上限，默认 20000；超限自动继续分段。' },
    dossier_merge_max_input_chars: { type: 'integer', minimum: 4000, maximum: 60000, description: '合并 prompt 的字符上限；默认等于 dossier_max_input_chars。子摘要较长时单独调高可避免扇入塌缩。' },
    root: { type: 'string', description: '知识库根目录（省略用当前绑定）。' },
  },
  required: ['book_title', 'source_run_id'],
  additionalProperties: false,
})

const STATUS_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'get', 'pause', 'resume', 'cancel'], default: 'list', description: 'list 列出最近任务；get 查看进度；pause 在安全检查点暂停；resume 续跑；cancel 取消并保留已完成结果。' },
    job_id: { type: 'string', description: 'get/pause/resume/cancel 需要；get 省略时返回最近任务。' },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'list 返回条数。' },
    root: { type: 'string' },
  },
  required: ['action'],
  additionalProperties: false,
})

const GET_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    view: { type: 'string', enum: ['overview', 'concept', 'discipline', 'book', 'search'], default: 'overview', description: 'overview 总览；concept 单条观念；discipline 学科地图；book 单书档案；search 按问题检索观念。' },
    query: { type: 'string', description: 'view=search 时的自然语言查询。' },
    id: { type: 'string', description: 'view=concept/discipline/book 时的目标 ID。' },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
    root: { type: 'string' },
  },
  additionalProperties: false,
})

const FEEDBACK_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    operation: { type: 'string', enum: [...ACE_FEEDBACK_OPERATIONS], description: 'suggest 只记录建议；apply 按明确要求修改并生成新版本；merge 合并多个观念；archive 软归档；restore 恢复历史版本。' },
    feedback: { type: 'string', description: '成员的自然语言意见或修改说明（suggest/apply/merge 必填）。' },
    target_id: { type: 'string', description: '目标观念 ID；有多个同样匹配时用它确认。' },
    target_ids: { type: 'array', items: { type: 'string' }, description: 'merge 时的多个观念 ID（至少两个）。' },
    version: { type: 'integer', minimum: 1, description: 'restore 时的历史版本号。' },
    root: { type: 'string' },
  },
  required: ['operation'],
  additionalProperties: false,
})

/**
 * Build the four ACE tools bound to an open-base `run()` wrapper.
 * @param {object} plugin plugin instance.
 * @param {object} helpers `{ run, requireBase, jsonOutput }`.
 */
export function buildCorpusSynthesisTools(plugin, helpers) {
  const { run, requireBase, jsonOutput } = helpers
  const wrapped = handler => run(plugin, async context => {
    await requireBase(context.root)
    const signal = context.exec?.signal ?? context.exec?.abortSignal
    return handler({ ...context, signal })
  })
  // Only the handlers that actually call a model resolve a route — status/read calls
  // stay cheap and must not touch the credential store. The panel choice wins over the
  // deployment default, and an unusable choice fails with the same MODEL_UNAVAILABLE
  // code the runners already use, instead of being swapped out silently.
  const withRoute = async context => {
    const { resolveLearningRoute } = await import('../learn/model-route.js')
    const route = await resolveLearningRoute({ root: context.root, config: context.config, llm: context.llm })
    if (route.ok !== true) throw fail('MODEL_UNAVAILABLE', `当前宿主没有可用模型路由：${route.message}`, { model_route: { source: route.source, error: route.code } })
    return { ...context, chat: route.chat, modelLabel: route.label }
  }
  return [
    {
      name: 'hce_synthesize_all',
      description:
        '启动当前知识库的「全库自动整体观念生成」。不需要也不接受书籍/卡片 locator：自动清点当前库全部书籍与知识卡片，后台分批分析并逐层汇总为单书档案、学科地图、跨学科结果和整体观念工作区。立即返回 job_id，不等待模型跑完。成员说“自动生成整体观念体系 / 更新整体观念 / 全库综合”时直接调用。任务写入带版本的工作区（hce/corpus-synthesis/workspace），不修改原始知识卡，也不发布正式 HCE Theory/Lens/Framework。',
      parameters: SYNTHESIZE_PARAMETERS,
      output: jsonOutput('任务受理结果：job_id、模式、预算与查询方式'),
      execute: wrapped(async context => runSynthesizeAll(await withRoute(context), context.args)),
    },
    {
      name: 'hce_rebuild_book_dossier',
      description:
        '按历史运行重建一本超大型著作的书级认知档案：先只读预检（run_id、书名、当前卡片指纹、批次归属与覆盖率），通过后新建 repair 任务，复用该历史运行的批次结果，用分段 + 递归合并生成书级档案，并重算受影响的学科地图、跨学科综合与整体观念。不会重新执行该书的卡片学习；任何历史与当前数据不一致都会拒绝并报告差异。成员说“这本书的书级档案坏了/只差书级档案没生成/用上次的分批结果重新汇总”时使用。',
      parameters: REBUILD_PARAMETERS,
      output: jsonOutput('预检结果（卡片/批次/覆盖率/分段计划）与任务受理信息'),
      execute: wrapped(async context => runRebuildBookDossier(await withRoute(context), context.args)),
    },
    {
      name: 'hce_synthesis_status',
      description:
        '查询和管理全库整体观念任务：action=list 列出最近任务，get 查看真实阶段与处理计数，pause 在安全检查点暂停，resume 从最后检查点续跑（已完成批次不重复调用模型），cancel 取消并保留已完成结果。该工具能修改任务状态，因此整体按非只读处理。',
      parameters: STATUS_PARAMETERS,
      output: jsonOutput('任务列表、进度、覆盖计数与可续跑状态'),
      execute: wrapped(async context => runSynthesisStatus(context, context.args)),
    },
    {
      name: 'hce_synthesis_get',
      description:
        '读取已生成的整体观念工作区（只读）：view=overview 返回总览/覆盖/框架/主要观念；concept 按 ID 读单条观念与关系；discipline 读学科地图；book 读单书档案；search 按自然语言问题检索最相关观念。工作区不存在时明确提示先运行 hce_synthesize_all。长内容会截断并标注，可用更具体 view 继续读取。',
      parameters: GET_PARAMETERS,
      output: jsonOutput('工作区总览、观念、学科地图、书籍档案或检索结果'),
      execute: wrapped(async context => runSynthesisGet(context, context.args)),
    },
    {
      name: 'hce_synthesis_feedback',
      description:
        '把成员对整体观念的自然语言反馈写入工作区：suggest 只记录建议不改 current；apply 在成员明确要求修改时生成修订版本（保留旧版本）；merge 合并多个观念并软归档原对象；archive 软归档；restore 把历史版本恢复为新的当前版本。目标不唯一时返回候选而不擅自修改。模型只生成补丁，写入、引用校验、版本化与原子保存全部由本地代码完成。',
      parameters: FEEDBACK_PARAMETERS,
      output: jsonOutput('操作结果、新版本号、修改差异、警告与后续读取方式'),
      execute: wrapped(async context => runSynthesisFeedback(await withRoute(context), context.args)),
    },
  ]
}

/** Stage labels re-exported for callers that want a human-readable stage name. */
export { ACE_STAGE_LABELS }
