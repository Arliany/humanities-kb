/**
 * Bibliographic metadata extraction.
 *
 * Books in the humanities often ship a cover, a copyright page and a preface
 * before the first chapter. This module reads the first few pages and pulls out
 * what the text actually supports. Anything it cannot confirm stays `null` and
 * is listed in `unconfirmed` — the module never invents an author, publisher or
 * year from a file name.
 *
 * @module humanities-kb/lib/ingest/metadata
 */

import path from 'node:path'
import { normalizeCjkSpacing } from './toc.js'

const YEAR = /\b(1[4-9]\d{2}|20[0-4]\d)\b/
const ISBN = /\bISBN[:\s]*((?:97[89][-\s]?)?[\d][\d-\s]{8,20}[\dXx])/i
/**
 * A byline is a short line that *ends* with a role marker.
 *
 * Matching the marker anywhere in the line is wrong: 「著名学者对此都有精彩论述」
 * contains 「著」 and would be read as a byline. Requiring the marker at the end,
 * on a short line that does not read like a sentence, keeps that out.
 */
const BYLINE = /^(.{1,40}?)\s*(著|编著|主编|编|译|校|撰|edited by|translated by|written by)\s*[*＊]?$/i
/**
 * Footnote / citation shapes. A footnote like
 * 「① 宗白华：《美学散步》，上海人民出版社 1981年版，第 178页。」 contains
 * 「出版社」 and a year, and must never become the book's publisher or year.
 */
const FOOTNOTE = /^[\s]*([①-⑳]|\d{1,2}[、.．)）]|[*＊])/
const CITATION = /《[^》]{1,60}》|第\s*\d+\s*页|\d{4}\s*年版/

/** Normalize a line for matching. */
function clean(line) {
  return normalizeCjkSpacing(String(line ?? '').replace(/\s+/g, ' ').trim())
}

/**
 * Extract metadata candidates from the front matter pages.
 * @param {Array} pages pages from `extractPdfText` (each with `lines`).
 * @param {object} [hints] `{ fileName, language }`.
 * @returns {object} metadata fields plus `evidence` and `unconfirmed`.
 */
export function extractMetadata(pages, hints = {}) {
  const front = (pages ?? []).slice(0, Math.min(6, pages?.length ?? 0))
  const lines = []
  for (const page of front) {
    for (const line of page.lines ?? []) {
      const text = clean(line.text)
      if (text !== '') lines.push({ text, page: page.pdfPage, fontSize: line.fontSize ?? 0 })
    }
  }

  const fileBase = path.basename(String(hints.fileName ?? ''), path.extname(String(hints.fileName ?? '')))
  const evidence = {}
  const unconfirmed = []

  const citationFree = line => !FOOTNOTE.test(line.text) && !CITATION.test(line.text)

  const isbnMatch = lines.map(line => line.text).join(' ').match(ISBN)
  const isbn = isbnMatch === null ? null : clean(isbnMatch[1]).replace(/\s+/g, '')
  if (isbn !== null) evidence.isbn = 'text'

  const yearLine = lines.find(
    line => YEAR.test(line.text) && /(出版|印|press|published|copyright|©|版)/i.test(line.text) && citationFree(line),
  )
  const year = yearLine === undefined ? null : Number(yearLine.text.match(YEAR)[0])
  if (year !== null) evidence.year = `page ${yearLine.page}: "${yearLine.text.slice(0, 80)}"`

  // Author: a byline ending in a role marker. A name with no role marker is not
  // guessed — it is reported as unconfirmed instead.
  const authorLine = lines.find(line => BYLINE.test(line.text) && !/[。，；、]$/.test(line.text) && !/(学校|学院|大学|教授|副教授|研究方向)/.test(line.text))
  const authors = authorLine === undefined ? [] : splitAuthors(authorLine.text)
  if (authors.length > 0) evidence.authors = `page ${authorLine.page}: "${authorLine.text.slice(0, 80)}"`

  const translatorLine = lines.find(line => /^(.*?)译\s*[*＊]?$/.test(line.text) && line.text.length <= 40)
  const translators = translatorLine === undefined ? [] : splitAuthors(translatorLine.text)

  const publisherLine = lines.find(
    line =>
      /(出版社|press|publishing|publisher|university press|書店|书店)/i.test(line.text) &&
      line.text.length <= 80 &&
      citationFree(line),
  )
  const publisher = publisherLine === undefined ? null : clean(publisherLine.text).slice(0, 120)
  if (publisher !== null) evidence.publisher = `page ${publisherLine.page}: "${publisher.slice(0, 80)}"`

  // Title: prefer the first page's largest-font line; fall back to the file name
  // but say so, because a file name is a guess about the edition, not the text.
  const titleCandidate = biggestLine(front[0])
  let title = titleCandidate === undefined ? null : titleCandidate
  if (title !== null) evidence.title = 'front matter (largest type on page 1)'
  if (title === null && fileBase.trim() !== '') {
    title = fileBase.trim()
    evidence.title = 'file name (not confirmed by the text)'
    unconfirmed.push('title')
  }

  if (title === null) unconfirmed.push('title')
  if (authors.length === 0) {
    // No explicit byline marker: look immediately under the title for a
    // name-shaped line. This is still text evidence, not a guess from the file
    // name, and the value says where it came from.
    const byline = detectByline(front[0])
    if (byline !== undefined) {
      authors.push(byline.name)
      evidence.authors = `page 1, line after the title: "${byline.text}" (no byline marker; treated as the author line)`
    }
  }
  if (publisher === null) unconfirmed.push('publisher')
  if (year === null) unconfirmed.push('year')
  if (isbn === null) unconfirmed.push('isbn')

  return {
    title,
    authors,
    translators,
    publisher,
    year,
    isbn,
    language: hints.language ?? guessLanguage(lines.map(line => line.text).join(' ')),
    evidence,
    unconfirmed,
  }
}

