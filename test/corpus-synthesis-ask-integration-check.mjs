/**
 * ACE ↔ hkb_ask integration checks: the workspace is retrieved by relevance
 * (never wholesale), the answer prompt separates card evidence from AI synthesis,
 * a missing/corrupt workspace leaves the old answer path untouched, and feedback
 * revisions are visible to later retrieval.
 *
 *   node test/corpus-synthesis-ask-integration-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat, waitForAceJob } from './fixtures/ace-fixture.mjs'
import { submitSynthesisJob } from '../lib/hce/corpus-synthesis/runner.js'
import { readCurrent } from '../lib/hce/corpus-synthesis/workspace-store.js'
import { retrieveConceptions } from '../lib/hce/corpus-synthesis/retrieval.js'
import { askKnowledge, buildAnswerPrompt } from '../lib/knowledge/ask.js'
import { applySynthesisFeedback } from '../lib/hce/corpus-synthesis/feedback.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('ACE-ASK')

async function main() {
  const fixture = await createAceFixture()
  try {
    const ace = createAceChat(fixture)
    const job = await submitSynthesisJob({ root: fixture.root, config: fixture.config, chat: ace.chat }, { mode: 'full', max_workers: 2, max_retries: 0 })
    await waitForAceJob(fixture.root, job.job_id, { timeoutMs: 60000, pollMs: 30 })
    const current = await readCurrent(fixture.root)
    check('workspace exists for ask integration', current !== undefined && current.conceptions.length === 3)

    const related = await retrieveConceptions(fixture.root, '制度如何塑造主体能动性？', { limit: 4 })
    check('related question retrieves conceptions', related.available === true && related.items.length >= 1, JSON.stringify(related.items.map(item => item.title)))
    check('retrieval carries stable ids and source refs', related.items.every(item => /^cc_[a-f0-9]{12}$/.test(item.conception_id) && Array.isArray(item.source_card_refs)))
    const unrelated = await retrieveConceptions(fixture.root, '量子色动力学的渐近自由与夸克禁闭', { limit: 4 })
    check('unrelated question does not inject conceptions', unrelated.items.length === 0, JSON.stringify(unrelated.items.map(item => item.title)))
    check('retrieval is bounded', related.items.length <= 4)

    // The bundle exposes both kinds of material and the prompt keeps them separate.
    const bundle = await askKnowledge(fixture.context, { question: '制度如何塑造主体能动性？', synthesize: false, useVector: false })
    check('ask bundle carries the conception workspace', bundle.conception_workspace?.available === true && bundle.conception_workspace.version === 1)
    check('ask bundle carries retrieved conceptions', Array.isArray(bundle.conceptions) && bundle.conceptions.length >= 1)
    const prompt = buildAnswerPrompt(bundle.question, bundle.evidence, bundle.claims, bundle.conceptions)
    check('answer prompt separates AI synthesis from evidence', prompt.includes('整体观念工作区') && prompt.includes('[S1]') && prompt.includes('不是原文证据') && prompt.includes('[E1]'))
    const emptyPrompt = buildAnswerPrompt('问题', [{ ref: 'E1', kind: 'knowledge_card', chapter_id: null, text: '证据' }], [], [])
    check('prompt without conceptions says so explicitly', emptyPrompt.includes('没有与本问题匹配的整体观念'))

    // A real answer call sees the workspace but is still told evidence comes first.
    let sawWorkspace = false
    const answered = await askKnowledge(fixture.context, {
      question: '绩效主体为什么会倦怠？',
      synthesize: true,
      useVector: false,
      chat: async text => {
        sawWorkspace = text.includes('整体观念工作区') && text.includes('[S')
        return '结论：绩效内化导致倦怠 [E1]；工作性整体观念另见 [S1]。'
      },
      modelLabel: 'test:fake',
    })
    check('model receives the workspace section only when relevant', sawWorkspace === true || answered.conceptions.length === 0)
    check('answer still cites card evidence', typeof answered.answer === 'string' && answered.answer.includes('[E1]'))
    check('unrelated answer path is unchanged', (await askKnowledge(fixture.context, { question: '量子色动力学与夸克禁闭', synthesize: true, useVector: false, chat: async () => 'SHOULD NOT RUN' })).answer === null)

    // Feedback revision is visible to later retrieval.
    const target = current.conceptions.find(conception => conception.title === '制度与能动性的双向构成')
    const applied = await applySynthesisFeedback({ root: fixture.root, config: fixture.config, chat: createAceChat(fixture).chat }, {
      operation: 'apply',
      feedback: '补充主体抵抗的维度。',
      target_id: target.conception_id,
    })
    check('feedback applies before re-retrieval', applied.ok === true && applied.version === 2)
    const afterFeedback = await retrieveConceptions(fixture.root, '制度 能动性 抵抗', { limit: 4 })
    const revised = afterFeedback.items.find(item => item.conception_id === target.conception_id)
    check('later retrieval returns the revised version', revised !== undefined && revised.version === 2 && revised.statement.includes('抵抗'), JSON.stringify(revised && { version: revised.version }))
    check('retrieval reports the current workspace version', afterFeedback.version === 2)

    // Corrupt workspace must not break the old ask path.
    await fs.writeFile(layout(fixture.root).aceWorkspaceCurrent, '{ this is not json', 'utf8')
    const corrupt = await askKnowledge(fixture.context, { question: '制度如何塑造主体能动性？', synthesize: false, useVector: false })
    check('corrupt workspace leaves ask usable', Array.isArray(corrupt.evidence) && corrupt.evidence.length >= 0)
    check('corrupt workspace is reported as unavailable', corrupt.conception_workspace?.available === false, JSON.stringify(corrupt.conception_workspace))
    check('corrupt workspace injects no conceptions', (corrupt.conceptions ?? []).length === 0)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('ask integration suite completed', false, describeError(error)))
  .finally(() => report())
