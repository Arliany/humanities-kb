// Run extractPdfText on the synthetic layout PDF and print the reading order.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPdfText } from '../lib/pdf-text.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pdfPath = path.resolve(here, '..', 'tmp', 'synthetic-layout.pdf');

const result = await extractPdfText(pdfPath, { firstPage: 1, maxPages: 10 });
console.log(`ok=${result.ok} error=${result.error ?? '-'} pages=${result.pdf.numPages} version=${result.pdf.pdfVersion} encrypted=${result.pdf.encrypted}`);
console.log(`stats=${JSON.stringify(result.stats)} sha256=${result.file.sha256.slice(0, 12)}…`);
for (const page of result.pages) {
  console.log(
    `\n--- page ${page.pdfPage}: ${page.width}x${page.height} rot=${page.rotation} cols=${page.columns} text=${page.textLayerPresent} chars=${page.textCharCount} notes=${JSON.stringify(page.notes)}`
  );
  for (const line of page.lines) {
    console.log(`  order=${line.order} col=${line.col} fs=${line.fontSize} bbox=[${line.bbox.join(', ')}] | ${line.text}`);
  }
}
