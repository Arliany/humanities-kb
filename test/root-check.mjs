/**
 * Root-resolution checks (task §2.3).
 *
 * These run without a DSH host: they exercise the resolver, the canonicalisation
 * and the one-library-per-process binding directly. The panel/tool agreement is
 * additionally covered by the `/api/health` smoke in phases 6–7.
 *
 *   node test/root-check.mjs
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import {
  RootResolutionError,
  assertRootCompatible,
  bindRoot,
  boundRoot,
  canonicalPath,
  resolveDeploymentRoot,
  rootIdentity,
  sameRoot,
  unbindRoot,
} from '../lib/core/root.js'
import { ensureKb } from '../lib/core/config.js'
import { resolveRoot } from '../lib/core/paths.js'

const base = path.join(os.tmpdir(), `hkb-root-${Date.now().toString(36)}`)
const results = []
const check = (id, ok, detail = '') => {
  results.push({ id, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `  — ${detail}` : ''}`)
}
const expectThrows = (fn, code) => {
  try {
    fn()
    return false
  } catch (error) {
    return error instanceof RootResolutionError && (code === undefined || error.code === code)
  }
}

async function main() {
  await fs.mkdir(base, { recursive: true })

  // 1. Same directory through relative/absolute spellings.
  const libA = path.join(base, 'A', 'humanities-kb')
  await fs.mkdir(libA, { recursive: true })
  const relativeSpelling = path.relative(base, libA)
  check('relative and absolute spellings are the same root', sameRoot(libA, relativeSpelling, base) === true, relativeSpelling)

  // 2. Windows casing is the same directory.
  if (process.platform === 'win32') {
    const upper = libA.toUpperCase()
    check('case-only difference is the same root', sameRoot(libA, upper) === true, upper)
  } else {
    check('case-only difference check is Windows-only', true, 'skipped on this platform')
  }

  // 3. Junction / symlink resolves to the same canonical path.
  const linkBase = path.join(base, 'link')
  try {
    await fs.symlink(libA, linkBase, process.platform === 'win32' ? 'junction' : 'dir')
    check('junction/symlink is the same root', sameRoot(libA, linkBase) === true, linkBase)
  } catch (error) {
    check('junction/symlink is the same root', false, `cannot create link: ${error.message}`)
  }

  // 4. Precedence: override > env > configured > workspace > plugin default.
  const pluginDefault = path.join(base, 'P', 'humanities-kb-live')
  const precedence = [
    resolveDeploymentRoot({ override: path.join(base, 'O'), envRoot: path.join(base, 'E'), configured: path.join(base, 'C'), workspace: path.join(base, 'W'), pluginDefault }),
    resolveDeploymentRoot({ envRoot: path.join(base, 'E'), configured: path.join(base, 'C'), workspace: path.join(base, 'W'), pluginDefault }),
    resolveDeploymentRoot({ configured: path.join(base, 'C'), workspace: path.join(base, 'W'), pluginDefault }),
    resolveDeploymentRoot({ configured: 'workspace', workspace: path.join(base, 'W'), pluginDefault }),
    resolveDeploymentRoot({ configured: 'workspace', pluginDefault }),
  ]
  check('precedence order is override > env > config > workspace > default', precedence.map(entry => entry.source).join(',') === 'tool-argument,env:HKB_ROOT,config:root,session-workspace,plugin-default', precedence.map(entry => entry.source).join(','))
  check('configured absolute path is canonicalised', precedence[2].root === canonicalPath(path.join(base, 'C')))

  // 5. No silent library: workspace without session workspace and no default throws.
  check('unresolved root throws instead of inventing one', expectThrows(() => resolveDeploymentRoot({ configured: 'workspace' }), 'ROOT_UNRESOLVED'))

  // 6. Binding: one process, one library.
  unbindRoot()
  const binding = bindRoot({ root: libA, source: 'test' })
  check('binding records the canonical root', binding.canonical === canonicalPath(libA), binding.source)
  check('same library passes the binding check', assertRootCompatible(libA) === canonicalPath(libA))
  check('different library is refused', expectThrows(() => assertRootCompatible(path.join(base, 'B')), 'ROOT_MISMATCH'))
  check('boundRoot exposes the binding', boundRoot()?.canonical === canonicalPath(libA))
  unbindRoot()
  check('unbound process accepts per-call roots', assertRootCompatible(path.join(base, 'B')) === canonicalPath(path.join(base, 'B')))

  // 7. Two libraries keep distinct identities; the same library keeps one.
  const kbA = await ensureKb(libA)
  const identityA = await rootIdentity(libA)
  const identityAgain = await rootIdentity(path.resolve(base, relativeSpelling))
  check('identity reports the same kb_id for the same library', identityA.kb_id === kbA.kb_id && identityAgain.kb_id === kbA.kb_id, identityA.kb_id)
  const libB = path.join(base, 'B', 'humanities-kb')
  await fs.mkdir(libB, { recursive: true })
  const kbB = await ensureKb(libB)
  check('two different libraries have different kb_ids', kbB.kb_id !== kbA.kb_id)

  // 8. Same directory name under different parents is never merged.
  const twinA = path.join(base, 'twin1', 'humanities-kb')
  const twinB = path.join(base, 'twin2', 'humanities-kb')
  await fs.mkdir(twinA, { recursive: true })
  await fs.mkdir(twinB, { recursive: true })
  await ensureKb(twinA)
  await ensureKb(twinB)
  const [idTwinA, idTwinB] = await Promise.all([rootIdentity(twinA), rootIdentity(twinB)])
  check('same-name libraries in different roots stay distinct', idTwinA.kb_id !== idTwinB.kb_id && sameRoot(twinA, twinB) === false)

  // 9. paths.resolveRoot keeps the documented fallback but canonicalises it.
  const fallback = resolveRoot({ configured: 'workspace', cwd: path.join(base, 'cwd') })
  check('paths.resolveRoot keeps <cwd>/humanities-kb fallback', fallback === path.join(base, 'cwd', 'humanities-kb'), fallback)
}

await main()
  .catch(error => check('root suite completed', false, String(error?.stack ?? error).slice(0, 400)))
  .finally(async () => {
    unbindRoot()
    await fs.rm(base, { recursive: true, force: true }).catch(() => {})
    const failed = results.filter(entry => !entry.ok)
    console.log(`\nROOT ${failed.length === 0 ? 'OK' : 'FAILED'} (${results.length - failed.length}/${results.length} checks)`)
    if (failed.length > 0) process.exitCode = 1
  })
