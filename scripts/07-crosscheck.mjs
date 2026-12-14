// Cross-check: compare our per-page extracted characters with xpdf pdftotext
// (an independent extractor) as multisets of non-whitespace characters. This
// proves nothing was dropped or mis-decoded; ordering is checked separately.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const pairs = [
  ['cjk-scanned-dangdai-xushixue', 'xpdf-dangdai.txt'],
  ['cjk-shishuo-xinyu', 'xpdf-shishuo.txt'],
  ['en-ejaet', 'xpdf-ejaet.txt'],
];

function nonSpaceCounter(text) {
  const m = new Map();
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    m.set(ch, (m.get(ch) || 0) + 1);
  }
  return m;
}

function diffCounters(a, b) {
  const onlyA = [];
  const onlyB = [];
  for (const [ch, n] of a) {
    const m = b.get(ch) || 0;
    if (n > m) onlyA.push([ch, n - m]);
  }
  for (const [ch, n] of b) {
    const m = a.get(ch) || 0;
    if (n > m) onlyB.push([ch, n - m]);
  }
  return { onlyA, onlyB };
}

for (const [slug, xpdfName] of pairs) {
  const ours = JSON.parse(await fs.readFile(path.join(root, 'reports', 'runs', `${slug}.json`), 'utf8'));
  const xpdfRaw = await fs.readFile(path.join(root, 'tmp', xpdfName), 'utf8');
  const xpdfPages = xpdfRaw.split('\f');
  console.log(`\n=== ${slug} ===`);
  for (let i = 0; i < ours.pages.length; i += 1) {
    const page = ours.pages[i];
    const ourText = page.lines.map((l) => l.text).join('\n');
    const theirText = xpdfPages[i] || '';
    const ourCounter = nonSpaceCounter(ourText);
    const theirCounter = nonSpaceCounter(theirText);
    const { onlyA, onlyB } = diffCounters(ourCounter, theirCounter);
    const ourTotal = [...ourCounter.values()].reduce((s, n) => s + n, 0);
    const theirTotal = [...theirCounter.values()].reduce((s, n) => s + n, 0);
    console.log(
      `p${page.pdfPage}: ours(non-space)=${ourTotal} xpdf(non-space)=${theirTotal} ` +
        `chars-only-in-ours=${JSON.stringify(onlyA.slice(0, 8))} chars-only-in-xpdf=${JSON.stringify(onlyB.slice(0, 8))}`
    );
  }
}
