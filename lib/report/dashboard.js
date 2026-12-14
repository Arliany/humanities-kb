/**
 * Status dashboard: one self-contained HTML page about the knowledge base.
 *
 * It is generated, not served: no client plugin, no Remote channel, no external
 * assets. That makes it verifiable — the file either contains the numbers or it
 * does not — and it keeps the module away from the host's UI internals.
 *
 * @module humanities-kb/lib/report/dashboard
 */

import path from 'node:path'
import { writeAtomic, ensureDir } from '../core/fsx.js'
import { coverage } from '../learning/state.js'

/** Escape text for HTML text nodes and attributes. */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function pct(value) {
  return `${Math.round((Number(value) || 0) * 100)}%`
}

function table(headers, rows) {
  if (rows.length === 0) return '<p class="muted">（无数据）</p>'
  return `<table><thead><tr>${headers.map(header => `<th>${esc(header)}</th>`).join('')}</tr></thead><tbody>${rows
    .map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`
}

/**
 * Build the dashboard.
 * @param {object} context `{ root, index, config }`.
 * @param {object} [options] `{ write }`.
 */
export async function buildDashboard(context, options = {}) {
  const { root, index } = context
  const generatedAt = new Date().toISOString()
  const store = index.stats()
  const covered = coverage(index)

  // Review plan: read without mutating when possible.
  let review = { total: 0, buckets: { due: 0, today: 0, week: 0, later: 0 }, never_graded: 0, weak_items: [] }
  try {
    const { reviewStats } = await import('../review/plan.js')
    // Read-only: rendering a dashboard must not materialise or reschedule the plan.
    review = await reviewStats(context, { sync: false })
  } catch {
    // A dashboard must render even when the review plan is unreadable.
  }

  let schemas = []
  try {
    const { listSchemas } = await import('../schema/store.js')
    schemas = await listSchemas(root)
  } catch {}

  let claims = { byStatus: {}, total: 0, uncertainty: 0 }
  try {
    const { listClaims, listUncertainty } = await import('../epistemic/store.js')
    const all = await listClaims(root, {})
    const byStatus = {}
    for (const claim of all) byStatus[claim.epistemic_status] = (byStatus[claim.epistemic_status] ?? 0) + 1
    claims = { byStatus, total: all.length, uncertainty: (await listUncertainty(root)).length }
  } catch {}

  let meta = { active: null, pending: 0, proposals: [] }
  try {
    const { status: metaStatus } = await import('../meta/store.js')
    const state = await metaStatus(root)
    meta = {
      active: { version: state.active.version, source: state.active.source, verified: state.active.verified, approver: state.active.approval?.approver ?? null },
      pending: state.pending_approvals,
      proposals: state.proposals.filter(proposal => proposal.status === 'pending_user_approval'),
    }
  } catch {}

  const bookRows = covered.books.map(book => [
    esc(book.title ?? book.book_id),
    String(book.chapters),
    String(book.qa_passed),
    book.unparsable > 0 ? `<span class="warn">${book.unparsable}</span>` : '0',
    `<div class="bar"><span style="width:${Math.round((Number(book.completion) || 0) * 100)}%"></span></div> ${pct(book.completion)}`,
  ])

  const weakRows = (review.weak_items ?? []).map(item => [esc(item.title ?? item.item_id), String(item.lapses), String(item.ease), esc(item.due_at)])
  const schemaRows = schemas.map(schema => [
    esc(schema.title ?? schema.schema_id),
    esc(schema.version),
    `<span class="tag">${esc(schema.status)}</span>`,
    String((schema.layers_filled ?? []).length),
    esc(schema.updated_at ?? ''),
  ])
  const claimRows = Object.entries(claims.byStatus).map(([status, count]) => [`<span class="tag">${esc(status)}</span>`, String(count)])
  const proposalRows = (meta.proposals ?? []).map(proposal => [esc(proposal.proposal_id), esc(proposal.summary ?? ''), esc(proposal.candidate_version ?? '')])

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>人文社科知识库 · 状态面板</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 0; padding: 28px; color: #1b1d21; background: #f6f7f9; }
  @media (prefers-color-scheme: dark) { body { color: #e6e8eb; background: #16181c; } table { background: #1e2126 !important; } th { background: #23272e !important; } .card { background: #1e2126 !important; border-color: #2b3038 !important; } }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 1px solid rgba(128,128,128,.25); }
  .lead { color: #6b7280; margin: 0 0 18px; font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .card { background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; padding: 12px 14px; }
  .card .n { font-size: 22px; font-weight: 600; display: block; }
  .card .k { color: #6b7280; font-size: 12px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e3e6ea; border-radius: 8px; overflow: hidden; font-size: 13px; }
  th { text-align: left; background: #f1f3f5; font-weight: 600; padding: 8px 10px; }
  td { padding: 8px 10px; border-top: 1px solid #eceff2; vertical-align: top; }
  .muted { color: #8a919b; }
  .warn { color: #b45309; font-weight: 600; }
  .tag { display: inline-block; padding: 1px 7px; border-radius: 999px; background: rgba(120,130,145,.16); font-size: 12px; }
  .bar { display: inline-block; width: 90px; height: 6px; border-radius: 999px; background: rgba(120,130,145,.2); vertical-align: middle; overflow: hidden; margin-right: 6px; }
  .bar span { display: block; height: 100%; background: #4f7cd1; }
  footer { margin-top: 26px; color: #8a919b; font-size: 12px; }
  code { font-family: ui-monospace, Consolas, monospace; }
</style></head>
<body>
<h1>人文社科知识库 · 状态面板</h1>
<p class="lead">生成于 ${esc(generatedAt)} · 知识库 <code>${esc(path.basename(root))}</code> · 索引后端 <code>${esc(store.backend ?? 'unknown')}</code> · 本页是静态快照，不是实时面板</p>

<div class="grid">
  <div class="card"><span class="n">${store.books ?? 0}</span><span class="k">书籍</span></div>
  <div class="card"><span class="n">${store.chapters ?? 0}</span><span class="k">章节</span></div>
  <div class="card"><span class="n">${store.items ?? 0}</span><span class="k">知识卡</span></div>
  <div class="card"><span class="n">${schemas.length}</span><span class="k">整体图式</span></div>
  <div class="card"><span class="n">${claims.total}</span><span class="k">认识论主张</span></div>
  <div class="card"><span class="n">${review.buckets?.due ?? 0}</span><span class="k">待复习</span></div>
  <div class="card"><span class="n">${meta.pending}</span><span class="k">待批策略提案</span></div>
  <div class="card"><span class="n">${claims.uncertainty}</span><span class="k">不确定性登记</span></div>
</div>

<h2>阅读进度（完成度按章节状态计算，不按摘要数量）</h2>
${table(['书', '章节', '已通过', '无法解析', '完成度'], bookRows)}

<h2>整体图式</h2>
${table(['标题', '版本', '状态', '已填层级', '更新于'], schemaRows)}

<h2>认识论主张分布</h2>
${table(['认识论状态', '数量'], claimRows)}

<h2>复习计划</h2>
<p class="muted">总计 ${review.total ?? 0} 张 · 到期 ${review.buckets?.due ?? 0} · 今日 ${review.buckets?.today ?? 0} · 一周内 ${review.buckets?.week ?? 0} · 从未评过 ${review.never_graded ?? 0}</p>
${table(['薄弱卡（失败次数多）', 'lapses', 'ease', '下次到期'], weakRows)}

<h2>待批策略提案</h2>
${proposalRows.length === 0 ? '<p class="muted">没有待批提案。生效策略版本 ' + esc(meta.active?.version ?? 'unknown') + '（来源 ' + esc(meta.active?.source ?? 'unknown') + (meta.active?.approver === null ? '' : '，批准人 ' + esc(meta.active.approver)) + '）</p>' : table(['提案', '摘要', '候选版本'], proposalRows)}

<h2>怎么更新这一页</h2>
<p>运行 <code>hkb_maintenance { action: "dashboard" }</code> 重新生成；核对内容后可用浏览器打开本文件。</p>
<footer>由 humanities-kb 生成 · 所有数字来自知识库当前状态 · 不含任何凭据或原文大段引用</footer>
</body></html>
`

  const target = path.join(root, 'reports', 'dashboard.html')
  if (options.write !== false) {
    await ensureDir(path.dirname(target))
    await writeAtomic(target, html)
  }
  const counts = {
    books: store.books ?? 0,
    chapters: store.chapters ?? 0,
    items: store.items ?? 0,
    chunks: store.chunks ?? 0,
    schemas: schemas.length,
    claims: claims.total,
    review_due: review.buckets?.due ?? 0,
    pending_proposals: meta.pending,
    uncertainty: claims.uncertainty,
  }
  return { ok: true, path: options.write === false ? null : target, bytes: Buffer.byteLength(html, 'utf8'), generated_at: generatedAt, counts, rows_written: { books: bookRows.length, schemas: schemaRows.length, claims: claimRows.length, weak: weakRows.length } }
}
