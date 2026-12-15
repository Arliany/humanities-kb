/**
 * Content-token helpers shared by knowledge answers and conception retrieval.
 *
 * Question boilerplate ("如何 / 解释 / 关系 / 影响 …") carries almost no topical
 * signal. Keeping the generic-token list and filter in one small module avoids
 * the answer pipeline depending on the HCE retrieval module for tokenization
 * while both layers still apply the same rule.
 *
 * @module humanities-kb/lib/knowledge/content-tokens
 */

import { tokens } from './tokenize.js'

/**
 * Function words and question boilerplate that must never make a conception
 * topic-relevant on their own. Kept as CJK bigrams because the tokenizer emits
 * bigrams; latin boilerplate is included too.
 */
export const GENERIC_TOKENS = new Set([
  '如何', '何为', '什么', '怎么', '怎样', '为何', '为什', '是否', '能否', '可以', '可能',
  '应该', '需要', '以及', '或者', '但是', '如果', '因为', '所以', '由于', '因此', '从而',
  '对于', '关于', '这个', '那个', '这些', '那些', '一个', '一种', '一些', '我们', '你们',
  '他们', '它们', '进行', '通过', '已经', '还是', '就是', '不是', '没有', '并且', '而且',
  '问题', '解释', '关系', '影响', '作用', '意义', '理论', '研究', '分析', '讨论', '概念',
  '形成', '产生', '导致', '发展', '过程', '方面', '方式', '之间', '其中', '主要', '基本',
  '简要', '说明', '指出', '比较', '区别', '联系', '怎么样', '何以', '什么样', '有关',
  '它', '的', '了', '是', '在', '和', '与', '及', '或', '被', '把',
  'how', 'what', 'why', 'which', 'when', 'where', 'who', 'does', 'do', 'is', 'are', 'the',
  'and', 'or', 'of', 'in', 'to', 'for', 'with', 'about', 'relation', 'relationship', 'explain',
])

/** Whether one token carries topical signal. */
export function isContentToken(token) {
  const text = String(token ?? '').trim().toLowerCase()
  if (text === '') return false
  if (GENERIC_TOKENS.has(text)) return false
  // Pure digits/punctuation are not topical signals (use Unicode categories so
  // CJK characters are not treated as "non-word").
  if (/^[\p{P}\p{S}\d\s]+$/u.test(text)) return false
  return true
}

/** Only the tokens that count as topical content after generic-word filtering. */
export function extractContentTokens(text) {
  return tokens(text).filter(isContentToken)
}
