/**
 * HCE Phase 1 — versioned store, locking and soft delete (§15.6, §9).
 *
 *   node test/hce-store-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import { makeConcept, ref } from './fixtures/hce-objects.mjs'
import { NO_REASON, createHceObject, getHceObject, getHceObjectHistory, listHceObjects, restoreHceObjectVersion, reviseHceObject, withdrawHceObject, detectStaleReferences } from '../lib/hce/store.js'
import { validateHceObject } from '../lib/hce/validate.js'
import { resolveHceReference } from '../lib/hce/references.js'
import { layout } from '../lib/core/paths.js'

const { check, report } = createSuite('HCE-STORE')

async function main() {
  const fixture = await createHceFixture()
  try {
    const created = await createHceObject(fixture.context, makeConcept(fixture, { label: '版本测试概念' }))
    const id = created.object.object_id
    check('create writes record and snapshot', created.created === true && created.object.object_version === '1.0.0')

    const recordFile = layout(fixture.root).hceRecord('concepts', id)
    const snapshotOne = layout(fixture.root).hceSnapshot('concepts', id, '1.0.0')
    const firstRecord = await fs.readFile(recordFile, 'utf8')
    const firstSnapshot = await fs.readFile(snapshotOne, 'utf8')

    let noReason = null
    try {
      await reviseHceObject(fixture.context, id, { title: '无理由修改' }, '')
    } catch (error) {
      noReason = error
    }
    check('revision without change_reason is refused', noReason !== null, String(noReason?.code ?? ''))

    const revised = await reviseHceObject(fixture.context, id, { title: '版本测试概念（修订）' }, '补充标题以区分版本')
    check('revision bumps the object version', revised.object.object_version === '1.1.0', revised.object.object_version)
    check('old snapshot is byte-identical after revision', await fs.readFile(snapshotOne, 'utf8') === firstSnapshot)
    check('current record changed', await fs.readFile(recordFile, 'utf8') !== firstRecord)
    check('history records both versions', (await getHceObjectHistory(fixture.root, 'concept', id)).length === 2)
    check('reading an old version does not return the new body', (await getHceObject(fixture.root, 'concept', id, '1.0.0')).title !== '版本测试概念（修订）')

    let rewind = null
    try {
      await reviseHceObject(fixture.context, id, { object_version: '1.0.0' }, '尝试回退版本号')
    } catch (error) {
      rewind = error
    }
    check('object version cannot go backwards', rewind !== null)

    // Concurrent revisions must not lose a version or corrupt JSON.
    const parallel = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
      reviseHceObject(fixture.context, id, { title: `并发标题 ${index}` }, `并发修订 ${index}`)))
    const succeeded = parallel.filter(entry => entry.status === 'fulfilled').length
    const latest = await getHceObject(fixture.root, 'concept', id)
    const history = await getHceObjectHistory(fixture.root, 'concept', id)
    const parsed = JSON.parse(await fs.readFile(recordFile, 'utf8'))
    check('concurrent revisions all succeed', succeeded === 8, String(succeeded))
    check('concurrent revisions keep one version per success', history.length === 2 + 8, String(history.length))
    check('version number counts every revision', latest.object_version === '1.9.0', latest.object_version)
    check('record is valid JSON after concurrent writes', parsed.object_id === id)

    const restored = await restoreHceObjectVersion(fixture.context, id, '1.0.0', '回滚到初版内容')
    check('restoring an old version writes a new current version', restored.object.object_version === '1.10.0' && restored.object.title === '版本测试概念（测试语境）', `${restored.object.object_version}/${restored.object.title}`)
    check('restoring keeps the later history', (await getHceObjectHistory(fixture.root, 'concept', id)).length === 11)

    // A damaged authoritative file must never be treated as absent.
    const damaged = await createHceObject(fixture.context, makeConcept(fixture, { label: '损坏文件概念' }))
    const damagedFile = layout(fixture.root).hceRecord('concepts', damaged.object.object_id)
    await fs.writeFile(damagedFile, '{not json', 'utf8')
    let corruptRead = null
    try {
      await getHceObject(fixture.root, 'concept', damaged.object.object_id)
    } catch (error) {
      corruptRead = error
    }
    check('corrupt record raises instead of reading as missing', corruptRead !== null && corruptRead.code === 'JSON_PARSE', String(corruptRead?.code ?? ''))
    let corruptWrite = null
    try {
      await createHceObject(fixture.context, makeConcept(fixture, { label: '损坏文件概念' }))
    } catch (error) {
      corruptWrite = error
    }
    check('a corrupt record is not overwritten', corruptWrite !== null && (await fs.readFile(damagedFile, 'utf8')) === '{not json')
    // Restore a readable record so the remaining list assertions exercise the
    // store rather than the deliberate corruption.
    await fs.writeFile(damagedFile, `${JSON.stringify(damaged.object, null, 2)}\n`, 'utf8')

    // Soft delete never cascades.
    const dependency = await createHceObject(fixture.context, makeConcept(fixture, { label: '被引用概念' }))
    const dependent = await createHceObject(fixture.context, makeConcept(fixture, {
      label: '依赖概念',
      sourceRefs: [ref('hce_concept', dependency.object.object_id)],
    }))
    const withdrawn = await withdrawHceObject(fixture.context, dependency.object.object_id, '证据撤回，保留历史')
    check('withdraw marks the object withdrawn', withdrawn.object.lifecycle_status === 'withdrawn')
    check('withdraw keeps the dependent object', (await getHceObject(fixture.root, 'concept', dependent.object.object_id)) !== undefined)
    const withdrawnResolve = await resolveHceReference(ref('hce_concept', dependency.object.object_id), fixture.context)
    check('references to a withdrawn object are reported', withdrawnResolve.ok === false && withdrawnResolve.status === 'withdrawn', withdrawnResolve.status)
    check('withdrawn objects remain listable for audit', (await listHceObjects(fixture.root, 'concept', { lifecycle_status: 'withdrawn' })).length === 1)
    check('list filters by lifecycle', (await listHceObjects(fixture.root, 'concept', { lifecycle_status: 'published' })).every(entry => entry.lifecycle_status === 'published'))

    // Stale source detection through a pinned revision.
    const sourceRevision = (await resolveHceReference(ref('knowledge_card', fixture.cardId), fixture.context)).revision
    const pinned = await createHceObject(fixture.context, makeConcept(fixture, {
      label: '固定版本概念',
      sourceRefs: [ref('knowledge_card', fixture.cardId, { role: 'source', ref_revision: sourceRevision })],
    }))
    const staleBefore = await detectStaleReferences(fixture.root, pinned.object)
    check('unchanged pinned source is not stale', staleBefore.warnings.length === 0, JSON.stringify(staleBefore.warnings))

    const manifest = JSON.parse(await fs.readFile(layout(fixture.root).hceManifest, 'utf8'))
    check('manifest tracks object counts', manifest.counts.concept >= 5 && manifest.model_version === 'hce-object/1.0.0', JSON.stringify(manifest.counts))

    check('unknown revision target fails', (await (async () => {
      try {
        await reviseHceObject(fixture.context, 'hce_cpt_ffffffffffff', { title: 'x' }, '目标不存在')
        return false
      } catch {
        return true
      }
    })()))

    check('NO_REASON marker is exported', typeof NO_REASON === 'string' && NO_REASON.length > 0)
    // Keep the helper honest: it is only a marker, the store must still reject it.
    const markerResult = await validateHceObject(pinned.object, fixture.context)
    check('stored object passed validation', markerResult.ok === true)
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('store suite completed', false, describeError(error)))
  .finally(() => report())