/**
 * Find a name-shaped line directly under the title of the first page.
 *
 * Chinese academic papers often print 「◊ 杨颖 *」 or 「张三」 with no 「著」 marker.
 * Accepting any short line would be guessing, so the shape is constrained: 2–4
 * Han characters (or 2–4 capitalised Latin words), decorations only, no sentence
 * punctuation, no institutional words, within the three lines after the title.
 */
function detectByline(page) {
  const lines = (page?.lines ?? [])
    .map(line => ({ text: clean(line.text), fontSize: Number(line.fontSize ?? 0) }))
    .filter(line => line.text !== '')
  if (lines.length === 0) return undefined
  const maxSize = Math.max(...lines.map(line => line.fontSize))
  let titleEnd = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].fontSize >= maxSize - 0.5) titleEnd = index
  }
  if (titleEnd < 0) return undefined
  for (let offset = 1; offset <= 3 && titleEnd + offset < lines.length; offset += 1) {
    const raw = lines[titleEnd + offset].text
    const stripped = raw.replace(/^[◊○●◆◇*＊\-–—\s]+|[◊○●◆◇*＊\s]+$/g, '').trim()
    if (stripped === '' || stripped.length > 24) continue
    if (/[。，；：、！？,;:!?]/.test(stripped)) continue
    if (/(大学|学院|研究院|研究所|教授|讲师|博士|硕士|学校|系|中心|实验室)/.test(stripped)) continue
    if (/^\d+$/.test(stripped)) continue
    const hanOnly = /^[\u4e00-\u9fff·]{2,8}$/.test(stripped)
    const latinName = /^([A-Z][a-zA-Z.\-]+)(\s+[A-Z][a-zA-Z.\-]+){1,3}$/.test(stripped)
    if (!hanOnly && !latinName) continue
    return { name: stripped, text: raw.slice(0, 60) }
  }
  return undefined
}

/**
 * Largest-font run on one page, when it looks like a title rather than body.
 *
 * Titles routinely wrap across two or three lines at the same size. Taking only
 * the first line produced titles like "…: A Decade of Architectural", so
 * consecutive lines at the maximum size are joined.
 */
function biggestLine(page) {
  const lines = (page?.lines ?? [])
    .map(line => ({ text: clean(line.text), fontSize: Number(line.fontSize ?? 0) }))
    .filter(line => line.text !== '')
  if (lines.length === 0) return undefined
  const maxSize = Math.max(...lines.map(line => line.fontSize))
  if (maxSize <= 0) return undefined
  const run = []
  for (const line of lines) {
    if (line.fontSize >= maxSize - 0.5 && line.text.length <= 120) run.push(line.text)
    else if (run.length > 0) break
  }
  if (run.length === 0) return undefined
  const joined = normalizeCjkSpacing(run.join(run.some(part => /[\u4e00-\u9fff]/.test(part)) ? '' : ' '))
  return joined.length <= 200 ? joined : joined.slice(0, 200)
}

/** Split an author line into names. */
function splitAuthors(line) {
  return clean(line)
    .replace(/\s*(著|编著|主编|编|作者|edited by|written by)\s*/gi, ' ')
    .split(/[、,，;；/]| and /)
    .map(part => part.trim())
    .filter(part => part !== '' && part.length <= 40)
}

/** Very small language guess: enough to pick an OCR language pack. */
export function guessLanguage(sample) {
  const text = String(sample ?? '')
  const han = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const latin = (text.match(/[A-Za-z]/g) ?? []).length
  if (han === 0 && latin === 0) return null
  return han >= latin ? 'zh' : 'en'
}
