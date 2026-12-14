/**
 * humanities-kb — PDF text-layer extraction.
 *
 * Pure ESM, no native modules, no network. pdf.js 4.10.38 is vendored at
 * ../vendor/pdfjs (legacy build + worker + cmaps + standard_fonts), so this
 * module does not depend on any node_modules install.
 *
 * Coordinate system
 * -----------------
 * Page `width` / `height` and every `bbox` are expressed in PDF user units
 * (1 unit = 1/72 inch) in the *displayed* page frame: the page as rendered by
 * pdf.js `getViewport({scale: 1})`, i.e. `/Rotate` applied, origin at the
 * top-left corner, y growing downwards. For a page with `/Rotate 0` this is
 * simply `[x, pageHeight - y_pdf]` of the raw PDF space. Lines of rotated
 * pages are best-effort (see reports/pdf-layer-verification.md).
 *
 * Per line, bbox spans from ascent above the baseline to descent below it
 * (font metrics come from pdf.js text styles, with sane fallbacks), and from
 * the item start x to the item start x + advance width.
 *
 * Reading order
 * -------------
 * `lines[]` is already in reading order; `order` is the 0-based index in that
 * sequence. For two-column pages the sequence is:
 *   header/full-width lines above both columns -> left column top-to-bottom ->
 *   full-width lines interrupting the column flow -> right column top-to-bottom
 *   -> full-width lines below both columns.
 * `col` is 1 for the left/single column and for full-width lines, 2 for the
 * right column. Use `order` for reading, `col` only as a label.
 *
 * @module humanities-kb/lib/pdf-text
 */

import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const VENDOR_DIR = path.resolve(MODULE_DIR, '..', 'vendor', 'pdfjs');
const PDF_MJS = path.join(VENDOR_DIR, 'legacy', 'build', 'pdf.mjs');
const WORKER_MJS = path.join(VENDOR_DIR, 'legacy', 'build', 'pdf.worker.mjs');
const CMAP_DIR = path.join(VENDOR_DIR, 'cmaps') + path.sep;
const STANDARD_FONTS_DIR = path.join(VENDOR_DIR, 'standard_fonts') + path.sep;

/** Default: a page with less than this many characters gets a "few-chars" note. */
const DEFAULT_OCR_HINT_THRESHOLD = 20;
/** Fallback font metrics when pdf.js has no style entry for a font. */
const FALLBACK_ASCENT = 0.8;
const FALLBACK_DESCENT = -0.2;

let pdfjsPromise = null;

/**
 * Load the vendored pdf.js exactly once and point it at the vendored fake
 * worker. Under Node the legacy build forces the "fake worker" path (no
 * `Worker` global), and the fake worker is loaded with a dynamic `import()`
 * of `GlobalWorkerOptions.workerSrc` — hence a file:// URL is required.
 */
async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import(pathToFileURL(PDF_MJS).href);
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(WORKER_MJS).href;
      return pdfjs;
    })().catch((err) => {
      pdfjsPromise = null;
      throw err;
    });
  }
  return pdfjsPromise;
}

/** Affine matrix multiply, same convention as pdf.js `Util.transform`. */
function mul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

const CJK_RE = /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u{20000}-\u{2FA1F}]/u;

function isCjkChar(ch) {
  return typeof ch === 'string' && ch.length > 0 && CJK_RE.test(ch);
}

/**
 * Convert one pdf.js text item into a geometric record.
 * @returns {null | {text, u0, u1, v, bx0, by0, bx1, by1, fsUser, baseline:{x,y}, vertical}}
 */
