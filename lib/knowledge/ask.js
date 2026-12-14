/**
 * Knowledge Q&A over the learned material.
 *
 * One call does what researching by hand would do: hybrid retrieval, claim lookup,
 * and (optionally) a grounded answer written by a model. The answer may only use
 * the quoted evidence; when the material does not cover the question it says so and
 * names the gap instead of improvising.
 *
 * @module humanities-kb/lib/knowledge/ask
 */

import { listClaims } from '../epistemic/store.js'
import { readJson } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { retrieveConceptions } from '../hce/corpus-synthesis/retrieval.js'
import { tokens } from './tokenize.js'

export { tokens }

/** Jaccard-ish overlap used to rank claims against the question. */
function overlapScore(questionTokens, text) {
  if (questionTokens.size === 0) return 0
  const tokensHere = tokens(text)
  let hits = 0
  for (const token of tokensHere) if (questionTokens.has(token)) hits += 1
  return hits / Math.sqrt(questionTokens.size + 1)
}

/**
 * Retrieve evidence for a question and optionally write a grounded answer.
 *
 * @param {object} context `{ root, index, config, llm, chat? }`.
 * @param {object} options
 * @param {string} options.question the research question.
 * @param {number} [options.limit] evidence items (default 8, max 20).
 * @param {boolean} [options.synthesize] ask a model for an answer (default true).
 * @param {object} [options.chat] override the chat function (tests, panel).
 * @param {string} [options.modelLabel] recorded in the result.
 * @returns {Promise<object>} answer bundle.
 */
