/**
 * ACE inventory checks: the whole library is enumerated from the index, every
 * card is read, failures are isolated, unassigned cards stay visible, and content
 * fingerprints are stable until a card actually changes.
 *
 *   node test/corpus-synthesis-inventory-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture } from './fixtures/ace-fixture.mjs'
import { buildInventory, inventorySnapshot } from '../lib/hce/corpus-synthesis/inventory.js'
import { saveCard } from '../lib/knowledge/store.js'

const { check, report } = createSuite('ACE-INVENTORY')

async function main() {
  const fixture = await createAceFixture()
  try {
    const inventory = await buildInventory(fixture.context)
    const indexedCards = fixture.index.listItems({})
    check('books counted from the index', inventory.counts.books_total === 3 && inventory.books.length === 3, String(inventory.counts.books_total))
    check('chapters counted from the index', inventory.counts.chapters_total === 4, String(inventory.counts.chapters_total))
    check('cards counted matches the index', inventory.counts.cards_total === indexedCards.length, `${inventory.counts.cards_total} vs ${indexedCards.length}`)
    check('needs_review cards are still processed', inventory.cards.some(card => card.review_status === 'needs_review'), JSON.stringify(inventory.counts.status_distribution))
    check('unassigned card is not dropped', inventory.unassigned.length === 1 && inventory.unassigned[0] === fixture.cards.find(card => card.title === '未归属的方法概念').card_id, JSON.stringify(inventory.unassigned))
    check('cards_by_book accounts for the assigned cards', Object.values(inventory.counts.cards_by_book).reduce((sum, value) => sum + value, 0) === inventory.counts.cards_total - inventory.unassigned.length)
    check('every readable card has a body in memory', inventory.cards.every(card => card.has_body === true && card.chars > 0))
    check('inventory records a fingerprint per card', inventory.cards.every(card => /^[a-f0-9]{64}$/.test(card.fingerprint)))
    check('source manifest covers every card', Object.keys(inventory.source_manifest.cards).length === inventory.counts.cards_total)

    const snapshot = inventorySnapshot(inventory)
    check('persisted snapshot carries no card body', snapshot.cards.every(card => card.body === undefined) && JSON.stringify(snapshot).length < JSON.stringify(inventory).length)

    const second = await buildInventory(fixture.context)
    const byId = new Map(second.cards.map(card => [card.card_id, card]))
    check('fingerprints are stable across reads', inventory.cards.every(card => byId.get(card.card_id)?.fingerprint === card.fingerprint))

    // A real content change must change the fingerprint, or incremental would miss it.
    const target = fixture.cards.find(card => card.title === '绩效主体')
    await saveCard(fixture.context, {
      id: target.card_id,
      type: 'concept',
      title: '绩效主体',
      body: '## 语境定义\n绩效主体在修订后指一种被绩效规范塑造、同时又解释自身的行动者。\n## 概念边界\n不同于纯粹的被动客体。\n## 理论功能\n解释自我要求与社会要求的关系。\n## 适用范围\n现代绩效社会。\n',
      book_ids: ['bk_econ_01'],
      chapter_ids: ['ch_econ_01a'],
      review_status: 'passed',
      confidence: 'medium',
    })
    const third = await buildInventory(fixture.context)
    const changed = third.cards.find(card => card.card_id === target.card_id)
    check('content change changes the fingerprint', changed.fingerprint !== inventory.cards.find(card => card.card_id === target.card_id).fingerprint)

    // A missing card file must be reported, not abort the walk.
    const missing = fixture.cards.find(card => card.title === '市场边界').card_id
    const missingFile = path.join(fixture.root, 'knowledge', 'concepts', `${missing}.md`)
    await fs.rm(missingFile, { force: true })
    const fourth = await buildInventory(fixture.context)
    check('missing card file is recorded as a failure', fourth.failures.some(failure => failure.card_id === missing), JSON.stringify(fourth.failures))
    check('other cards still processed after a failure', fourth.counts.cards_total === inventory.counts.cards_total - 1)
    check('missing card is not silently invented', fourth.cards.every(card => card.card_id !== missing))
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('inventory suite completed', false, describeError(error)))
  .finally(() => report())
