// Generate a small synthetic PDF that exercises single-column, double-column,
// /Rotate 90 and empty-page code paths. No dependencies: raw PDF 1.4 writer.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const out = path.join(root, 'tmp', 'synthetic-layout.pdf');

function esc(s) {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function textLine(text, x, y, size = 12) {
  return `BT /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${esc(text)}) Tj ET\n`;
}

// Page 1: title (full-width span above columns), 6 left + 6 right lines,
// short full-width footer line.
const leftLines = [
  'L1 LEFT COLUMN QUICK BROWN FOX',
  'L2 LEFT COLUMN OVER LAZY DOG',
  'L3 LEFT COLUMN PACK MY BOX FIVE',
  'L4 LEFT COLUMN DOZEN LIQUOR JUGS',
  'L5 LEFT COLUMN HOW VEXINGLY DAFT',
  'L6 LEFT COLUMN ZEBRAS JUMP FROLIC',
];
const rightLines = [
  'R1 RIGHT COLUMN SIX BIG JUDGES',
  'R2 RIGHT COLUMN BACK PUBLIC PARK',
  'R3 RIGHT COLUMN FOUR SCORE SEVEN',
  'R4 RIGHT COLUMN FATHERS BROUGHT',
  'R5 RIGHT COLUMN A NEW NATION HERE',
  'R6 RIGHT COLUMN IN LIBERTY DEDICATE',
];
let content1 = '';
content1 += textLine('SYNTHETIC DOUBLE COLUMN VERIFICATION PAGE', 72, 755, 12);
leftLines.forEach((t, i) => {
  content1 += textLine(t, 72, 720 - i * 22, 10);
});
rightLines.forEach((t, i) => {
  content1 += textLine(t, 340, 720 - i * 22, 10);
});
content1 += textLine('Page 1 of 3 footer spanning the gutter', 190, 60, 11);

// Page 2: single column, full-width lines.
let content2 = '';
const singleExtra = Array.from({ length: 9 }, (_, i) =>
  `S${i + 1} SINGLE COLUMN LINE FULL WIDTH TEXT SAMPLE`
);
content2 += textLine('SYNTHETIC SINGLE COLUMN REFERENCE PAGE', 72, 750, 14);
singleExtra.forEach((t, i) => {
  content2 += textLine(t, 72, 700 - i * 24, 12);
});
content2 += textLine('Page 2 of 3 synthetic single column footer text block here', 72, 60, 12);

// Page 3: /Rotate 90, single column in unrotated page space.
let content3 = '';
content3 += textLine('ROTATED PAGE NINETY DEGREE TEST', 72, 700, 14);
for (let i = 0; i < 8; i += 1) {
  content3 += textLine(`ROT${i + 1} ROTATED TEXT LINE FOR ROTATION HANDLING CHECK`, 72, 660 - i * 20, 12);
}

// Page 4: intentionally empty (no text layer), to exercise scan detection.
const content4 = '';

// Page 5: a couple of characters only, to exercise ocrHintThreshold.
const content5 = textLine('Tiny text', 72, 700, 10);

const pagesSpec = [
  { content: content1, rotate: null },
  { content: content2, rotate: null },
  { content: content3, rotate: 90 },
  { content: content4, rotate: null },
  { content: content5, rotate: null },
];

const W = 612;
const H = 792;
const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';

let body = '';
const offsets = [0];
const totalObjects = 3 + pagesSpec.length * 2; // catalog, pages, font + per-page page/content

function addObject(num, payload) {
  offsets[num] = Buffer.byteLength(header + body, 'latin1');
  body += `${num} 0 obj\n${payload}\nendobj\n`;
}

addObject(1, '<< /Type /Catalog /Pages 2 0 R >>');
addObject(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');

const kids = [];
let objNum = 4;
for (const spec of pagesSpec) {
  const pageObj = objNum;
  const contentObj = objNum + 1;
  objNum += 2;
  kids.push(`${pageObj} 0 R`);
  const stream = Buffer.from(spec.content, 'latin1');
  const rotate = spec.rotate ? ` /Rotate ${spec.rotate}` : '';
  addObject(
    pageObj,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}]${rotate} /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>`
  );
  addObject(
    contentObj,
    `<< /Length ${stream.length} >>\nstream\n${spec.content}\nendstream`
  );
}
addObject(2, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pagesSpec.length} >>`);

const xrefOffset = Buffer.byteLength(header + body, 'latin1');
let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
for (let n = 1; n <= totalObjects; n += 1) {
  xref += `${String(offsets[n] || 0).padStart(10, '0')} 00000 n \n`;
}
const trailer = `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

const pdf = Buffer.from(header + body + xref + trailer, 'latin1');
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.writeFile(out, pdf);
console.log('wrote', out, pdf.length, 'bytes');