function makeItemRecord(item, viewportTransform, styles, basis) {
  const str = item.str;
  if (typeof str !== 'string' || str.length === 0) return null;
  const tm = item.transform;
  if (!tm || tm.length !== 6) return null;

  const tx = mul(viewportTransform, tm);
  const dirLen = Math.hypot(tx[0], tx[1]);
  const nrmLen = Math.hypot(tx[2], tx[3]);
  if (!(dirLen > 0) || !(nrmLen > 0)) {
    // Degenerate text matrix (zero scale) — still keep the text, as a point.
    const style = styles[item.fontName] || null;
    const fsUser = Math.abs(tm[3] || tm[0] || 0) || 1;
    const x = tx[4];
    const y = tx[5];
    return {
      text: str,
      u0: x,
      u1: x,
      v: basis ? x * basis.evX + y * basis.evY : y,
      bx0: x,
      by0: y,
      bx1: x,
      by1: y,
      fsUser,
      baseline: { x, y },
      vertical: Boolean(style && style.vertical),
    };
  }

  const dx = tx[0] / dirLen;
  const dy = tx[1] / dirLen;
  const nx = tx[2] / nrmLen;
  const ny = tx[3] / nrmLen;
  const fsDev = nrmLen;
  const fsUser = Math.hypot(tm[2], tm[3]) || fsDev;

  const style = styles[item.fontName] || null;
  const ascent = Number.isFinite(style && style.ascent) ? style.ascent : FALLBACK_ASCENT;
  const descent = Number.isFinite(style && style.descent) ? style.descent : FALLBACK_DESCENT;

  // Advance width. pdf.js reports item.width in text-space units that already
  // include the font size / horizontal scaling but not the viewport scale.
  const advance = Number.isFinite(item.width) ? item.width : 0;
  const wDev = advance; // scale === 1 for the viewport we request

  const sx = tx[4];
  const sy = tx[5];
  const upX = nx * fsDev * ascent;
  const upY = ny * fsDev * ascent;
  const downX = nx * fsDev * descent;
  const downY = ny * fsDev * descent;
  const ex = dx * wDev;
  const ey = dy * wDev;

  const ax = sx + upX;
  const ay = sy + upY;
  const bx = ax + ex;
  const by = ay + ey;
  const cx = sx + downX;
  const cy = sy + downY;
  const dxp = cx + ex;
  const dyp = cy + ey;

  const bx0 = Math.min(ax, bx, cx, dxp);
  const bx1 = Math.max(ax, bx, cx, dxp);
  const by0 = Math.min(ay, by, cy, dyp);
  const by1 = Math.max(ay, by, cy, dyp);

  const vertical = Boolean(style && style.vertical);
  return {
    text: str,
    u0: sx * basis.euX + sy * basis.euY,
    u1: sx * basis.euX + sy * basis.euY + wDev * (basis.euX * dx + basis.euY * dy),
    v: sx * basis.evX + sy * basis.evY,
    bx0,
    by0,
    bx1,
    by1,
    fsUser,
    baseline: { x: sx, y: sy },
    vertical,
  };
}

/**
 * Pick the page basis from the text transform angles. Returns unit vectors
 * {eu, ev} where eu is the reading direction and ev points "down the page".
 */
function chooseBasis(records) {
  const votes = new Map();
  for (const r of records) {
    if (!r.text.trim()) continue;
    const ang = Math.atan2(r.dirY, r.dirX);
    const k = ((Math.round(ang / (Math.PI / 2)) % 4) + 4) % 4; // 0=right,1=down,2=left,3=up
    votes.set(k, (votes.get(k) || 0) + Math.max(1, r.text.length));
  }
  let best = 0;
  let bestVotes = -1;
  for (const [k, v] of votes) {
    if (v > bestVotes) {
      best = k;
      bestVotes = v;
    }
  }
  const euX = [1, 0, -1, 0][best];
  const euY = [0, 1, 0, -1][best];
  // ev = eu rotated +90° in screen space (y down) => (1,0) -> (0,1)
  const evX = -euY;
  const evY = euX;
  return { euX, euY, evX, evY, angle: best };
}

