/**
 * Deterministic ETSD detector benchmark runner (20 synthetic authored cases).
 */

import { detectPatterns } from '../../../lib/hce/etsd/topology/index.js'
import { benchmarkCases } from './benchmark-cases.mjs'

export function runEtsdBenchmark() {
  const cases = benchmarkCases()
  const results = []
  for (const testCase of cases) {
    const detected = detectPatterns(testCase.graph, { maxPatterns: 50, maxDepth: 4 })
    const matches = detected.patterns.filter(pattern => pattern.pattern_type === testCase.expected_type)
    const present = matches.length > 0
    const supported = matches.some(pattern => {
      if (testCase.expected_type === 'feedback_loop') return pattern.feedback_interpretation_supported === true
      if (testCase.expected_type === 'conditional_structure') return pattern.supported === true
      return true
    })
    const correct = testCase.expect_present === present
    const supportCorrect = testCase.expect_supported === undefined || testCase.expect_supported === supported
    results.push({
      id: testCase.id,
      expected_type: testCase.expected_type,
      expected_present: testCase.expect_present,
      expected_supported: testCase.expect_supported ?? null,
      detected_types: [...new Set(detected.patterns.map(pattern => pattern.pattern_type))],
      present,
      supported,
      correct,
      support_correct: supportCorrect,
    })
  }
  const positives = results.filter(entry => entry.expected_present === true)
  const negatives = results.filter(entry => entry.expected_present === false)
  const supportLabels = results.filter(entry => entry.expected_supported !== undefined)
  return {
    total: results.length,
    detection_accuracy: Number((results.filter(entry => entry.correct).length / results.length).toFixed(4)),
    positive_recall: Number((positives.filter(entry => entry.present).length / positives.length).toFixed(4)),
    negative_specificity: Number((negatives.filter(entry => entry.present === false).length / negatives.length).toFixed(4)),
    support_accuracy: Number((supportLabels.filter(entry => entry.support_correct).length / supportLabels.length).toFixed(4)),
    false_positives: results.filter(entry => entry.expected_present === false && entry.present).map(entry => entry.id),
    failures: results.filter(entry => !entry.correct || !entry.support_correct).map(entry => entry.id),
    results,
    note: '确定性 detector 拓扑基准；不是 LLM 解释质量，也不是人工标注真实文本基准。',
  }
}
