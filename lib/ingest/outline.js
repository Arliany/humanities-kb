/**
 * PDF outline reader (best effort).
 *
 * Uses the vendored pdfjs-dist build. When the vendored copy is missing or the
 * document exposes no usable outline, the caller falls back to typographic
 * heading detection — this module never throws for "no outline".
 *
 * @module humanities-kb/lib/ingest/outline
 */

let pdfjsPromise

/** Load pdfjs once; `undefined` when the vendor copy is unusable. */
async function loadPdfjs() {
  if (pdfjsPromise !== undefined) return pdfjsPromise
  try {
    const mod = await import('../vendor/pdfjs/legacy/build/pdf.mjs')
    pdfjsPromise = mod
  } catch {
    pdfjsPromise = undefined
  }
  return pdfjsPromise
}

/**
 * Read the document outline.
 * @param {string} pdfPath absolute path to the PDF.
 * @returns {Promise<{outline: Array, numPages: number}|undefined>}
 */
export async function extractOutline(pdfPath) {
  const pdfjs = await loadPdfjs()
  if (pdfjs === undefined) return undefined
  let document
  try {
    const data = new Uint8Array(await (await import('node:fs/promises')).readFile(pdfPath))
    document = await pdfjs.getDocument({ data, useWorkerFetch: false, isEvalSupported: false, verbosity: 0 }).promise
    const outline = await document.getOutline()
    const numPages = document.numPages
    if (!Array.isArray(outline) || outline.length === 0) return { outline: [], numPages }
    return { outline, numPages }
  } catch {
    return undefined
  } finally {
    try {
      await document?.destroy()
    } catch {
      // Nothing to release.
    }
  }
}
