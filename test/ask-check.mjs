/**
 * Knowledge-answer checks.
 *
 * A model-free harness: cards and one claim go into a throwaway knowledge base, a
 * fake chat function stands in for the LLM, and the assertions are about what the
 * module promises — evidence is retrieved, claims carry their status, answers cite
 * evidence, and a question with no material is reported as a gap instead of being
 * answered from thin air.
 *
 *   node test/ask-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { saveCard } from '../lib/knowledge/store.js'
import { saveClaim } from '../lib/epistemic/store.js'
import { normalizeConfig } from '../lib/core/config.js'
import { askKnowledge, buildAnswerPrompt, tokens } from '../lib/knowledge/ask.js'

const root = path.join(os.tmpdir(), `hkb-ask-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const index = await openIndex(root)
  const config = normalizeConfig({})
  const context = { root, index, config }

  const card = await saveCard(context, {
    type: 'concept', title: '功绩主体', body: '## 语境定义\n功绩主体指把外部要求内化为自我要求的行动者。\n## 概念边界\n它不同于被外部规训的主体：压迫来自自身。\n## 理论功能\n用它解释当代过载与倦怠的生成机制。\n## 适用范围\n限于绩效社会中以自我实现为规范的情境。\n',
    book_ids: ['bk_demo'], chapter_ids: ['ch_demo'], evidence: [{ book_id: 'bk_demo', chapter_id: 'ch_demo', pdf_page: 7 }],
    confidence: 'medium', confidence_reason: '单书自述',
  })
  check('card saved', card.ok === true, card.item_id)

  const claim = await saveClaim(context, {
    claim_text: '功绩主体的自我剥削最终导向倦怠', claim_type: 'causal', speaker_status: 'author_explicit',
    epistemic_status: 'provisionally_supported', modality: 'probabilistic', confidence: 'medium',
    confidence_reason: '单书自述，未做因果识别', evidence_links: [{ book_id: 'bk_demo', chapter_id: 'ch_demo', pdf_page: 7 }],
  })
  check('claim saved', typeof claim.claim?.claim_id === 'string', claim.claim?.claim_id)

  check('tokenizer keeps CJK bigrams and latin words', tokens('功绩主体 agency').includes('功绩') && tokens('功绩主体 agency').includes('agency'))

  // 1. A matching question finds evidence and a grounded answer.
  const answer = await askKnowledge(context, {
    question: '功绩主体的自我剥削为什么会导致倦怠？',
    synthesize: true,
    useVector: false,
    chat: async prompt => {
      check('prompt carries the evidence block', prompt.includes('[E1]'))
      check('prompt states the no-evidence rule', prompt.includes('证据不足'))
      return '结论：自我剥削导致倦怠 [E1]。依据：主体把外部要求内化为自我要求。'
    },
    modelLabel: 'test:fake',
  })
  check('evidence retrieved', answer.evidence_count > 0, `${answer.evidence_count} items`)
  check('coverage sufficient-ish', ['sufficient', 'thin'].includes(answer.coverage), answer.coverage)
  check('answer cites evidence', typeof answer.answer === 'string' && answer.answer.includes('[E1]'), answer.answer)
  check('claims attached with status', answer.claims.length > 0 && answer.claims[0].epistemic_status === 'provisionally_supported', answer.claims[0]?.epistemic_status)

  // 2. A question with no matching material must report a gap, not answer.
  let answered = false
  const miss = await askKnowledge(context, {
    question: '量子色动力学的渐近自由与夸克禁闭如何统一？',
    synthesize: true,
    useVector: false,
    chat: async () => { answered = true; return '这是不该出现的回答' },
  })
  check('no evidence means no answer', miss.answer === null, String(miss.answer_note ?? ''))
  check('no model call without evidence', answered === false)
  check('gap is explicit', typeof miss.gap === 'string' && miss.gap.length > 10)

  // 3. synthesize=false returns evidence only.
  const raw = await askKnowledge(context, { question: '功绩主体是什么？', synthesize: false, useVector: false })
  check('evidence-only mode', raw.answer === null && raw.evidence_count > 0)

  // 4. Prompt builder marks unresolved claims as unresolved.
  const prompt = buildAnswerPrompt('问题', [{ ref: 'E1', kind: 'knowledge_card', chapter_id: null, text: '证据文本' }], [{ claim_text: '不可判定的主张', claim_type: 'normative', epistemic_status: 'undetermined_or_unclassifiable', modality: 'possible', uncertainty_reason: '缺材料' }])
  check('prompt forwards uncertainty', prompt.includes('undetermined_or_unclassifiable') && prompt.includes('缺材料'))

  index.close?.()
}

await main()
  .catch(error => check('ask suite completed', false, String(error?.stack ?? error).slice(0, 300)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nASK ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
