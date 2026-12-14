/**
 * Minimal, strict YAML frontmatter reader/writer.
 *
 * Knowledge cards are Markdown files a researcher is expected to read, diff and
 * hand-edit, so the structured half is YAML frontmatter rather than a JSON blob.
 * No YAML dependency is available here (the host ships none and the registry is
 * unreachable), so this module implements the subset the module emits:
 *
 *   key: scalar            scalar | quoted string | number | true/false/null
 *   key:                   block list of scalars
 *     - value
 *   key:                   block list of flat objects
 *     - id: x
 *       page: 12
 *   key:                   nested flat object
 *     sub: value
 *
 * Anything outside that subset is not silently guessed: `parseFrontmatter`
 * returns the raw block in `errors` so the caller can report that the file needs
 * a human look instead of pretending it was understood.
 *
 * @module humanities-kb/lib/knowledge/frontmatter
 */

const SCALAR_SAFE = /^[A-Za-z0-9\u4e00-\u9fff][^:#\n"'\\]*$/

/** Encode one scalar. */
function encodeScalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  const text = String(value)
  if (text === '') return '""'
  if (SCALAR_SAFE.test(text) && !/^\s|\s$/.test(text) && !/^(true|false|null|~)$/i.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) {
    return text
  }
  return JSON.stringify(text)
}

/** Decode one scalar token. */
function decodeScalar(token) {
  const text = token.trim()
  if (text === '' || text === '~' || text === 'null') return null
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^-?\d+$/.test(text)) return Number.parseInt(text, 10)
  if (/^-?\d*\.\d+$/.test(text)) return Number.parseFloat(text)
  if (text.startsWith('"') || text.startsWith('[') || text.startsWith('{')) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

/**
 * Serialize one object into YAML lines (without the `---` fences).
 * @param {object} value object whose keys keep insertion order.
 * @returns {string}
 */
export function serializeFrontmatter(value) {
  const lines = []
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    if (Array.isArray(entry)) {
      if (entry.length === 0) {
        lines.push(`${key}: []`)
        continue
      }
      const flat = entry.every(item => item === null || typeof item !== 'object')
      lines.push(`${key}:`)
      for (const item of entry) {
        if (flat) {
          lines.push(`  - ${encodeScalar(item)}`)
          continue
        }
        const entries = Object.entries(item ?? {}).filter(([, val]) => val !== undefined)
        if (entries.length === 0) {
          lines.push('  - {}')
          continue
        }
        entries.forEach(([subKey, subValue], index) => {
          lines.push(`  ${index === 0 ? '-' : ' '} ${subKey}: ${Array.isArray(subValue) ? JSON.stringify(subValue) : encodeScalar(subValue)}`)
        })
      }
      continue
    }
    if (entry !== null && typeof entry === 'object') {
      lines.push(`${key}:`)
      for (const [subKey, subValue] of Object.entries(entry)) {
        if (subValue === undefined) continue
        // Nested arrays/objects keep their JSON form; `String([...])` used to turn
        // ["a","b"] into "a,b" on the way back in.
        const value = subValue !== null && typeof subValue === 'object' ? JSON.stringify(subValue) : encodeScalar(subValue)
        lines.push(`  ${subKey}: ${value}`)
      }
      continue
    }
    lines.push(`${key}: ${encodeScalar(entry)}`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * Split a Markdown file into frontmatter and body.
 * @param {string} text file contents.
 * @returns {{meta: object, body: string, errors: string[]}}
 */
export function parseFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  if (!source.startsWith('---')) return { meta: {}, body: source, errors: ['no frontmatter block'] }
  const end = source.indexOf('\n---', 3)
  if (end < 0) return { meta: {}, body: source, errors: ['unterminated frontmatter block'] }
  const block = source.slice(source.indexOf('\n', 3) + 1, end)
  // A file that ends exactly at the closing `---` has no body. Without this branch
  // `indexOf` returns -1, `+1` starts the slice at 0, and the whole file — frontmatter
  // included — is returned as the body.
  const bodyStart = source.indexOf('\n', end + 1)
  const body = bodyStart < 0 ? '' : source.slice(bodyStart + 1)
  const errors = []
  if (bodyStart < 0) errors.push('frontmatter 块结束于文件末尾，正文为空（文件可能被截断）')
  const meta = {}
  const lines = block.split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line.trim() === '' || line.trimStart().startsWith('#')) {
      index += 1
      continue
    }
    if (/^\s/.test(line)) {
      errors.push(`unexpected indentation at frontmatter line ${index + 1}`)
      index += 1
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0) {
      errors.push(`missing ":" at frontmatter line ${index + 1}`)
      index += 1
      continue
    }
    const key = line.slice(0, colon).trim()
    const rest = line.slice(colon + 1).trim()
    if (rest !== '') {
      meta[key] = rest === '[]' ? [] : decodeScalar(rest)
      index += 1
      continue
    }
    // Block: list items or nested object.
    const children = []
    index += 1
    while (index < lines.length && /^\s+/.test(lines[index])) {
      children.push(lines[index])
      index += 1
    }
    const listStarts = children.filter(child => /^\s{2}-(\s|$)/.test(child)).length
    if (listStarts > 0 && listStarts === children.filter(child => /^\s{2}-\s/.test(child)).length) {
      meta[key] = parseList(children, errors)
    } else {
      meta[key] = parseObject(children, errors)
    }
  }
  return { meta, body, errors }
}

