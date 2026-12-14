/**
 * HCE Phase 2 — bounded scale checks (1 / 10 / 50 chapters, 50-candidate cap).
 *
 * These are isolation/scale checks, not a claim that an entire library fits.
 *   node test/hce-rca-performance-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture, createQueueChat, makeCandidate } from './fixtures/rca-fixture.mjs'
import { rcaSnippetKey } from '../lib/hce/rca/context-builder.js'
import { proposeHceRelations } from '../lib/hce/rca/orchestrator.js'
import { layout } from '../lib/core/paths.js'
import { readJson, writeJson } from '../lib/core/fsx.js'

const { check, report } = createSuite('HCE-RCA-PERFORMANCE')

async function main() {
  const fixture = await createRcaFixture()
  try {
    const map = await readJson(layout(fixture.root).chapterMap(fixture.bookId))
    const chapters = []
    for (let ordinal = 2; ordinal <= 50; ordinal += 1) {
      const chapterId = `${fixture.bookId}_ch${String(ordinal).padStart(4, '0')}`
      chapters.push({
        chapter_id: chapterId,
        ordinal,
        title: `第 ${ordinal} 章`,
        pdf_pages: [ordinal * 2, ordinal * 2 + 1],
      })
      await fs.writeFile(
        path.join(fixture.root, 'sources', fixture.bookId, 'text', `${chapterId}.txt`),
        `第 ${ordinal} 章\n\n集体认同与符号边界在第 ${ordinal} 章中继续讨论，制度条件被反复提及。\n`,
        'utf8',
      )
    }
    await writeJson(layout(fixture.root).chapterMap(fixture.bookId), {
      ...map,
      chapters: [...(map.chapters ?? []), ...chapters],
    })

    const allChapterIds = [fixture.chapterId, ...chapters.map(chapter => chapter.chapter_id)]
    const timings = {}
    for (const count of [1, 10, 50]) {
      const chapterRefs = allChapterIds.slice(0, count).map(ref_id => ({ ref_type: 'chapter', ref_id }))
      const started = Date.now()
      const result = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates: [] }]).chat }, {
        scope: { chapter_refs: chapterRefs, allow_cross_book: false },
        query: '',
        limits: { max_sources: 100, max_relation_candidates: 5, max_model_calls: 2 },
        policy: {},
        dry_run: true,
      })
      timings[count] = Date.now() - started
      check(`${count} chapters run completes`, result.ok === true, JSON.stringify(result.errors).slice(0, 200))
      check(`${count} chapters stay within the configured source budget`, result.counts.sources_scanned <= 100, String(result.counts.sources_scanned))
      check(`${count} chapters run in bounded time`, timings[count] < 15000, `${timings[count]}ms`)
    }
    console.log(`timings: ${JSON.stringify(timings)}`)

    // 60 candidates proposed, hard cap 50: stop safely with an explicit warning.
    const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
    const { A, B } = fixture.concepts
    const candidates = Array.from({ length: 60 }, (_, index) => makeCandidate({
      candidate_key: `cap_${index}`,
      participants: [{ role: 'explainer', ref_id: B.object_id }, { role: 'explained', ref_id: A.object_id }],
      evidenceKeys: [cardKey],
    }))
    const started = Date.now()
    const capped = await proposeHceRelations({ ...fixture.context, chat: createQueueChat([{ candidates }]).chat }, {
      scope: fixture.scope(),
      query: '',
      limits: { max_sources: 8, max_relation_candidates: 50, max_model_calls: 2 },
      policy: {},
      dry_run: true,
    })
    const elapsed = Date.now() - started
    check('candidate cap stops at 50', capped.candidate_refs.length === 50, String(capped.candidate_refs.length))
    check('candidate cap is reported', capped.warnings.some(warning => String(warning.message ?? warning).includes('截断')))
    check('candidate cap run is bounded', elapsed < 30000, `${elapsed}ms`)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('performance suite completed', false, describeError(error)))
  .finally(() => report())
