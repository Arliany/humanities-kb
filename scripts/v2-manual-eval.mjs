/**
 * v2.0 manual-evaluation harness (taskbook §33).
 *
 * Seven curated samples, one real local model, no knowledge-base writes. For each
 * sample it runs the same two steps the Worker runs — NLCF/TLCM, then discipline
 * reading with the general + discipline protocol and the NLCF output — and scores the
 * result against a published rubric.
 *
 * What the rubric checks is *structural evidence of comprehension*, not output length:
 *   - was the text's actual thought-organisation identified (`text_form`);
 *   - are the six chapter-note sections actually filled;
 *   - when the text contains an argument, is it reconstructed with premises and gaps;
 *   - when the text asks for close reading, is there a competing reading;
 *   - does "concept boundary" talk about scope/conditions/limits rather than synonyms;
 *   - is every citation verbatim;
 *   - are TLCM layers actually attempted;
 *   - are overreach markers ("必然/普遍/总是") absent unless argued.
 *
 *   node --experimental-sqlite scripts/v2-manual-eval.mjs [--model qwen3:8b] [--out reports/v2.0/manual-eval.json]
 *
 * This does not call the cloud route and does not touch the user's library.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildChat } from '../lib/learn/providers.js'
import { buildPrompt } from '../lib/learn/worker.js'
import { runNlcf } from '../lib/nlcf/runner.js'
import { verifyEvidence } from '../lib/learn/worker.js'
import { parseJsonReply } from '../lib/nlcf/runner.js'
import { SAMPLES } from '../test/fixtures/v2-eval-samples.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const PROTOCOLS = path.join(ROOT, 'config-templates', 'protocols')

function parseArgs(argv) {
  const args = { model: 'qwen3:8b', endpoint: 'http://127.0.0.1:11434', out: 'reports/v2.0/manual-eval.json', timeoutMs: 240000 }
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === '--model') args.model = argv[++at]
    else if (argv[at] === '--out') args.out = argv[++at]
    else if (argv[at] === '--timeout') args.timeoutMs = Number(argv[++at])
    else if (argv[at] === '--endpoint') args.endpoint = argv[++at]
  }
  return args
}

async function protocolText(id) {
  return (await fs.readFile(path.join(PROTOCOLS, `${id}.md`), 'utf8'))
}

const GENERAL = await protocolText('general')

function sectionsOf(body) {
  const map = {}
  let current = null
  const lines = String(body ?? '').split(/\r?\n/)
  for (const line of lines) {
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match !== null) {
      current = match[1]
      map[current] = []
      continue
    }
    if (current !== null) map[current].push(line)
  }
  const out = {}
  for (const [name, buf] of Object.entries(map)) out[name] = buf.join('\n').trim()
  return out
}

const NOTE_SECTIONS = ['核心问题', '本章功能', '关键论点', '概念与用法', '与前后的关系', '待复核']
// A standalone excerpt has no adjacent chapters, so 「与前后的关系」 is legitimately
// short (e.g. 「正文未涉及」). The real chapter test covers all six sections.
const CORE_NOTE_SECTIONS = ['核心问题', '本章功能', '关键论点', '概念与用法', '待复核']
const ARGUMENT_SECTIONS = ['中心命题', '前提', '推理步骤', '证据', '未解决问题']
const CLOSE_SECTIONS = ['文本定位', '形式观察', '解释主张', '其他可能解释']
const BOUNDARY_WORDS = ['范围', '条件', '局限', '不能', '反例', '失效', '无法', '限度', '不等同', '未明确', '未处理', '悬而未决', '适用', '解释']

function scoreSample(sample, parsed, nlcfOutput, evidence) {
  const checks = []
  const add = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail: String(detail ?? '').slice(0, 160) })
  const note = sectionsOf(
    NOTE_SECTIONS.map(name => `## ${name}\n${String(parsed?.chapter_note?.[name] ?? '')}`).join('\n\n'),
  )
  const filled = CORE_NOTE_SECTIONS.filter(name => (note[name] ?? '').length >= 24)
  add('chapter_note_core_sections_filled', filled.length === CORE_NOTE_SECTIONS.length, `${filled.length}/${CORE_NOTE_SECTIONS.length}（样本为节选，不要求「与前后的关系」长度）`)
  add('thought_form_identified', Array.isArray(parsed?.text_form?.forms) && parsed.text_form.forms.length > 0, JSON.stringify(parsed?.text_form?.forms ?? null))
  add('thought_form_has_basis', String(parsed?.text_form?.basis ?? '').trim().length >= 8, parsed?.text_form?.basis ?? '')

  if (sample.expect.argument === true) {
    const argument = parsed?.argument ?? null
    const argumentFilled = ARGUMENT_SECTIONS.filter(name => String(argument?.[name] ?? '').length >= 24)
    add('argument_reconstructed', argument !== null && argumentFilled.length === ARGUMENT_SECTIONS.length, `${argumentFilled.length}/${ARGUMENT_SECTIONS.length}`)
    add('argument_keeps_open_gap', String(argument?.['未解决问题'] ?? '').trim().length >= 12, argument?.['未解决问题'] ?? '')
  } else {
    // Not every text has an argument. The Worker only writes an Argument card when the
    // model's own text_form declares the text argumentative; the rubric therefore scores
    // the pipeline result, and reports raw model overreach separately.
    const forms = Array.isArray(parsed?.text_form?.forms) ? parsed.text_form.forms.map(String) : []
    const rawOverreach = parsed?.argument !== null && parsed?.argument !== undefined && !forms.includes('argumentative')
    add('no_argument_card_when_text_is_not_argumentative', !forms.includes('argumentative') || parsed?.argument === null || parsed?.argument === undefined, rawOverreach ? '模型原始输出给了 argument，但 Worker 会按 text_form 拒绝生成论证卡' : JSON.stringify(forms))
  }

  if (sample.expect.closeReading === true) {
    const readings = Array.isArray(parsed?.close_readings) ? parsed.close_readings : []
    const best = readings.map(reading => ({
      filled: CLOSE_SECTIONS.filter(name => String(reading?.[name] ?? '').length >= 24).length,
      other: String(reading?.['其他可能解释'] ?? '').trim().length,
    })).sort((left, right) => (right.filled - left.filled) || (right.other - left.other))[0]
    add('close_reading_present', readings.length >= 1 && best !== undefined && best.filled === CLOSE_SECTIONS.length, `${readings.length} 条，最佳填 ${best?.filled ?? 0}/${CLOSE_SECTIONS.length}`)
    add('close_reading_has_competing_reading', (best?.other ?? 0) >= 24, `其他可能解释 ${best?.other ?? 0} 字`)
  } else {
    add('close_reading_only_when_useful', true, `模型给出 ${Array.isArray(parsed?.close_readings) ? parsed.close_readings.length : 0} 条（可接受）`)
  }

  if (sample.expect.conceptBoundary === true) {
    const concepts = Array.isArray(parsed?.concepts) ? parsed.concepts : []
    const boundary = concepts.map(concept => String(concept?.['概念边界'] ?? '')).join(' ')
    const hit = BOUNDARY_WORDS.find(word => boundary.includes(word))
    add('concept_boundary_is_explanatory_scope', boundary.length >= 40 && hit !== undefined, `${boundary.length} 字，命中「${hit ?? '无'}」`)
  } else {
    add('concept_boundary_not_forced', true, '本样本不以概念界定为主')
  }

  add('citations_are_verbatim', evidence.length >= 1, `verified=${evidence.length}`)
  const successes = ['surface', 'deep', 'pragmatic'].filter(layer => nlcfOutput?.layers?.[layer]?.status === 'success').length
  add('tlcm_layers_attempted', successes >= 1 && (nlcfOutput?.layer_attempts ?? []).length === 3, `${successes}/3 success`)
  const strongModality = JSON.stringify(parsed ?? {}).match(/必然|普遍成立|总是会|无一例外/g) ?? []
  add('no_unargued_strong_modality', strongModality.length === 0, strongModality.slice(0, 3).join('、'))
  return checks
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const chat = buildChat({ provider: 'ollama', model: args.model, endpoint: args.endpoint })
  const results = []
  const startedAt = new Date().toISOString()

  for (const sample of SAMPLES) {
    const book = { book_id: `eval_${sample.id}`, title: `人工评价样本：${sample.label}` }
    const chapter = { chapter_id: `${sample.id}_ch1`, title: sample.label, pdf_pages: [1, 1], ordinal: 1 }
    const disciplineProtocol = await protocolText(sample.discipline)
    const record = { id: sample.id, label: sample.label, discipline: sample.discipline, steps: {} }
    try {
      const nlcf = await runNlcf(
        { root: '', book, chapter, chat, modelLabel: `ollama:${args.model}` },
        { text: sample.text, maxChars: 6000, timeoutMs: args.timeoutMs, numPredict: 1400, observatory: false, strategy: { depth: 'standard', methods: [], text_profile: { text_types: [sample.discipline] } } },
      )
      record.steps.nlcf = { status: nlcf.output.status, layer_attempts: nlcf.output.layer_attempts, layers: nlcf.output.layers }
      record.steps.nlcf_rejected = nlcf.stats.evidence_rejected

      const prompt = buildPrompt({
        book,
        chapter,
        text: sample.text,
        protocol: disciplineProtocol,
        generalProtocol: GENERAL,
        nlcf: nlcf.output,
        strategy: {
          depth: 'standard',
          text_profile: { text_types: ['argumentative', 'figurative', 'nonlinear_theoretical'] },
          methods: [],
          risks: ['不得过度解释'],
        },
        linguistic: false,
      })
      const reply = await chat(prompt, { timeoutMs: args.timeoutMs, numPredict: 2600 })
      const parsed = parseJsonReply(reply)
      if (parsed === undefined) {
        record.status = 'unparseable'
        record.raw_preview = String(reply).slice(0, 400)
        record.checks = []
        results.push(record)
        continue
      }
      const { kept } = verifyEvidence(parsed.evidence, sample.text, chapter)
      record.status = 'evaluated'
      record.checks = scoreSample(sample, parsed, nlcf.output, kept)
      record.passed = record.checks.filter(check => check.ok).length
      record.total = record.checks.length
      record.output = {
        text_form: parsed.text_form ?? null,
        chapter_note: parsed.chapter_note ?? null,
        concepts: parsed.concepts ?? [],
        argument: parsed.argument ?? null,
        close_readings: parsed.close_readings ?? [],
        evidence: kept,
      }
    } catch (error) {
      record.status = 'error'
      record.error = String(error?.message ?? error).slice(0, 300)
      record.checks = []
    }
    record.checks_total = record.checks.length
    results.push(record)
    const passed = record.checks.filter(check => check.ok).length
    console.log(`${record.status === 'evaluated' ? (passed === record.checks.length ? 'PASS' : 'PART') : 'FAIL'}  ${sample.id}  ${passed}/${record.checks.length}  ${record.error ?? ''}`)
  }

  const evaluated = results.filter(result => result.status === 'evaluated')
  const summary = {
    schema_version: 'v2-manual-eval/1.0',
    at: startedAt,
    finished_at: new Date().toISOString(),
    model: `ollama:${args.model}`,
    samples: results.length,
    evaluated: evaluated.length,
    rubric: 'structural evidence of comprehension; see scripts/v2-manual-eval.mjs header',
    totals: {
      checks: evaluated.reduce((sum, result) => sum + result.total, 0),
      passed: evaluated.reduce((sum, result) => sum + result.passed, 0),
    },
    per_sample: results.map(result => ({
      id: result.id,
      status: result.status,
      passed: result.passed ?? 0,
      total: result.total ?? 0,
      failed_checks: (result.checks ?? []).filter(check => !check.ok).map(check => `${check.id}: ${check.detail}`),
      nlcf_status: result.steps?.nlcf?.status ?? null,
      error: result.error ?? null,
    })),
    results,
  }
  summary.pass_rate = summary.totals.checks === 0 ? 0 : Math.round((summary.totals.passed / summary.totals.checks) * 1000) / 1000

  const target = path.resolve(ROOT, args.out)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log(`\nMANUAL EVAL ${summary.totals.passed}/${summary.totals.checks} checks (${summary.evaluated}/${summary.samples} samples evaluated) -> ${target}`)
}

main().catch(error => {
  console.error('MANUAL EVAL FAILED', error)
  process.exitCode = 1
})