function parseList(children, errors) {
  const items = []
  let current
  for (const child of children) {
    const itemStart = child.match(/^\s{2}-\s?(.*)$/)
    if (itemStart !== null) {
      const rest = itemStart[1]
      // A list item is a flat object only when it is written as `key: value`
      // (the encoder always puts a space after the colon). Scalar tags such as
      // `fingerprint:abc123` or `model:openai:deepseek-flash` must stay strings;
      // treating any colon as a mapping used to corrupt tags on round-trip.
      const objectItem = /^([^:]+):\s+(.*)$/.exec(rest)
      if (objectItem !== null) {
        current = {}
        current[objectItem[1].trim()] = decodeScalar(objectItem[2])
        items.push(current)
      } else {
        current = undefined
        items.push(decodeScalar(rest))
      }
      continue
    }
    const sub = child.match(/^\s{4,}([^:]+):\s?(.*)$/)
    if (sub !== null && current !== undefined) {
      current[sub[1].trim()] = decodeScalar(sub[2])
      continue
    }
    if (sub !== null) {
      current = {}
      current[sub[1].trim()] = decodeScalar(sub[2])
      items.push(current)
      continue
    }
    errors.push(`unparsed list line: ${child.trim().slice(0, 60)}`)
  }
  return items
}

function parseObject(children, errors) {
  const out = {}
  for (const child of children) {
    const match = child.match(/^\s+([^:]+):\s?(.*)$/)
    if (match === null) {
      errors.push(`unparsed mapping line: ${child.trim().slice(0, 60)}`)
      continue
    }
    out[match[1].trim()] = decodeScalar(match[2])
  }
  return out
}

/** Compose a knowledge-card file from frontmatter and body. */
export function composeCard(meta, body) {
  return `---\n${serializeFrontmatter(meta)}---\n\n${String(body ?? '').trim()}\n`
}

/** Extract `## heading` sections from a Markdown body. */
export function bodySections(body) {
  const sections = new Map()
  const lines = String(body ?? '').split(/\r?\n/)
  let current
  let buffer = []
  const flush = () => {
    if (current !== undefined) sections.set(current, buffer.join('\n').trim())
    buffer = []
  }
  for (const line of lines) {
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match !== null) {
      flush()
      current = match[1].trim()
      continue
    }
    if (current !== undefined) buffer.push(line)
  }
  flush()
  return sections
}
