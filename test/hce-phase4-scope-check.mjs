/**
 * Phase 4 scope, context and identity keys.
 *
 *   node test/hce-phase4-scope-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createPhase4Fixture } from './fixtures/phase4-fixture.mjs'
import { resolvePhase4Scope } from '../lib/hce/phase4/scope.js'
import { buildPhase4Context } from '../lib/hce/phase4/context-builder.js'
import { frameworkId, lensId, theoryId } from '../lib/hce/ids.js'

const { check, report } = createSuite('HCE-PHASE4-SCOPE')

async function main() {
  const fixture = await createPhase4Fixture()
  try {
    const empty = await resolvePhase4Scope(fixture.context, { scope: {} })
    check('empty scope is refused', empty.ok === false)
    const queryOnly = await resolvePhase4Scope(fixture.context, { scope: {}, query: 'x', query_authorized: true })
    check('query-only scope is refused', queryOnly.ok === false)
    const tooLarge = await resolvePhase4Scope(fixture.context, fixture.phase4Request({ limits: { ...fixture.phase4Request().limits, max_sources: 1000 } }))
    check('oversized limits are refused', tooLarge.ok === false)
    const valid = await resolvePhase4Scope(fixture.context, fixture.phase4Request())
    check('valid scope resolves', valid.ok === true, JSON.stringify(valid.errors))
    check('focus snapshot is read', valid.focus_snapshot?.data?.snapshot_hash === fixture.snapshot.data.snapshot_hash)
    const contextData = await buildPhase4Context(fixture.context, valid)
    check('context exposes snippets and allowed refs', contextData.snippets.length > 0 && contextData.allowed_refs.length > 0)
    check('context evidence whitelist is explicit', contextData.allowed_evidence.length > 0 && contextData.allowed_evidence.every(entry => entry.evidence_ref_id))

    check('theory_key separates same label theories', theoryId({ theory_key: 'a', theory_label: 'x' }) !== theoryId({ theory_key: 'b', theory_label: 'x' }))
    check('lens_key separates same name lenses', lensId({ lens_key: 'a', lens_name: 'x', lens_kind: 'disciplinary_method' }) !== lensId({ lens_key: 'b', lens_name: 'x', lens_kind: 'disciplinary_method' }))
    check('framework_key separates competing frameworks', frameworkId({ framework_key: 'a', central_problem: 'x' }) !== frameworkId({ framework_key: 'b', central_problem: 'x' }))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('scope suite completed', false, describeError(error)))
  .finally(() => report())
