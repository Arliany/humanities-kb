/**
 * ETSD 20-case deterministic detector benchmark.
 *
 *   node test/hce-etsd-benchmark-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { runEtsdBenchmark } from './fixtures/etsd/benchmark-runner.mjs'

const { check, report } = createSuite('HCE-ETSD-BENCHMARK')

async function main() {
  const benchmark = runEtsdBenchmark()
  check('benchmark has 20 authored cases', benchmark.total === 20)
  check('detector detection accuracy is 1.0', benchmark.detection_accuracy === 1, String(benchmark.detection_accuracy))
  check('positive recall is 1.0', benchmark.positive_recall === 1, String(benchmark.positive_recall))
  check('negative specificity is 1.0', benchmark.negative_specificity === 1, String(benchmark.negative_specificity))
  check('support classification accuracy >= 0.9', benchmark.support_accuracy >= 0.9, String(benchmark.support_accuracy))
  check('no false-positive pattern', benchmark.false_positives.length === 0, benchmark.false_positives.join(','))
  check('no misclassified case', benchmark.failures.length === 0, benchmark.failures.join(','))
}

await main()
  .catch(error => check('benchmark suite completed', false, describeError(error)))
  .finally(() => report())
