/**
 * CJK-aware tokenization for full-text indexing.
 *
 * SQLite's `unicode61` tokenizer keeps a whole run of Han characters as one
 * token, so "异化理论" would never match a query for "异化". The index therefore
 * stores a derived token stream: Han runs become overlapping bigrams (plus the
 * single character when the run is one character long), while Latin/Cyrillic
 * words stay whole and lowercase. Original text is kept separately for display,
 * so nothing is lost — this stream is only for matching.
 *
 * @module humanities-kb/lib/search/tokenize
 */

const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/
const WORD = /[\p{L}\p{N}]/u

/**
 * Split text into searchable tokens.
 * @param {string} input source text.
 * @returns {string[]} tokens in source order.
 */
export function tokenize(input) {
  const text = String(input ?? '').normalize('NFKC').toLowerCase()
  const tokens = []
  let word = ''
  let han = ''
  const flushWord = () => {
    if (word !== '') {
      tokens.push(word)
      word = ''
    }
  }
  const flushHan = () => {
    if (han === '') return
    if (han.length === 1) tokens.push(han)
    else for (let i = 0; i < han.length - 1; i += 1) tokens.push(han.slice(i, i + 2))
    han = ''
  }
  for (const char of text) {
    if (HAN.test(char)) {
      flushWord()
      han += char
      continue
    }
    flushHan()
    if (WORD.test(char)) {
      word += char
      continue
    }
    flushWord()
  }
  flushWord()
  flushHan()
  return tokens
}

/** Token stream joined for the FTS column. */
export function tokenStream(input) {
  return tokenize(input).join(' ')
}

/**
 * Build a safe FTS5 MATCH expression from free-form user text.
 *
 * Tokens are OR-joined: for CJK bigrams an AND join makes a three-word question
 * match almost nothing, while bm25 still ranks documents that hit more terms
 * higher. Each token is quoted so FTS5 operators in user text are inert.
 */
export function matchExpression(query) {
  const tokens = tokenize(query)
  if (tokens.length === 0) return undefined
  const unique = [...new Set(tokens)].slice(0, 32)
  return unique.map(token => `"${token.replace(/"/g, '""')}"`).join(' OR ')
}

/** Simple term bag used by the dependency-free fallback scorer. */
export function termBag(input) {
  const counts = new Map()
  for (const token of tokenize(input)) counts.set(token, (counts.get(token) ?? 0) + 1)
  return counts
}
