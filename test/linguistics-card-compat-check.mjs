/**
 * Phase 2 checks: the five native card types keep working, and the optional
 * linguistics block round-trips without touching frontmatter or old cards.
 *
 *   node test/linguistics-card-compat-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb } from '../lib/core/config.js'
import { openIndex } from '../lib/search/index.js'
import { getCard, listVersions, saveCard } from '../lib/knowledge/store.js'
import { parseLinguisticAnnotations, serializeAnnotationBlock, upsertAnnotationSection } from '../lib/linguistics/annotation.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const BOOK = 'bk_compat'
const CHAPTER = 'bk_compat_ch1'
const EVIDENCE = [{ book_id: BOOK, chapter_id: CHAPTER, pdf_page: 2, anchor_snippet: '语言符号由能指与所指构成' }]

function conceptBody() {
  return [
    '## 语境定义\n符号是能指与所指的结合体，能指是声音形象，所指是概念。',
    '## 概念边界\n它不同于单纯的指称关系：符号强调形式与概念的统一。',
    '## 理论功能\n用来说明语言形式为何能承载意义，以及任意性的位置。',
    '## 适用范围\n适用于语言系统内部的符号分析，不直接解释社会语境。',
  ].join('\n\n')
}

function closeReadingBody() {
  return [
    '## 文本定位\n本章开篇定义符号，并把能指与所指区分开来。',
    '## 形式观察\n定义句采用「由……构成」的判断句式，随后给出两个术语。',
    '## 解释主张\n作者用这一区分把声音与概念分开，避免把符号等同于词。',
    '## 其他可能解释\n也可以把这句话读作对心理主义的批评，但本章证据不足。',
  ].join('\n\n')
}

function unit(mechanism, extra = {}) {
  return {
    unit_type: mechanism === 'metonymy' ? 'metonymy_mapping' : 'sense',
    analysis_origin: 'author_explicit',
    expression: '语言符号',
    language: 'zh',
    context_summary: '作者在定义符号时使用该表达。',
    contextual_sense: '能指与所指的结合体。',
    mechanism,
    knowledge_kind: 'AUTHOR_CLAIM',
    support_status: 'supported',
    confidence_label: 'high',
    evidence_refs: EVIDENCE.map(entry => ({ ...entry, printed_page: null })),
    ...extra,
  }
}

async function main() {
  const root = path.join(os.tmpdir(), `hkb-ling-card-${Date.now().toString(36)}`)
  try {
    await ensureKb(root)
    const index = await openIndex(root)
    const context = { root, index, config: { retrieval: {}, embedding: {} } }

    // ---- 1. A plain old card is unchanged ------------------------------
    const plain = await saveCard(context, {
      type: 'concept',
      title: '符号',
      body: conceptBody(),
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('plain card saves', plain.ok === true && plain.version === 1, JSON.stringify(plain.errors ?? []))
    check('plain card reports no linguistics block', plain.linguistics === null)
    const plainRead = await getCard(context, plain.item_id)
    check('plain card body round-trips', plainRead.body.includes('## 语境定义'))
    check('plain card evidence round-trips', plainRead.meta.evidence.length === 1 && plainRead.meta.evidence[0].pdf_page === 2)

    const second = await saveCard(context, {
      type: 'concept', title: '符号', body: conceptBody(), book_ids: [BOOK], chapter_ids: [CHAPTER], evidence: EVIDENCE, confidence: 'high',
    })
    check('re-saving increments the version', second.version === 2, String(second.version))
    check('version history is kept', (await listVersions(root, plain.item_id)).join(',') === '1,2')

    // ---- 2. An annotated card saves, parses and keeps its body ----------
    const annotations = {
      schema_version: 'hkb-linguistics-annotation/v1',
      created_by: 'agent',
      units: [unit('literal'), unit('metonymy', {
        unit_type: 'metonymy_mapping',
        expression: '符号',
        contextual_sense: '以「符号」代指整个语言系统。',
        support_status: 'hypothesized',
        confidence_label: 'medium',
        source_domain: '',
        target_domain: '',
      })],
    }
    const annotatedBody = upsertAnnotationSection(closeReadingBody(), annotations)
    const annotated = await saveCard(context, {
      type: 'close_reading',
      title: '符号定义句细读',
      body: annotatedBody,
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('annotated card saves', annotated.ok === true, JSON.stringify(annotated.errors ?? []))
    check('save result reports annotation units', annotated.linguistics?.unit_count === 2 && annotated.linguistics?.ok === true, JSON.stringify(annotated.linguistics))
    const annotatedRead = await getCard(context, annotated.item_id)
    const parsed = parseLinguisticAnnotations(annotatedRead.body)
    check('annotation survives the file round-trip', parsed.present === true && parsed.units.length === 2)
    check('unit ids are stable and prefixed', parsed.units.every(entry => String(entry.unit_id).startsWith('la_')))
    check('frontmatter did not gain a nested annotation field', annotatedRead.meta.linguistics === undefined)

    // ---- 3. A broken block is preserved and downgraded, not rewritten ---
    const brokenBody = `${closeReadingBody()}\n\n## 语言学分析\n\n<!-- hkb-linguistics:begin -->\n\`\`\`json\n{"schema_version":"hkb-linguistics-annotation/v1","units":[\n\`\`\`\n<!-- hkb-linguistics:end -->\n`
    const broken = await saveCard(context, {
      type: 'close_reading',
      title: '损坏注释测试',
      body: brokenBody,
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
      review_status: 'passed',
    })
    check('broken annotation fails validation', broken.ok === false && broken.errors.some(error => String(error).includes('语言学注释')), JSON.stringify(broken.errors))
    check('broken annotation downgrades passed to needs_review', broken.review_status === 'needs_review', String(broken.review_status))
    const brokenFile = await fs.readFile(path.join(root, broken.path), 'utf8')
    check('broken block stays in the original body', brokenFile.includes('{"schema_version":"hkb-linguistics-annotation/v1","units":['))
    check('card body is not rewritten by validation', brokenFile.includes('## 文本定位'))
    const brokenDefault = await saveCard(context, {
      type: 'close_reading',
      title: '损坏注释默认状态',
      body: brokenBody,
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('broken annotation forces needs_review even without requesting passed', brokenDefault.review_status === 'needs_review', String(brokenDefault.review_status))

    // ---- 4. Unknown annotation version warns but is not overwritten ------
    const future = {
      schema_version: 'hkb-linguistics-annotation/v9',
      created_by: 'agent',
      units: [unit('literal')],
    }
    const futureCard = await saveCard(context, {
      type: 'concept',
      title: '未来版本注释',
      body: upsertAnnotationSection(conceptBody(), future),
      book_ids: [BOOK],
      chapter_ids: [CHAPTER],
      evidence: EVIDENCE,
      confidence: 'high',
    })
    check('unknown annotation version still saves with a warning', futureCard.ok === true && futureCard.warnings.some(warning => String(warning).includes('未知注释版本')), JSON.stringify(futureCard.warnings))
    const futureRead = await getCard(context, futureCard.item_id)
    check('unknown version text is preserved verbatim', futureRead.body.includes('hkb-linguistics-annotation/v9'))

    // ---- 5. Unknown card type is still refused -------------------------
    let refused = null
    try {
      await saveCard(context, { type: 'frame', title: '非法类型', body: conceptBody(), evidence: EVIDENCE })
    } catch (error) {
      refused = error?.code ?? String(error?.message ?? error)
    }
    check('a sixth card type is refused', refused !== null, String(refused))

    // ---- 6. Serializer output parses back -----------------------------
    const block = serializeAnnotationBlock(annotations)
    const fromBlock = parseLinguisticAnnotations(`## 语言学分析\n\n${block}`)
    check('serialized block parses back', fromBlock.present === true && fromBlock.units.length === 2)

    index.close?.()
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
  .catch(error => check('card compatibility suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(() => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLINGUISTICS-CARD-COMPAT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
