/**
 * One knowledge-base root resolver for the whole plugin.
 *
 * Tools, the panel, the learning worker and maintenance code must all agree on
 * *which* knowledge base they are talking to. The previous code resolved the root
 * separately in two places (tool `openBase` and the panel bootstrap), so a session
 * could write into `<workspace>/humanities-kb` while the panel read
 * `<plugin>/../humanities-kb-live`.
 *
 * This module provides:
 *  - `canonicalPath`: resolve + realpath (junctions, symlinks, Windows casing);
 *  - `resolveDeploymentRoot`: one precedence order with explicit sources;
 *  - `bindRoot` / `assertRootCompatible`: one process binds exactly one library;
 *  - `rootIdentity`: canonical path + `kb_id` read from the library itself.
 *
 * Every path is canonicalised before comparison; two spellings of the same
 * directory are the same root, and two different directories are never merged.
 *
 * @module humanities-kb/lib/core/root
 */

import path from 'node:path'
import fs from 'node:fs/promises'
import { realpathSync } from 'node:fs'

/** Root resolution / identity failures carry a stable code for tool errors. */
export class RootResolutionError extends Error {
  /**
   * @param {string} code stable machine code.
   * @param {string} message human message (Chinese, actionable).
   * @param {object} [details] extra context for the caller.
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'RootResolutionError'
    this.code = code
    this.details = details
  }
}

/**
 * Canonicalise a path: absolute, realpath when it exists, case-normalised on
 * Windows by the OS itself.
 * @param {string} input path to canonicalise.
 * @returns {string} canonical absolute path.
 */
export function canonicalPath(input, base = process.cwd()) {
  const resolved = path.resolve(base, String(input))
  try {
    return realpathSync.native !== undefined ? realpathSync.native(resolved) : realpathSync(resolved)
  } catch {
    try {
      return realpathSync(resolved)
    } catch {
      // Not created yet: keep the resolved path; identity checks will fail later
      // only if the caller tries to read it.
      return resolved
    }
  }
}

/** Two inputs name the same directory after canonicalisation. */
export function sameRoot(a, b, base = process.cwd()) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.trim() === '' || b.trim() === '') return false
  return canonicalPath(a, base) === canonicalPath(b, base)
}

/**
 * Resolve the deployment root with one precedence order.
 *
 * `override` (per-call) → `HKB_ROOT` → configured absolute path → session
 * workspace (`<workspace>/humanities-kb`) → `pluginDefault`. When nothing yields a
 * path the call throws instead of silently inventing a library.
 *
 * @param {object} options
 * @param {string} [options.override] per-call `root` argument.
 * @param {string} [options.envRoot] `HKB_ROOT`.
 * @param {string} [options.configured] plugin config `root` (`workspace` is a sentinel).
 * @param {string} [options.workspace] session workspace directory.
 * @param {string} [options.pluginDefault] explicit host default (plugin sibling).
 * @param {string} [options.cwd] fallback base for relative paths.
 * @returns {{root: string, source: string, requested: string}}
 */
export function resolveDeploymentRoot(options = {}) {
  const base = typeof options.cwd === 'string' && options.cwd.trim() !== '' ? options.cwd : process.cwd()
  const pick = (value, source) => ({ root: canonicalPath(path.resolve(base, String(value))), source, requested: String(value) })

  if (typeof options.override === 'string' && options.override.trim() !== '') return pick(options.override, 'tool-argument')
  if (typeof options.envRoot === 'string' && options.envRoot.trim() !== '') return pick(options.envRoot, 'env:HKB_ROOT')

  const configured = typeof options.configured === 'string' ? options.configured.trim() : ''
  if (configured !== '' && configured !== 'workspace') return pick(configured, 'config:root')

  const workspace = typeof options.workspace === 'string' ? options.workspace.trim() : ''
  if (workspace !== '') return { ...pick(path.join(workspace, 'humanities-kb'), 'session-workspace'), requested: `${workspace}/humanities-kb` }

  if (typeof options.pluginDefault === 'string' && options.pluginDefault.trim() !== '') return pick(options.pluginDefault, 'plugin-default')

  throw new RootResolutionError(
    'ROOT_UNRESOLVED',
    '无法确定知识库根目录：请设置 HKB_ROOT、在 bundle config 中写绝对路径 root，或显式传 root 参数；不会自动新建空库',
    { configured, workspace, cwd: base },
  )
}

/** Process-wide binding: one plugin instance owns exactly one library. */
const BINDING = { root: null, canonical: null, kbId: null, source: null }

/**
 * Bind this process to one knowledge base.
 * @param {{root: string, source?: string, kbId?: string|null}} input binding.
 * @returns {object} the stored binding.
 */
export function bindRoot(input) {
  if (input === undefined || typeof input.root !== 'string' || input.root.trim() === '') {
    throw new RootResolutionError('ROOT_UNRESOLVED', '绑定知识库需要非空 root')
  }
  BINDING.root = path.resolve(input.root)
  BINDING.canonical = canonicalPath(input.root)
  BINDING.kbId = typeof input.kbId === 'string' ? input.kbId : null
  BINDING.source = typeof input.source === 'string' ? input.source : 'unknown'
  return { ...BINDING }
}

/** Current binding, or `null` when the process never bound a library. */
export function boundRoot() {
  return BINDING.canonical === null ? null : { ...BINDING }
}

/** Clear the binding (tests and controlled rebinds). */
export function unbindRoot() {
  BINDING.root = null
  BINDING.canonical = null
  BINDING.kbId = null
  BINDING.source = null
}

/**
 * Refuse a root that differs from the bound one.
 * Unbound processes (library consumers, tests) keep per-call roots.
 * @param {string} root candidate root.
 * @returns {string} the bound canonical root when bound.
 */
export function assertRootCompatible(root) {
  if (BINDING.canonical === null) return canonicalPath(root)
  const candidate = canonicalPath(root)
  if (candidate !== BINDING.canonical) {
    throw new RootResolutionError(
      'ROOT_MISMATCH',
      `本进程已绑定知识库 ${BINDING.canonical}，本次请求指向 ${candidate}；同一插件实例只能操作一个知识库`,
      { bound: BINDING.canonical, requested: candidate, kb_id: BINDING.kbId, source: BINDING.source },
    )
  }
  return candidate
}

/**
 * Read the identity of a library: canonical path and `kb_id`.
 * @param {string} root library root.
 * @returns {Promise<{root: string, canonical: string, kb_id: string|null, initialised: boolean}>}
 */
export async function rootIdentity(root) {
  const canonical = canonicalPath(root)
  let kbId = null
  try {
    const config = JSON.parse(await fs.readFile(path.join(canonical, 'config', 'kb.json'), 'utf8'))
    kbId = typeof config?.kb_id === 'string' ? config.kb_id : null
  } catch {
    // Uninitialised library: identity is the path only.
  }
  return { root: path.resolve(root), canonical, kb_id: kbId, initialised: kbId !== null }
}

/**
 * Assert that two descriptions of a library are the same library.
 * Used when the panel starts: it must not point at a different library than the
 * tools, and it must not create one silently.
 * @param {string} expected root the tools use.
 * @param {string} candidate root the panel would use.
 */
export function assertSameLibrary(expected, candidate) {
  const a = canonicalPath(expected)
  const b = canonicalPath(candidate)
  if (a !== b) {
    throw new RootResolutionError('ROOT_MISMATCH', `面板与工具指向不同知识库：工具=${a}，面板=${b}`, { expected: a, candidate: b })
  }
  return a
}
