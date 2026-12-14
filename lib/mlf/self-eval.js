/**
 * Capability self-evaluation: what the Agent may conclude about itself, and what it
 * may not do with that conclusion.
 *
 * Allowed (§4.7, D23): evaluate its own cognitive performance, write a report with
 * scope, materials, versions, samples, bias, unknowns and recommendations, and propose
 * an improvement.
 *
 * Forbidden: treating its own `confidence` as an ability score, using output length or
 * card count as a quality metric, editing the Active library, NLCF rules or discipline
 * protocols. A self-evaluation may create a **candidate proposal** at most, which still
 * needs a human.
 *
 * The signals used here are observable artefacts (evidence rejection rate, degraded
 * TLCM rate, human review outcomes, chapter states), not model self-report.
 *
 * @module humanities-kb/lib/mlf/self-eval
 */

import { observatorySummary } from '../nlcf/observatory.js'
import { saveEvaluation, submitProposal } from './governance.js'
import { loadActiveMlf } from './governance.js'
import { normalizeMethod, stableId } from './records.js'

function pct(part, total) {
  return total === 0 ? 0 : Math.round((part / total) * 1000) / 1000
}

/**
 * Collect observable quality signals for one scope.
 *
 * @param {object} context `{ root, index }`.
 * @param {object} options `{ scope, bookId }`.
 */
export async function collectSignals(context, options = {}) {
  const { root, index } = context
  const items = typeof index?.listItems === 'function' ? index.listItems({}) : []
  const books = typeof index?.listBooks === 'function' ? index.listBooks() : []
  const bookFilter = options.bookId ?? null
  const scopedItems = bookFilter === null ? items : items.filter(item => (item.book_ids ?? []).includes(bookFilter))
  const scopedBooks = bookFilter === null ? books : books.filter(book => book.book_id === bookFilter)
  const chapters = []
  for (const book of scopedBooks) {
    for (const chapter of index.listChapters(book.book_id)) chapters.push(chapter)
  }
  const byType = {}
  const review = { passed: 0, needs_review: 0, pending: 0 }
  const confidence = { high: 0, medium: 0, low: 0 }
  const tags = { auto_learn: 0, with_linguistics: 0 }
  for (const item of scopedItems) {
    byType[item.type] = (byType[item.type] ?? 0) + 1
    if (review[item.review_status] !== undefined) review[item.review_status] += 1
    if (confidence[item.confidence] !== undefined) confidence[item.confidence] += 1
    if (Array.isArray(item.tags) && item.tags.includes('auto-learn')) tags.auto_learn += 1
    if (String(item.body ?? '').includes('hkb-linguistics:begin')) tags.with_linguistics += 1
  }
  const chapterStates = {}
  for (const chapter of chapters) chapterStates[chapter.status] = (chapterStates[chapter.status] ?? 0) + 1
  const observatory = await observatorySummary(root, { limit: 500 }).catch(() => ({ ok: false }))
  return {
    scope: options.scope ?? (bookFilter === null ? 'whole-library' : `book:${bookFilter}`),
    materials: {
      books: scopedBooks.length,
      chapters: chapters.length,
      cards: scopedItems.length,
    },
    cards_by_type: byType,
    review,
    confidence,
    auto_learn: tags.auto_learn,
    cards_with_linguistics: tags.with_linguistics,
    chapter_states: chapterStates,
    nlcf: observatory.ok === true ? {
      runs: observatory.runs,
      by_status: observatory.by_status,
      layers: observatory.layers,
      evidence: observatory.evidence,
      contract_failures: observatory.contract_failures,
    } : { note: 'NLCF 观察台数据不可读' },
  }
}

/**
 * Evaluate one capability (or the whole method set) and persist a report.
 *
 * @param {object} context `{ root, index }`.
 * @param {object} [options] `{ capabilityId, scope, bookId, propose }`.
 * @returns {Promise<object>} evaluation result.
 */
