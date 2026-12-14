/**
 * Optional second-stage reranker.
 *
 * Reranking is a different role from embedding: it only reorders candidates that
 * recall already found. It must never rewrite evidence text, invent citations, or
 * replace the origin check. When the endpoint is missing, slow or broken, the caller
 * keeps the hybrid order and reports "未启用" instead of pretending a rerank ran.
 *
 * The wire format is the common OpenAI-compatible `POST /rerank` shape
 * (`{ model, query, documents, top_n }` → `{ results: [{ index, relevance_score }] }`).
 *
 * @module humanities-kb/lib/search/rerank
 */

/**
 * Rerank the top candidates of a hit list.
 * @param {Array<object>} hits hybrid hits (must carry `text`).
 * @param {object} options `{ query, config: { rerank: {...} } }`.
 * @returns {Promise<{enabled: boolean, applied: boolean, reason: string|null, model?: string|null, hits: Array<object>}>}
 */
export async function rerankHits(hits, options = {}) {
  const cfg = options?.config?.rerank ?? {}
  const enabled = cfg.enabled === true
  if (!enabled) return { enabled: false, applied: false, reason: '未启用（rerank.enabled=false）', hits }
  if (typeof options.query !== 'string' || options.query.trim() === '') return { enabled: true, applied: false, reason: '查询为空', hits }
  const baseURL = String(cfg.baseURL ?? '').replace(/\/+$/, '')
  const model = String(cfg.model ?? '')
  if (baseURL === '' || model === '') return { enabled: true, applied: false, reason: '未配置 rerank.baseURL/model', hits }

  const topN = Number.isSafeInteger(cfg.topN) ? Math.max(1, Math.min(100, cfg.topN)) : 20
  const timeoutMs = Number.isSafeInteger(cfg.timeoutMs) ? Math.max(200, Math.min(60000, cfg.timeoutMs)) : 5000
  const top = hits.slice(0, topN)
  const rest = hits.slice(topN)
  if (top.length === 0) return { enabled: true, applied: false, reason: '没有候选', hits }

  try {
    const response = await fetch(`${baseURL}/rerank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        query: String(options.query),
        documents: top.map(hit => String(hit.text ?? hit.title ?? '')),
        top_n: top.length,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { enabled: true, applied: false, reason: `rerank HTTP ${response.status}`, hits }
    const payload = await response.json()
    const results = Array.isArray(payload?.results) ? payload.results : Array.isArray(payload?.data) ? payload.data : null
    if (results === null) return { enabled: true, applied: false, reason: 'rerank 返回结构不可识别', hits }
    const scored = []
    for (const item of results) {
      const index = Number(item?.index)
      const score = Number(item?.relevance_score ?? item?.score)
      if (!Number.isSafeInteger(index) || index < 0 || index >= top.length || !Number.isFinite(score)) continue
      scored.push({ hit: top[index], score })
    }
    if (scored.length === 0) return { enabled: true, applied: false, reason: 'rerank 没有返回可用分数', hits }
    scored.sort((a, b) => b.score - a.score)
    const reranked = scored.map(({ hit, score }) => ({ ...hit, rerank_score: score, why: `${hit.why} + rerank ${score.toFixed(3)}` }))
    const seen = new Set(reranked.map(hit => `${hit.owner_kind}:${hit.owner_id}:${hit.ordinal}`))
    const untouched = top.filter(hit => !seen.has(`${hit.owner_kind}:${hit.owner_id}:${hit.ordinal}`))
    return { enabled: true, applied: true, reason: null, model, hits: [...reranked, ...untouched, ...rest] }
  } catch (error) {
    return { enabled: true, applied: false, reason: `rerank 调用失败：${String(error?.message ?? error).slice(0, 200)}`, model, hits }
  }
}
