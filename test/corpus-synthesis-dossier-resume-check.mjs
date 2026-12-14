/**
 * Hierarchical dossier resume checks: seeded parts are reused, a failed node is
 * retried alone, pause stops at a safe checkpoint, and no completed node is paid
 * for twice.
 *
 *   node test/corpus-synthesis-dossier-resume-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import {
  planDossierLeaves,
  orderBookChapters,
  orderBookBatches,
  buildHierarchicalBookDossier,
  readParts,
  canReusePart,
} from '../lib/hce/corpus-synthesis/hierarchical.js'
import { ModelBudget, loadPromptTemplate } from '../lib/hce/corpus-synthesis/model.js'
import { ACE_PROMPTS, ACE_DOSSIER_STRATEGY_VERSION } from '../lib/hce/corpus-synthesis/constants.js'

const { check, report } = createSuite('ACE-DOSSIER-RESUME')

const BOOK = 'bk_resume_01'

/** 2 chapters × 4 batches × 2 cards, digests large enough to force splitting. */
function makeCorpus() {
  const chapters = []
  const cards = []
  const batches = []
  for (let chapter = 1; chapter <= 2; chapter += 1) {
    const chapterId = `${BOOK}_ch${chapter}`
    chapters.push({ book_id: BOOK, chapter_id: chapterId, title: `第${chapter}章`, ordinal: chapter })
    for (let batch = 1; batch <= 4; batch += 1) {
      const batchCards = [1, 2].map(card => {
        const cardId = `k_${chapter}${batch}${card}`
        cards.push({ card_id: cardId, type: 'concept', title: cardId, book_ids: [BOOK], chapter_ids: [chapterId], review_status: 'passed', chars: 3000, fingerprint: `fp_${cardId}`, has_body: true })
        return { card_id: cardId, part_index: 1, part_total: 1, chars: 3000, fingerprint: `fp_${cardId}` }
      })
      batches.push({
        stage: 'batch',
        batch_key: `batch_${chapter}_${batch}`,
        book_id: BOOK,
        book_title: '恢复测试书',
        chapter_id: chapterId,
        chapter_title: `第${chapter}章`,
        cards: batchCards,
        main_topics: Array.from({ length: 8 }, (_, index) => `主题${index}-${'理论争论'.repeat(20)}`),
        core_concepts: Array.from({ length: 8 }, (_, index) => ({ term: `概念${index}`, explanation: '解释'.repeat(100), source_card_refs: [batchCards[0].card_id] })),
        propositions: Array.from({ length: 6 }, (_, index) => ({ statement: `命题${index}-${'论证'.repeat(30)}`, source_card_refs: [batchCards[0].card_id] })),
        explanatory_relations: [],
        connectable_topics: [],
        unresolved: [],
        source_card_refs: batchCards.map(card => card.card_id),
      })
    }
  }
  return {
    inventory: {
      schema_version: 'ace-inventory/1.0.0',
      books: [{ book_id: BOOK, title: '恢复测试书', discipline: 'literature', chapter_count: 2, card_count: cards.length }],
      chapters,
      cards,
      counts: { books_total: 1, chapters_total: 2, cards_total: cards.length },
    },
    batches,
  }
}

/** Fake model that answers every dossier stage; `shouldFail` can veto one call. */
function makeChat(shouldFail = () => false) {
  const calls = []
  const chat = async prompt => {
    const stage = /^ACE_STAGE:([a-z_]+)/.exec(prompt)?.[1] ?? 'unknown'
    calls.push({ stage, prompt })
    if (shouldFail(stage, prompt, calls)) return 'not json'
    const ids = [...new Set([...String(prompt).matchAll(/"(k_[0-9]+)"/g)].map(match => match[1]))]
    return JSON.stringify({
      central_question: '恢复测试的问题域',
      main_topics: ['主题一'],
      core_conceptions: [{ term: '概念甲', explanation: '说明', source_card_refs: ids.slice(0, 1) }],
      key_concepts: [],
      arguments: [{ statement: '一个论证', source_card_refs: ids.slice(0, 1) }],
      explanatory_patterns: [],
      relations_to_other_topics: [],
      tensions: ['保留的冲突'],
      open_questions: [],
    })
  }
  return { chat, calls }
}

const controls = (state = {}) => ({
  signal: undefined,
  cancelled: () => state.cancelled === true,
  paused: () => state.paused === true,
  onProgress: async () => { state.progress = (state.progress ?? 0) + 1 },
})

const options = { dossier_max_input_chars: 9000, max_workers: 1, max_retries: 1, model_timeout_ms: 1000, max_model_calls: 200, dossier_max_merge_depth: 6 }

