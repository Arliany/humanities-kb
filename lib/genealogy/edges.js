/**
 * Intellectual genealogy: inheritance claims with evidence grades.
 *
 * The hard rule of this module: **being later, or sounding similar, is not
 * influence.** Every edge carries a grade E1–E5, and the grade constrains which
 * relation types are allowed. E5 («similarity only») can only produce comparison
 * edges; it can never become `influenced_by`. Trying that is rejected with an
 * explanation instead of a silently downgraded edge.
 *
 * @module humanities-kb/lib/genealogy/edges
 */

import { CODES, HkbError } from '../core/errors.js'
import { readJsonl, writeJsonl } from '../core/fsx.js'
import { layout } from '../core/paths.js'
import { shortHash } from '../core/ids.js'
import { withFileLock } from '../core/lock.js'

/** Evidence grades, strongest first. */
export const EVIDENCE_GRADES = Object.freeze({
  E1_primary_explicit: '原始文本中的明确引用、自述、通信、序言、脚注等直接材料',
  E2_documented_context: '有可靠史料或学术研究支持的接触、传播、制度或流通背景',
  E3_secondary_interpretation: '二手研究者提出的谱系解释（必须记录研究者与出处）',
  E4_reasoned_hypothesis: '系统根据文本作出的合理假设，尚无直接证据',
  E5_similarity_only: '只发现概念、结构或论证相似；只能建立比较边',
})

/** Relation types that assert a historical relationship. */
export const INFLUENCE_TYPES = Object.freeze([
  'influenced_by',
  'influenced',
  'cites',
  'responds_to',
  'inherits',
  'continues',
  'borrows_from',
  'transforms',
  'reconceptualizes',
  'criticizes',
  'rejects',
  'ruptures_with',
  'translated_into',
  'localized_as',
  'received_by',
  'appropriated_by',
])

/** Relation types that only compare. */
export const COMPARISON_TYPES = Object.freeze(['parallel_development', 'analogous_to', 'comparable_with', 'retrospectively_grouped_with'])

const ALL_TYPES = [...INFLUENCE_TYPES, ...COMPARISON_TYPES]

/** Normalize one node reference; ids stay verbatim, prose gets a `text:` prefix. */
export function normalizeNode(value) {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  if (/^(bk_|k_|sch_|author:|text:|work:)/.test(text)) return text
  return `text:${text}`
}

/** Node kind for display. */
export function nodeKind(node) {
  if (node.startsWith('bk_')) return 'book'
  if (node.startsWith('k_')) return 'card'
  if (node.startsWith('sch_')) return 'schema'
  if (node.startsWith('author:')) return 'author'
  return 'text'
}

/**
 * Validate one edge against the grade rules.
 * @returns {{ok: boolean, problems: Array<{message: string, how_to?: string}>}}
 */
