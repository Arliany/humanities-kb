/**
 * Filesystem helpers: atomic writes, hashing, JSON round-trips.
 *
 * Everything the knowledge base stores is a human-readable file, so writes must
 * never leave a half-written Markdown card behind after a crash. Writes go to a
 * temporary file in the same directory and are then renamed over the target.
 *
 * @module humanities-kb/lib/core/fsx
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

/** Create a directory tree when missing. */
export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

/** True when the path exists. */
export async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Write a file atomically.
 * @param {string} filePath target path.
 * @param {string|Uint8Array} content payload.
 */
export async function writeAtomic(filePath, content) {
  await ensureDir(path.dirname(filePath))
  // pid + millisecond is not unique enough: two writes to the same target inside
  // one millisecond share the temp name, and the second rename then fails ENOENT.
  const unique = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  const temp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${unique}.tmp`)
  await fs.writeFile(temp, content)
  // Windows can refuse a rename while another handle is closing the target
  // (EPERM/EBUSY/EACCES). Retrying briefly is enough; callers that share a file
  // still serialise through withFileLock.
  let lastError
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(temp, filePath)
      return
    } catch (error) {
      lastError = error
      const transient = ['EPERM', 'EBUSY', 'EACCES', 'EEXIST'].includes(error?.code)
      if (!transient) break
      await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
  await fs.rm(temp, { force: true }).catch(() => {})
  throw lastError
}

/** Read UTF-8 text, returning `undefined` when the file is absent. */
export async function readText(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * A file that exists but cannot be parsed.
 *
 * The old `JSON.parse` throw carried no file name or position, so a call site that
 * caught it could only log "Unexpected token" and treat the file as missing. Treating
 * a damaged authoritative file as empty and then writing over it is data loss, so the
 * error now names the file and where parsing failed, and callers that choose to ignore
 * it must do so deliberately (`.catch(() => undefined)`).
 */
export class JsonFileError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = 'JsonFileError'
    this.code = 'JSON_PARSE'
    Object.assign(this, extra)
  }
}

/** Read and parse JSON, returning `undefined` when the file is absent. */
export async function readJson(filePath) {
  const text = await readText(filePath)
  if (text === undefined || text.trim() === '') return undefined
  try {
    return JSON.parse(text)
  } catch (error) {
    // Best-effort position, so the caller can report "line 12, column 40".
    const match = /position\s+(\d+)/i.exec(String(error?.message ?? ''))
    const position = match === null ? null : Number(match[1])
    let line = null
    let column = null
    if (position !== null) {
      const before = text.slice(0, position)
      line = before.split(/\r?\n/).length
      column = position - before.lastIndexOf('\n')
    }
    throw new JsonFileError(`无法解析 JSON 文件：${filePath}${line === null ? '' : ` 第 ${line} 行第 ${column} 列`}（${String(error?.message ?? error)}）`, {
      file: filePath,
      line,
      column,
      position,
      cause: String(error?.message ?? error),
    })
  }
}

/** Serialize JSON with stable 2-space formatting. */
export async function writeJson(filePath, value) {
  await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Append one JSONL record.
 *
 * If the previous write was torn (a crash mid-append left no trailing newline),
 * appending in place would concatenate two records and destroy both. Reading the last
 * byte costs one stat+read per append and guarantees the new record starts on its own
 * line; the torn fragment is then recoverable as a reported tail line.
 */
export async function appendJsonl(filePath, record) {
  await ensureDir(path.dirname(filePath))
  const line = `${JSON.stringify(record)}\n`
  let needsSeparator = false
  try {
    const stat = await fs.stat(filePath)
    if (stat.size > 0) {
      const handle = await fs.open(filePath, 'r')
      try {
        const buffer = Buffer.alloc(1)
        await handle.read(buffer, 0, 1, stat.size - 1)
        needsSeparator = buffer[0] !== 0x0a
      } finally {
        await handle.close()
      }
    }
  } catch {
    // Missing file or unreadable tail: a plain append is the correct fallback.
  }
  await fs.appendFile(filePath, needsSeparator ? `\n${line}` : line, 'utf8')
}

/**
 * Read a JSONL file into records, isolating a torn tail instead of losing history.
 *
 * A process killed mid-`appendFile` leaves a final line without its newline. The old
 * reader turned that into a `{__unparsed}` record mixed in with real ones, which made
 * "the last page attempt is invalid" indistinguishable from "some middle record is
 * corrupt". Now:
 *
 *  - a **torn trailing line** is dropped from `records` and reported in
 *    `tail_quarantined`, so every record before it stays readable;
 *  - a **corrupt middle line** stays in place as `{__unparsed, __line}` and is
 *    reported in `corrupt_lines`, because silently dropping it would change history;
 *  - `readJsonl` returns the same array shape as before for existing callers.
 *
 * @param {string} filePath JSONL path.
 * @returns {Promise<{records: Array<object>, tail_quarantined: object|null, corrupt_lines: Array<{line: number, sample: string}>, total_lines: number}>}
 */
export async function readJsonlReport(filePath) {
  const text = await readText(filePath)
  if (text === undefined) return { records: [], tail_quarantined: null, corrupt_lines: [], total_lines: 0 }
  const lines = text.split(/\r?\n/)
  const records = []
  const corrupt = []
  let tailQuarantined = null
  const lastIndex = lines.length - 1
  for (let at = 0; at < lines.length; at += 1) {
    const raw = lines[at]
    const trimmed = raw.trim()
    if (trimmed === '') continue
    try {
      records.push(JSON.parse(trimmed))
    } catch (error) {
      const isTrailing = at === lastIndex || lines.slice(at + 1).every(rest => rest.trim() === '')
      const detail = { line: at + 1, sample: trimmed.slice(0, 120), error: String(error?.message ?? error).slice(0, 120) }
      if (isTrailing) {
        // The only safe interpretation: the writer died mid-line. Keep the history.
        tailQuarantined = detail
        continue
      }
      corrupt.push(detail)
      records.push({ __unparsed: trimmed, __line: at + 1 })
    }
  }
  return { records, tail_quarantined: tailQuarantined, corrupt_lines: corrupt, total_lines: lines.filter(line => line.trim() !== '').length }
}

/** Read a JSONL file into records, skipping a torn trailing line. */
export async function readJsonl(filePath) {
  const report = await readJsonlReport(filePath)
  return report.records
}

/** Rewrite a JSONL file from records. */
export async function writeJsonl(filePath, records) {
  await writeAtomic(filePath, records.map(record => JSON.stringify(record)).join('\n') + (records.length > 0 ? '\n' : ''))
}

/** SHA-256 of a file, streamed so large PDFs do not load into memory. */
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** SHA-256 of a string or buffer. */
export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** File size in bytes, or 0 when absent. */
export async function sizeOf(filePath) {
  try {
    const stat = await fs.stat(filePath)
    return stat.size
  } catch {
    return 0
  }
}

/** List directory entries with type, tolerating a missing directory. */
export async function listDir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Walk a directory tree, returning matching file paths.
 * @param {string} root start directory.
 * @param {object} [options] `extensions` filters by lowercase extension, `maxFiles` caps the walk.
 */
export async function walkFiles(root, options = {}) {
  const extensions = options.extensions === undefined ? undefined : new Set(options.extensions.map(ext => ext.toLowerCase()))
  const maxFiles = Number.isSafeInteger(options.maxFiles) ? options.maxFiles : 5000
  const out = []
  const stack = [root]
  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop()
    const entries = await listDir(dir)
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      if (extensions !== undefined && !extensions.has(path.extname(entry.name).toLowerCase())) continue
      out.push(full)
      if (out.length >= maxFiles) break
    }
  }
  out.sort((a, b) => a.localeCompare(b))
  return out
}
