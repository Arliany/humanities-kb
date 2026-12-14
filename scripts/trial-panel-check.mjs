/**
 * Trial-run panel HTTP checks (read-only).
 *
 * Run while the panel is serving the isolated copy:
 *   node scripts/trial-panel-check.mjs --port 7861
 *
 * It verifies the user-facing surface added/changed by the 2.0.1 repair and records the
 * responses as a JSON artifact. It never mutates cards.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`)
}

function parseArgs(argv) {
  const out = { port: 7861, root: null }
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === '--port') out.port = Number(argv[++at])
    else if (argv[at] === '--root') out.root = String(argv[++at])
    else if (!argv[at].startsWith('--')) out.root = String(argv[at])
  }
  return out
}

async function api(port, route) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(30000) })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, body }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const health = await api(args.port, '/api/health').catch(error => ({ status: 0, body: String(error?.message ?? error) }))
  check('panel health', health.status === 200 && health.body?.ok === true, health.body?.kb_id ?? health.status)
  if (health.status !== 200) {
    console.log('panel is not reachable; start it on the trial copy first')
    process.exitCode = 1
    return
  }
  if (args.root !== null) check('panel points at the expected copy', path.resolve(health.body.kb_root) === path.resolve(args.root), health.body.kb_root)

  const library = await api(args.port, '/api/library')
  check('library lists books', library.status === 200 && (library.body?.books ?? []).length > 0, (library.body?.books ?? []).length)
  const bookId = (library.body?.books ?? [])[0]?.book_id
  const chapters = ((library.body?.books ?? [])[0]?.chapters ?? [])
  check('library lists chapters for a book', chapters.length > 0, `${bookId}: ${chapters.length}`)
  const html = await fetch(`http://127.0.0.1:${args.port}/`, { signal: AbortSignal.timeout(30000) }).then(response => response.text())
  check('panel HTML includes the semantic-synthesis entry', html.includes('mlfSemanticBtn') && html.includes('语义综合'))
  check('panel HTML includes the approval panel', html.includes('待审批提案') && html.includes('当前正式方法'))

  const status = await api(args.port, '/api/status')
  check('status endpoint responds', status.status === 200 && status.body?.ok === true)
  const mlf = await api(args.port, '/api/mlf/summary')
  check('MLF summary exposes methods with origin', mlf.status === 200 && (mlf.body?.status?.active?.methods ?? []).length >= 10 && (mlf.body?.status?.active?.methods ?? []).every(method => typeof method.origin === 'string'), `${(mlf.body?.status?.active?.methods ?? []).length} methods`)
  check('MLF summary is the shipped baseline here', (mlf.body?.status?.versions?.methods?.origin ?? '').includes('baseline'), mlf.body?.status?.versions?.methods?.origin)
  const semantic = await api(args.port, '/api/mlf/semantic-status')
  check('semantic-status endpoint responds', semantic.status === 200 && semantic.body?.ok === true, semantic.body?.state?.completion?.semantic_synthesis_complete ?? 'no run')
  const usage = await api(args.port, '/api/mlf/experiment-usage')
  check('experiment-usage endpoint responds', usage.status === 200 && usage.body?.ok === true && Array.isArray(usage.body.experiments), usage.body?.experiments?.length)
  const comprehensive = await api(args.port, '/api/mlf/comprehensive')
  check('comprehensive status endpoint responds', comprehensive.status === 200)
  const observatory = await api(args.port, '/api/observatory/summary')
  check('observatory summary responds', observatory.status === 200 && observatory.body?.ok === true, observatory.body?.runs)
  const observatoryRuns = await api(args.port, '/api/observatory/runs?limit=3')
  check('observatory runs endpoint responds', observatoryRuns.status === 200 && Array.isArray(observatoryRuns.body?.runs), (observatoryRuns.body?.runs ?? []).length)
  const relearn = await api(args.port, `/api/mlf/relearn-plan?book_id=${encodeURIComponent(bookId ?? '')}`)
  check('relearn-plan computes a plan and requires no model', relearn.status === 200 && relearn.body?.ok === true && relearn.body?.plan?.confirmation !== undefined, relearn.body?.plan?.counts ?? relearn.body?.message)
  const chapterId = chapters[0]?.chapter_id
  if (chapterId !== undefined) {
    const chapter = await api(args.port, `/api/chapter?book_id=${encodeURIComponent(bookId)}&chapter_id=${encodeURIComponent(chapterId)}`)
    check('chapter reader responds', chapter.status === 200 && typeof chapter.body?.text === 'string')
  }

  const outDir = path.join(import.meta.dirname, '..', 'reports', 'trial-run')
  await fs.mkdir(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const failed = results.filter(result => !result.ok)
  const report = { schema: 'hkb-trial-panel/2.0.1', port: args.port, root: health.body?.kb_root ?? null, kb_id: health.body?.kb_id ?? null, at: new Date().toISOString(), checks: results, summary: { total: results.length, passed: results.length - failed.length, failed: failed.length } }
  await fs.writeFile(path.join(outDir, `trial-panel-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log('')
  console.log(failed.length === 0 ? `PANEL PASS (${results.length} checks)` : `PANEL FAILED ${failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch(error => {
  console.error('FATAL', error)
  process.exitCode = 1
})