/** Aggregate a set of records (already one visual row / column segment) into a line. */
function finalizeRow(records, fallbackFontSize) {
  if (!records || records.length === 0) return null;
  records.sort((a, b) => a.u0 - b.u0);
  let u0 = Infinity;
  let u1 = -Infinity;
  let textLo = Infinity;
  let textHi = -Infinity;
  let bx0 = Infinity;
  let by0 = Infinity;
  let bx1 = -Infinity;
  let by1 = -Infinity;
  let fsSum = 0;
  let fsN = 0;
  let vSum = 0;
  for (const r of records) {
    // Normalize per-item extents so reversed (RTL / negative-matrix) items
    // still contribute a sensible span; item order itself is left as pdf.js
    // returned it.
    const rLo = Math.min(r.u0, r.u1);
    const rHi = Math.max(r.u0, r.u1);
    u0 = Math.min(u0, rLo);
    u1 = Math.max(u1, rHi);
    bx0 = Math.min(bx0, r.bx0);
    by0 = Math.min(by0, r.by0);
    bx1 = Math.max(bx1, r.bx1);
    by1 = Math.max(by1, r.by1);
    vSum += r.v;
    if (r.text.trim()) {
      textLo = Math.min(textLo, rLo);
      textHi = Math.max(textHi, rHi);
      fsSum += r.fsUser;
      fsN += 1;
    }
  }
  if (!Number.isFinite(textLo)) {
    textLo = u0;
    textHi = u1;
  }
  return {
    records,
    v: vSum / records.length,
    u0,
    u1,
    textLo,
    textHi,
    bx0,
    by0,
    bx1,
    by1,
    fontSize: fsN ? fsSum / fsN : fallbackFontSize,
    text: joinRecords(records),
  };
}

/** Cluster records into visual rows by baseline projection on ev. */
function buildRows(records, medianFontSize) {
  const tol = Math.max(1.2, 0.4 * medianFontSize);
  const sorted = [...records].sort((a, b) => a.v - b.v || a.u0 - b.u0);
  const groups = [];
  let current = null;
  for (const r of sorted) {
    if (!current || Math.abs(r.v - current.meanV) > tol) {
      current = { records: [r], meanV: r.v, sumV: r.v, n: 1 };
      groups.push(current);
    } else {
      current.records.push(r);
      current.sumV += r.v;
      current.n += 1;
      current.meanV = current.sumV / current.n;
    }
  }
  const rows = [];
  for (const group of groups) {
    const row = finalizeRow(group.records, medianFontSize);
    if (row) rows.push(row);
  }
  return rows;
}

/** Join item strings on one line, restoring a space where a visible gap exists. */
function joinRecords(records) {
  let out = '';
  let prev = null;
  for (const r of records) {
    if (prev) {
      const gap = r.u0 - prev.u1;
      const fs = Math.max(prev.fsUser, r.fsUser) || 10;
      const prevChar = out.length ? out[out.length - 1] : '';
      const nextChar = r.text[0];
      if (
        gap > 0.28 * fs &&
        gap < 4 * fs &&
        prevChar &&
        !/\s/.test(prevChar) &&
        !/\s/.test(nextChar) &&
        !isCjkChar(prevChar) &&
        !isCjkChar(nextChar)
      ) {
        out += ' ';
      }
    }
    out += r.text;
    prev = r;
  }
  return out.replace(/^\s+/, '').replace(/\s+$/, '');
}

/**
 * Detect whether the page is laid out in two columns.
 *
 * The signal is a vertical strip of u-space that no text item of the body
 * rows occupies ("gutter"). Whole-line extents are not used for this: two
 * columns whose rows happen to share baselines would look like full-width
 * lines. Returns null or {lo, hi} (u-range of the empty strip).
 */
