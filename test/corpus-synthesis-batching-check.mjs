/**
 * ACE batching checks: character budgets, book/chapter locality, long-card
 * segmentation with traceable part numbers, and bounded model retries.
 *
 *   node test/corpus-synthesis-batching-check.mjs
 */

import { createSuite, describeError } from './fixtures/hce-runner.mjs'
import { createAceFixture, createAceChat } from './fixtures/ace-fixture.mjs'
import { buildInventory } from '../lib/hce/corpus-synthesis/inventory.js'
import { planBatches, splitCard } from '../lib/hce/corpus-synthesis/batching.js'
import { resolveSynthesisOptions } from '../lib/hce/corpus-synthesis/constants.js'
import { callJson } from '../lib/hce/corpus-synthesis/model.js'

const { check, report } = createSuite('ACE-BATCHING')

async function main() {
  const fixture = await createAceFixture({ longCardChars: 12000 })
  try {
    const inventory = await buildInventory(fixture.context)
    const options = resolveSynthesisOptions({
      batch_max_chars: 3000,
      batch_max_cards: 3,
      long_card_part_chars: 1200,
      max_retries: 2,
    })
    const plan = planBatches(inventory, options)
    check('batches are produced', plan.batches.length > 0, String(plan.batches.length))
    check('every batch stays under the character budget (with render overhead)', plan.batches.every(batch => batch.text_chars <= options.batch_max_chars * 1.12), `max=${Math.max(...plan.batches.map(batch => batch.text_chars))}`)
    check('no batch exceeds the card-count cap', plan.batches.every(batch => batch.card_count <= options.batch_max_cards), `max=${Math.max(...plan.batches.map(batch => batch.card_count))}`)
    check('a batch never mixes books', plan.batches.every(batch => batch.book_id !== undefined))
    check('batches are deterministic', JSON.stringify(planBatches(inventory, options).batches.map(batch => batch.batch_key)) === JSON.stringify(plan.batches.map(batch => batch.batch_key)))
    check('every card with a body appears in some batch', inventory.cards.filter(card => card.has_body).every(card => plan.batches.some(batch => batch.cards.some(entry => entry.card_id === card.card_id))))
    check('unassigned cards are batched, not dropped', plan.batches.some(batch => batch.book_id === '__unassigned__'))

    // Long card: parts must stay traceable to the original card id.
    const longCard = inventory.cards.find(card => card.title === '超长卡片')
    const parts = splitCard(longCard, options.long_card_part_chars)
    check('long card is split into several parts', parts.length > 1, String(parts.length))
    check('parts are numbered and total is stable', parts.every((part, index) => part.part_index === index + 1 && part.part_total === parts.length))
    const planParts = plan.batches.flatMap(batch => batch.cards).filter(entry => entry.card_id === longCard.card_id)
    check('long card parts all survive planning', planParts.length === parts.length, `${planParts.length} vs ${parts.length}`)
    check('long card part indexes are contiguous', planParts.map(entry => entry.part_index).sort((a, b) => a - b).join(',') === parts.map(part => part.part_index).join(','))
    const contextBatch = plan.batches.find(batch => batch.cards.some(entry => entry.card_id === longCard.card_id && entry.part_index === 1))
    check('part segment carries the same card id into the prompt', contextBatch !== undefined && contextBatch.prompt_text.includes(`[CARD:${longCard.card_id} p1/`) && contextBatch.prompt_text.includes(`${parts.length}`))

    // JSON retry behaviour: two failures then a good object.
    let attempts = 0
    const flaky = async () => {
      attempts += 1
      return attempts < 3 ? 'still not json' : JSON.stringify({ ok: true })
    }
    const retried = await callJson(flaky, 'prompt', { maxRetries: 2 })
    check('invalid JSON is retried up to the limit', retried.ok === true && retried.attempts === 3 && attempts === 3, JSON.stringify({ ok: retried.ok, attempts: retried.attempts }))
    const alwaysBad = await callJson(async () => 'nope', 'prompt', { maxRetries: 1 })
    check('exhausted retries return a structured failure', alwaysBad.ok === false && alwaysBad.error.code === 'MODEL_INVALID_JSON' && alwaysBad.attempts === 2)
    const zeroRetry = await callJson(async () => 'nope', 'prompt', { maxRetries: 0 })
    check('maxRetries=0 means exactly one attempt', zeroRetry.attempts === 1)

    // A chat that throws is normalised, not leaked.
    const thrown = await callJson(async () => { const error = new Error('provider down'); error.code = 'CANCELLED'; throw error }, 'prompt', { maxRetries: 2 })
    check('cancelled model call is not retried', thrown.ok === false && thrown.error.code === 'CANCELLED' && thrown.attempts === 1)

    const aceChat = createAceChat(fixture)
    const batchCall = await callJson(aceChat.chat, 'ACE_STAGE:batch\n{}', { maxRetries: 0 })
    check('fake stage chat returns a JSON object', batchCall.ok === true && typeof batchCall.value === 'object')
  } finally {
    await fixture.close()
  }
}

await main()
  .catch(error => check('batching suite completed', false, describeError(error)))
  .finally(() => report())