export async function askKnowledge(context, options = {}) {
  const { root, index, config } = context
  const question = String(options.question ?? '').trim()
  if (question.length < 4) throw new Error('问题太短：至少写 4 个字符，说明要问什么')
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(20, options.limit)) : 8
  const questionTokens = new Set(tokens(question))

  // 1-2. One hybrid search implementation, shared with hkb_knowledge_search:
  // normalised weighted fusion (or RRF) with explicit provenance; optional rerank.
  const { searchKnowledge } = await import('../search/hybrid.js')
  const search = await searchKnowledge({ root, index, config }, {
    query: question,
    limit,
    ownerKinds: ['item', 'chapter'],
    useVector: options.useVector !== false,
    embedQuery: options.embedQuery,
    fusion: options.fusion,
    weights: options.weights,
    rerankConfig: options.rerankConfig,
    minVectorScore: options.minVectorScore,
  })
  const evidence = []
  for (const hit of search.hits) {
    const chunk = index.getChunk(hit.owner_kind, hit.owner_id, hit.ordinal ?? 0)
    if (chunk === undefined) continue
    evidence.push({
      ref: `E${evidence.length + 1}`,
      kind: hit.owner_kind === 'item' ? 'knowledge_card' : 'chapter',
      owner_id: hit.owner_id,
      book_id: chunk.book_id ?? null,
      chapter_id: chunk.chapter_id ?? null,
      matched: hit.matched,
      fusion_score: Math.round((hit.score ?? 0) * 1000) / 1000,
      fts_score: hit.fts_score,
      vector_score: hit.vector_score,
      why: hit.why,
      text: String(chunk.text ?? '').slice(0, 600),
    })
  }

  // 3. Claims that speak to the question, with their epistemic status.
  const allClaims = await listClaims(root, {}).catch(() => [])
  const claims = allClaims
    .map(claim => ({ claim, score: overlapScore(questionTokens, `${claim.claim_text} ${(claim.claim_type ?? '')}`) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(entry => ({
      claim_id: entry.claim.claim_id,
      claim_text: entry.claim.claim_text,
      claim_type: entry.claim.claim_type,
      epistemic_status: entry.claim.epistemic_status,
      modality: entry.claim.modality,
      uncertainty_reason: entry.claim.uncertainty_reason ?? null,
    }))

  // 4. Overall-conception workspace: a light retrieval, never the whole workspace.
  //    A missing or corrupt workspace must leave the old answer path untouched.
  const conceptionSearch = await retrieveConceptions(root, question, { limit: 4 }).catch(() => ({ available: false, reason: 'workspace_unreadable', items: [] }))
  const conceptions = Array.isArray(conceptionSearch.items) ? conceptionSearch.items : []

  const kb = (await readJson(layout(root).config).catch(() => undefined)) ?? {}
  const bundle = {
    ok: true,
    question,
    kb_id: kb.kb_id ?? null,
    evidence_count: evidence.length,
    evidence,
    claims,
    conceptions,
    conception_workspace: {
      available: conceptionSearch.available === true,
      reason: conceptionSearch.reason ?? null,
      version: conceptionSearch.version ?? null,
      generation_status: conceptionSearch.generation_status ?? null,
    },
    vector: { available: search.vector.available, reason: search.vector.reason, contributed: search.vector.contributed },
    fusion: search.fusion,
    weights: search.weights,
    rerank: search.rerank,
    coverage: evidence.length === 0 ? 'none' : evidence.length < 3 ? 'thin' : 'sufficient',
    gap: evidence.length === 0
      ? '知识库里没有检索到与这个问题相关的材料：先导入相关书籍并用 hkb_auto_learn 学习，或换一种问法'
      : evidence.length < 3
        ? '只检索到少量材料：结论应限定在这些片段范围内，不要外推'
        : null,
  }

  // 4. Grounded answer. Only when there is evidence to ground it in.
  const synthesize = options.synthesize !== false
  if (!synthesize || evidence.length === 0) {
    bundle.answer = null
    bundle.answer_note = synthesize ? '没有材料可引用，未生成答复' : '按请求只返回证据'
    return bundle
  }
  // A route the caller chose but could not build is reported, never replaced by the
  // deployment default: answering with a different model than the chosen one is the
  // failure this knowledge base exists to make impossible.
  if (typeof options.chat !== 'function' && typeof options.routeError === 'string' && options.routeError !== '') {
    bundle.answer = null
    bundle.answer_note = `模型路由不可用：${options.routeError}`
    return bundle
  }
  const chat = typeof options.chat === 'function'
    ? options.chat
    : await defaultChat(context)
  if (typeof chat !== 'function') {
    bundle.answer = null
    bundle.answer_note = '宿主没有可用的模型（ctx.llm），只返回证据'
    return bundle
  }

  const prompt = buildAnswerPrompt(question, evidence, claims, conceptions)
  try {
    // The answer is prose, not JSON: say so, so a provider that rejects
    // `response_format: json_object` on non-JSON prompts does not 502 the whole ask.
    const reply = await chat(prompt, { jsonMode: false })
    bundle.answer = String(reply ?? '').trim() || null
    bundle.model = options.modelLabel ?? 'dsh-account'
  } catch (error) {
    bundle.answer = null
    bundle.answer_note = `模型调用失败：${String(error?.message ?? error)}`
  }
  return bundle
}

/** Build a strict "answer only from evidence" prompt. */
export function buildAnswerPrompt(question, evidence, claims, conceptions = []) {
  const evidenceLines = evidence.map(item => `[${item.ref}] (${item.kind === 'knowledge_card' ? '知识卡' : '章节原文'}${item.chapter_id === null ? '' : ' ' + item.chapter_id})\n${item.text}`)
  const claimLines = claims.length === 0
    ? '（没有与本问题直接相关的主张记录）'
    : claims.map((claim, index) => `C${index + 1}. [${claim.claim_type} / ${claim.epistemic_status}${claim.modality ? ' / ' + claim.modality : ''}] ${claim.claim_text}${claim.uncertainty_reason ? '（不确定原因：' + claim.uncertainty_reason + '）' : ''}`).join('\n')
  const conceptionLines = conceptions.length === 0
    ? '（没有与本问题匹配的整体观念；不要假装工作区里存在）'
    : conceptions.map((conception, index) => `[S${index + 1}] (${conception.category ?? 'working'} / ${conception.status ?? 'working'} / v${conception.version ?? 1}) ${conception.title}\n${conception.statement}${conception.explanation ? `\n解释：${conception.explanation}` : ''}\n来源卡片：${(conception.source_card_refs ?? []).join(', ') || '未标注'}`).join('\n\n')
  return [
    '你是知识库问答助手。只依据下面给出的证据回答，不要使用证据之外的记忆或常识补全。',
    '',
    '规则：',
    '1. 每个实质判断后标注引用编号，如 [E1]。',
    '2. 证据不足时直接说「知识库现有材料不足以回答」，并指出还缺什么；不要猜。',
    '3. 主张记录带认识论状态：undetermined / not_assessable 表示尚不能判定，必须如实转述，不得写成已确立结论。',
    '4. 若证据之间互相矛盾，分别陈述，不强行合成单一结论。',
    '5. 用中文回答，不超过 300 字，先给结论再给依据。',
    '6. 标为 [S#] 的内容是 AI 根据知识卡综合形成的「整体观念」（工作性成果，可能经过成员修订），不是原文证据。引用时必须说明它是工作性综合，不得当作作者原话或原文页码。',
    '7. 原始卡片证据（[E#]）优先于整体观念；两者冲突时指出冲突，不要用观念覆盖证据。',
    '',
    '=== 证据 ===',
    ...evidenceLines,
    '',
    '=== 相关主张 ===',
    claimLines,
    '',
    '=== 整体观念工作区（AI 综合，工作性成果） ===',
    conceptionLines,
    '',
    '=== 问题 ===',
    question,
  ].join('\n')
}

/** Chat function backed by the DSH LLM route, when the host provides one. */
async function defaultChat(context) {
  const llm = context.llm
  if (llm === undefined || llm === null || typeof llm.stream !== 'function') return undefined
  const route = context.config.correction ?? {}
  return async prompt => {
    let text = ''
    const stream = llm.stream({
      provider: String(route.provider ?? 'deepseek-account'),
      model: String(route.model ?? 'deepseek-flash'),
      system: '你只依据用户给出的证据回答，引用编号，不补充证据外知识。',
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 700,
      temperature: 0.1,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') throw new Error(chunk.reason.failure?.message ?? 'LLM 调用失败')
    }
    return text
  }
}
