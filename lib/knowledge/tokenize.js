/**
 * CJK bigram + latin word tokenizer shared by knowledge answers and the
 * overall-conception retrieval.
 *
 * It lives in its own module so the conception workspace can be searched without
 * importing the answer pipeline (and creating a cycle).
 *
 * @module humanities-kb/lib/knowledge/tokenize
 */

/** CJK bigrams + latin words, enough for scoring without a tokenizer dependency. */
export function tokens(text) {
  const source = String(text ?? '').toLowerCase()
  const out = new Set()
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) out.add(run.slice(index, index + 2))
    if (run.length === 1) out.add(run)
  }
  for (const word of source.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) out.add(word)
  return [...out]
}
