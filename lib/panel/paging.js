/**
 * Bounded, validated paging for every list endpoint.
 *
 * One parser, one response shape, one set of limits. A list endpoint that skipped
 * this would eventually load the whole file into the panel: that is exactly the
 * failure mode the follow-up spec calls out ("只在浏览器端隐藏已经一次性加载的全部数据").
 *
 * Safety rules implemented here:
 *   - `page` must be a positive integer; `page_size` must be one of 12/24/50;
 *   - offset is hard-capped, so a deep page cannot become a full scan;
 *   - `sort_by` must come from the caller's whitelist, `sort_order` is asc/desc;
 *   - sorting always ends with the unique id key, so paging cannot repeat or skip.
 *
 * @module humanities-kb/lib/panel/paging
 */

/** Allowed page sizes: a free-form size would let a client ask for "everything". */
export const PAGE_SIZE_ALLOWED = Object.freeze([12, 24, 50])

/** Hard cap on any offset, so a deep page cannot become an expensive scan. */
export const MAX_OFFSET = 100000

/**
 * Parse and validate pagination/sort query parameters.
 *
 * @param {URL} url request URL.
 * @param {object} [options] `{ defaultSize, sortable }`.
 * @returns {{ok: true, page: number, pageSize: number, offset: number, sortBy: string|null, sortOrder: 'asc'|'desc'} | {ok: false, message: string}}
 */
export function parsePageQuery(url, options = {}) {
  const defaultSize = PAGE_SIZE_ALLOWED.includes(options.defaultSize) ? options.defaultSize : 12
  const rawPage = url.searchParams.get('page')
  const rawSize = url.searchParams.get('page_size')
  const page = rawPage === null || rawPage.trim() === '' ? 1 : Number(rawPage)
  const pageSize = rawSize === null || rawSize.trim() === '' ? defaultSize : Number(rawSize)
  if (!Number.isSafeInteger(page) || page < 1) return { ok: false, message: 'page 必须是 ≥1 的整数' }
  if (!PAGE_SIZE_ALLOWED.includes(pageSize)) return { ok: false, message: `page_size 只能是 ${PAGE_SIZE_ALLOWED.join(' / ')}` }
  const offset = (page - 1) * pageSize
  if (offset > MAX_OFFSET) return { ok: false, message: `页码过深（offset 上限 ${MAX_OFFSET}）；请缩小筛选范围` }
  const rawSort = url.searchParams.get('sort_by')
  const rawOrder = url.searchParams.get('sort_order')
  const sortable = Array.isArray(options.sortable) ? options.sortable : []
  let sortBy = null
  if (rawSort !== null && rawSort.trim() !== '') {
    if (!sortable.includes(rawSort)) return { ok: false, message: `sort_by 只能是 ${sortable.join(' / ') || '（该列表不支持排序）'}` }
    sortBy = rawSort
  }
  let sortOrder = 'desc'
  if (rawOrder !== null && rawOrder.trim() !== '') {
    if (!['asc', 'desc'].includes(rawOrder)) return { ok: false, message: 'sort_order 只能是 asc / desc' }
    sortOrder = rawOrder
  }
  return { ok: true, page, pageSize, offset, sortBy, sortOrder }
}

/** Build the pagination block every list response carries. */
export function paginationOf(total, offset, pageSize) {
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)
  const page = Math.floor(offset / pageSize) + 1
  return {
    page,
    page_size: pageSize,
    total_items: total,
    total_pages: totalPages,
    has_previous: page > 1,
    has_next: page < totalPages,
    // Exact for these lists (already indexed); the field exists so a future
    // expensive list can honestly say "estimate" instead of scanning everything.
    total_is_estimate: false,
  }
}

/** Stable sort by a whitelisted key, then by id, so paging cannot repeat/skip. */
export function sortRows(rows, sortBy, sortOrder, idKey = 'page_id') {
  const direction = sortOrder === 'asc' ? 1 : -1
  const value = row => row?.[sortBy] ?? null
  return [...rows].sort((a, b) => {
    const left = value(a)
    const right = value(b)
    let compared = 0
    if (left === right) compared = 0
    else if (left === null || left === undefined) compared = 1
    else if (right === null || right === undefined) compared = -1
    else if (typeof left === 'number' && typeof right === 'number') compared = left - right
    else compared = String(left).localeCompare(String(right))
    if (compared !== 0) return compared * direction
    return String(a?.[idKey] ?? '').localeCompare(String(b?.[idKey] ?? ''))
  })
}

/**
 * Slice one page out of a sorted list.
 * @param {Array<object>} rows sorted rows.
 * @param {{offset: number, pageSize: number}} paging validated paging.
 */
export function slicePage(rows, paging) {
  return rows.slice(paging.offset, paging.offset + paging.pageSize)
}
