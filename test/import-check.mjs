/**
 * Module import check (task §7.1).
 * Imports every plugin module once and reports syntax/load failures. This is distinct
 * from `node --check`: it catches missing exports at import time.
 *
 *   node test/import-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const failures = []
let imported = 0

async function walk(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) { await walk(full); continue }
    if (!/\.(js|mjs)$/.test(entry.name)) continue
    try {
      await import(pathToFileURL(full).href)
      imported += 1
    } catch (error) {
      failures.push(`${path.relative(root, full)}: ${String(error?.message ?? error).slice(0, 200)}`)
    }
  }
}

await walk(path.join(root, 'lib'))
try {
  await import(pathToFileURL(path.join(root, 'index.js')).href)
  imported += 1
} catch (error) {
  failures.push(`index.js: ${String(error?.message ?? error).slice(0, 200)}`)
}

for (const failure of failures) console.log(`FAIL  ${failure}`)
console.log(`\nIMPORT ${failures.length === 0 ? 'OK' : 'FAILED'} (${imported} modules imported, ${failures.length} failures)`)
if (failures.length > 0) process.exitCode = 1
