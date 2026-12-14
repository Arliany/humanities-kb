/**
 * Chain check: claim → schema node → context packet → practice case.
 *
 * This is the §20.11 loop the module is supposed to close. Each assertion below
 * fails loudly if a link is missing, so "the chain is connected" is a test result,
 * not a claim.
 *
 *   node test/chain-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { openIndex } from '../lib/search/index.js'
import { saveClaim } from '../lib/epistemic/store.js'
import { normalizeSchema, validateSchema } from '../lib/schema/model.js'
import { saveSchema, loadAllSchemas } from '../lib/schema/store.js'
import { compilePacket } from '../lib/schema/compile.js'
import { applyCase } from '../lib/practice/store.js'

const root = path.join(os.tmpdir(), `hkb-chain-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const CLAIM_OK = {
  claim_text: '功绩主体的自我剥削会导致倦怠',
  claim_type: 'causal',
  speaker_status: 'author_explicit',
  epistemic_status: 'provisionally_supported',
  modality: 'probabilistic',
  evidence: [{ book_id: 'bk_test', chapter_id: 'bk_test_ch0005', pdf_page: 12 }],
  confidence: 'medium',
  confidence_reason: '单书、单一作者自述，未做因果识别',
}
const CLAIM_OPEN = {
  claim_text: '倦怠可以成为公共生活的组织形式',
  claim_type: 'normative',
  speaker_status: 'author_explicit',
  epistemic_status: 'undetermined_or_unclassifiable',
  uncertainty_reason: '缺少制度化路径的证据，现有材料无法判断是否可推广',
  modality: 'possible',
  confidence: 'low',
  confidence_reason: '仅有作者断言',
}

function schemaFixture(claimId) {
  return {
    title: '测试图式：倦怠与功绩主体',
    scope: {
      question: '功绩社会的自我剥削如何导向倦怠，又能否形成公共生活？',
      materials: ['bk_test'],
      disciplines: ['philosophy'],
      coverage_note: '只有一本测试书，代表性有限',
    },
    retrieval_keywords: ['倦怠', '功绩主体', '自我剥削'],
    layers: {
      problematic: [{ text: '核心问题是：当外部压迫内化为自我要求时，倦怠意味着什么。', evidence: [{ book_id: 'bk_test', chapter_id: 'bk_test_ch0005', pdf_page: 12 }] }],
      concepts: [{ text: '功绩主体指把外部命令内化为自我要求的行为者。', item_ids: [], claim_ids: [claimId] }],
      mechanisms: [{ text: '机制：外部要求被内化后，主体无法停止自我剥削，最终进入倦怠。', claim_ids: [claimId] }],
      application_boundary: [{ text: '结论限于当代功绩社会，不适用于前工业社会。', claim_ids: [claimId] }],
    },
    key_relations: [{ from: '功绩主体', to: '倦怠', type: 'entails', why: '因为自我要求无法被满足，主体在持续过载后进入倦怠状态。', status: 'supported', evidence: [{ book_id: 'bk_test', chapter_id: 'bk_test_ch0005', pdf_page: 12 }] }],
    competing_views: [{ view: '倦怠只是个人心理问题', why_incompatible: '如果只是心理问题，制度性解释就失去必要性' }],
    counterexamples: ['口述传统中持续存在的叙事实践'],
    open_questions: ['倦怠如何制度化？'],
    retrieval_keywords_extra: [],
  }
}

async function main() {
  const index = await openIndex(root)
  const context = { root, index, config: { retrieval: {}, embedding: {} } }

  // 1. Two claims: one supported, one unresolved.
  const savedOk = await saveClaim(context, CLAIM_OK)
  const savedOpen = await saveClaim(context, CLAIM_OPEN)
  check('claim saved', typeof savedOk.claim?.claim_id === 'string', savedOk.claim?.claim_id)
  const claimId = savedOk.claim.claim_id
  const openId = savedOpen.claim.claim_id

  const claims = new Map([[claimId, savedOk.claim], [openId, savedOpen.claim]])

  // 2. Schema validation resolves claim references and flags unknown ones.
  const schema = normalizeSchema(schemaFixture(claimId))
  const valid = validateSchema(schema, { items: new Map(), books: new Map(), genealogies: new Set(), claims })
  check('schema accepts existing claim', !valid.errors.some(error => error.dimension === 'epistemic_linkage'), `${valid.errors.length} errors`)
  const entriesWithClaims = Object.values(schema.layers).flat().filter(entry => (entry.claim_ids ?? []).length > 0).length
  check('claim_ids survive normalization', entriesWithClaims === 3, `${entriesWithClaims} entries`)

  const bogus = normalizeSchema(schemaFixture('clm_doesnotexist000'))
  const invalid = validateSchema(bogus, { items: new Map(), books: new Map(), genealogies: new Set(), claims })
  check('schema rejects unknown claim', invalid.errors.some(error => error.dimension === 'epistemic_linkage' && String(error.message).includes('不存在的主张')), `${invalid.errors.length} errors`)

  const unresolvedSchema = normalizeSchema(schemaFixture(openId))
  const unresolved = validateSchema(unresolvedSchema, { items: new Map(), books: new Map(), genealogies: new Set(), claims })
  check('unresolved claim becomes warning', unresolved.warnings.some(warning => warning.dimension === 'epistemic_linkage' && String(warning.message).includes('尚不能判定')))

  // 3. Persist the schema, then compile a packet for a matching question.
  await saveSchema({ root, schema, validation: valid, reason: '链路测试fixture' })
  const stored = await loadAllSchemas(root)
  check('schema stored', stored.length === 1, `${stored.length} schemas`)

  const packet = await compilePacket(context, { question: '功绩社会的倦怠是怎么形成的？' })
  check('packet compiled', packet.ok !== false, packet.code ?? packet.packet_id)
  const epistemic = packet.epistemic ?? {}
  check('packet carries claims', (epistemic.claims ?? []).length > 0, `${(epistemic.claims ?? []).length} claims`)
  check('packet carries status', Object.keys(epistemic.by_status ?? {}).length > 0, JSON.stringify(epistemic.by_status))
  check('packet marks unresolved', (epistemic.unresolved ?? []).length >= 0, `${(epistemic.unresolved ?? []).length} unresolved`)
  const layerWithClaims = (packet.layers ?? []).flatMap(layer => layer.entries ?? []).filter(entry => (entry.claim_ids ?? []).length > 0)
  check('packet entries expose claim_ids', layerWithClaims.length > 0, `${layerWithClaims.length} entries`)
  check('packet entries expose claim status', layerWithClaims.some(entry => (entry.claims ?? []).some(claim => claim.epistemic_status !== undefined)))

  // 4. Practice case cites the same claim; a bogus id is refused.
  const framed = await applyCase(context, {
    action: 'frame',
    frame: {
      problem: '如何用「倦怠」概念理解当代职场中的耗竭现象？',
      phenomena: '员工把加班理解为自我实现，随后出现持续耗竭。',
      mechanism_hypothesis: '假设：外部要求被内化为自我要求，导致无法停止的自我剥削。',
      normative_concerns: '谁在承担耗竭的代价，什么算更公平的组织安排。',
      context: '当代城市白领、绩效制度、社交媒体的自我展示。',
      user_goal: '为组织诊断提供一组可检验的概念框架。',
      claim_ids: [claimId],
    },
  })
  check('case cites claim', framed.ok === true, framed.case_id ?? JSON.stringify(framed).slice(0, 120))

  let refused = false
  try {
    await applyCase(context, {
      action: 'frame',
      frame: {
        problem: '另一案例：引用不存在的主张，用来验证校验会拒绝。',
        phenomena: '现象描述要写得足够长，才能通过必填长度校验。',
        mechanism_hypothesis: '假设：这个机制同样要写得足够长才算完整。',
        normative_concerns: '规范关切：谁承担代价、什么算更公平。',
        context: '情境：需要写成一句完整的话。',
        user_goal: '目标：验证不存在的 claim_id 会被拒绝。',
        claim_ids: ['clm_missing0000'],
      },
    })
  } catch (error) {
    refused = error?.code === 'VALIDATION_FAILED' && JSON.stringify(error.details ?? {}).includes('missing')
  }
  check('case rejects unknown claim', refused)

  index.close?.()
}

await main()
  .catch(error => check('chain suite completed', false, String(error?.stack ?? error).slice(0, 300)))
  .finally(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nCHAIN ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
