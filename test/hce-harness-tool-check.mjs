/**
 * HCE Harness tool surface + model adapter + Phase 4 integration.
 *
 *   node test/hce-harness-tool-check.mjs
 */

import fs from 'node:fs/promises'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { buildTools } from '../lib/tools/index.js'
import { runHceThink, runHceThinkStatus, runHceThinkCandidates, normalizeToolRequest } from '../lib/tools/hce.js'
import { listHceObjects } from '../lib/hce/store.js'

const { check, report } = createSuite('HCE-HARNESS-TOOL')

function fakeLlm(modelChat) {
  return {
    stream(request) {
      const prompt = request?.messages?.[0]?.content?.[0]?.text ?? ''
      return {
        [Symbol.asyncIterator]: async function* () {
          const text = await modelChat(prompt, {})
          yield { type: 'text-delta', text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
}

function baseArgs(fixture, mode, overrides = {}) {
  return {
    mode,
    research_question: '符号边界与制度条件如何共同解释集体认同？',
    scope: {
      cards: [fixture.cardId],
      concepts: [fixture.concepts.A.object_id, fixture.concepts.B.object_id],
      claims: [fixture.claimId],
      allow_cross_book: false,
    },
    ...overrides,
  }
}

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    const definitions = buildTools({ ctx: {}, config: {} })
    const names = definitions.map(definition => definition.name)
    check('HCE tools are registered', ['hce_think', 'hce_think_status', 'hce_think_candidates'].every(name => names.includes(name)))
    check('tool names are unique', new Set(names).size === names.length)
    check('no commit/approval/research-execution tools are exposed', !names.some(name => /hce_(commit|approve|change_focus|start_research)/.test(name)))
    const think = definitions.find(definition => definition.name === 'hce_think')
    check('hce_think requires mode/question/scope', JSON.stringify(think.parameters.required) === JSON.stringify(['mode', 'research_question', 'scope']))
    check('hce_think schema forbids extra properties', think.parameters.additionalProperties === false && think.parameters.properties.scope.additionalProperties === false)
    check('hce_think mode enum is closed', think.parameters.properties.mode.enum.length === 4 && !think.parameters.properties.mode.enum.includes('commit'))
    const source = await fs.readFile(new URL('../index.js', import.meta.url), 'utf8')
    check('hce_think has an outer timeout budget', /hce_think:\s*720000/.test(source))
    check('hce_think_candidates is concurrency-read-only', /hce_think_candidates/.test(source))
    check('hce_think is not marked read-only', !/READ_ONLY[\s\S]{0,500}hce_think['",]/.test(source))

    // Empty scope / malicious dry-run are rejected before any model call.
    let emptyBlocked = false
    try { normalizeToolRequest({ mode: 'theory_profile', research_question: '问题是什么？', scope: {} }) } catch (error) { emptyBlocked = error.code === 'HCE_SCOPE_EMPTY' }
    check('empty scope is blocked', emptyBlocked)
    const withBook = normalizeToolRequest({ ...baseArgs(fixture, 'theory_profile'), scope: { ...baseArgs(fixture, 'theory_profile').scope, books: [fixture.bookId] } })
    check('book locator stays a string id', withBook.scope.books[0] === fixture.bookId)
    let maliciousBlocked = false
    try { normalizeToolRequest({ ...baseArgs(fixture, 'theory_profile'), dry_run: false, auto_publish: true, policy: { auto_publish: true } }) } catch (error) { maliciousBlocked = error.code === 'HCE_INVALID_ARGUMENT' }
    check('dry_run/auto_publish/commit overrides are rejected', maliciousBlocked)

    // Missing llm is a structured model-unavailable failure, not fake thinking.
    let modelUnavailable = false
    try {
      await runHceThink({ ...fixture.context, config: { correction: {} } }, baseArgs(fixture, 'theory_profile'))
    } catch (error) { modelUnavailable = error.code === 'HCE_MODEL_UNAVAILABLE' }
    check('missing llm fails with HCE_MODEL_UNAVAILABLE', modelUnavailable)

    const model = fixture.phase4Chat()
    const context = {
      ...fixture.context,
      config: { correction: { provider: 'deepseek-account', model: 'deepseek-flash' } },
      llm: fakeLlm(model.chat),
    }

    const beforeTheories = (await listHceObjects(fixture.root, 'theory')).length
    const theory = await runHceThink(context, baseArgs(fixture, 'theory_profile'))
    check('theory_profile runs through the real chat adapter', theory.ok === true && theory.status !== 'failed', JSON.stringify(theory.errors).slice(0, 300))
    check('theory_profile returns a theory candidate', theory.candidate_summary.some(candidate => candidate.object_type === 'theory'))
    check('every HCE result carries a Run ID', typeof theory.run_id === 'string' && theory.run_id.startsWith('phase4_run_'))
    check('theory_profile does not commit formal objects', (await listHceObjects(fixture.root, 'theory')).length === beforeTheories && theory.formal_objects_committed === false)
    check('model route label is explicit', theory.model.label === 'deepseek-account:deepseek-flash')
    check('dry-run is reported honestly', theory.dry_run === true && theory.academic_benchmark_status === 'not_completed')
    check('research_question reaches the prompt', model.calls.some(call => call.prompt.includes('<USER_RESEARCH_QUESTION>') && call.prompt.includes('符号边界与制度条件')))
    const reportRead = await runHceThinkStatus({ ...context, run_id: theory.run_id }, { action: 'get', run_id: theory.run_id })
    check('run report preserves research_question', reportRead.run.research_question === '符号边界与制度条件如何共同解释集体认同？')
    check('run report is traceable by Run ID', reportRead.run.run_id === theory.run_id)

    const lens = await runHceThink(context, baseArgs(fixture, 'lens_study'))
    check('lens_study returns theory/lens candidates', lens.ok === true && lens.candidate_summary.some(candidate => candidate.object_type === 'lens'), JSON.stringify(lens.errors).slice(0, 300))

    const comparative = await runHceThink(context, baseArgs(fixture, 'comparative_study'))
    check('comparative_study requires and records comparison', comparative.ok === true && comparative.comparison_summary !== null && comparative.comparison_summary.ok === true, JSON.stringify(comparative.errors).slice(0, 300))
    check('comparative_study reports lens applications', comparative.counts.applications >= 2)

    const framework = await runHceThink(context, baseArgs(fixture, 'framework_exploration'))
    check('framework_exploration returns framework candidate', framework.ok === true && framework.candidate_summary.some(candidate => candidate.object_type === 'framework'), JSON.stringify(framework.errors).slice(0, 300))
    check('framework_exploration states the academic-benchmark caveat', String(framework.framework_caveat).includes('探索性候选'))
    check('framework candidate is not publish eligible', framework.candidate_summary.filter(candidate => candidate.object_type === 'framework').every(candidate => candidate.publish_eligible === false))

    const candidates = await runHceThinkCandidates({ ...context, run_id: lens.run_id }, { run_id: lens.run_id, kind: 'lens', limit: 5 })
    check('candidate reader is read-only and bounded', candidates.ok === true && candidates.candidates.length <= 5 && candidates.candidates.every(candidate => candidate.object_type === 'lens'))
    const list = await runHceThinkStatus(context, { action: 'list', limit: 5 })
    check('status list returns recent runs', list.ok === true && list.runs.length >= 1 && list.runs.length <= 5)

    // Model stream error must fail the run, not fabricate candidates.
    const failingLlm = {
      stream() {
        return { [Symbol.asyncIterator]: async function* () { yield { type: 'finish', reason: { kind: 'error', failure: { message: 'simulated provider failure' } } } } }
      },
    }
    const failed = await runHceThink({ ...context, llm: failingLlm }, baseArgs(fixture, 'theory_profile'))
    check('model stream error produces failed run', failed.ok === false && failed.status === 'failed' && failed.candidate_summary.length === 0)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('HCE harness suite completed', false, describeError(error)))
  .finally(() => report())
