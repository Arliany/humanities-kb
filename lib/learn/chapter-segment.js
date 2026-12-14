/**
 * Long-chapter segmentation and short-lived passage checkpoints.
 *
 * A chapter stays the unit of scheduling and of knowledge delivery. What changes for a
 * very long chapter is only *inside* the Worker:
 *
 *  - the learning text is cut at structural boundaries (paragraph/heading/sentence)
 *    into passages that fit one model input budget;
 *  - every passage is analysed locally (TLCM + a compact passage reading);
 *  - the same chapter Worker synthesises the chapter-level card from those local
 *    results, so a passage summary can never be presented as the chapter conclusion;
 *  - passage progress is checkpointed on disk so an interrupted chapter resumes without
 *    calling the model again for finished passages;
 *  - the checkpoint is temporary data: it is not a card, never enters the index, and is
 *    deleted after the chapter result is committed.
 *
 * Coverage is proved, not asserted: passages are contiguous slices of the exact
 * learning text, and `coverage.unprocessed_ranges` is empty only when the whole interval
 * `[0, text.length)` was assigned to a passage.
 *
 * @module humanities-kb/lib/learn/chapter-segment
 */

import path from 'node:path'
import { createHash } from 'node:crypto'
import { ensureDir, readJson, writeJson } from '../core/fsx.js'
import { layout, safePath } from '../core/paths.js'

/** Version of the segmentation/checkpoint contract. */
export const SEGMENTATION_VERSION = 'chapter-segmentation/2.0'

/** Minimum share of the budget a structural split must reach before the hard limit. */
const MIN_FILL_RATIO = 0.5

/** Stable id for a passage: same chapter, offsets and text => same id. */
function passageId(chapterId, start, end, textHash) {
  return `psg_${createHash('sha256').update(`${chapterId}|${start}|${end}|${textHash}`).digest('hex').slice(0, 16)}`
}

/** Page of a character offset using the derived view anchors, or null. */
function pageAt(anchors, offset) {
  if (!Array.isArray(anchors) || anchors.length === 0) return null
  for (const anchor of anchors) {
    if (Number.isSafeInteger(anchor?.start) && Number.isSafeInteger(anchor?.end) && offset >= anchor.start && offset < anchor.end) return anchor.pdf_page ?? null
  }
  return null
}

/** Candidate split offsets, structural first. */
function boundarySets(text) {
  const paragraph = []
  const heading = []
  const sentence = []
  const headingRe = /^#{1,6}\s+/gm
  let match
  while ((match = headingRe.exec(text)) !== null) heading.push(match.index)
  for (let at = 0; at < text.length - 1; at += 1) {
    if (text[at] === '\n' && text[at + 1] === '\n') paragraph.push(at + 2)
  }
  const sentenceRe = /[。！？!?；;]([”』」）)]*)/g
  while ((match = sentenceRe.exec(text)) !== null) sentence.push(match.index + match[0].length)
  return { paragraph, heading, sentence }
}

/** Largest candidate <= limit and > floor, or -1. */
function lastWithin(list, floor, limit) {
  let best = -1
  for (const value of list) {
    if (value <= floor) continue
    if (value > limit) break
    best = value
  }
  return best
}

/**
 * Segment a chapter's learning text into contiguous passages.
 *
 * @param {object} input `{ text, chapter_id, maxChars, anchors }`.
 * @returns {{ ok: boolean, passages: Array<object>, coverage: object, strategy: object }}
 */