function detectGutter(rows, pageWidth) {
  const minBodyWidth = Math.max(24, 0.12 * pageWidth);
  const body = rows.filter((row) => row.textHi - row.textLo >= minBodyWidth);
  if (body.length < 6) return null;

  let contentU0 = Infinity;
  let contentU1 = -Infinity;
  for (const row of body) {
    contentU0 = Math.min(contentU0, row.textLo);
    contentU1 = Math.max(contentU1, row.textHi);
  }
  const contentW = contentU1 - contentU0;
  if (contentW < 0.3 * pageWidth) return null;

  const nBins = Math.ceil(contentW) + 1;
  const covered = new Uint8Array(nBins);
  const counts = new Uint16Array(nBins);
  for (const row of body) {
    covered.fill(0);
    let any = false;
    for (const r of row.records) {
      if (!r.text.trim()) continue;
      const lo = Math.min(r.u0, r.u1);
      const hi = Math.max(r.u0, r.u1);
      const i0 = Math.max(0, Math.floor(lo - contentU0));
      const i1 = Math.min(nBins - 1, Math.ceil(hi - contentU0));
      for (let i = i0; i <= i1; i += 1) {
        covered[i] = 1;
        any = true;
      }
    }
    if (any) {
      for (let i = 0; i < nBins; i += 1) if (covered[i]) counts[i] += 1;
    }
  }

  const startBin = Math.floor(0.28 * contentW);
  const endBin = Math.ceil(0.72 * contentW);
  if (endBin - startBin < 4) return null;

  let minCross = Infinity;
  for (let i = startBin; i <= endBin; i += 1) minCross = Math.min(minCross, counts[i]);
  const maxCross = Math.max(2, Math.floor(0.15 * body.length));
  if (minCross > maxCross) return null;

  // Widest contiguous plateau of minCross bins inside the central search range.
  let bestStart = -1;
  let bestEnd = -1;
  for (let i = startBin; i <= endBin; ) {
    if (counts[i] === minCross) {
      let j = i;
      while (j <= endBin && counts[j] === minCross) j += 1;
      if (j - i > bestEnd - bestStart) {
        bestStart = i;
        bestEnd = j - 1;
      }
      i = j;
    } else {
      i += 1;
    }
  }
  if (bestStart < 0) return null;
  const lo = contentU0 + bestStart;
  const hi = contentU0 + bestEnd + 1;
  if (hi - lo < 3) return null;
  if (hi - lo > 0.25 * contentW) return null;

  // Evidence that real text sits on *both* sides of the empty strip. Items are
  // measured individually so that aligned left/right lines can still prove
  // their two column widths.
  const margin = Math.max(2, 0.01 * pageWidth);
  const leftWidths = [];
  const rightWidths = [];
  const leftVs = [];
  const rightVs = [];
  for (const row of body) {
    let lLo = Infinity;
    let lHi = -Infinity;
    let rLo = Infinity;
    let rHi = -Infinity;
    for (const rec of row.records) {
      if (!rec.text.trim()) continue; // whitespace-only items prove no text width
      const a = Math.min(rec.u0, rec.u1);
      const b = Math.max(rec.u0, rec.u1);
      if (b <= lo + margin) {
        lLo = Math.min(lLo, a);
        lHi = Math.max(lHi, b);
      } else if (a >= hi - margin) {
        rLo = Math.min(rLo, a);
        rHi = Math.max(rHi, b);
      }
    }
    if (lHi > lLo) {
      leftWidths.push(lHi - lLo);
      leftVs.push(row.v);
    }
    if (rHi > rLo) {
      rightWidths.push(rHi - rLo);
      rightVs.push(row.v);
    }
  }
  if (leftWidths.length < 3 || rightWidths.length < 3) return null;

  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const leftW = median(leftWidths);
  const rightW = median(rightWidths);
  if (leftW < 0.12 * pageWidth || rightW < 0.12 * pageWidth) return null;

  // Both sides must occupy roughly the same vertical band; otherwise this is
  // a caption next to a block, not a two-column page.
  const lMin = Math.min(...leftVs);
  const lMax = Math.max(...leftVs);
  const rMin = Math.min(...rightVs);
  const rMax = Math.max(...rightVs);
  const overlap = Math.min(lMax, rMax) - Math.max(lMin, rMin);
  const smallerSpan = Math.min(lMax - lMin, rMax - rMin);
  if (overlap <= 0 || overlap < 0.3 * smallerSpan) return null;

  return { lo, hi, leftCount: leftWidths.length, rightCount: rightWidths.length, minCross };
}

/**
 * Split rows that contain content from both columns at the gutter, so that
 * `lines` never merges left- and right-column text. Rows without a real gap
 * at the gutter (full-width titles, wide tables) stay intact and are treated
 * as spanning lines by the ordering step.
 */
