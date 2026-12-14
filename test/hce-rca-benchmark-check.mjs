/**
 * HCE Phase 2 — deterministic 30-case benchmark gate.
 *
 *   node test/hce-rca-benchmark-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createRcaFixture } from './fixtures/rca-fixture.mjs'
import { rcaSnippetKey } from '../lib/hce/rca/context-builder.js'
import { benchmarkCases } from './fixtures/rca/benchmark-cases.mjs'
import { runBenchmark } from './fixtures/rca/benchmark-runner.mjs'

const { check, report } = createSuite('HCE-RCA-BENCHMARK')

async function main() {
  const fixture = await createRcaFixture()
  try {
    const cardKey = rcaSnippetKey({ ref_type: 'knowledge_card', ref_id: fixture.cardId })
    const cases = benchmarkCases({ concepts: fixture.concepts, cardKey, lensId: fixture.lens.object_id })
    const benchmark = await runBenchmark(fixture, cases)
    check('benchmark has 30 authored cases', benchmark.total === 30, String(benchmark.total))
    check('benchmark covers at least six relation families', benchmark.family_count >= 6, benchmark.families_covered.join(','))
    check('type accuracy >= 0.95', benchmark.type_accuracy >= 0.95, String(benchmark.type_accuracy))
    check('family accuracy >= 0.85', benchmark.family_accuracy >= 0.85, String(benchmark.family_accuracy))
    check('direction accuracy >= 0.95', benchmark.direction_accuracy >= 0.95, String(benchmark.direction_accuracy))
    check('status classification accuracy >= 0.90', benchmark.status_accuracy >= 0.90, String(benchmark.status_accuracy))
    check('auto-publish precision >= 0.90', benchmark.publish_precision >= 0.90, String(benchmark.publish_precision))
    check('no invalid case is auto-publish ready', benchmark.auto_publish_false_positives.length === 0, benchmark.auto_publish_false_positives.join(','))
    check('all expected-blocked cases are blocked', benchmark.blocked_correct === benchmark.blocked_expected, `${benchmark.blocked_correct}/${benchmark.blocked_expected}`)
    const failed = benchmark.results.filter(entry => !entry.type_correct || !entry.family_correct || !entry.direction_correct || !entry.status_correct)
    check('no labelled case is misclassified', failed.length === 0, failed.map(entry => entry.id).join(','))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('benchmark suite completed', false, describeError(error)))
  .finally(() => report())
