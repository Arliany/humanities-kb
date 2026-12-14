// Investigate the small character-count differences vs xpdf.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const runs = async (slug) =>
  JSON.parse(await fs.readFile(path.join(root, 'reports', 'runs', `${slug}.json`), 'utf8'));

const ejaet = await runs('en-ejaet');
const ejaetP1 = ejaet.pages[0].lines.map((l) => l.text);
const xpdfEjaet = (await fs.readFile(path.join(root, 'tmp', 'xpdf-ejaet.txt'), 'utf8')).split('\f')[0];
console.log('--- our lines containing a hyphen (p1) ---');
ejaetP1.forEach((t, i) => { if (t.includes('-')) console.log(i, JSON.stringify(t)); });
console.log('--- xpdf lines containing a hyphen (p1) ---');
xpdfEjaet.split(/\r?\n/).forEach((t, i) => { if (t.includes('-')) console.log(i, JSON.stringify(t)); });

const zh = await runs('cjk-shishuo-xinyu');
console.log('\n--- our zh lines containing em dash (p1) ---');
zh.pages[0].lines.forEach((l, i) => { if (l.text.includes('—')) console.log(i, JSON.stringify(l.text)); });
const xpdfZh = (await fs.readFile(path.join(root, 'tmp', 'xpdf-shishuo.txt'), 'utf8')).split('\f')[0];
console.log('--- xpdf zh p1 lines containing em dash ---');
xpdfZh.split(/\r?\n/).forEach((t, i) => { if (t.includes('—')) console.log(i, JSON.stringify(t)); });
console.log('\n--- our zh p4 lines containing bullet ---');
zh.pages[3].lines.forEach((l, i) => { if (l.text.includes('•')) console.log(i, JSON.stringify(l.text)); });
const xpdfZhP4 = (await fs.readFile(path.join(root, 'tmp', 'xpdf-shishuo.txt'), 'utf8')).split('\f')[3] || '';
console.log('--- xpdf zh p4 lines containing bullet ---');
xpdfZhP4.split(/\r?\n/).forEach((t, i) => { if (t.includes('•')) console.log(i, JSON.stringify(t)); });