function splitRows(rows, gutter, medianFontSize) {
  const gutMid = (gutter.lo + gutter.hi) / 2;
  const minGap = Math.max(3, 0.5 * (gutter.hi - gutter.lo));
  const lines = [];
  for (const row of rows) {
    const recs = row.records;
    let splitAt = null;
    for (let i = 0; i < recs.length - 1; i += 1) {
      const a = recs[i];
      const b = recs[i + 1];
      if (!a.text.trim() || !b.text.trim()) continue;
      const aHi = Math.max(a.u0, a.u1);
      const bLo = Math.min(b.u0, b.u1);
      if (bLo - aHi < minGap) continue;
      if (aHi <= gutMid && bLo >= gutMid) {
        splitAt = (aHi + bLo) / 2;
        break;
      }
    }
    if (splitAt === null) {
      lines.push(row);
      continue;
    }
    const leftRecs = [];
    const rightRecs = [];
    for (const r of recs) {
      const center = (Math.min(r.u0, r.u1) + Math.max(r.u0, r.u1)) / 2;
      (center < splitAt ? leftRecs : rightRecs).push(r);
    }
    if (leftRecs.length === 0 || rightRecs.length === 0) {
      lines.push(row);
      continue;
    }
    const leftLine = finalizeRow(leftRecs, medianFontSize);
    const rightLine = finalizeRow(rightRecs, medianFontSize);
    if (leftLine) lines.push(leftLine);
    if (rightLine) lines.push(rightLine);
  }
  return lines;
}

/** Order lines in reading order, returning [{line, col}]. */
function orderLines(lines, gutter) {
  if (!gutter) {
    const sorted = [...lines].sort((a, b) => a.v - b.v || a.u0 - b.u0);
    return sorted.map((line) => ({ line, col: 1 }));
  }
  const gutMid = (gutter.lo + gutter.hi) / 2;
  const spans = [];
  const left = [];
  const right = [];
  for (const line of lines) {
    // Classify on non-whitespace extents: a trailing justified space may
    // otherwise make a column line look like it spans the gutter.
    if (line.textHi <= gutMid) left.push(line);
    else if (line.textLo >= gutMid) right.push(line);
    else spans.push(line);
  }
  if (left.length === 0 || right.length === 0) {
    const sorted = [...lines].sort((a, b) => a.v - b.v || a.u0 - b.u0);
    return sorted.map((line) => ({ line, col: 1 }));
  }
  left.sort((a, b) => a.v - b.v || a.u0 - b.u0);
  right.sort((a, b) => a.v - b.v || a.u0 - b.u0);
  spans.sort((a, b) => a.v - b.v || a.u0 - b.u0);

  const minV = Math.min(left[0].v, right[0].v);
  const maxV = Math.max(left[left.length - 1].v, right[right.length - 1].v);
  const header = spans.filter((l) => l.v < minV - 1);
  const footer = spans.filter((l) => l.v > maxV + 1);
  const mid = spans.filter((l) => l.v >= minV - 1 && l.v <= maxV + 1);

  const out = [];
  for (const line of header) out.push({ line, col: 1 });
  for (const line of left) out.push({ line, col: 1 });
  for (const line of mid) out.push({ line, col: 1 });
  for (const line of right) out.push({ line, col: 2 });
  for (const line of footer) out.push({ line, col: 1 });
  return out;
}