export function checkEdge(edge) {
  const problems = []
  const grade = edge.evidence_grade
  if (!Object.keys(EVIDENCE_GRADES).includes(grade)) {
    problems.push({ message: `未知证据等级：${grade}`, how_to: `允许：${Object.keys(EVIDENCE_GRADES).join(', ')}` })
  }
  if (!ALL_TYPES.includes(edge.type)) {
    problems.push({ message: `未知关系类型：${edge.type}`, how_to: `允许：${ALL_TYPES.join(', ')}` })
  }
  if (edge.from === '' || edge.to === '') problems.push({ message: '起点与终点都必须给出' })
  if (edge.from === edge.to) problems.push({ message: '一条谱系边不能指向自己' })

  if (grade === 'E5_similarity_only' && INFLUENCE_TYPES.includes(edge.type)) {
    problems.push({
      message: `E5（仅相似）不能用于「${edge.type}」这类影响关系`,
      how_to: '仅发现相似时只能建立 comparable_with / analogous_to / parallel_development；要主张影响，需要 E1–E4 的证据',
    })
  }
  if (grade === 'E1_primary_explicit') {
    const hasLocator = edge.evidence.some(item => typeof item?.book_id === 'string' && item.book_id !== '' && (item.chapter_id !== undefined || item.pdf_page !== undefined || item.anchor_snippet !== undefined))
    if (!hasLocator) problems.push({ message: 'E1 需要原始文本定位（book_id + 章节/页码/引文片段）', how_to: '引用原文的段落并标出书与章节' })
  }
  if (grade === 'E2_documented_context' && edge.evidence.length === 0) {
    problems.push({ message: 'E2 需要记录史料或学术研究依据（evidence 至少一条）', how_to: '写明传播/接触的史料或研究出处' })
  }
  if (grade === 'E3_secondary_interpretation' && (typeof edge.secondary_source !== 'string' || edge.secondary_source.trim() === '')) {
    problems.push({ message: 'E3 必须记录二手研究者与出处（secondary_source）', how_to: '例如「Koopman 2008, p.341」' })
  }
  if ((grade === 'E4_reasoned_hypothesis' || grade === 'E5_similarity_only') && String(edge.note ?? '').trim().length < 20) {
    problems.push({ message: `${grade} 必须写出推理或相似点的说明（note ≥ 20 字）`, how_to: '说明为什么认为存在影响，或相似具体在哪个层面' })
  }
  if (String(edge.note ?? '').trim() === '') {
    problems.push({ message: '每条谱系边都要说明理由（note），不能只写「A 影响 B」' })
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Add one genealogy edge.
 * @param {object} context `{ root, index }`.
 * @param {object} input edge payload.
 */
export async function addEdge(context, input) {
  const { root, index } = context
  const edge = {
    edge_id: null,
    from: normalizeNode(input.from),
    to: normalizeNode(input.to),
    type: String(input.type ?? '').trim(),
    evidence_grade: String(input.evidence_grade ?? '').trim(),
    note: String(input.note ?? '').trim(),
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
    secondary_source: typeof input.secondary_source === 'string' ? input.secondary_source.trim() : null,
    time_range: typeof input.time_range === 'string' ? input.time_range.trim() : null,
    contested: input.contested === true,
    confidence: ['high', 'medium', 'low'].includes(input.confidence) ? input.confidence : 'low',
    created_at: new Date().toISOString(),
  }
  const check = checkEdge(edge)
  if (!check.ok) {
    throw new HkbError(CODES.VALIDATION_FAILED, '谱系边未通过证据规则校验', { problems: check.problems })
  }
  // Referential sanity: a book/card node must exist.
  for (const node of [edge.from, edge.to]) {
    if (node.startsWith('bk_') && index.getBook(node) === undefined) {
      throw new HkbError(CODES.SOURCE_NOT_FOUND, `节点指向不存在的书：${node}`)
    }
    if (node.startsWith('k_') && index.getItem(node) === undefined) {
      throw new HkbError(CODES.ITEM_NOT_FOUND, `节点指向不存在的知识卡：${node}`)
    }
  }

  edge.edge_id = `gen_${shortHash(`${edge.from}->${edge.to}:${edge.type}`)}`
  const file = layout(root).genealogy
  // Parallel tool calls must not clobber each other: serialize the read-modify-write.
  return withFileLock(file, async () => {
    const records = await readJsonl(file)
    const existing = records.find(record => record.edge_id === edge.edge_id)
    const next = records.filter(record => record.edge_id !== edge.edge_id)
    next.push({ ...edge, created_at: existing?.created_at ?? edge.created_at, updated_at: edge.updated_at ?? new Date().toISOString() })
    await writeJsonl(file, next)
    return { ok: true, edge, replaced: existing !== undefined, grade_meaning: EVIDENCE_GRADES[edge.evidence_grade], total_edges: next.length }
  })
}

/** List edges, optionally filtered. */
export async function listEdges(root, options = {}) {
  const records = await readJsonl(layout(root).genealogy)
  return records.filter(edge => {
    if (typeof options.grade === 'string' && edge.evidence_grade !== options.grade) return false
    if (typeof options.type === 'string' && edge.type !== options.type) return false
    return true
  })
}

/**
 * Trace a node's genealogy paths.
 *
 * Direction is read from how edges are written: an edge `A cites B` means the
 * influence flows B → A. Therefore `upstream` (来源) follows edges whose **from**
 * is the node, and `downstream` (后继) follows edges whose **to** is the node.
 *
 * @param {string} root knowledge-base root.
 * @param {object} request `{ node, direction, depth }`.
 */
export async function traceEdges(root, request) {
  const records = await readJsonl(layout(root).genealogy)
  const start = normalizeNode(request.node)
  const direction = request.direction === 'upstream' || request.direction === 'downstream' ? request.direction : 'both'
  const depth = Number.isSafeInteger(request.depth) ? Math.min(4, Math.max(1, request.depth)) : 2

  const paths = []
  const visited = new Set()
  const nextOf = node =>
    records.filter(edge =>
      direction === 'upstream' ? edge.from === node : direction === 'downstream' ? edge.to === node : edge.from === node || edge.to === node,
    )
  const walk = (node, currentPath, remaining) => {
    if (remaining === 0) return
    for (const edge of nextOf(node)) {
      const other = direction === 'upstream' ? edge.to : direction === 'downstream' ? edge.from : edge.from === node ? edge.to : edge.from
      const key = `${node}->${other}:${edge.type}`
      if (visited.has(key)) continue
      visited.add(key)
      const step = { edge_id: edge.edge_id, type: edge.type, grade: edge.evidence_grade, from: edge.from, to: edge.to, note: edge.note, contested: edge.contested === true }
      const trail = [...currentPath, step]
      paths.push({
        from: start,
        to: other,
        steps: trail,
        weakest_grade: weakestGrade(trail.map(item => item.grade)),
      })
      walk(other, trail, remaining - 1)
    }
  }
  walk(start, [], depth)
  return {
    node: start,
    direction,
    depth,
    edges: records.filter(edge => edge.from === start || edge.to === start),
    paths: paths.slice(0, 40),
    total_edges: records.length,
  }
}

/**
 * Weakest grade of a path. An empty path has no grade — returning E1 (the strongest)
 * would silently certify a path that does not exist.
 */
export function weakestGrade(grades) {
  const order = ['E1_primary_explicit', 'E2_documented_context', 'E3_secondary_interpretation', 'E4_reasoned_hypothesis', 'E5_similarity_only']
  let worst = null
  for (const grade of grades) {
    if (!order.includes(grade)) continue
    if (worst === null || order.indexOf(grade) > order.indexOf(worst)) worst = grade
  }
  return worst
}
