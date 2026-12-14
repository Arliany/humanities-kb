// Options and error-path tests for extractPdfText.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPdfText } from '../lib/pdf-text.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmp = path.join(root, 'tmp');
const synthetic = path.join(tmp, 'synthetic-layout.pdf');

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${label}${detail ? ' — ' + detail : ''}`);
  } else {
    failures += 1;
    console.log(`FAIL ${label}${detail ? ' — ' + detail : ''}`);
  }
}

// 1. missing file
const missing = await extractPdfText(path.join(tmp, 'does-not-exist.pdf'));
check('missing file: ok=false', missing.ok === false);
check('missing file: error mentions ENOENT', /ENOENT/.test(missing.error || ''), missing.error);
check('missing file: sha256 null', missing.file.sha256 === null);
check('missing file: pages empty', missing.pages.length === 0);

// 2. empty file
const emptyPath = path.join(tmp, 'empty.pdf');
await fs.writeFile(emptyPath, '');
const empty = await extractPdfText(emptyPath);
check('empty file: ok=false', empty.ok === false, empty.error);

// 3. not a pdf
const textPath = path.join(tmp, 'not-a-pdf.pdf');
await fs.writeFile(textPath, 'hello world, this is not a pdf');
const notPdf = await extractPdfText(textPath);
check('non-pdf: ok=false', notPdf.ok === false, notPdf.error);

// 4. truncated / corrupt pdf
const truncatedPath = path.join(tmp, 'truncated.pdf');
const original = await fs.readFile(synthetic);
await fs.writeFile(truncatedPath, original.subarray(0, Math.floor(original.length / 3)));
const truncated = await extractPdfText(truncatedPath);
check('truncated pdf: ok=false', truncated.ok === false, truncated.error);

// 5. page range options
const base = await extractPdfText(synthetic, { maxPages: 5 });
check('synthetic: 5 pages', base.pages.length === 5, `pages=${base.pages.length}`);
check('synthetic: page numbers 1..5', base.pages.map((p) => p.pdfPage).join(',') === '1,2,3,4,5');
check('synthetic: columns p1=2', base.pages[0].columns === 2, `cols=${base.pages[0].columns}`);
check('synthetic: columns p2=1', base.pages[1].columns === 1, `cols=${base.pages[1].columns}`);
check('synthetic: p4 no text layer', base.pages[3].textLayerPresent === false);
check('synthetic: p5 fewer than 20 chars', base.pages[4].textCharCount < 20, `chars=${base.pages[4].textCharCount}`);
check('synthetic: p5 notes few-chars', base.pages[4].notes.includes('few-chars'), JSON.stringify(base.pages[4].notes));
check('synthetic: p1 notes double-column-split', base.pages[0].notes.includes('double-column-split'));

const ranged = await extractPdfText(synthetic, { firstPage: 2, maxPages: 2 });
check('firstPage=2 maxPages=2 -> pages 2,3', ranged.pages.map((p) => p.pdfPage).join(',') === '2,3');

const beyond = await extractPdfText(synthetic, { firstPage: 99, maxPages: 2 });
check('firstPage beyond end -> ok=true, 0 pages', beyond.ok === true && beyond.pages.length === 0);

const zero = await extractPdfText(synthetic, { maxPages: 0 });
check('maxPages=0 -> 0 pages', zero.ok === true && zero.pages.length === 0);

const threshold = await extractPdfText(synthetic, { firstPage: 5, maxPages: 1, ocrHintThreshold: 3 });
check('ocrHintThreshold=3 -> no few-chars note', !threshold.pages[0].notes.includes('few-chars'), JSON.stringify(threshold.pages[0].notes));

// 6. abort before start
const ac = new AbortController();
ac.abort();
const aborted = await extractPdfText(synthetic, { signal: ac.signal });
check('pre-aborted: ok=false', aborted.ok === false);
check('pre-aborted: error=aborted', aborted.error === 'aborted', aborted.error);

// 7. bbox arithmetic on the synthetic single-column page
const p2 = base.pages[1];
const firstLine = p2.lines[0];
check(
  'synthetic p2 line bbox starts at x=72',
  Math.abs(firstLine.bbox[0] - 72) < 0.01,
  JSON.stringify(firstLine.bbox)
);
check(
  'synthetic p2 line bbox inside page',
  firstLine.bbox[0] >= 0 && firstLine.bbox[1] >= 0 && firstLine.bbox[2] <= p2.width && firstLine.bbox[3] <= p2.height,
  `page=${p2.width}x${p2.height} bbox=${JSON.stringify(firstLine.bbox)}`
);
check('synthetic p2 line order sequential', p2.lines.every((l, i) => l.order === i));
check('synthetic p1 right column col=2', base.pages[0].lines.some((l) => l.col === 2));

// 8. CJK file keeps its characters (spot check on the real Chinese PDF)
const zh = await extractPdfText(
  'C:\\Users\\lenovo\\Downloads\\《世说新语》中的行走与士人心态.pdf',
  { firstPage: 1, maxPages: 1 }
);
const zhText = zh.pages[0].lines.map((l) => l.text).join('\n');
check('CJK page 1 contains title', zhText.includes('世说新语'));
check('CJK page 1 contains abstract marker', zhText.includes('内容摘要') || zhText.includes('内 容 摘 要'));
check('CJK page 1 no U+FFFD', !/\uFFFD/.test(zhText));
check('CJK page 1 sha256 length 64', zh.file.sha256.length === 64);

// 9. concurrent extraction from two documents (shared pdf.js instance)
const [en1, en2] = await Promise.all([
  extractPdfText('C:\\Users\\lenovo\\Downloads\\EJAET-12-9-37-52.pdf', { firstPage: 1, maxPages: 2 }),
  extractPdfText(synthetic, { firstPage: 1, maxPages: 2 }),
]);
check('concurrent: english ok', en1.ok === true, en1.error);
check('concurrent: synthetic ok', en2.ok === true, en2.error);
check('concurrent: english pages=2', en1.pages.length === 2);
check('concurrent: synthetic pages=2', en2.pages.length === 2);
check('concurrent: distinct sha256', en1.file.sha256 !== en2.file.sha256);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exitCode = failures === 0 ? 0 : 1;
