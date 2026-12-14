/**
 * Tiny assertion harness for the HCE checks.
 *
 * The repository's tests print one `PASS`/`FAIL` line per assertion because
 * `scripts/run-tests.mjs` counts those prefixes and records the tail of stdout.
 * Keeping the same protocol means a new HCE suite is visible in the existing
 * aggregate report without changing the runner.
 */

export function createSuite(title) {
  const results = []
  const check = (id, ok, detail = '') => {
    results.push({ id, ok: Boolean(ok) })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail === '' ? '' : `  — ${detail}`}`)
  }
  const report = () => {
    const failed = results.filter(entry => !entry.ok)
    console.log(`\n${title} ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
    return { total: results.length, failed: failed.length }
  }
  return { check, report }
}

/** Errors thrown on purpose still have to be readable in the failure line. */
export function describeError(error) {
  return String(error?.stack ?? error?.message ?? error).slice(0, 400)
}
