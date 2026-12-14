/**
 * `hkb_mlf` and `hkb_observatory`: the model-facing entry points of the v2.0 cognitive
 * layer.
 *
 * Deliberate omission: **there is no approve / release / rollback action here.** Those
 * are human actions in the panel, bound to a proposal id, version and content hash
 * (§19.3). A tool action that could approve would let a background model mint its own
 * permission, which is exactly what the governance model forbids.
 *
 * @module humanities-kb/lib/tools/mlf
 */

import { CODES, HkbError } from '../core/errors.js'

/**
 * Build the two v2.0 tools.
 * @param {object} plugin plugin instance.
 * @param {object} helpers `{ run, requireBase, jsonOutput }`.
 * @returns {Array<object>} tool definitions.
 */
export function buildMlfTools(plugin, { run, requireBase, jsonOutput }) {
  return [
    {
      name: 'hkb_mlf',
      description:
        'MLF 元学习基础认知操作系统：查看 Active 能力/方法版本、提交候选方法或能力提案、推进候选状态、开设/取消限定范围实验、能力自评、运行 Comprehensive 全量综合、查看审批记录与协议迁移差异。**审批（approve/reject/rollback）只能由用户在面板中完成**，本工具没有也不接受审批动作。未经人类批准的内容不会进入正式方法库。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'status',
              'propose_method',
              'propose_capability',
              'advance',
              'experiment_start',
              'experiment_complete',
              'experiment_cancel',
              'experiment_usage',
              'experiments',
              'self_evaluate',
              'comprehensive_start',
              'comprehensive_incremental',
              'comprehensive_status',
              'semantic_status',
              'proposals',
              'proposal',
              'approvals',
              'activations',
              'audit',
              'protocols',
              'protocols_migrate',
            ],
            description: '默认 status。没有任何审批动作：approve/release/rollback 只在面板中由人类执行。',
          },
          kind: { type: 'string', enum: ['method', 'capability'], description: 'propose_* / advance：对象类型。' },
          content: { type: 'object', description: 'propose_method / propose_capability：候选对象（含 name/steps/theory_sources/limitations 等）。' },
          test_report: { type: 'object', description: 'propose：测试报告摘要（passed/failed/uncertain 与样本说明）。' },
          risk: { type: 'string', description: 'propose：风险与回滚目标说明。' },
          diff_summary: { type: 'array', items: { type: 'string' }, description: 'propose：与当前 Active 的逐项差异。' },
          target_id: { type: 'string', description: 'advance：候选 id。' },
          to_state: { type: 'string', enum: ['experimental', 'tested', 'pending_approval', 'rejected'], description: 'advance：目标状态（不能是 active）。' },
          scope: { type: 'object', description: 'experiment_start：限定范围 {job_ids, book_ids, chapter_ids, disciplines, max_chapters}。max_chapters 必须是正整数；不同维度 AND，同维度多值 OR，空数组不等于任意匹配。' },
          method_id: { type: 'string', description: 'experiment_start：实验方法 id（methods/experimental 下的记录）。' },
          experiment_id: { type: 'string', description: 'experiment_cancel / experiment_usage：实验 id。' },
          capability_id: { type: 'string', description: 'self_evaluate：评价哪一项基础能力（默认 natural_language_comprehension）。' },
          propose: { type: 'boolean', description: 'self_evaluate：是否据自评生成候选提案（仍需人类审批）。' },
          resume: { type: 'boolean', description: 'comprehensive_start：是否从检查点续跑（默认 true）。' },
          use_model: { type: 'boolean', description: 'comprehensive_start：是否启用模型阶段（默认 false；启用后按真实材料分批做语义综合，来源必须可在库内定位）。' },
          max_batches: { type: 'integer', description: 'comprehensive_start：本次最多运行多少个语义综合批次（默认 40；续跑会继续剩余批次）。' },
          max_batch_chars: { type: 'integer', description: 'comprehensive_start：每个批次材料字符预算（默认 5200）。' },
          proposal_id: { type: 'string', description: 'proposal：提案 id。' },
          apply: { type: 'boolean', description: 'protocols_migrate：是否真正写入（默认 false，只给差异）。仅在用户明确要求升级协议时使用。' },
          confirmation: { type: 'string', description: 'protocols_migrate 且 apply=true 时必填，必须逐字为 "apply:2.0-protocols"。这是代理的自我保护，不是人类授权：用户改过的协议无论如何都不会被覆盖。' },
          limit: { type: 'integer', description: 'audit / activations 条数上限。' },
          root: { type: 'string' },
        },
        additionalProperties: false,
      },
      output: jsonOutput('MLF 状态、候选提案、实验、自评、综合结果或协议差异'),
      execute: run(plugin, async context => {
        await requireBase(context.root)
        const action = String(context.args.action ?? 'status')
        const args = context.args
        const governance = await import('../mlf/governance.js')
        const protocols = await import('../protocols/general.js')
        const store = await import('../mlf/store.js')
        try {
          if (action === 'status') return await governance.mlfStatus(context.root)
          if (action === 'proposals') {
            const listed = await governance.listProposals(context.root, { status: args.status ?? null })
            return { ok: true, proposals: listed.proposals.map(proposal => ({
              proposal_id: proposal.proposal_id,
              kind: proposal.kind,
              title: proposal.title,
              target_id: proposal.target_id,
              to_version: proposal.to_version,
              status: proposal.status,
              content_hash: proposal.content_hash,
              submitted_at: proposal.submitted_at,
              source_refs: (proposal.source_refs ?? []).length,
            })), problems: listed.problems }
          }
          if (action === 'proposal') {
            const proposal = await governance.readProposal(context.root, String(args.proposal_id ?? ''))
            if (proposal === undefined) throw new HkbError(CODES.ITEM_NOT_FOUND, `找不到提案 ${args.proposal_id}`)
            return { ok: true, proposal, approvals: (await governance.listApprovals(context.root)).filter(record => record.proposal_id === proposal.proposal_id) }
          }
          if (action === 'approvals') return { ok: true, approvals: await governance.listApprovals(context.root) }
          if (action === 'activations') return { ok: true, activations: (await store.readActivationHistory(context.root)).slice(-Math.max(1, Math.min(200, args.limit ?? 50))) }
          if (action === 'audit') return { ok: true, audit: await store.readAudit(context.root, args.limit ?? 100) }
          if (action === 'propose_method' || action === 'propose_capability') {
            const kind = action === 'propose_capability' ? 'capability' : 'method'
            const submitted = await governance.submitProposal(context.root, {
              kind,
              content: args.content ?? {},
              testReport: args.test_report ?? null,
              risk: args.risk ?? '',
              diffSummary: args.diff_summary ?? [],
              index: context.index,
            })
            if (submitted.ok !== true) return { ok: false, errors: submitted.errors, note: '候选未入库；修正后可重新提交' }
            return {
              ok: true,
              proposal: submitted.proposal,
              candidate_file: submitted.candidateFile,
              note: '候选已提交，状态 pending_approval。Worker 不会加载它；必须由用户在面板中批准后才会进入正式方法库。',
              approval_hint: { panel: '面板 → 元学习审批（Human Approval Panel）', proposal_id: submitted.proposal.proposal_id, content_hash: submitted.proposal.content_hash },
            }
          }
          if (action === 'advance') {
            return await governance.advanceCandidate(context.root, { kind: args.kind ?? 'method', targetId: String(args.target_id ?? ''), toState: String(args.to_state ?? ''), note: args.risk ?? '' })
          }
          if (action === 'experiment_start') {
            return await governance.recordExperiment(context.root, {
              method_id: String(args.method_id ?? ''),
              method_version: String(args.content?.version ?? ''),
              scope: args.scope ?? {},
              observations: [],
            })
          }
          if (action === 'experiment_cancel') {
            return await governance.cancelExperiment(context.root, String(args.experiment_id ?? ''), '工具调用取消')
          }
          if (action === 'experiment_complete') {
            const completed = await governance.completeExperiment(context.root, String(args.experiment_id ?? ''), {
              observations: Array.isArray(args.diff_summary) ? args.diff_summary : [],
              result: args.test_report ?? null,
              note: args.risk ?? '',
            })
            // Finishing an experiment may reveal new material worth synthesising; the
            // incremental synthesis only analyses changes and still publishes nothing.
            let incremental = null
            if (args.resume === true) {
              const comprehensive = await import('../mlf/comprehensive.js')
              incremental = await comprehensive.runIncrementalComprehensive(context, {}).catch(error => ({ ok: false, error: String(error?.message ?? error) }))
            }
            return { ...completed, incremental }
          }
          if (action === 'experiments') return { ok: true, experiments: await governance.listExperiments(context.root) }
          if (action === 'experiment_usage') {
            const ledger = await import('../mlf/experiment-ledger.js')
            return String(args.experiment_id ?? '') !== ''
              ? await ledger.experimentUsage(context.root, String(args.experiment_id))
              : { ok: true, experiments: await ledger.experimentUsageSummary(context.root) }
          }
          if (action === 'self_evaluate') {
            const selfEval = await import('../mlf/self-eval.js')
            return await selfEval.evaluateCapability(context, { capabilityId: args.capability_id, propose: args.propose === true })
          }
          if (action === 'comprehensive_start') {
            const comprehensive = await import('../mlf/comprehensive.js')
            return await comprehensive.runComprehensive(context, {
              resume: args.resume !== false,
              useModel: args.use_model === true,
              maxBatches: Number.isSafeInteger(args.max_batches) ? args.max_batches : undefined,
              maxBatchChars: Number.isSafeInteger(args.max_batch_chars) ? args.max_batch_chars : undefined,
            })
          }
          if (action === 'semantic_status') {
            const semantic = await import('../mlf/semantic-synthesis.js')
            return await semantic.semanticStatus(context.root)
          }
          if (action === 'comprehensive_status') {
            const comprehensive = await import('../mlf/comprehensive.js')
            return await comprehensive.comprehensiveStatus(context.root)
          }
          if (action === 'comprehensive_incremental') {
            const comprehensive = await import('../mlf/comprehensive.js')
            return await comprehensive.runIncrementalComprehensive(context, { since: typeof args.target_id === 'string' ? args.target_id : undefined })
          }
          if (action === 'protocols') {
            return { ok: true, general: await protocols.resolveGeneralProtocol(context.root), library: await protocols.listLibraryProtocols(context.root), migration: await protocols.migrateDisciplineProtocols(context.root, { apply: false }) }
          }
          if (action === 'protocols_migrate') {
            if (args.apply === true && args.confirmation !== 'apply:2.0-protocols') {
              throw new HkbError(CODES.GRANT_REQUIRED, '升级用户协议必须由用户明确确认：apply=true 时 confirmation 必须逐字为 "apply:2.0-protocols"；先用 apply=false 查看差异')
            }
            return await protocols.migrateDisciplineProtocols(context.root, { apply: args.apply === true })
          }
          throw new HkbError(CODES.BAD_ARGUMENT, `未知 action：${action}`)
        } catch (error) {
          if (error instanceof HkbError) throw error
          throw new HkbError(CODES.BAD_ARGUMENT, String(error?.message ?? error))
        }
      }),
    },
    {
      name: 'hkb_observatory',
      description:
        'TLCM 语言理解观察台（只读）：查看 NLCF/TLCM 版本、最近章节的三层执行状态、正常/部分/降级/不可用数量、引文核对与拒收、异常摘要，以及按需抽取的文本诊断样本。不额外调用模型、不保存逐句分析。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['summary', 'runs', 'sample'], description: '默认 summary。' },
          limit: { type: 'integer', description: 'summary/runs 的最近条数上限（默认 2000 / 50）。' },
          run_id: { type: 'string', description: 'sample：要诊断的 run_id（省略则取最近一次）。' },
          book_id: { type: 'string', description: 'sample：用于取原文的书籍 id（省略则用运行记录里的 book_id）。' },
          chapter_id: { type: 'string', description: 'sample：用于取原文的章节 id（省略则用运行记录里的 chapter_id）。' },
          root: { type: 'string' },
        },
        additionalProperties: false,
      },
      output: jsonOutput('TLCM 运行汇总、最近运行或诊断样本'),
      execute: run(plugin, async context => {
        await requireBase(context.root)
        const action = String(context.args.action ?? 'summary')
        const observatory = await import('../nlcf/observatory.js')
        if (action === 'summary') return await observatory.observatorySummary(context.root, { limit: context.args.limit })
        if (action === 'runs') return { ok: true, runs: await observatory.listRuns(context.root, { limit: context.args.limit }) }
        if (action === 'sample') {
          const runs = await observatory.listRuns(context.root, { limit: 200 })
          const target = context.args.run_id === undefined
            ? runs[0]
            : runs.find(run => run.run_id === context.args.run_id)
          if (target === undefined) return { ok: false, error: '没有可诊断的 NLCF 运行记录' }
          const bookId = context.args.book_id ?? target.book_id
          const chapterId = context.args.chapter_id ?? target.chapter_id
          let text = ''
          if (typeof bookId === 'string' && typeof chapterId === 'string') {
            const { readChapterText } = await import('../ingest/import.js')
            text = await readChapterText(context.root, bookId, chapterId).catch(() => '') ?? ''
          }
          return await observatory.diagnosticSample(context.root, { runId: target.run_id, text })
        }
        throw new HkbError(CODES.BAD_ARGUMENT, `未知 action：${action}`)
      }),
    },
  ]
}
