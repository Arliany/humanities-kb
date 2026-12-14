/**
 * Minimal, dependency-free PDF fixture for tests that need a real PDF but must not
 * depend on a developer machine's Downloads folder.
 *
 * The document is intentionally plain (Type1 Helvetica, ASCII text, two pages) so
 * pdfjs can extract it without font embedding or CJK resources. It is a fixture, not a
 * sample of real reading material.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

/** Escape a string for a PDF literal string. */
function pdfString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

/** Build one page content stream from lines of text. */
function contentStream(lines) {
  const body = ['BT', '/F1 12 Tf', '72 740 Td']
  for (const [at, line] of lines.entries()) {
    if (at > 0) body.push('0 -16 Td')
    body.push(`(${pdfString(line)}) Tj`)
  }
  body.push('ET')
  return body.join('\n')
}

/**
 * Write a valid two-page PDF with extractable text.
 * @param {string} file destination path.
 * @returns {Promise<string>} the written path.
 */
export async function writeMinimalPdf(file) {
  const pages = [
    [
      'Chapter One  Meaning and Context',
      'This chapter asks how meaning is generated in use rather than in isolation.',
      'The first section defines the problem. The second section introduces an objection:',
      'if every definition depends on an undefined background, then definition alone',
      'cannot explain understanding. The chapter treats the circle as a condition of',
      'reading, not as a defect, and leaves one premise unresolved for later chapters.',
    ],
    [
      'Chapter Two  Evidence and Limits',
      'The second chapter connects the argument to evidence. It distinguishes what the',
      'text states, what the author claims, and what an interpreter infers. A close',
      'reading of the final paragraph shows how spatial expressions make an abstract',
      'difficulty perceptible. The note records the unresolved tension and asks for a',
      'comparison with later chapters before treating the reading as settled.',
    ],
  ]
  const objects = []
  const contents = pages.map(lines => contentStream(lines))
  const pageObjectNumbers = [3, 5]
  const fontObjectNumber = 4
  const contentObjectNumbers = [6, 7]
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageObjectNumbers.map(number => `${number} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjectNumber} 0 R >> >> /Contents ${contentObjectNumbers[0]} 0 R >>`
  objects[fontObjectNumber] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  objects[5] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObjectNumber} 0 R >> >> /Contents ${contentObjectNumbers[1]} 0 R >>`
  for (const [at, stream] of contents.entries()) {
    objects[contentObjectNumbers[at]] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`
  }
  let output = '%PDF-1.4\n'
  const offsets = [0]
  for (let number = 1; number <= objects.length - 1; number += 1) {
    const body = objects[number]
    if (body === undefined) continue
    offsets[number] = Buffer.byteLength(output, 'latin1')
    output += `${number} 0 obj\n${body}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(output, 'latin1')
  const maxObject = objects.length - 1
  output += `xref\n0 ${maxObject + 1}\n`
  output += '0000000000 65535 f \n'
  for (let number = 1; number <= maxObject; number += 1) {
    output += `${String(offsets[number] ?? 0).padStart(10, '0')} 00000 n \n`
  }
  output += `trailer\n<< /Size ${maxObject + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, Buffer.from(output, 'latin1'))
  return file
}
