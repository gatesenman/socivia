// Checks that every text key the pages use exists in both languages.
import fs from 'node:fs';
import path from 'node:path';
import { STRINGS } from '../ui/i18n.js';

const root = path.resolve(import.meta.dirname, '../ui');
const files = [...fs.readdirSync(root), ...fs.readdirSync(path.join(root, 'pages')).map((f) => `pages/${f}`)].filter((f) => f.endsWith('.js') && !f.startsWith('i18n'));
const used = new Set();
const prefixes = new Set();
for (const f of files) {
  const src = fs.readFileSync(path.join(root, f), 'utf8');
  for (const m of src.matchAll(/\bt\('([^']+)'/g)) used.add(m[1]);
  for (const m of src.matchAll(/\bt\(`([^`$]+)\$\{/g)) prefixes.add(m[1]);
  for (const m of src.matchAll(/'((?:onboard|nav|settings|today|passes|connect)\.[A-Za-z0-9.]+)'/g)) used.add(m[1]);
}
let bad = 0;
for (const lang of ['zh', 'en']) {
  for (const k of used) if (!(k in STRINGS[lang])) (bad++, console.log(`missing in ${lang}: ${k}`));
  for (const p of prefixes) if (!Object.keys(STRINGS[lang]).some((k) => k.startsWith(p))) (bad++, console.log(`no keys with prefix in ${lang}: ${p}`));
}
for (const k of Object.keys(STRINGS.zh)) if (!(k in STRINGS.en)) (bad++, console.log(`in zh but not en: ${k}`));
for (const k of Object.keys(STRINGS.en)) if (!(k in STRINGS.zh)) (bad++, console.log(`in en but not zh: ${k}`));
console.log(bad ? `${bad} problems` : `ok: ${used.size} keys used, ${Object.keys(STRINGS.zh).length} defined in each language`);
process.exit(bad ? 1 : 0);
