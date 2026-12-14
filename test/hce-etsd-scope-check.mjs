/**
 * ETSD scope boundary reuses the fixed RCA resolver.
 *
 *   node test/hce-etsd-scope-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createEtsdFixture } from './fixtures/etsd-fixture.mjs'
import { etsdRequest } from './fixtures/etsd-graphs.mjs'
import { resolveEtsdScope } from '../lib/hce/etsd/scope.js'

const { check, report } = createSuite('HCE-ETSD-SCOPE')

async function main() {
  const fixture = await createEtsdFixture()
  try {
    const empty = await resolveEtsdScope(fixture.context, etsdRequest(fixture, { scope: { allow_cross_book: false } }))
    check('empty ETSD scope is refused', empty.ok === false)

    const chapterMode = await resolveEtsdScope(fixture.context, etsdRequest(fixture, {
      scope: {
        chapter_refs: [{ ref_type: 'chapter', ref_id: fixture.chapterId }],
        allow_cross_book: false,
      },
      generation_mode: 'within_chapter',
    }))
    check('within_chapter resolves through RCA', chapterMode.ok === true && chapterMode.generation_mode === 'within_chapter')

    const chapterWithoutRefs = await resolveEtsdScope(fixture.context, etsdRequest(fixture, {
      scope: { allow_cross_book: false },
      generation_mode: 'within_chapter',
    }))
    check('within_chapter without chapter is refused', chapterWithoutRefs.ok === false)

    const badPattern = await resolveEtsdScope(fixture.context, etsdRequest(fixture, { pattern_types: ['made_up_pattern'] }))
    check('unknown pattern type is refused', badPattern.ok === false)

    const tooLarge = await resolveEtsdScope(fixture.context, etsdRequest(fixture, {
      limits: { ...etsdRequest(fixture).limits, max_relations: 100000 },
    }))
    check('limits above hard cap are refused', tooLarge.ok === false)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('scope suite completed', false, describeError(error)))
  .finally(() => report())
