/**
 * Hierarchical book-dossier checks: deterministic partition, measured prompts,
 * recursive merge, reference ownership and the single-pass/hierarchical switch.
 *
 * The corpus is synthetic (no live library) but shaped like the real failure: a
 * book whose 18 batch digests cannot fit one prompt.
 *
 *   node test/corpus-synthesis-hierarchical-dossier-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import {
  planDossierLeaves,
  orderBookChapters,
  orderBookBatches,
  measureSinglePassPrompt,
  buildHierarchicalBookDossier,
  readParts,
} from '../lib/hce/corpus-synthesis/hierarchical.js'
import { ACE_PROMPTS, ACE_DOSSIER_STRATEGY_VERSION } from '../lib/hce/corpus-synthesis/constants.js'
import { loadPromptTemplate } from '../lib/hce/corpus-synthesis/model.js'
import { ModelBudget } from '../lib/hce/corpus-synthesis/model.js'
import { stageDossiers, createRunState } from '../lib/hce/corpus-synthesis/orchestrator.js'
import { appendAnalysisRecords } from '../lib/hce/corpus-synthesis/analysis-ledger.js'

const { check, report } = createSuite('ACE-HIERARCHICAL-DOSSIER')

const BOOK = 'bk_big_01'
const CHAPTERS = 3
const BATCHES_PER_CHAPTER = 6
const CARDS_PER_BATCH = 2

/** A card-bearing inventory shaped like the real one. */
function makeInventory() {
  const chapters = []
  const cards = []
  const batches = []
  for (let chapter = 1; chapter <= CHAPTERS; chapter += 1) {
    const chapterId = `${BOOK}_ch${String(chapter).padStart(4, '0')}`
    chapters.push({ book_id: BOOK, chapter_id: chapterId, title: `第${chapter}章 理论专题`, ordinal: chapter, status: 'analyzed' })
    for (let batch = 1; batch <= BATCHES_PER_CHAPTER; batch += 1) {
      const batchCards = []
      for (let card = 1; card <= CARDS_PER_BATCH; card += 1) {
        const cardId = `k_${String(chapter)}${String(batch).padStart(2, '0')}${card}`
        batchCards.push({ card_id: cardId, part_index: 1, part_total: 1, chars: 4000, fingerprint: `fp_${cardId}` })
        cards.push({
          card_id: cardId,
          type: 'concept',
          title: `概念 ${cardId}`,
          book_ids: [BOOK],
          chapter_ids: [chapterId],
          review_status: card % 2 === 0 ? 'needs_review' : 'passed',
          confidence: 'medium',
          chars: 4000,
          fingerprint: `fp_${cardId}`,
          has_body: true,
        })
      }
      batches.push({
        stage: 'batch',
        batch_key: `batch_${chapter}_${batch}`,
        book_id: BOOK,
        book_title: '超大型文学理论资料汇编',
        chapter_id: chapterId,
        chapter_title: `第${chapter}章 理论专题`,
        cards: batchCards,
        // A digest this size is what made the real single prompt 1.4M chars.
        main_topics: Array.from({ length: 8 }, (_, index) => `主题${index}-${'反复出现的理论问题'.repeat(12)}`),
        core_concepts: Array.from({ length: 8 }, (_, index) => ({ term: `概念${index}`, explanation: '解释'.repeat(80), source_card_refs: [batchCards[0].card_id] })),
        propositions: Array.from({ length: 6 }, (_, index) => ({ statement: `命题${index}-${'关于文学本质的论证'.repeat(8)}`, source_card_refs: [batchCards[0].card_id] })),
        explanatory_relations: [],
        connectable_topics: ['形式主义', '结构主义'],
        unresolved: ['材料的版本问题'],
        source_card_refs: batchCards.map(card => card.card_id),
      })
    }
  }
  return {
    inventory: {
      schema_version: 'ace-inventory/1.0.0',
      kb_id: 'kb_test',
      books: [{ book_id: BOOK, title: '超大型文学理论资料汇编', discipline: 'literature', status: 'analyzed', chapter_count: CHAPTERS, card_count: cards.length }],
      chapters,
      cards,
      counts: { books_total: 1, chapters_total: chapters.length, cards_total: cards.length },
    },
    batches,
  }
}

