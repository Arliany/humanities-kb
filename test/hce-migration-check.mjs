/**
 * HCE Phase 1 — migration package round-trip (§9.5, §15.6).
 *
 *   node test/hce-migration-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createHceFixture } from './fixtures/hce-fixture.mjs'
import {
  makeBridge, makeConcept, makeFocus, makeFramework, makeGap, makeLens, makeMechanism, makeRelation, makeStructure, makeTheory, ref,
} from './fixtures/hce-objects.mjs'
import { createHceObject, getHceObject, listHceObjects } from '../lib/hce/store.js'
import { createLearningFocusProfile, createLearningIntentSnapshot, listLearningFocusProfiles } from '../lib/hce/focus.js'
import { validateHceObject } from '../lib/hce/validate.js'
import { exportKnowledgeBase } from '../lib/export/pack.js'
import { readZip } from '../lib/export/zip.js'
import { openIndex } from '../lib/search/index.js'
import { ensureKb } from '../lib/core/config.js'
import { ensureLayout, layout } from '../lib/core/paths.js'
import { ensureDir, walkFiles } from '../lib/core/fsx.js'

const { check, report } = createSuite('HCE-MIGRATION')
const participant = (role, id) => ({ role, ref: ref('hce_concept', id) })

async function main() {
  const fixture = await createHceFixture()
  let importedRoot = null
  let importedIndex = null
  try {
    const a = (await createHceObject(fixture.context, makeConcept(fixture, { label: '迁移概念甲' }))).object
    const b = (await createHceObject(fixture.context, makeConcept(fixture, { label: '迁移概念乙' }))).object
    const relation = (await createHceObject(fixture.context, makeRelation(fixture, {
      type: 'explains', participants: [participant('explainer', a.object_id), participant('explained', b.object_id)],
    }))).object
    const theory = (await createHceObject(fixture.context, makeTheory(fixture, { conceptRefs: [ref('hce_concept', a.object_id)] }))).object
    const mechanism = (await createHceObject(fixture.context, makeMechanism(fixture, { theoryRefs: [ref('hce_theory', theory.object_id)] }))).object
    const lens = (await createHceObject(fixture.context, makeLens(fixture, { theoryRefs: [ref('hce_theory', theory.object_id)] }))).object
    const structure = (await createHceObject(fixture.context, makeStructure(fixture, {
      componentRefs: [ref('hce_concept', a.object_id), ref('hce_concept', b.object_id), ref('hce_relation', relation.object_id)],
      derivedFromRefs: [ref('hce_relation', relation.object_id)],
    }))).object
    const framework = (await createHceObject(fixture.context, makeFramework(fixture, {
      conceptRefs: [ref('hce_concept', a.object_id), ref('hce_concept', b.object_id)],
      theoryRefs: [ref('hce_theory', theory.object_id)],
      mechanismRefs: [ref('hce_mechanism', mechanism.object_id)],
      structureRefs: [ref('hce_structure', structure.object_id)],
      lensRefs: [ref('hce_lens', lens.object_id)],
      bridges: [makeBridge(fixture, ref('hce_concept', a.object_id), ref('hce_concept', b.object_id))],
    }))).object
    const gap = (await createHceObject(fixture.context, makeGap(fixture, { title: '迁移缺口' }))).object
    const focus = await createLearningFocusProfile(fixture.context, makeFocus(fixture, { level: 'long_term', primaryFocus: '迁移长期目标' }))
    const snapshot = await createLearningIntentSnapshot(fixture.context, 'job_hce_migrate', [focus.object.object_id], { raw_text: '迁移测试任务' })

    const expectedConcepts = await listHceObjects(fixture.root, 'concept')
    const reportExport = await exportKnowledgeBase(fixture.context, {
      profile: 'knowledge_only',
      outputDir: path.join(fixture.root, 'exports'),
    })
    check('knowledge-only export succeeds', reportExport.ok === true && reportExport.verification.ok === true)
    check('export contains HCE records', reportExport.manifest.files.some(file => file.path.startsWith('knowledge/hce/')), String(reportExport.manifest.files.length))
    check('export contains focus snapshots', reportExport.manifest.files.some(file => file.path.startsWith('learning-state/hce-focus/')))

    // Extract into a second root, exactly as a user unzipping the package would.
    const archive = await fs.readFile(reportExport.archive)
    const parsed = readZip(archive)
    importedRoot = path.join(os.tmpdir(), `hkb-hce-import-${Date.now().toString(36)}`)
    await ensureDir(importedRoot)
    for (const entry of parsed.entries) {
      const target = path.join(importedRoot, ...entry.name.split('/'))
      await ensureDir(path.dirname(target))
      await fs.writeFile(target, entry.data)
    }
    await ensureKb(importedRoot)
    await ensureLayout(importedRoot)
    importedIndex = await openIndex(importedRoot)
    const importedContext = { root: importedRoot, index: importedIndex, config: { retrieval: {}, embedding: {} } }

    check('manifest survived the round-trip', JSON.parse(await fs.readFile(layout(importedRoot).hceManifest, 'utf8')).counts.concept >= 2)
    const importedConcepts = await listHceObjects(importedRoot, 'concept')
    check('all concepts reappear after import', importedConcepts.length === expectedConcepts.length, `${importedConcepts.length}/${expectedConcepts.length}`)
    for (const type of ['relation', 'mechanism', 'theory', 'lens', 'structure', 'framework', 'research_gap']) {
      const rows = await listHceObjects(importedRoot, type)
      check(`imported ${type}`, rows.length >= 1, String(rows.length))
    }

    const importedConcept = await getHceObject(importedRoot, 'concept', a.object_id)
    check('imported concept is byte-identical', JSON.stringify(importedConcept) === JSON.stringify(await getHceObject(fixture.root, 'concept', a.object_id)))
    const importedEntityValid = await validateHceObject(importedConcept, importedContext)
    check('imported references still resolve', importedEntityValid.ok === true, JSON.stringify(importedEntityValid.errors).slice(0, 240))

    const importedSnapshots = await fs.readdir(layout(importedRoot).hceFocusSnapshots)
    check('focus snapshot survived import', importedSnapshots.includes(`${snapshot.snapshot.object_id}.json`), importedSnapshots.join(','))
    const importedFocus = await listLearningFocusProfiles(importedRoot)
    check('focus profile survived import', importedFocus.length === 1 && importedFocus[0].data.primary_focus === '迁移长期目标')

    // Authority files must be portable: no device roots and no credentials.
    const hceFiles = [
      ...(await walkFiles(path.join(importedRoot, 'knowledge', 'hce'))),
      ...(await walkFiles(path.join(importedRoot, 'learning-state', 'hce-focus'))),
    ]
    let absolutePathHits = 0
    let secretHits = 0
    for (const file of hceFiles) {
      const text = await fs.readFile(file, 'utf8')
      if (text.includes(fixture.root) || text.includes(importedRoot)) absolutePathHits += 1
      if (/(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/i.test(text)) secretHits += 1
    }
    check('HCE files contain no device-local absolute paths', absolutePathHits === 0, String(absolutePathHits))
    check('HCE files contain no credentials', secretHits === 0, String(secretHits))

    // Phase 2+ algorithms are explicitly out of scope; the data model only reserves fields.
    check('exports did not create a vector index for HCE', reportExport.manifest.excluded_sections.some(item => String(item).includes('indexes')))
    check('gap keeps proposal status for phase 5', gap.data.proposal_status === 'proposed' && (await getHceObject(importedRoot, 'research_gap', gap.object_id)).data.proposal_status === 'proposed')
  } finally {
    importedIndex?.close?.()
    if (importedRoot !== null) await fs.rm(importedRoot, { recursive: true, force: true }).catch(() => {})
    await fixture.close()
  }
}

await main()
  .catch(error => check('migration suite completed', false, describeError(error)))
  .finally(() => report())