export async function evaluateCapability(context, options = {}) {
  const { root, index } = context
  const mlf = await loadActiveMlf(root)
  const signals = await collectSignals({ root, index }, options)
  const capabilityId = String(options.capabilityId ?? 'natural_language_comprehension')
  const capability = mlf.capabilities.find(entry => entry.capability_id === capabilityId)
  const observations = []
  const recommendations = []
  const failureSamples = []
  const uncertainSamples = []
  const successSamples = []

  const nlc = signals.nlcf ?? {}
  const totalRuns = Number(nlc.runs ?? 0)
  const degraded = Number(nlc.by_status?.partial ?? 0) + Number(nlc.by_status?.unavailable ?? 0)
  if (totalRuns > 0) {
    observations.push(`NLCF 运行 ${totalRuns} 章节：完整 ${nlc.by_status?.complete ?? 0}，部分 ${nlc.by_status?.partial ?? 0}，不可用 ${nlc.by_status?.unavailable ?? 0}`)
    if (degraded / totalRuns > 0.3) {
      recommendations.push(`有 ${pct(degraded, totalRuns)} 的章节未获得完整三层理解：建议在复杂文本上复核 TLCM 提示与模型选择，而不是放宽契约`)
      failureSamples.push({ signal: 'nlcf_degraded_ratio', value: pct(degraded, totalRuns), scope: signals.scope })
    }
    if (Number(nlc.contract_failures ?? 0) > 0) {
      uncertainSamples.push({ signal: 'contract_failures', value: nlc.contract_failures })
      recommendations.push('存在接口校验失败的运行：先修复契约兼容，不要用失败样本评价能力')
    }
    const rejected = Number(nlc.evidence?.rejected ?? 0)
    const verified = Number(nlc.evidence?.verified ?? 0)
    if (verified + rejected > 0) observations.push(`引文核对：通过 ${verified}，拒收 ${rejected}（拒收率 ${pct(rejected, verified + rejected)}）`)
    if (verified + rejected > 0 && pct(rejected, verified + rejected) > 0.2) {
      failureSamples.push({ signal: 'evidence_rejection_ratio', value: pct(rejected, verified + rejected), scope: signals.scope })
      recommendations.push('引文拒收率偏高：检查模型是否被要求精确引用，或文本是否 OCR 质量不足')
    }
  } else {
    uncertainSamples.push({ signal: 'no_nlcf_runs', note: '观察台没有运行记录，无法评价语言理解层；这是材料不足，不是能力合格' })
  }

  const reviewed = signals.review.passed + signals.review.needs_review
  if (reviewed > 0) {
    observations.push(`人工复核：通过 ${signals.review.passed}，待复核 ${signals.review.needs_review}（通过率 ${pct(signals.review.passed, reviewed)}）`)
    if (pct(signals.review.passed, reviewed) < 0.5 && reviewed >= 20) {
      recommendations.push('人工复核通过率偏低：优先检查协议是否与文本类型匹配，而不是增加卡片数量')
    }
  } else {
    uncertainSamples.push({ signal: 'no_human_review', note: '没有人工复核结果：不能据此判断能力，只能标记未知' })
  }
  const lowConfidence = signals.confidence.low + signals.confidence.medium
  if (signals.materials.cards > 0) {
    observations.push(`卡片置信度分布：high ${signals.confidence.high}，medium ${signals.confidence.medium}，low ${signals.confidence.low}`)
    if (pct(lowConfidence, signals.materials.cards) > 0.8) recommendations.push('低/中置信度卡片占比很高：说明当前方法的产出需要大量人工兜底')
  }
  if ((signals.chapter_states.unparsable ?? 0) > 0) uncertainSamples.push({ signal: 'unparsable_chapters', value: signals.chapter_states.unparsable })

  const evaluation = {
    evaluation_id: stableId('mlv', [signals.scope, capabilityId, new Date().toISOString().slice(0, 13)]),
    scope: `${signals.scope} / capability:${capabilityId}`,
    materials: [
      `书籍 ${signals.materials.books} 本，章节 ${signals.materials.chapters} 章，卡片 ${signals.materials.cards} 张`,
      `NLCF 运行 ${totalRuns} 次`,
    ],
    versions: {
      methods: mlf.versions.methods,
      capabilities: mlf.versions.capabilities,
      nlcf: mlf.versions.nlcf,
      capability: capability === undefined ? null : { capability_id: capability.capability_id, version: capability.version, content_hash: capability.content_hash },
    },
    observations,
    success_samples: successSamples,
    failure_samples: failureSamples,
    uncertain_samples: uncertainSamples,
    biases: [
      '只统计已有记录，未运行新样本：存在选择偏差',
      '人工复核样本量决定结论强度；样本不足时结论只能算待验证',
      'NLCF 降级可能来自模型/上下文长度，而非能力本身',
    ],
    unknowns: [
      '缺少固定基准文本上的对照成绩',
      '不了解用户对「理解质量」的主观评价分布',
    ],
    recommendations,
    status: 'proposed',
    created_at: new Date().toISOString(),
  }
  const saved = await saveEvaluation(root, evaluation)

  // Optional proposal: an evaluation may suggest a method, never activate one.
  let proposal = null
  if (options.propose === true && recommendations.length > 0) {
    const availableSources = mlf.methods.flatMap(method => method.theory_sources ?? []).slice(0, 3)
    if (availableSources.length === 0) {
      // A method proposal must be traceable. With no in-library source we say so instead
      // of fabricating a citation to make the proposal pass validation.
      proposal = { ok: false, skipped: true, errors: ['当前 Active 方法包没有可引用的库内理论来源；自评建议保留在报告里，不能变成候选方法'] }
    } else {
      const draft = normalizeMethod({
        name: `基于自评的改进方法（${new Date().toISOString().slice(0, 10)}）`,
        version: '0.1.0',
        layer: 'cross_layer',
        problem: '根据能力自评发现的失败模式改进分析方法组合',
        steps: recommendations.map((item, at) => `${at + 1}. ${item}`),
        inputs: ['章节原文', 'NLCF 输出', '上一轮失败样本'],
        outputs: ['改进后的分析记录', '新失败样本登记'],
        applicable_to: { disciplines: [], text_types: ['all'] },
        not_applicable: ['没有失败样本时不得声称必须改方法'],
        limitations: ['自评驱动的候选方法尚未在固定测试集上验证'],
        theory_sources: availableSources,
        tests: { report_id: saved.evaluation.evaluation_id, passed: 0, failed: 0, uncertain: 0 },
      })
      const submitted = await submitProposal(root, {
        kind: 'method',
        content: draft,
        risk: '自评可能放大确认偏误：候选方法需在固定测试集上验证后才能提交审批',
        diffSummary: recommendations.slice(0, 6),
        note: `由 self-evaluation ${saved.evaluation.evaluation_id} 触发`,
        index: options.index,
      })
      proposal = submitted.ok ? submitted.proposal : { ok: false, errors: submitted.errors }
    }
  }
  return { ok: true, evaluation: saved.evaluation, proposal, signals }
}