/** Fake model that cites ids it can see and preserves one tension per node. */
function makeChat(options = {}) {
  const calls = []
  const chat = async prompt => {
    const stage = /^ACE_STAGE:([a-z_]+)/.exec(prompt)?.[1] ?? 'unknown'
    const ids = [...new Set([...String(prompt).matchAll(/"(k_[0-9a-z]+)"/g)].map(match => match[1]))]
    calls.push({ stage, chars: prompt.length, at: calls.length })
    if (options.failOn !== undefined && options.failOn(stage, prompt, calls.length)) return 'not json'
    if (stage === 'dossier_part') {
      return JSON.stringify({
        central_question: '本片段处理的文学理论问题',
        main_topics: ['文学本质', '形式与内容'],
        core_conceptions: [{ term: '文学性', explanation: `片段观念 ${calls.length}`, source_card_refs: ids.slice(0, 2) }],
        key_concepts: [{ term: '形式', explanation: '形式主义意义上的形式', source_card_refs: ids.slice(0, 1) }],
        arguments: [{ statement: '文学性来自语言形式', source_card_refs: ids.slice(0, 1) }],
        explanatory_patterns: ['形式—语言—结构'],
        relations_to_other_topics: ['与接受美学相关'],
        tensions: ['形式主义与社会历史批评不可通约'],
        open_questions: ['本片段未涉及后结构主义'],
      })
    }
    if (stage === 'dossier') {
      return JSON.stringify({
        central_question: '本片段处理的文学理论问题',
        main_topics: ['文学本质'],
        core_conceptions: [{ term: '文学性', explanation: '单一 pass 观念', source_card_refs: ids.slice(0, 2) }],
        key_concepts: [],
        arguments: [{ statement: '文学性来自语言形式', source_card_refs: ids.slice(0, 1) }],
        explanatory_patterns: ['形式—语言'],
        relations_to_other_topics: [],
        open_questions: [],
      })
    }
    if (stage === 'dossier_merge') {
      return JSON.stringify({
        central_question: '文学理论的多重问题域（并非单一中心论点）',
        main_topics: ['文学本质', '形式', '接受'],
        core_conceptions: [{ term: '文学性', explanation: `合并层观念 ${calls.length}`, source_card_refs: ids.slice(0, 3) }],
        key_concepts: [{ term: '形式', explanation: '不同章节定义不同', source_card_refs: ids.slice(0, 1) }],
        arguments: [{ statement: '形式主义与社会历史批评并存', source_card_refs: ids.slice(0, 2) }],
        explanatory_patterns: ['理论史叙述'],
        relations_to_other_topics: ['与哲学解释学相关'],
        tensions: ['形式主义与社会历史批评不可通约'],
        open_questions: ['汇编体例本身是否构成立场'],
      })
    }
    return JSON.stringify({ ok: true })
  }
  return { chat, calls }
}

const controls = () => ({ signal: undefined, cancelled: () => false, paused: () => false, onProgress: async () => {} })