export function segmentChapter(input = {}) {
  const text = String(input.text ?? '')
  const chapterId = String(input.chapter_id ?? '')
  const maxChars = Number.isSafeInteger(input.maxChars) && input.maxChars >= 500 ? input.maxChars : 6000
  const anchors = Array.isArray(input.anchors) ? input.anchors : []
  const boundaries = boundarySets(text)
  const passages = []
  let start = 0
  let hardSplits = 0
  while (start < text.length) {
    const remaining = text.length - start
    let end
    if (remaining <= maxChars) {
      end = text.length
    } else {
      const limit = start + maxChars
      const floor = start + Math.floor(maxChars * MIN_FILL_RATIO)
      end = lastWithin(boundaries.paragraph, floor, limit)
      if (end < 0) end = lastWithin(boundaries.heading, floor, limit)
      if (end < 0) end = lastWithin(boundaries.sentence, Math.min(floor, start + Math.floor(maxChars * 0.3)), limit)
      if (end < 0) {
        end = limit
        hardSplits += 1
      }
    }
    if (end <= start) end = Math.min(text.length, start + maxChars)
    const slice = text.slice(start, end)
    passages.push({
      passage_id: passageId(chapterId, start, end, createHash('sha256').update(slice).digest('hex')),
      ordinal: passages.length + 1,
      char_start: start,
      char_end: end,
      chars: slice.length,
      text_hash: createHash('sha256').update(slice).digest('hex'),
      page_start: pageAt(anchors, start),
      page_end: pageAt(anchors, Math.max(start, end - 1)),
      text: slice,
    })
    start = end
  }
  const covered = passages.reduce((sum, passage) => sum + passage.chars, 0)
  const coverage = {
    status: covered === text.length && passages.length > 0 ? 'complete' : 'partial',
    source_chars_total: text.length,
    source_chars_processed: covered,
    passage_count: passages.length,
    passage_ids: passages.map(passage => passage.passage_id),
    unprocessed_ranges: covered === text.length ? [] : [{ start: covered, end: text.length }],
    overlap_ranges: [],
  }
  return {
    ok: passages.length > 0 && coverage.status === 'complete',
    passages,
    coverage,
    strategy: {
      name: hardSplits > 0 ? 'structural_then_char' : 'structural',
      max_chars: maxChars,
      hard_char_splits: hardSplits,
      version: SEGMENTATION_VERSION,
    },
  }
}

/** Temporary checkpoint file for one chapter. */
export function passageCheckpointFile(root, bookId, chapterId) {
  return safePath(root, path.posix.join('learning-state', 'passages', String(bookId), `${String(chapterId)}.json`))
}

/** Load a matching checkpoint; a different source hash means the old one is unusable. */
export async function loadPassageCheckpoint(file, { chapterId, sourceHash, segmentationVersion = SEGMENTATION_VERSION } = {}) {
  const stored = await readJson(file).catch(() => undefined)
  if (stored === undefined || stored === null) return { schema_version: segmentationVersion, chapter_id: chapterId, source_hash: sourceHash, passages: {}, parts: {}, nlcf: {}, updated_at: null }
  if (stored.source_hash !== sourceHash || stored.chapter_id !== chapterId || stored.schema_version !== segmentationVersion) {
    return { schema_version: segmentationVersion, chapter_id: chapterId, source_hash: sourceHash, passages: {}, parts: {}, nlcf: {}, updated_at: null, discarded: true }
  }
  // `nlcf` caches each finished passage's TLCM output so an interrupted long chapter
  // does not pay for the same language-analysis calls again (§5.5 resume rule).
  return { ...stored, passages: stored.passages ?? {}, parts: stored.parts ?? {}, nlcf: stored.nlcf ?? {} }
}

/** Persist a checkpoint (bounded to the passage/part records, never full text). */
export async function savePassageCheckpoint(file, state) {
  await ensureDir(path.dirname(file))
  await writeJson(file, { ...state, updated_at: new Date().toISOString() })
}

/** Remove a checkpoint after the chapter result is committed. */
export async function clearPassageCheckpoint(file) {
  const { rm } = await import('node:fs/promises')
  await rm(file, { force: true }).catch(() => {})
}

/**
 * Render the local-analysis material for the chapter-level synthesis prompt.
 * The block contains per-passage summaries and verified anchors, never the full text.
 *
 * Budget behaviour (2.0.1 repair): when the per-passage detail does not fit, the
 * function must not simply cut the tail. It keeps a coverage directory for *every*
 * passage (ordinal, offsets, page, status) plus all middle-layer summaries, then fits
 * as much detail as the budget allows. The caller gets `truncated` and the omitted
 * passage ids so the chapter card and the log can say the synthesis material was
 * incomplete instead of presenting a truncated tail as fully read (§5.4/§5.6).
 *
 * @param {Array<object>} passages segmentation passages.
 * @param {object} state checkpoint state.
 * @param {object} [options] `{ maxChars, partSummaries }`.
 * @returns {{ text: string, truncated: boolean, omitted_passage_ids: string[], covered_passage_ids: string[], failed_passage_ids: string[] }}
 */
