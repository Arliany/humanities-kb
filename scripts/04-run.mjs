// Test harness: run extractPdfText over the three real PDFs, validate the
// contract, dump JSON evidence and print human-readable samples.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPdfText, vendoredPdfjsVersion } from '../lib/pdf-text.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const files = [
  {
    slug: 'cjk-scanned-dangdai-xushixue',
    path: 'C:\\Users\\lenovo\\Documents\\LightPDF Editor\\当代叙事学当代世界学术名著7521-复制_拆分.pdf',
    lang: 'zh',
  },
  {
    slug: 'cjk-shishuo-xinyu',
    path: 'C:\\Users\\lenovo\\Downloads\\《世说新语》中的行走与士人心态.pdf',
    lang: 'zh',
  },
  {
    slug: 'en-ejaet',
    path: 'C:\\Users\\lenovo\\Downloads\\EJAET-12-9-37-52.pdf',
    lang: 'en',
  },
];

const pagesToRead = Number(process.argv[2] || 4);
const outDir = path.join(root, 'reports', 'runs');
await fs.mkdir(outDir, { recursive: true });

console.log('vendored pdf.js version:', await vendoredPdfjsVersion());

const REQUIRED_PAGE_KEYS = [
  'pdfPage', 'width', 'height', 'rotation', 'textLayerPresent',
  'textCharCount', 'lines', 'columns', 'notes',
];
const REQUIRED_LINE_KEYS = ['text', 'bbox', 'fontSize', 'col', 'order'];

function validate(result) {
  const problems = [];
  for (const key of ['ok', 'file', 'pdf', 'pages', 'stats']) {
    if (!(key in result)) problems.push(`missing top-level key ${key}`);
  }
  if (!result.file || typeof result.file.sha256 !== 'string' || result.file.sha256.length !== 64) {
    problems.push('file.sha256 is not a sha256 hex string');
  }
  for (const k of ['numPages', 'pdfVersion', 'encrypted']) {
    if (!(k in (result.pdf || {}))) problems.push(`missing pdf.${k}`);
  }
  for (const k of ['pagesWithText', 'pagesWithoutText', 'totalChars', 'ms']) {
    if (!(k in (result.stats || {}))) problems.push(`missing stats.${k}`);
  }
  let orderOk = true;
  for (const page of result.pages) {
    for (const key of REQUIRED_PAGE_KEYS) {
      if (!(key in page)) problems.push(`page ${page.pdfPage}: missing ${key}`);
    }
    if (!Array.isArray(page.lines)) problems.push(`page ${page.pdfPage}: lines is not an array`);
    if (![1, 2].includes(page.columns)) problems.push(`page ${page.pdfPage}: columns=${page.columns}`);
    if (!Array.isArray(page.notes)) problems.push(`page ${page.pdfPage}: notes is not an array`);
    let prevOrder = -1;
    for (const line of page.lines || []) {
      for (const key of REQUIRED_LINE_KEYS) {
        if (!(key in line)) problems.push(`page ${page.pdfPage}: line missing ${key}`);
      }
      if (!Array.isArray(line.bbox) || line.bbox.length !== 4 || line.bbox.some((v) => !Number.isFinite(v))) {
        problems.push(`page ${page.pdfPage}: bad bbox ${JSON.stringify(line.bbox)}`);
      }
      if (![1, 2].includes(line.col)) problems.push(`page ${page.pdfPage}: line col=${line.col}`);
      if (!(line.order > prevOrder)) { orderOk = false; }
      prevOrder = line.order;
      if (typeof line.text !== 'string' || line.text.length === 0) {
        problems.push(`page ${page.pdfPage}: empty line text`);
      }
    }
  }
  if (!orderOk) problems.push('line.order not strictly increasing');
  return problems;
}

const summary = [];
for (const spec of files) {
  const result = await extractPdfText(spec.path, { firstPage: 1, maxPages: pagesToRead });
  const problems = validate(result);
  const outFile = path.join(outDir, `${spec.slug}.json`);
  await fs.writeFile(outFile, JSON.stringify(result, null, 2), 'utf8');
  summary.push({ spec, result, problems, outFile });

  console.log('\n=== ' + spec.slug + ' ===');
  console.log(`ok=${result.ok}${result.error ? ' error=' + result.error : ''}`);
  console.log(`numPages=${result.pdf.numPages} pdfVersion=${result.pdf.pdfVersion} encrypted=${result.pdf.encrypted}`);
  console.log(`stats=${JSON.stringify(result.stats)}`);
  console.log(
    `file.sizeBytes=${result.file.sizeBytes} sha256=${result.file.sha256.slice(0, 16)}…`
  );
  for (const page of result.pages) {
    console.log(
      `  p${page.pdfPage}: ${page.width}x${page.height} rot=${page.rotation} text=${page.textLayerPresent} chars=${page.textCharCount} lines=${page.lines.length} cols=${page.columns} notes=${JSON.stringify(page.notes)}`
    );
  }
  if (problems.length) console.log('  VALIDATION PROBLEMS:', JSON.stringify(problems, null, 2));
  else console.log('  validation: OK');
}

// Print the first 15 lines for every file (raw sample evidence).
for (const { spec, result } of summary) {
  console.log('\n----- first lines: ' + spec.slug + ' -----');
  let n = 0;
  for (const page of result.pages) {
    for (const line of page.lines) {
      if (n >= 15) break;
      console.log(`p${page.pdfPage} #${line.order} col${line.col} fs${line.fontSize} | ${line.text}`);
      n += 1;
    }
    if (n >= 15) break;
  }
}

// Replacement-character / mojibake check for CJK files.
for (const { spec, result } of summary) {
  const text = result.pages.flatMap((p) => p.lines.map((l) => l.text)).join('\n');
  const replacement = (text.match(/\uFFFD/g) || []).length;
  const cjk = (text.match(/[\u4E00-\u9FFF]/g) || []).length;
  console.log(`${spec.slug}: U+FFFD=${replacement} cjkChars=${cjk} totalChars=${text.length}`);
}

console.log('\nJSON evidence written to', outDir);
