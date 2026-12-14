/**
 * Relation vocabulary check for the consolidation extension.
 *
 * `same_as` was added because the consolidation run has to record adjudicated
 * identity between two cards that must NOT be merged (D1/D2: cross-book cards stay
 * separate). Before this change the vocabulary had no member meaning "same
 * referent", so consolidation could only have written `supports`/`compares_with`,
 * which assert something else. These checks pin the added behaviour and prove the
 * old types still behave.
 *
 *   node --experimental-sqlite test/relation-same-as-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { saveRelation } from '../lib/knowledge/store.js'
import { layout } from '../lib/core/paths.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hkb-rel-'))
  const relations = layout(root).relations
  await fs.mkdir(path.dirname(relations), { recursive: true })
  const upserted = []
  const context = { root, index: { upsertRelation: relation => upserted.push(relation) } }
  const evidence = [{ book_id: 'bk_a', chapter_id: 'bk_a_ch0001', anchor_snippet: '同一概念的独立界定' }]

  const same = await saveRelation(context, {
    from: 'k_aaaaaaaaaaaa',
    to: 'k_bbbbbbbbbbbb',
    type: 'same_as',
    note: '同指：两书对同一概念给出独立界定；不合并，各自保留所属书的语境。',
    evidence,
    confidence: 'high',
  })
  check('same_as is accepted', same.type === 'same_as')
  check('same_as is symmetric (no directed flag)', same.direction === 'symmetric', same.direction)
  check('same_as keeps both cards separate (from/to preserved)', same.from === 'k_aaaaaaaaaaaa' && same.to === 'k_bbbbbbbbbbbb')
  check('same_as carries evidence', Array.isArray(same.evidence) && same.evidence.length === 1)
  check('same_as writes an r_ relation id', /^r_[0-9a-f]{12}$/.test(same.relation_id), same.relation_id)
  check('same_as reaches the index', upserted.some(relation => relation.relation_id === same.relation_id))

  const raw = await fs.readFile(relations, 'utf8')
  const rows = raw.split('\n').filter(Boolean).map(line => JSON.parse(line))
  check('same_as is persisted to relations.jsonl', rows.length === 1 && rows[0].type === 'same_as', String(rows.length))

  const distinction = await saveRelation(context, {
    from: 'k_aaaaaaaaaaaa',
    to: 'k_bbbbbbbbbbbb',
    type: 'distinction',
    note: '同词异指：两卡使用同一术语指不同理论语境下的不同义项。',
    evidence,
  })
  check('distinction still accepted', distinction.type === 'distinction')
  check('different type produces a different relation id', distinction.relation_id !== same.relation_id)

  let rejected = null
  try {
    await saveRelation(context, { from: 'k_aaaaaaaaaaaa', to: 'k_bbbbbbbbbbbb', type: 'merged_into', evidence })
  } catch (error) {
    rejected = error
  }
  check('unknown relation types are still rejected', rejected?.code === 'BAD_ARGUMENT', rejected?.code ?? 'no error')

  let missingEvidence = null
  try {
    await saveRelation(context, { from: 'k_aaaaaaaaaaaa', to: 'k_bbbbbbbbbbbb', type: 'same_as', evidence: [] })
  } catch (error) {
    missingEvidence = error
  }
  check('same_as still requires evidence', missingEvidence?.code === 'VALIDATION_FAILED', missingEvidence?.code ?? 'no error')

  await fs.rm(root, { recursive: true, force: true })
  const failed = results.filter(result => !result.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