async function main() {
  const { inventory, batches } = makeCorpus()
  const book = { book_id: BOOK, title: '恢复测试书', discipline: 'literature' }
  const ordered = orderBookBatches(inventory, BOOK, batches)
  const chapters = orderBookChapters(inventory, BOOK)
  const byChapter = new Map()
  for (const record of ordered) {
    if (!byChapter.has(record.chapter_id)) byChapter.set(record.chapter_id, [])
    byChapter.get(record.chapter_id).push(record)
  }
  const processed = new Set(batches.flatMap(record => record.cards.map(card => card.card_id)))
  const coverage = { source_card_count: processed.size, processed_card_count: processed.size, failed_card_count: 0, coverage_ratio: 1 }
  const template = await loadPromptTemplate(ACE_PROMPTS.dossier_part)
  const plan = planDossierLeaves({ book, coverage, chapters, byChapter, template, budget: options.dossier_max_input_chars })
  check('the corpus needs several leaves', plan.leaves.length >= 3, `${plan.leaves.length}`)

  // --- A. A completed node already on disk is not paid for again ----------
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-resume-a-'))
  const partsA = path.join(dirA, 'book-dossier-parts.jsonl')
  const seedLeaf = plan.leaves[0]
  await fs.writeFile(partsA, `${JSON.stringify({
    schema_version: 'ace-book-dossier-part/1.0.0',
    node_id: seedLeaf.node_id,
    book_id: BOOK,
    book_title: book.title,
    level: 1,
    node_kind: 'chapter_segment',
    chapter_ids: seedLeaf.chapter_ids,
    chapter_titles: seedLeaf.chapter_titles,
    segment_index: seedLeaf.segment_index,
    segment_total: seedLeaf.segment_total,
    batch_keys: seedLeaf.batch_keys,
    child_node_ids: [],
    source_card_refs: seedLeaf.card_ids,
    source_card_count: seedLeaf.card_ids.length,
    input_fingerprint: seedLeaf.input_fingerprint,
    strategy_version: ACE_DOSSIER_STRATEGY_VERSION,
    generation_status: 'completed',
    result: { central_question: '已完成的片段', main_topics: ['旧主题'], core_conceptions: [], key_concepts: [], arguments: [], explanatory_patterns: [], relations_to_other_topics: [], tensions: [], open_questions: [], source_card_refs: seedLeaf.card_ids },
    warnings: [],
    model_calls: 1,
    updated_at: '2026-01-01T00:00:00.000Z',
  })}\n`, 'utf8')
  const chatA = makeChat()
  const resultA = await buildHierarchicalBookDossier({
    chat: chatA.chat, book, inventory, batches, options, controls: controls(), budget: new ModelBudget(200), partsPath: partsA,
  })
  const leafCallsA = chatA.calls.filter(call => call.stage === 'dossier_part')
  check('seeded leaf is reused, the rest are built', resultA.ok === true && leafCallsA.length === plan.leaves.length - 1, `${leafCallsA.length}/${plan.leaves.length}`)
  check('resume reports the reused node', resultA.stats.reused_nodes >= 1, `${resultA.stats.reused_nodes}`)
  const partsAfterA = await readParts(partsA)
  const seeded = partsAfterA.find(record => record.node_id === seedLeaf.node_id)
  check('the reused record keeps its original timestamp', seeded.updated_at === '2026-01-01T00:00:00.000Z')
  check('the seeded leaf content survives', seeded.result.central_question === '已完成的片段')
  check('resume still produces a complete dossier', resultA.dossier.generation_status === 'completed' && resultA.dossier.coverage_ratio === 1)

  // --- B. A failed merge node is retried alone ---------------------------
  const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-resume-b-'))
  const partsB = path.join(dirB, 'book-dossier-parts.jsonl')
  let mergeCalls = 0
  // Fail every attempt of the *first* merge node (maxRetries=1 → two attempts),
  // so the node really fails instead of recovering on retry.
  const failing = makeChat(stage => {
    if (stage !== 'dossier_merge') return false
    mergeCalls += 1
    return mergeCalls <= 2
  })
  const firstB = await buildHierarchicalBookDossier({
    chat: failing.chat, book, inventory, batches, options, controls: controls(), budget: new ModelBudget(200), partsPath: partsB,
  })
  check('a failed merge node degrades the dossier, not the run', firstB.ok === true && firstB.dossier.generation_status === 'degraded', `${firstB.dossier?.generation_status}`)
  const partsAfterFirstB = await readParts(partsB)
  const failedMerge = partsAfterFirstB.find(record => record.generation_status === 'failed')
  check('the failed node is persisted as failed (never as an empty success)', failedMerge !== undefined && failedMerge.node_kind !== 'chapter_segment', JSON.stringify(failedMerge?.node_kind))
  const completedLeaves = partsAfterFirstB.filter(record => record.node_kind === 'chapter_segment' && record.generation_status === 'completed')

  const retryChat = makeChat()
  const secondB = await buildHierarchicalBookDossier({
    chat: retryChat.chat, book, inventory, batches, options, controls: controls(), budget: new ModelBudget(200), partsPath: partsB,
  })
  const retriedLeafCalls = retryChat.calls.filter(call => call.stage === 'dossier_part')
  check('retry does not redo any completed leaf', retriedLeafCalls.length === 0, `${retriedLeafCalls.length}`)
  check('retry reuses every completed leaf record', secondB.stats.reused_nodes >= completedLeaves.length, `${secondB.stats.reused_nodes}/${completedLeaves.length}`)
  check('retry only redoes merge nodes', retryChat.calls.every(call => call.stage === 'dossier_merge'))
  check('retry completes the dossier', secondB.dossier.generation_status === 'completed')
  const partsAfterSecondB = await readParts(partsB)
  const sameNode = partsAfterSecondB.filter(record => record.node_id === failedMerge.node_id)
  check('the retried node gets a new completed record', sameNode.some(record => record.generation_status === 'completed'))

  // --- C. Pause at a safe checkpoint, then resume -------------------------
  const dirC = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-resume-c-'))
  const partsC = path.join(dirC, 'book-dossier-parts.jsonl')
  const pauseState = { paused: false, progress: 0 }
  const pauseChat = makeChat()
  const pausedRun = buildHierarchicalBookDossier({
    chat: async prompt => {
      const result = await pauseChat.chat(prompt)
      // Pause right after the first finished node, like an operator hitting pause.
      if (pauseChat.calls.length >= 1) pauseState.paused = true
      return result
    },
    book, inventory, batches, options, controls: controls(pauseState), budget: new ModelBudget(200), partsPath: partsC,
  })
  const pausedResult = await pausedRun
  check('pause stops the run with a PAUSED marker', pausedResult.ok === false && pausedResult.stopped === 'PAUSED', JSON.stringify(pausedResult.stopped))
  const partsAtPause = await readParts(partsC)
  const completedAtPause = partsAtPause.filter(record => record.generation_status === 'completed')
  check('paused run keeps finished nodes on disk', completedAtPause.length >= 1, `${completedAtPause.length}`)
  check('paused run does not fabricate a dossier', pausedResult.dossier === undefined)

  const resumeState = { paused: false }
  const resumeChat = makeChat()
  const resumed = await buildHierarchicalBookDossier({
    chat: resumeChat.chat, book, inventory, batches, options, controls: controls(resumeState), budget: new ModelBudget(200), partsPath: partsC,
  })
  check('resume finishes the dossier', resumed.ok === true && resumed.dossier.generation_status === 'completed')
  check('resume reuses the nodes finished before the pause', resumed.stats.reused_nodes >= completedAtPause.length, `${resumed.stats.reused_nodes}/${completedAtPause.length}`)
  const leafCallsResume = resumeChat.calls.filter(call => call.stage === 'dossier_part')
  check('resume only builds the remaining leaves', leafCallsResume.length === plan.leaves.length - completedAtPause.length, `${leafCallsResume.length}/${plan.leaves.length - completedAtPause.length}`)

  // --- D. Identity contract ----------------------------------------------
  const record = { node_id: 'x', input_fingerprint: 'f', strategy_version: ACE_DOSSIER_STRATEGY_VERSION, generation_status: 'completed', result: {} }
  check('reuse requires matching identity and inputs', canReusePart(record, { node_id: 'x', input_fingerprint: 'f' }) === true)
  check('reuse rejects a different fingerprint', canReusePart(record, { node_id: 'x', input_fingerprint: 'g' }) === false)
  check('reuse rejects a failed node', canReusePart({ ...record, generation_status: 'failed' }, { node_id: 'x', input_fingerprint: 'f' }) === false)
  check('reuse rejects an old strategy version', canReusePart({ ...record, strategy_version: 'hierarchical-dossier-v0' }, { node_id: 'x', input_fingerprint: 'f' }) === false)

  for (const dir of [dirA, dirB, dirC]) await fs.rm(dir, { recursive: true, force: true })
}

await main()
  .catch(error => check('resume suite completed', false, describeError(error)))
  .finally(() => report())
