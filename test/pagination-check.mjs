/**
 * Paging contract: bounds, whitelists, and 0…1000-row walk-throughs.
 *
 * The spec's accepted sizes are 0/1/12/13/24/25/100/1000. For each one this test
 * walks every page and asserts three things that a "hide rows with CSS" pager fails:
 * no duplicate row, no missing row, and no crash on the boundaries.
 *
 * Also checks the negative cases: page 0, negative page, huge page_size, unknown
 * sort_by, unknown sort_order, and a pathologically deep offset.
 *
 *   node test/pagination-check.mjs
 */

import { MAX_OFFSET, PAGE_SIZE_ALLOWED, paginationOf, parsePageQuery, slicePage, sortRows } from '../lib/panel/paging.js'
import * as natural from '../lib/panel/natural.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const url = query => new URL(`http://127.0.0.1/api/list${query}`)

function rowsOf(count) {
  // Many identical timestamps on purpose: a sort without a unique tie-breaker would
  // let page 2 repeat rows from page 1.
  return Array.from({ length: count }, (_, index) => ({
    page_id: `p${String(index + 1).padStart(5, '0')}`,
    created_at: '2026-11-27T12:00:00.000Z',
    size: count - index,
  }))
}

function walk(count, pageSize) {
  const rows = sortRows(rowsOf(count), 'created_at', 'desc', 'page_id')
  const seen = new Set()
  let pages = 0
  for (let page = 1; page <= 10000; page += 1) {
    const paging = parsePageQuery(url(`?page=${page}&page_size=${pageSize}`), { defaultSize: pageSize })
    if (paging.ok !== true) return { ok: false, reason: paging.message }
    const slice = slicePage(rows, paging)
    for (const row of slice) {
      if (seen.has(row.page_id)) return { ok: false, reason: `duplicate ${row.page_id}` }
      seen.add(row.page_id)
    }
    pages += 1
    if (paginationOf(count, paging.offset, pageSize).has_next !== true) break
    if (slice.length === 0) return { ok: false, reason: 'empty middle page' }
  }
  if (seen.size !== count) return { ok: false, reason: `saw ${seen.size}/${count}` }
  return { ok: true, pages }
}

function main() {
  // ---- parameter validation -------------------------------------------
  check('默认每页 12 条', parsePageQuery(url('')).pageSize === 12)
  check('page_size 只允许有限集合', PAGE_SIZE_ALLOWED.join(',') === '12,24,50')
  check('page=0 被拒绝', parsePageQuery(url('?page=0')).ok === false)
  check('负数页码被拒绝', parsePageQuery(url('?page=-3')).ok === false)
  check('非数字页码被拒绝', parsePageQuery(url('?page=abc')).ok === false)
  check('page_size=1000 被拒绝（不能一次拉全量）', parsePageQuery(url('?page_size=1000')).ok === false)
  check('page_size=13 被拒绝', parsePageQuery(url('?page_size=13')).ok === false)
  check('未知 sort_by 被拒绝', parsePageQuery(url('?sort_by=secret'), { sortable: ['created_at'] }).ok === false)
  check('未知 sort_order 被拒绝', parsePageQuery(url('?sort_order=sideways'), { sortable: ['created_at'] }).ok === false)
  check('白名单 sort_by 被接受', parsePageQuery(url('?sort_by=created_at&sort_order=asc'), { sortable: ['created_at'] }).sortBy === 'created_at')
  const deep = parsePageQuery(url(`?page=${Math.ceil(MAX_OFFSET / 12) + 10}&page_size=12`))
  check('过深 offset 被拒绝而不是全表扫描', deep.ok === false, deep.message)

  // ---- pagination block ------------------------------------------------
  check('0 条时没有页', paginationOf(0, 0, 12).total_pages === 0 && paginationOf(0, 0, 12).has_next === false)
  check('1 条时单页', paginationOf(1, 0, 12).total_pages === 1 && paginationOf(1, 0, 12).has_previous === false)
  check('13 条时两页', paginationOf(13, 0, 12).total_pages === 2 && paginationOf(13, 12, 12).has_next === false && paginationOf(13, 12, 12).has_previous === true)
  check('总数标注是否精确', paginationOf(13, 0, 12).total_is_estimate === false)

  // ---- 0…1000 walk-through --------------------------------------------
  for (const count of [0, 1, 12, 13, 24, 25, 100, 1000]) {
    for (const pageSize of [12, 50]) {
      const walked = walk(count, pageSize)
      check(`${count} 条 / 每页 ${pageSize}：无重复、无遗漏`, walked.ok === true, walked.reason ?? `${walked.pages} 页`)
    }
  }

  // ---- stable sort with ties ------------------------------------------
  const tied = sortRows(rowsOf(30), 'created_at', 'desc', 'page_id')
  const ids = tied.slice(0, 12).map(row => row.page_id)
  check('同一时间戳下排序由唯一 id 兜底', ids[0] === 'p00001' && ids[11] === 'p00012', ids.join(','))

  // ---- natural language layer -----------------------------------------
  const insufficient = natural.buildStageSentences({ llm_latency_ms: { total: 100, average: 10, p95: 12 } }, { samples: 1 })
  check('样本不足时不显示平均值', insufficient.some(entry => entry.sentence.includes('样本不足')))
  const sentences = natural.buildStageSentences({ llm_latency_ms: { total: 18000, average: 1800, p95: 2100 } }, { samples: 10 })
  const latencySentence = sentences.find(entry => entry.key === 'llm_latency_ms').sentence
  check('阶段句子是中文自然语言', latencySentence.includes('模型理解') && /秒/.test(latencySentence), latencySentence)
  check('默认句子不含内部字段名', sentences.every(entry => /^[^a-z_]+$/.test(entry.sentence.replace(/[0-9.]+/g, ''))), sentences.map(entry => entry.sentence).join(' | '))
  check('时长文本可读', natural.durationText(18000) === '18 秒' && natural.durationText(65000) === '1 分 05 秒', `${natural.durationText(18000)} / ${natural.durationText(65000)}`)
  check('吞吐样本不足时不估算', natural.throughputSentence({ throughput_chapters_per_minute: 3, committed_chapters: 1 }).includes('样本不足'))
  check('剩余时间给出区间而不是假精确值', /约 .*–.* 分钟/.test(natural.remainingEstimate({ throughput_chapters_per_minute: 2, committed_chapters: 10 }, 20)))
  const advice = natural.errorAdvice({ code: 'source_changed_during_learning' })
  check('错误有原因和下一步', advice.reason.includes('改写') && advice.next.includes('重新学习'), JSON.stringify(advice))
  const rateLimit = natural.errorAdvice({ code: '429' })
  check('限流错误给出可执行建议', rateLimit.next.includes('退避') && rateLimit.next.includes('并发'), JSON.stringify(rateLimit))
  const unknown = natural.errorAdvice({})
  check('未知错误也给出下一步', unknown.next.includes('技术详情') && unknown.reason === '未知原因')
  check('状态字典覆盖等待与失败语义', natural.OUTCOME_TEXT.failed === '本章未能完成' && natural.WAIT_TEXT.waiting_for_provider_slot.includes('等待模型'))
}

try {
  main()
} catch (error) {
  check('pagination suite completed', false, String(error?.stack ?? error).slice(0, 500))
}

const failed = results.filter(entry => !entry.ok)
console.log(`\nPAGING ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
if (failed.length > 0) process.exitCode = 1