/** Extract one page into the public page shape. */
async function extractPage(page, pageNo, ocrHintThreshold) {
  const viewport = page.getViewport({ scale: 1 });
  const rotation = ((page.rotate % 360) + 360) % 360;
  const notes = [];

  const textContent = await page.getTextContent();
  const styles = textContent.styles || {};
  const rawItems = (textContent.items || []).filter(
    (it) => it && typeof it.str === 'string' && it.str.length > 0
  );

  // First pass: geometry in device space plus raw direction, needed to pick a basis.
  const prelim = [];
  for (const it of rawItems) {
    if (!it.transform || it.transform.length !== 6) continue;
    const tx = mul(viewport.transform, it.transform);
    const dirLen = Math.hypot(tx[0], tx[1]);
    if (!(dirLen > 0)) continue;
    prelim.push({
      text: it.str,
      dirX: tx[0] / dirLen,
      dirY: tx[1] / dirLen,
      item: it,
    });
  }
  if (prelim.length === 0) {
    const empty = {
      pdfPage: pageNo,
      width: viewport.width,
      height: viewport.height,
      rotation,
      textLayerPresent: false,
      textCharCount: 0,
      lines: [],
      columns: 1,
      notes: ['no-text-layer', 'likely-scanned-page'],
    };
    return empty;
  }

  const basis = chooseBasis(prelim);
  if (basis.angle % 2 === 1) notes.push('rotated-text-basis');
  if (rotation !== 0) notes.push(`rotated-page:${rotation}`);

  const records = [];
  let verticalCount = 0;
  for (const p of prelim) {
    const rec = makeItemRecord(
      { ...p.item, transform: p.item.transform },
      viewport.transform,
      styles,
      basis
    );
    if (!rec) continue;
    rec.dirX = p.dirX;
    rec.dirY = p.dirY;
    if (rec.vertical) verticalCount += 1;
    records.push(rec);
  }
  if (records.length === 0) {
    return {
      pdfPage: pageNo,
      width: viewport.width,
      height: viewport.height,
      rotation,
      textLayerPresent: false,
      textCharCount: 0,
      lines: [],
      columns: 1,
      notes: ['no-text-layer'],
    };
  }

  const sizes = records.filter((r) => r.text.trim()).map((r) => r.fsUser);
  sizes.sort((a, b) => a - b);
  const medianFontSize = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 10;

  const rows = buildRows(records, medianFontSize);
  // Column splitting is only meaningful for left-to-right horizontal text.
  const horizontal = basis.angle === 0;
  const gutter = horizontal ? detectGutter(rows, viewport.width) : null;
  if (!horizontal) notes.push('column-detection-skipped:non-horizontal-text');
  if (gutter && verticalCount > 0.3 * records.length) {
    // Vertical CJK columns look like two-column geometry; don't split them.
    notes.push('vertical-text');
  }
  const columns = gutter && verticalCount <= 0.3 * records.length ? 2 : 1;
  const lines = columns === 2 ? splitRows(rows, gutter, medianFontSize) : rows;
  const ordered = orderLines(lines, columns === 2 ? gutter : null);
  if (columns === 2) {
    notes.push('double-column-split');
    const spansCount = lines.filter((l) => l.textLo < gutter.lo && l.textHi > gutter.hi).length;
    if (spansCount > 0) notes.push(`full-width-lines:${spansCount}`);
  }
  if (verticalCount > 0) notes.push(`vertical-text-items:${verticalCount}`);

  const lineOut = ordered.map((entry, idx) => ({
    text: entry.line.text,
    bbox: [
      round3(entry.line.bx0),
      round3(entry.line.by0),
      round3(entry.line.bx1),
      round3(entry.line.by1),
    ],
    fontSize: round3(entry.line.fontSize),
    col: entry.col,
    order: idx,
  }));

  const textCharCount = lineOut.reduce((sum, l) => sum + l.text.length, 0);
  const textLayerPresent = textCharCount > 0;
  if (!textLayerPresent) notes.push('no-text-layer', 'likely-scanned-page');
  if (textLayerPresent && textCharCount < ocrHintThreshold) notes.push('few-chars');

  return {
    pdfPage: pageNo,
    width: round3(viewport.width),
    height: round3(viewport.height),
    rotation,
    textLayerPresent,
    textCharCount,
    lines: lineOut,
    columns,
    notes,
  };
}

function errorPage(pdfPage, err) {
  return {
    pdfPage,
    width: null,
    height: null,
    rotation: null,
    textLayerPresent: false,
    textCharCount: 0,
    lines: [],
    columns: 1,
    notes: [`page-error: ${err && err.message ? err.message : String(err)}`],
  };
}

/** Normalize `firstPage` / `maxPages` against the actual page count. */
function resolveRange(numPages, firstPage, maxPages) {
  const first = Number.isFinite(firstPage) ? Math.max(1, Math.floor(firstPage)) : 1;
  if (first > numPages) return { first, last: numPages };
  const limit = Number.isFinite(maxPages) && maxPages >= 0 ? Math.floor(maxPages) : numPages - first + 1;
  const last = Math.min(numPages, first + Math.max(0, limit) - 1);
  return { first, last };
}

