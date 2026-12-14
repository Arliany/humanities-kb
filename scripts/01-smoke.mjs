// Smoke test: can pdfjs-dist (vendored, legacy ESM build) run under Node 24 and
// extract text from a real PDF page?
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.join(here, '..', 'vendor', 'pdfjs');

const pdfjs = await import(pathToFileURL(path.join(vendor, 'legacy', 'build', 'pdf.mjs')).href);
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(
  path.join(vendor, 'legacy', 'build', 'pdf.worker.mjs')
).href;

const target = process.argv[2];
const pageNo = Number(process.argv[3] || 1);

const bytes = new Uint8Array(fs.readFileSync(target));
const t0 = Date.now();
const doc = await pdfjs.getDocument({
  data: bytes,
  cMapUrl: path.join(vendor, 'cmaps') + path.sep,
  cMapPacked: true,
  standardFontDataUrl: path.join(vendor, 'standard_fonts') + path.sep,
  verbosity: 0,
}).promise;

console.log('numPages =', doc.numPages);
const page = await doc.getPage(pageNo);
const vp = page.getViewport({ scale: 1 });
console.log('viewport =', JSON.stringify({ w: vp.width, h: vp.height, rot: page.rotate }));
const tc = await page.getTextContent();
console.log('items =', tc.items.length, 'styles =', Object.keys(tc.styles).length);

const items = tc.items.filter((i) => i.str !== undefined);
console.log('first 8 items:');
for (const it of items.slice(0, 8)) {
  console.log(JSON.stringify({ str: it.str, hasEOL: it.hasEOL, width: it.width, height: it.height, transform: it.transform }));
}
const joined = items.map((i) => i.str).join('');
console.log('joined head =', JSON.stringify(joined.slice(0, 300)));
console.log('ms =', Date.now() - t0);
await doc.destroy();
