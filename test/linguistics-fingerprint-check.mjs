/**
 * Phase 1 checks: protocol snapshots change the idempotency fingerprint for the
 * new protocol, while the six shipped disciplines keep the original formula.
 *
 *   node test/linguistics-fingerprint-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { sha256 } from '../lib/core/fsx.js'
import { openIndex } from '../lib/search/index.js'
import { prepareChapter } from '../lib/learn/worker.js'
import {
  LINGUISTICS_PROTOCOL_ID,
  protocolHash,
  protocolTemplatePath,
  resolveLinguisticsProtocol,
} from '../lib/linguistics/protocol.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const roots = []
const tempRoot = label => {
  const root = path.join(import.meta.dirname, '..', 'tmp', `ling-fp-${label}-${Date.now().toString(36)}`)
  roots.push(root)
  return root
}

const BOOK = 'bk_fp'
const CHAPTER = 'bk_fp_ch1'
const CHAPTER_TEXT = [
  '他陷入思想的深渊，无法自拔。这个说法把一个抽象的思维困境说成有深度、会坠落的空间。',
  '同一章随后又用「走出迷雾」描述理解过程，说明作者反复借助空间经验组织抽象概念。',
  '不过，只有这一处表达并不能证明存在稳定的概念隐喻，仍需比较同一作者的其他文本。',
].join('\n').repeat(6)

const MODEL = 'test:fake'

function reply(linguistic) {
  return JSON.stringify({
    chapter_note: {
      核心问题: '本章讨论抽象思维如何被空间经验组织，以及这种表达的限度。',
      本章功能: '为后文的概念隐喻分析提供语言材料与初步分类。',
      关键论点: '作者用「深渊」「迷雾」等空间表达描述思维困境与理解过程。',
      概念与用法: '「深渊」是空间词，「思想的深渊」把思维领域说成有深度的空间。',
      与前后的关系: '与上一章关于语言符号任意性的讨论形成从形式到意义的过渡。',
      待复核: '是否构成稳定的概念隐喻，需要比较作者其他章节的用例。',
    },
    concepts: [],
    evidence: [
      { pdf_page: null, anchor_snippet: '陷入思想的深渊' },
      { pdf_page: null, anchor_snippet: '走出迷雾' },
    ],
    confidence: 'medium',
    confidence_reason: '只有单章用例，尚未做跨文本比较。',
    linguistic_units: linguistic ? [{
      unit_type: 'expression',
      analysis_origin: 'agent_analysis',
      expression: '思想的深渊',
      language: 'zh',
      context_summary: '作者描述抽象思维困境的句子。',
      basic_sense: '深渊指很深、难以脱身的空间。',
      contextual_sense: '思维的困境被说成会坠落的空间。',
      mechanism: 'metaphor',
      source_domain: '空间/深度经验',
      target_domain: '抽象思维困境',
      mapping_pairs: [{ source_element: '深渊的深度', target_element: '思维困境的程度', anchor_snippet: '思想的深渊' }],
      inferences: ['困境越深越难脱身'],
      non_projected_features: ['物理坠落的方向不必投射'],
      context_conditions: ['汉语书面语中描述思维困境'],
      alternative_analyses: ['也可能是惯用化表达，未必是稳定概念隐喻'],
      limitations: ['单章单例，不能证明跨文本普遍性'],
      knowledge_kind: 'AGENT_INFERENCE',
      support_status: 'hypothesized',
      confidence_label: 'low',
      anchor_snippet: '陷入思想的深渊',
    }] : [],
  })
}

async function main() {
  const root = tempRoot('main')
  const kb = await ensureKb(root)
  const textDir = path.join(root, 'sources', BOOK, 'text')
  await fs.mkdir(textDir, { recursive: true })
  await fs.writeFile(path.join(textDir, `${CHAPTER}.txt`), CHAPTER_TEXT, 'utf8')
  const index = await openIndex(root)
  const config = { retrieval: {}, embedding: {} }
  let lastPrompt = ''
  let linguisticPrompt = ''
  const chat = async prompt => {
    lastPrompt = prompt
    if (prompt.includes('linguistic_units')) linguisticPrompt = prompt
    return reply(true)
  }
  const context = { root, index, config, chat, modelLabel: MODEL }
  const target = {
    book: { book_id: BOOK, title: '隐喻研究', primary_discipline: 'linguistics' },
    chapter: { chapter_id: CHAPTER, title: '第一章 空间与思维', pdf_pages: [1, 2] },
  }
  const sourceHash = sha256(CHAPTER_TEXT)
  const kbId = kb.kb_id
  const oldFingerprint = protocolText => sha256([kbId, BOOK, CHAPTER, sourceHash, sha256(protocolText), MODEL].join('|'))

  // ---- 1. No snapshot: the pre-existing formula is preserved --------------
  const noSnapshot = await prepareChapter(context, target, {})
  const templateText = await fs.readFile(protocolTemplatePath(LINGUISTICS_PROTOCOL_ID), 'utf8')
  check('no-snapshot learning still succeeds', noSnapshot.status === 'ready', noSnapshot.log?.reason ?? noSnapshot.status)
  check('legacy fingerprint formula is unchanged', noSnapshot.log.fingerprint === oldFingerprint(templateText))
  check('learning log records the protocol id', noSnapshot.log.protocol_id === 'linguistics', String(noSnapshot.log.protocol_id))

  // ---- 2. Extension snapshot binds protocol id + hash ---------------------
  const snapshot = await resolveLinguisticsProtocol({ root, requestedProtocolId: LINGUISTICS_PROTOCOL_ID })
  check('snapshot hash uses canonical text', snapshot.hash === protocolHash(snapshot.text))
  const withSnapshot = await prepareChapter(context, target, { protocolSnapshot: snapshot })
  const expectedExt = sha256([kbId, BOOK, CHAPTER, sourceHash, `ext:linguistics:${snapshot.hash}`, MODEL].join('|'))
  check('extension fingerprint binds protocol id and hash', withSnapshot.log.fingerprint === expectedExt)
  check('extension fingerprint differs from the legacy formula', withSnapshot.log.fingerprint !== oldFingerprint(templateText))

  // ---- 3. Same snapshot is idempotent; edited snapshot is not -------------
  const again = await prepareChapter(context, target, { protocolSnapshot: snapshot })
  check('same snapshot keeps the same fingerprint', again.log.fingerprint === withSnapshot.log.fingerprint)
  const edited = { ...snapshot, text: `${snapshot.text}\n\n额外规则：必须给出反例。`, hash: protocolHash(`${snapshot.text}\n\n额外规则：必须给出反例。`) }
  const changed = await prepareChapter(context, target, { protocolSnapshot: edited })
  check('edited snapshot changes the fingerprint', changed.log.fingerprint !== withSnapshot.log.fingerprint)

  // ---- 4. Explicit shipped discipline keeps the legacy formula -----------
  const philosophy = await resolveLinguisticsProtocol({ root, requestedProtocolId: 'philosophy' })
  const philosophyPrep = await prepareChapter(context, target, { protocolSnapshot: philosophy })
  check('explicit shipped discipline keeps legacy compatibility', philosophyPrep.log.fingerprint === oldFingerprint(philosophy.text))

  // ---- 5. The linguistics prompt asks for annotations; cards carry them ---
  check('linguistics prompt asks for linguistic_units', linguisticPrompt.includes('linguistic_units'))
  check('non-linguistic prompt does not ask for annotations', lastPrompt.includes('linguistic_units') === false)
  const note = withSnapshot.cards?.find(card => card.type === 'chapter_note')
  check('chapter note carries an annotation block', typeof note?.body === 'string' && note.body.includes('<!-- hkb-linguistics:begin -->'))
  check('unit keeps source/target domains and mapping', note.body.includes('"source_domain": "空间/深度经验"') && note.body.includes('"target_domain": "抽象思维困境"'))
  check('unit evidence is verbatim', note.body.includes('陷入思想的深渊'))
  check('unit evidence is merged into the card evidence', (note.evidence ?? []).some(entry => entry.anchor_snippet === '陷入思想的深渊'))
  check('auto-learned card stays needs_review', note.review_status === 'needs_review')

  index.close?.()
}

await main()
  .catch(error => check('fingerprint suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    for (const root of roots) await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLINGUISTICS-FINGERPRINT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
