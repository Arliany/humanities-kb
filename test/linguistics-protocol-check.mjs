/**
 * Phase 1 checks: the `linguistics` protocol is installable, resolvable, and the
 * two learning entry points use the same snapshot.
 *
 *   node test/linguistics-protocol-check.mjs
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureKb, normalizeConfig } from '../lib/core/config.js'
import { layout } from '../lib/core/paths.js'
import { openIndex } from '../lib/search/index.js'
import { buildTools } from '../lib/tools/index.js'
import {
  LINGUISTICS_PROTOCOL_ID,
  PROTOCOL_IDS,
  ensureProtocolTemplates,
  protocolFile,
  resolveLinguisticsProtocol,
} from '../lib/linguistics/protocol.js'
import { jobSummary, readJob, waitForJob } from '../lib/learn/job-store.js'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}

const roots = []
const tempRoot = label => {
  const root = path.join(os.tmpdir(), `hkb-ling-protocol-${label}-${Date.now().toString(36)}`)
  roots.push(root)
  return root
}

async function seedBook(root) {
  const index = await openIndex(root)
  index.upsertBook({
    book_id: 'bk_proto',
    title: '语言符号导论',
    authors: ['测试作者'],
    primary_discipline: 'philosophy',
    parse: { status: 'parsed', pages: 10, text_pages: 9 },
    created_at: '2026-01-01T00:00:00.000Z',
  })
  index.upsertChapter('bk_proto', {
    chapter_id: 'bk_proto_ch1',
    book_id: 'bk_proto',
    ordinal: 1,
    title: '第一章 语言符号',
    status: 'pending',
    pdf_pages: [1, 3],
    printed_pages: [1, 3],
    text_chars: 900,
  })
  await index.flush?.()
  index.close?.()
  const textDir = path.join(root, 'sources', 'bk_proto', 'text')
  await fs.mkdir(textDir, { recursive: true })
  await fs.writeFile(
    path.join(textDir, 'bk_proto_ch1.txt'),
    '语言符号由能指与所指构成。能指是声音形象，所指是概念。符号的任意性意味着语言形式与意义之间没有自然必然联系。'.repeat(30),
    'utf8',
  )
}

async function main() {
  // ---- 1. First init copies every template, including linguistics ----------
  const root = tempRoot('init')
  await ensureKb(root)
  const first = await ensureProtocolTemplates(root)
  check('first init copies the linguistics template', first.includes(LINGUISTICS_PROTOCOL_ID), first.join(','))
  check('first init copies every protocol id', first.length === PROTOCOL_IDS.length, `${first.length}/${PROTOCOL_IDS.length}`)
  const second = await ensureProtocolTemplates(root)
  check('second init copies nothing (idempotent)', second.length === 0, second.join(','))

  // ---- 2. A user-edited protocol is never overwritten ---------------------
  const custom = '# 自定义语言学协议\n\n用户改过的内容必须保留。\n'
  await fs.writeFile(protocolFile(root, LINGUISTICS_PROTOCOL_ID), custom, 'utf8')
  await ensureProtocolTemplates(root)
  const kept = await fs.readFile(protocolFile(root, LINGUISTICS_PROTOCOL_ID), 'utf8')
  check('user-edited protocol is preserved', kept === custom)

  // ---- 3. Resolution order: KB copy wins, template is the fallback ---------
  const fromKb = await resolveLinguisticsProtocol({ root, requestedProtocolId: LINGUISTICS_PROTOCOL_ID })
  check('KB copy wins over the template', fromKb.source === 'knowledge-base' && fromKb.text === custom && fromKb.extension === true)
  const fresh = tempRoot('template')
  await ensureKb(fresh)
  const fromTemplate = await resolveLinguisticsProtocol({ root: fresh, requestedProtocolId: 'linguistics' })
  check('template is used when the KB has no copy', fromTemplate.source === 'template' && fromTemplate.text.includes('L0–L7'))
  check('protocol hash is stable across calls', fromTemplate.hash === (await resolveLinguisticsProtocol({ root: fresh, requestedProtocolId: 'linguistics' })).hash)

  let unknownCode = null
  try {
    await resolveLinguisticsProtocol({ root: fresh, requestedProtocolId: 'not_a_protocol' })
  } catch (error) {
    unknownCode = error?.code
  }
  check('unknown protocol id returns LINGUISTICS_PROTOCOL_NOT_FOUND', unknownCode === 'LINGUISTICS_PROTOCOL_NOT_FOUND', String(unknownCode))

  // ---- 4. hkb_learn_next uses the requested protocol and shows its hash ----
  const kbRoot = tempRoot('learn')
  await ensureKb(kbRoot)
  await seedBook(kbRoot)
  const tools = buildTools({ ctx: {}, config: normalizeConfig({ root: kbRoot }) })
  const learnNext = tools.find(tool => tool.name === 'hkb_learn_next')
  const autoLearn = tools.find(tool => tool.name === 'hkb_auto_learn')
  check('hkb_learn_next exposes protocol_id', Array.isArray(learnNext?.parameters?.properties?.protocol_id?.enum)
    && learnNext.parameters.properties.protocol_id.enum.includes(LINGUISTICS_PROTOCOL_ID))
  check('hkb_auto_learn exposes protocol_id', Array.isArray(autoLearn?.parameters?.properties?.protocol_id?.enum)
    && autoLearn.parameters.properties.protocol_id.enum.includes(LINGUISTICS_PROTOCOL_ID))

  const next = await learnNext.execute({ book_id: 'bk_proto', protocol_id: LINGUISTICS_PROTOCOL_ID, include_text: false }, {})
  check('learn_next returns the linguistics protocol', next.ok === true && next.protocol?.id === 'linguistics', JSON.stringify({ ok: next.ok, id: next.protocol?.id, source: next.protocol?.source }))
  check('learn_next reports protocol source and hash', next.protocol?.source === 'template' && typeof next.protocol?.hash === 'string' && next.protocol.hash.length === 64)
  check('learn_next reports a protocol version', next.protocol?.version === 1)
  check('learn_next assignment explains the annotation block', (next.assignment?.steps ?? []).some(step => String(step).includes('hkb-linguistics:begin')))
  check('unspecified protocol still uses the book discipline', (await (async () => {
    // The chapter is now "reading"; re-reading is allowed to return it again.
    const plain = await learnNext.execute({ book_id: 'bk_proto', include_text: false }, {})
    return plain.ok === true && plain.protocol?.id === 'philosophy'
  })()))

  // ---- 5. hkb_auto_learn stores the same snapshot with the job ------------
  const jobRoot = tempRoot('job')
  await ensureKb(jobRoot)
  await seedBook(jobRoot)
  const jobTools = buildTools({
    ctx: {
      get: key => (key === 'llm' ? { stream: async function* () { yield { type: 'text-delta', text: '' } } } : undefined),
    },
    config: normalizeConfig({ root: jobRoot }),
  })
  const submit = await jobTools.find(tool => tool.name === 'hkb_auto_learn').execute({
    count: 1,
    protocol_id: LINGUISTICS_PROTOCOL_ID,
    wait: true,
    wait_ms: 20000,
  }, {})
  check('auto_learn accepted the job', submit.ok === true && submit.accepted === true && typeof submit.job_id === 'string', JSON.stringify(submit).slice(0, 240))
  check('auto_learn echoes protocol identity without text', submit.protocol?.id === 'linguistics' && submit.protocol?.hash !== undefined && submit.protocol?.text === undefined)
  check('wait response does not echo the protocol snapshot', submit.status?.protocol_snapshot === undefined)
  const job = await readJob(jobRoot, submit.job_id)
  check('job keeps the full protocol snapshot', job?.protocol_snapshot?.id === 'linguistics' && job?.protocol_snapshot?.text?.includes('L0–L7'))
  const summary = jobSummary(job)
  check('job summary exposes protocol id/hash but not text', summary?.protocol?.id === 'linguistics' && summary?.protocol?.hash === job?.protocol_snapshot?.hash && summary?.protocol?.text === undefined)
  check('job snapshot hash equals learn_next resolver hash', job?.protocol_snapshot?.hash === next.protocol?.hash)
  await waitForJob(jobRoot, submit.job_id, { timeoutMs: 30000 }).catch(() => {})
}

await main()
  .catch(error => check('protocol suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    for (const root of roots) await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nLINGUISTICS-PROTOCOL ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