async function main() {
  const { inventory, batches } = makeInventory()
  const book = { book_id: BOOK, title: '超大型文学理论资料汇编', discipline: 'literature' }
  const partTemplate = await loadPromptTemplate(ACE_PROMPTS.dossier_part)
  const chapters = orderBookChapters(inventory, BOOK)
  const ordered = orderBookBatches(inventory, BOOK, batches)
  const byChapter = new Map()
  for (const record of ordered) {
    if (!byChapter.has(record.chapter_id)) byChapter.set(record.chapter_id, [])
    byChapter.get(record.chapter_id).push(record)
  }
  const processed = new Set(batches.flatMap(record => record.cards.map(card => card.card_id)))
  const coverage = {
    source_card_count: processed.size,
    processed_card_count: processed.size,
    failed_card_count: 0,
    coverage_ratio: 1,
  }
  const budget = 9000

  const plan = planDossierLeaves({ book, coverage, chapters, byChapter, template: partTemplate, budget })

  // --- Partition -----------------------------------------------------------
  const assigned = plan.leaves.flatMap(leaf => leaf.batch_keys)
  check('every batch is assigned exactly once', assigned.length === batches.length && new Set(assigned).size === batches.length, `${assigned.length}/${batches.length}`)
  check('partition keeps reading order', plan.leaves.every((leaf, index) => index === 0 || leaf.chapter_ids[0] >= plan.leaves[index - 1].chapter_ids[0]))
  check('every leaf prompt is under the budget', plan.leaves.every(leaf => leaf.prompt_chars <= budget), `max=${Math.max(...plan.leaves.map(leaf => leaf.prompt_chars))}`)
  check('plan is deterministic across runs', JSON.stringify(plan.leaves.map(leaf => leaf.node_id)) === JSON.stringify(planDossierLeaves({ book, coverage, chapters, byChapter, template: partTemplate, budget }).leaves.map(leaf => leaf.node_id)))
  check('leaf ids are content-derived', plan.leaves.every(leaf => /^dn_[0-9a-f]{16}$/.test(leaf.node_id)))
  const segmented = plan.leaves.filter(leaf => leaf.segment_total !== null)
  check('multi-prompt chapters carry contiguous segment markers', segmented.length > 0
    && segmented.every(leaf => leaf.segment_index >= 1 && leaf.segment_index <= leaf.segment_total && leaf.chapter_ids.length === 1),
  `segmented=${segmented.length}`)

  // A single oversized chapter must be split with contiguous segment markers.
  const hugeBatches = ordered.filter(record => record.chapter_id === chapters[0].chapter_id)
  const hugePlan = planDossierLeaves({
    book,
    coverage,
    chapters: [chapters[0]],
    byChapter: new Map([[chapters[0].chapter_id, hugeBatches]]),
    template: partTemplate,
    budget: 5000,
  })
  check('oversized chapter is split into numbered segments', hugePlan.leaves.length > 1 && hugePlan.leaves.every(leaf => leaf.segment_total === hugePlan.leaves.length), `leaves=${hugePlan.leaves.length}`)
  check('segment indices are contiguous from 1', hugePlan.leaves.every((leaf, index) => leaf.segment_index === index + 1))
  check('segments of one chapter keep disjoint batches', new Set(hugePlan.leaves.flatMap(leaf => leaf.batch_keys)).size === hugeBatches.length)

  // A long card split into parts counts once.
  const splitBatches = [{ ...batches[0], batch_key: 'batch_split_a', cards: [{ card_id: 'k_split', part_index: 1, part_total: 2, chars: 100, fingerprint: 'fp' }] },
    { ...batches[0], batch_key: 'batch_split_b', cards: [{ card_id: 'k_split', part_index: 2, part_total: 2, chars: 100, fingerprint: 'fp' }] }]
  const splitPlan = planDossierLeaves({ book, coverage, chapters: [chapters[0]], byChapter: new Map([[chapters[0].chapter_id, splitBatches]]), template: partTemplate, budget: 20000 })
  check('two parts of one card count as one card', splitPlan.leaves.flatMap(leaf => leaf.card_ids).filter(id => id === 'k_split').length === 1)

  // --- Build ---------------------------------------------------------------
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-hier-'))
  const partsPath = path.join(dir, 'book-dossier-parts.jsonl')
  const { chat, calls } = makeChat()
  const built = await buildHierarchicalBookDossier({
    chat,
    book,
    inventory,
    batches,
    options: { dossier_max_input_chars: budget, max_workers: 2, max_retries: 1, model_timeout_ms: 1000, max_model_calls: 200, dossier_max_merge_depth: 6 },
    controls: controls(),
    budget: new ModelBudget(200),
    partsPath,
  })
  check('hierarchical build succeeds', built.ok === true, JSON.stringify(built.error ?? built.stats))
  check('every model prompt is under the budget', calls.length > 0 && calls.every(call => call.chars <= budget), `max=${Math.max(...calls.map(call => call.chars))}`)
  check('leaf count matches the plan', built.dossier?.dossier_leaf_count === plan.leaves.length, `${built.dossier?.dossier_leaf_count}`)
  check('merge levels are recorded', built.dossier?.dossier_merge_levels >= 1, `${built.dossier?.dossier_merge_levels}`)
  check('strategy + version are recorded', built.dossier?.dossier_strategy === 'hierarchical' && built.dossier?.dossier_strategy_version === ACE_DOSSIER_STRATEGY_VERSION)

  const parts = await readParts(partsPath)
  const leaves = parts.filter(record => record.node_kind === 'chapter_segment')
  const merges = parts.filter(record => record.node_kind !== 'chapter_segment')
  check('every leaf node is persisted', leaves.length === built.dossier.dossier_leaf_count, `${leaves.length}`)
  check('every merge node is persisted', merges.length >= 1, `${merges.length}`)
  check('root node is a root_merge', merges.some(record => record.node_kind === 'root_merge'))
  check('part records carry the schema version', parts.every(record => record.schema_version === 'ace-book-dossier-part/1.0.0'))
  check('part records carry source ranges', leaves.every(record => record.batch_keys.length > 0 && record.chapter_ids.length > 0))

  // --- References ----------------------------------------------------------
  const leafRefs = [...new Set(leaves.filter(record => record.generation_status !== 'failed').flatMap(record => record.source_card_refs))]
  const finalRefs = built.dossier.source_card_refs
  check('final refs equal the union of leaf refs', JSON.stringify([...finalRefs].sort()) === JSON.stringify([...leafRefs].sort()), `${finalRefs.length}/${leafRefs.length}`)
  const byNodeId = new Map(parts.map(record => [record.node_id, record]))
  const reachable = new Set()
  const pending = [built.dossier.dossier_root_node_id]
  while (pending.length > 0) {
    const id = pending.pop()
    if (reachable.has(id)) continue
    reachable.add(id)
    for (const childId of byNodeId.get(id)?.child_node_ids ?? []) pending.push(childId)
  }
  const plannedLeafIds = new Set(leaves.map(record => record.node_id))
  const coveredLeaves = [...reachable].filter(id => plannedLeafIds.has(id))
  check('the root node reaches every leaf', built.dossier.dossier_root_node_id !== undefined && coveredLeaves.length === leaves.length, `${coveredLeaves.length}/${leaves.length}`)
  check('the root node kind is root_merge', byNodeId.get(built.dossier.dossier_root_node_id)?.node_kind === 'root_merge')
  const inventoryIds = new Set(inventory.cards.map(card => card.card_id))
  check('no invented card ids', finalRefs.every(cardId => inventoryIds.has(cardId)))
  check('coverage is computed from batches, not refs', built.dossier.source_card_count === 36 && built.dossier.processed_card_count === 36 && built.dossier.coverage_ratio === 1)
  check('tensions are preserved in the final dossier', Array.isArray(built.dossier.tensions) && built.dossier.tensions.length > 0)

  // --- Merge prompt content -------------------------------------------------
  const mergeCalls = calls.filter(call => call.stage === 'dossier_merge')
  check('merge prompts are used for the upper levels', mergeCalls.length >= 1)
  const mergeTemplate = await loadPromptTemplate(ACE_PROMPTS.dossier_merge)
  check('merge prompt forbids flattening disagreement', mergeTemplate.includes('不要用') && mergeTemplate.includes('抹平'))
  check('merge prompt redefines central_question for compilations', mergeTemplate.includes('编纂性问题意识'))

  // --- Single-pass measurement ---------------------------------------------
  const singlePass = await measureSinglePassPrompt({ book, coverage, batches: ordered, previousDossier: null, allowedCards: processed })
  check('single-pass prompt exceeds the budget for this book', singlePass > budget, `${singlePass}`)

  // --- A stalled tree must fail, not pretend to be the whole book ----------
  const dirTiny = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-hier-tiny-'))
  const tiny = await buildHierarchicalBookDossier({
    chat: makeChat().chat,
    book,
    inventory,
    batches,
    options: { dossier_max_input_chars: 4000, max_workers: 2, max_retries: 0, model_timeout_ms: 1000, max_model_calls: 200, dossier_max_merge_depth: 6 },
    controls: controls(),
    budget: new ModelBudget(200),
    partsPath: path.join(dirTiny, 'book-dossier-parts.jsonl'),
  })
  check('an unmergeable tree fails instead of returning one branch', tiny.ok === false && tiny.dossier === undefined, JSON.stringify(tiny.error ?? tiny.stats))

  // --- Automatic strategy switch in stageDossiers --------------------------
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-hier-run-'))
  const runId = 'ace_run_20260101T000000_ab12cd'
  const state = await createRunState({
    root,
    runId,
    jobId: 'job_test',
    mode: 'full',
    options: { max_workers: 2, max_retries: 0, model_timeout_ms: 1000, max_model_calls: 200, dossier_max_input_chars: budget, batch_max_chars: 18000, batch_max_cards: 30, long_card_part_chars: 8000, max_workspace_items: 400 },
    context: { root },
    chat: makeChat().chat,
    budget: new ModelBudget(200),
  })
  state.inventory = inventory
  state.batchResults = new Map(batches.map(record => [record.batch_key, record]))
  state.selection = { kind: 'full', changed: new Set(inventory.cards.map(card => card.card_id)), removed: [], unchanged: new Set() }
  await fs.mkdir(path.join(root, 'reports/hce/corpus-synthesis/runs', runId), { recursive: true })
  // Coverage is ledger-derived since P0-1: seed the ledger with the successful
  // analysis this synthetic state stands for, so the check stays about the
  // hierarchical dossier rather than about coverage accounting.
  await appendAnalysisRecords(root, inventory.cards.map(card => ({ card_id: card.card_id, fingerprint: card.fingerprint, status: 'succeeded', run_id: runId })))
  const stageOutcome = await stageDossiers(state, controls())
  const dossier = state.dossiers.get(BOOK)
  check('stageDossiers switches to hierarchical when the prompt is too large', state.dossierStrategies[BOOK]?.strategy === 'hierarchical', JSON.stringify(state.dossierStrategies[BOOK] ?? {}))
  check('stageDossiers persists the hierarchical dossier', dossier?.dossier_strategy === 'hierarchical' && dossier.generation_status === 'completed', dossier?.generation_status)
  check('stageDossiers does not stop the run', stageOutcome.stopped === null, JSON.stringify(stageOutcome))

  // A small book keeps the single-pass path.
  const small = makeInventory()
  small.inventory.books = [{ book_id: 'bk_small', title: '小书', discipline: 'literature', status: 'analyzed', chapter_count: 1, card_count: 1 }]
  small.inventory.chapters = [{ book_id: 'bk_small', chapter_id: 'bk_small_ch0001', title: '第一章', ordinal: 1 }]
  small.inventory.cards = [{ card_id: 'k_small01', type: 'concept', title: '小概念', book_ids: ['bk_small'], chapter_ids: ['bk_small_ch0001'], review_status: 'passed', chars: 100, fingerprint: 'fp_small', has_body: true }]
  const smallBatches = [{ stage: 'batch', batch_key: 'batch_small', book_id: 'bk_small', chapter_title: '第一章', chapter_id: 'bk_small_ch0001', cards: [{ card_id: 'k_small01', part_index: 1, part_total: 1, chars: 100, fingerprint: 'fp_small' }], main_topics: ['小事'], core_concepts: [], propositions: [], explanatory_relations: [], connectable_topics: [], unresolved: [], source_card_refs: ['k_small01'] }]
  const smallRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-small-run-'))
  const smallState = await createRunState({
    root: smallRoot,
    runId: 'ace_run_20260101T000001_ab12cd',
    jobId: 'job_small',
    mode: 'full',
    options: { max_workers: 1, max_retries: 0, model_timeout_ms: 1000, max_model_calls: 10, dossier_max_input_chars: budget, batch_max_chars: 18000, batch_max_cards: 30, long_card_part_chars: 8000, max_workspace_items: 400 },
    context: { root: smallRoot },
    chat: makeChat().chat,
    budget: new ModelBudget(10),
  })
  smallState.inventory = small.inventory
  smallState.batchResults = new Map(smallBatches.map(record => [record.batch_key, record]))
  smallState.selection = { kind: 'full', changed: new Set(['k_small01']), removed: [], unchanged: new Set() }
  await fs.mkdir(path.join(smallRoot, 'reports/hce/corpus-synthesis/runs', 'ace_run_20260101T000001_ab12cd'), { recursive: true })
  await appendAnalysisRecords(smallRoot, small.inventory.cards.map(card => ({ card_id: card.card_id, fingerprint: card.fingerprint, status: 'succeeded', run_id: 'ace_run_20260101T000001_ab12cd' })))
  await stageDossiers(smallState, controls())
  check('small book still uses single_pass', smallState.dossierStrategies.bk_small?.strategy === 'single_pass', JSON.stringify(smallState.dossierStrategies.bk_small ?? {}))
  check('single_pass dossier keeps the original shape', smallState.dossiers.get('bk_small')?.central_question === '本片段处理的文学理论问题' && smallState.dossiers.get('bk_small')?.dossier_strategy === undefined)

  await fs.rm(dir, { recursive: true, force: true })
  await fs.rm(dirTiny, { recursive: true, force: true })
  await fs.rm(root, { recursive: true, force: true })
  await fs.rm(smallRoot, { recursive: true, force: true })
}

await main()
  .catch(error => check('hierarchical suite completed', false, describeError(error)))
  .finally(() => report())
