// Probe: find a substring across one page's items and print the surrounding item runs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.join(here, '..', 'vendor', 'pdfjs');
const pdfjs = await import(pathToFileURL(path.join(vendor, 'legacy', 'build', 'pdf.mjs')).href);
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(vendor, 'legacy', 'build', 'pdf.worker.mjs')).href;

const target = process.argv[2];
const pageNo = Number(process.argv[3] || 1);
const needle = process.argv[4] || 'Infrastructure';

const bytes = fs.readFileSync(target);
const doc = await pdfjs.getDocument({
  data: new Uint8Array(bytes),
  cMapUrl: path.join(vendor, 'cmaps') + path.sep,
  cMapPacked: true,
  standardFontDataUrl: path.join(vendor, 'standard_fonts') + path.sep,
  verbosity: 0,
}).promise;
const page = await doc.getPage(pageNo);
const tc = await page.getTextContent();
const items = tc.items;
const hit = [];
items.forEach((it, i) => { if (typeof it.str === 'string' && it.str.includes(needle)) hit.push(i); });
console.log('pages:', doc.numPages, 'items:', items.length, 'needle hits at:', JSON.stringify(hit));
for (const i of hit.slice(0, 3)) {
  for (let j = Math.max(0, i - 2); j <= Math.min(items.length - 1, i + 2); j++) {
    const it = items[j];
    console.log(j, JSON.stringify({ str: it.str, w: it.width, t: it.transform, eol: it.hasEOL }));
  }
  console.log('---');
}
// x-occupancy summary for column heuristics
const xs = items.filter((i) => i.str && i.str.trim()).map((i) => [i.transform[4], i.transform[4] + i.width, i.transform[5]]);
if (xs.length) {
  const minX = Math.min(...xs.map((r) => r[0])), maxX = Math.max(...xs.map((r) => r[1]));
  console.log('x extent:', minX.toFixed(1), maxX.toFixed(1));
  const bins = new Float64Array(Math.ceil(maxX + 1));
  for (const [a, b] of xs) for (let b2 = Math.floor(a); b2 < Math.min(bins.length, Math.ceil(b)); b2++) bins[b2] += 1;
  const emptyRuns = [];
  let run = 0;
  for (let x = Math.floor(minX); x <= Math.ceil(maxX); x++) {
    if (!bins[x]) run++; else { if (run > 0) emptyRuns.push([x - run, x - 1, run]); run = 0; }
  }
  emptyRuns.sort((p, q) => q[2] - p[2]);
  console.log('top empty x runs:', JSON.stringify(emptyRuns.slice(0, 8)));
}
await doc.destroy();