/**
 * Extract the PDF text layer of a file.
 *
 * @param {string} pdfPath absolute or workspace-relative path to a PDF file.
 * @param {object} [options]
 * @param {number} [options.maxPages=Infinity] how many pages to read, starting at firstPage.
 * @param {number} [options.firstPage=1] 1-based first page.
 * @param {number} [options.ocrHintThreshold=20] pages with fewer extracted chars get a "few-chars" note.
 * @param {AbortSignal} [options.signal] checked between pages; an aborted run returns ok:false plus the pages already read.
 * @returns {Promise<object>} see reports/pdf-layer-verification.md for the exact contract.
 */
export async function extractPdfText(pdfPath, options = {}) {
  options = options ?? {};
  const started = Date.now();
  let raw;
  const file = { path: path.resolve(String(pdfPath)), sizeBytes: null, sha256: null };
  const pdf = { numPages: null, pdfVersion: null, encrypted: false };
  const pages = [];
  let loadingTask = null;
  let pdfDoc = null;
  let ok = true;
  let error;

  try {
    const stat = await fs.stat(file.path);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${file.path}`);
    file.sizeBytes = stat.size;
    raw = await fs.readFile(file.path);
    if (raw.length === 0) throw new Error('Empty file');
    file.sha256 = createHash('sha256').update(raw).digest('hex');

    const head = raw.subarray(0, Math.min(1024, raw.length)).toString('latin1');
    const headerVersion = /%PDF-(\d+\.\d+)/.exec(head);
    pdf.pdfVersion = headerVersion ? headerVersion[1] : null;
    const hasEncryptToken = raw.indexOf(Buffer.from('/Encrypt')) !== -1;
    // Set it before loading so a PasswordException still reports encryption.
    if (hasEncryptToken) pdf.encrypted = true;

    const pdfjs = await loadPdfjs();
    const data = new Uint8Array(raw); // copy: pdf.js may transfer/detach the buffer
    if (options.signal && options.signal.aborted) throw makeAbortError();

    loadingTask = pdfjs.getDocument({
      data,
      cMapUrl: CMAP_DIR,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONTS_DIR,
      verbosity: 0,
    });
    pdfDoc = await loadingTask.promise;
    pdf.numPages = pdfDoc.numPages;

    try {
      const meta = await pdfDoc.getMetadata();
      const info = meta && meta.info ? meta.info : null;
      if (info && info.PDFFormatVersion) pdf.pdfVersion = info.PDFFormatVersion;
      if (info && info.EncryptFilterName) pdf.encrypted = true;
    } catch {
      // Metadata is optional; keep the header-derived version.
    }

    const { first, last } = resolveRange(
      pdfDoc.numPages,
      options.firstPage ?? 1,
      options.maxPages ?? Infinity
    );
    const ocrHintThreshold = Number.isFinite(options.ocrHintThreshold)
      ? options.ocrHintThreshold
      : DEFAULT_OCR_HINT_THRESHOLD;

    for (let pageNo = first; pageNo <= last; pageNo += 1) {
      if (options.signal && options.signal.aborted) throw makeAbortError();
      let page = null;
      try {
        page = await pdfDoc.getPage(pageNo);
        pages.push(await extractPage(page, pageNo, ocrHintThreshold));
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        pages.push(errorPage(pageNo, err));
      } finally {
        try {
          page?.cleanup();
        } catch {
          /* ignore */
        }
      }
    }
  } catch (err) {
    ok = false;
    error = err && err.name === 'AbortError' ? 'aborted' : err && err.message ? err.message : String(err);
  } finally {
    try {
      await loadingTask?.destroy();
    } catch {
      /* ignore */
    }
    try {
      await pdfDoc?.destroy();
    } catch {
      /* ignore */
    }
  }

  let totalChars = 0;
  let pagesWithText = 0;
  for (const page of pages) {
    totalChars += page.textCharCount;
    if (page.textLayerPresent) pagesWithText += 1;
  }

  return {
    ok,
    ...(error ? { error } : {}),
    file,
    pdf,
    pages,
    stats: {
      pagesWithText,
      pagesWithoutText: pages.length - pagesWithText,
      totalChars,
      ms: Date.now() - started,
    },
  };
}

function makeAbortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

/** Version string of the vendored pdf.js build (for diagnostics/tests). */
export async function vendoredPdfjsVersion() {
  const pdfjs = await loadPdfjs();
  return pdfjs.version;
}
