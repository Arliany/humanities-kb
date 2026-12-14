// Probe: inspect text items of one page in detail (geometry, styles, fonts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.join(here, '..', 'vendor', 'pdfjs');
const pdfjs = await import(pathToFileURL(path.join(vendor, 'legacy', 'build', 'pdf.mjs')).href);
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(vendor, 'legacy', 'build', 'pdf.worker.mjs')).href;

const target = process.argv[2];
const pageNo = Number(process.argv[3] || 1);
const limit = Number(process.argv[4] || 40);

const bytes = fs.readFileSync(target);
const doc = await pdfjs.getDocument({
  data: new Uint8Array(bytes),
  cMapUrl: path.join(vendor, 'cmaps') + path.sep,
  cMapPacked: true,
  standardFontDataUrl: path.join(vendor, 'standard_fonts') + path.sep,
  verbosity: 0,
}).promise;

const meta = await doc.getMetadata().catch((e) => ({ error: String(e) }));
console.log('metadata:', JSON.stringify(meta.info, null, 1).slice(0, 800));
console.log('permissions:', doc.getPermissions && JSON.stringify(doc.getPermissions()));
console.log('trailer permissions:', JSON.stringify(doc._pdfInfo && doc._pdfInfo.permissions));
console.log('has /Encrypt in bytes:', bytes.includes(Buffer.from('/Encrypt')));

const page = await doc.getPage(pageNo);
const vp = page.getViewport({ scale: 1 });
console.log('view:', JSON.stringify(page.view), 'rotate:', page.rotate, 'vp:', vp.width, vp.height);
console.log('vp.transform:', JSON.stringify(vp.transform));
const tc = await page.getTextContent();
console.log('styles:', JSON.stringify(tc.styles));
let i = 0;
for (const it of tc.items) {
  if (i++ >= limit) break;
  console.log(JSON.stringify(it));
}
await doc.destroy();