export function passageMaterial(passages, state, options = {}) {
  const maxChars = Number.isSafeInteger(options.maxChars) ? options.maxChars : 14000
  const covered = []
  const failed = []
  const blocks = []
  const indexLines = []
  for (const passage of passages) {
    const record = state.passages?.[passage.passage_id]
    const location = `offset ${passage.char_start}-${passage.char_end}${passage.page_start === null ? '' : `｜p.${passage.page_start}${passage.page_end === passage.page_start ? '' : `-${passage.page_end}`}`}`
    const status = record === undefined ? 'missing' : record.status
    if (record?.status === 'done') covered.push(passage.passage_id)
    else if (record !== undefined) failed.push(passage.passage_id)
    indexLines.push(`- 段落 ${passage.ordinal}/${passages.length}｜${location}｜状态=${status}`)
    const lines = [`【段落 ${passage.ordinal}/${passages.length}｜${location}｜状态=${status}】`]
    if (record?.status === 'done') {
      if (record.summary) lines.push(`摘要：${record.summary}`)
      if ((record.key_claims ?? []).length > 0) lines.push(`关键主张：${record.key_claims.slice(0, 4).join('；')}`)
      if ((record.concepts ?? []).length > 0) lines.push(`概念用法：${record.concepts.slice(0, 3).join('；')}`)
      if ((record.tensions ?? []).length > 0) lines.push(`张力/转折：${record.tensions.slice(0, 3).join('；')}`)
      if ((record.evidence ?? []).length > 0) {
        lines.push('可核引文：')
        for (const evidence of record.evidence.slice(0, 3)) lines.push(`- ${evidence.anchor_snippet}`)
      }
    } else if (record !== undefined) {
      lines.push(`本段局部分析未完成（${record.reason ?? '模型未返回可用结果'}）：不得假装读过该段。`)
    } else {
      lines.push('本段局部分析缺失：不得假装读过该段。')
    }
    blocks.push(lines.join('\n'))
  }
  const partSummaries = Array.isArray(options.partSummaries) ? options.partSummaries : []
  const partsBlock = partSummaries.length === 0
    ? ''
    : `=== 分段中间汇总（更粗粒度的整体线索） ===\n${partSummaries.map(part => `- ${part}`).join('\n')}`
  const detailText = blocks.join('\n\n')
  const full = partsBlock === '' ? detailText : `${detailText}\n\n${partsBlock}`
  if (full.length <= maxChars) {
    return { text: full, truncated: false, omitted_passage_ids: [], covered_passage_ids: covered, failed_passage_ids: failed }
  }
  // Over budget: keep the whole coverage directory + all middle summaries, and only as
  // much per-passage detail as fits. The tail is *summarised*, never silently dropped.
  const head = [
    partsBlock,
    '=== 全部段落覆盖目录（本次详细材料超预算；带摘要的段落才有细节，目录中的段落不得当作未读） ===',
    ...indexLines,
  ].filter(segment => segment !== '').join('\n\n')
  const kept = []
  const omitted = []
  if (head.length >= maxChars) {
    // Pathological case (hundreds of passages): keep the directory tail visible by
    // cutting the middle of the directory itself, and say so.
    const room = Math.max(200, maxChars - 200)
    const text = `${head.slice(0, room)}\n（段落目录本身超过预算，已截断；不得据此声称已读完未列出的段落。）`
    return { text, truncated: true, omitted_passage_ids: passages.map(passage => passage.passage_id), covered_passage_ids: covered, failed_passage_ids: failed }
  }
  let budget = maxChars - head.length
  for (const [at, block] of blocks.entries()) {
    if (block.length + 2 <= budget) {
      kept.push(block)
      budget -= block.length + 2
    } else {
      omitted.push(passages[at].passage_id)
    }
  }
  const note = `（分段材料超出 ${maxChars} 字预算：已保留全部段落目录与中层汇总；${omitted.length} 段只有目录、没有详细摘要，不得把那几段当作已细读，也不得编造其内容。）`
  const text = [head, kept.join('\n\n'), note].filter(segment => segment !== '').join('\n\n')
  return { text, truncated: true, omitted_passage_ids: omitted, covered_passage_ids: covered, failed_passage_ids: failed }
}

export const _internal = { pageAt, boundarySets, passageId, lastWithin }
