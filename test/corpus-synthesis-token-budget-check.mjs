/**
 * ACE output-budget checks.
 *
 * The DSH account route spends part of `maxTokens` on hidden reasoning tokens
 * before the first text delta. A stage whose budget is too small therefore
 * returns an *empty* reply (no text at all), and retrying with the identical
 * budget and prompt reproduces the failure deterministically. This suite pins
 * the retry escalation that gives such stages a second chance, and pins the
 * first-attempt behaviour so a healthy call is not changed.
 *
 *   node test/corpus-synthesis-token-budget-check.mjs
 */

import { createSuite } from './fixtures/hce-runner.mjs'
import { callJson } from '../lib/hce/corpus-synthesis/model.js'

const { check, report } = createSuite('ACE-TOKEN-BUDGET')

async function main() {
  // 1. A healthy first call keeps the caller's budget and prompt untouched.
  const seen = []
  const healthy = async (prompt, options) => {
    seen.push({ prompt, numPredict: options.numPredict })
    return JSON.stringify({ ok: true })
  }
  const first = await callJson(healthy, 'PROMPT-BODY', { maxRetries: 2, maxTokens: 4000 })
  check('healthy first call succeeds', first.ok === true && first.attempts === 1)
  check('first attempt keeps the requested budget', seen[0].numPredict === 4000, String(seen[0].numPredict))
  check('first attempt keeps the prompt verbatim', seen[0].prompt === 'PROMPT-BODY')

  // 2. Retries escalate the output budget instead of repeating it.
  seen.length = 0
  const escalated = await callJson(healthy, 'PROMPT-BODY', { maxRetries: 2, maxTokens: 4000 })
  const escalations = await (async () => {
    const rows = []
    await callJson(async (prompt, options) => {
      rows.push(options.numPredict)
      return 'not json'
    }, 'P', { maxRetries: 2, maxTokens: 4000 })
    return rows
  })()
  check('retry budgets increase monotonically', escalations.length === 3 && escalations[1] > escalations[0] && escalations[2] >= escalations[1], JSON.stringify(escalations))
  check('retry budget stays bounded', escalations.every(value => value <= 16000), JSON.stringify(escalations))

  // 3. Retries tell the model to answer directly (the worker.js precedent).
  const prompts = []
  await callJson(async (prompt) => {
    prompts.push(prompt)
    return 'not json'
  }, 'PROMPT-BODY', { maxRetries: 1, maxTokens: 4000 })
  check('retry prompt adds a "JSON only" directive', prompts[1] !== prompts[0] && /JSON/.test(prompts[1]) && prompts[1].startsWith('PROMPT-BODY'))
  check('first prompt is not rewritten', prompts[0] === 'PROMPT-BODY')

  // 4. The failure this guards: empty text because reasoning ate the budget.
  //    Same prompt, bigger budget -> usable JSON.
  const starving = async (prompt, options) => {
    if (options.numPredict < 8000) return ''
    return JSON.stringify({ recovered: true })
  }
  const recovered = await callJson(starving, 'PROMPT-BODY', { maxRetries: 2, maxTokens: 4000 })
  check('an empty reply is retried with enough budget to finish', recovered.ok === true && recovered.value.recovered === true, JSON.stringify({ ok: recovered.ok, attempts: recovered.attempts }))

  // 5. Escalation must not turn a genuinely bad reply into a success claim.
  const stillBad = await callJson(async () => '', 'PROMPT-BODY', { maxRetries: 1, maxTokens: 4000 })
  check('empty replies still fail after retries', stillBad.ok === false && stillBad.error.code === 'MODEL_INVALID_JSON')

  // 6. `direct` asks for the JSON on the first attempt (heavy-synthesis stages).
  const directSeen = []
  await callJson(async (prompt, options) => {
    directSeen.push({ prompt, numPredict: options.numPredict })
    return 'not json'
  }, 'PROMPT-BODY', { maxRetries: 0, maxTokens: 12000, direct: true })
  check('direct mode adds the directive to the first attempt', directSeen[0].prompt !== 'PROMPT-BODY' && directSeen[0].prompt.startsWith('PROMPT-BODY') && /JSON/.test(directSeen[0].prompt))
  check('direct mode keeps the requested first budget', directSeen[0].numPredict === 12000, String(directSeen[0].numPredict))

  // 7. A 12k base escalates 12k -> 24k -> 32k (cap), never unbounded.
  const heavy = []
  await callJson(async (prompt, options) => {
    heavy.push(options.numPredict)
    return 'not json'
  }, 'P', { maxRetries: 2, maxTokens: 12000, direct: true })
  check('heavy stage escalates to the 32000 ceiling', JSON.stringify(heavy) === JSON.stringify([12000, 24000, 32000]), JSON.stringify(heavy))

  // 8. The symptom actually observed on 2026-12-01: valid JSON, cut off
  //    mid-object because the reasoning left too little room. A bigger budget
  //    must turn that into a parseable object.
  const truncated = (budget) => `{"central_question":"语言学是什么","main_topics":["音系","形态"],"core_conceptions":[{"term":"语素"${budget < 32000 ? ',"explanation":"未写完' : ',"explanation":"最小的有意义的单位","source_card_refs":[]}],"source_card_refs":[]}'}`
  const truncSeen = []
  const truncRecovered = await callJson(async (prompt, options) => {
    truncSeen.push(options.numPredict)
    return truncated(options.numPredict)
  }, 'P', { maxRetries: 2, maxTokens: 12000, direct: true })
  check('a mid-object truncation is retried with more room', truncRecovered.ok === true && truncSeen.length === 3, JSON.stringify({ ok: truncRecovered.ok, budgets: truncSeen }))
  check('the recovered object keeps the real content', truncRecovered.value?.main_topics?.length === 2)

  // 9. Truncation at every budget still fails — no half-JSON is accepted.
  const alwaysTruncated = await callJson(async (prompt, options) => truncated(0), 'P', { maxRetries: 1, maxTokens: 12000, direct: true })
  check('truncated JSON is never accepted as a result', alwaysTruncated.ok === false && alwaysTruncated.error.code === 'MODEL_INVALID_JSON')

  report()
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
