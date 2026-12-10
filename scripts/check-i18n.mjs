#!/usr/bin/env node
// Verifies the client copy tables: zh/en carry the same keys and placeholders, every `t('…')`
// literal in the client sources resolves, and every dynamic key family has an entry.
// Usage: node scripts/check-i18n.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { dictionaries } = await import(new URL('../src/client/i18n.js', import.meta.url));
const constants = await import(new URL('../src/shared/constants.js', import.meta.url));

const zh = dictionaries.zh;
const en = dictionaries.en;
const problems = [];

// 1. key parity and placeholder parity
for (const k of Object.keys(zh)) {
  if (!(k in en)) problems.push(`en missing key: ${k}`);
  else if (placeholders(zh[k]) !== placeholders(en[k])) problems.push(`placeholder mismatch: ${k} (${placeholders(zh[k])} vs ${placeholders(en[k])})`);
}
for (const k of Object.keys(en)) if (!(k in zh)) problems.push(`zh missing key: ${k}`);

function placeholders(text) { return [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(','); }

// 2. literal keys used by the client (recursive; both quote styles)
const dir = join(root, 'src/client');
const files = (function walk(/** @type {string} */ d) {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.jsx?$/.test(e.name) && e.name !== 'i18n.js' ? [join(d, e.name)] : []));
})(dir);
const used = new Set();
const bases = new Set(); // dynamic `t(\`prefix.${…}\`)` families
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  for (const m of src.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(m[1]);
  for (const m of src.matchAll(/\bt\(\s*"([^"]+)"/g)) used.add(m[1]);
  for (const m of src.matchAll(/\bt\(\s*`([^`$]+)`/g)) used.add(m[1]); // template literals without interpolation
  for (const m of src.matchAll(/\bt\(\s*`([^`]*\$\{[^`]*)`/g)) bases.add(m[1].split('${')[0]);
}
for (const k of used) if (!(k in zh)) problems.push(`used but undefined: ${k}`);

// 3. dynamic families: every `t(\`prefix.${…}\`)` must have at least one matching key
for (const b of bases) {
  if (!Object.keys(zh).some((k) => k.startsWith(b))) problems.push(`no key matches dynamic prefix: ${b}`);
}

// 4. closed enumerations that must be fully covered
const codes = new Set(Object.values(constants.ERROR_CODES ?? {}).map(String));
codes.add('internal');
const errorPrefix = 'error.hint.';
for (const c of codes) if (!(errorPrefix + c in zh)) problems.push(`missing error hint: ${c}`);

const required = [];
for (const p of constants.PROVIDER_IDS ?? []) { required.push(`engine.${p}`, `engine.${p}.desc`); }
for (const f of constants.OUTPUT_FORMATS ?? []) required.push(`format.${f}.label`);
for (const [scope, def] of Object.entries(constants.SECRET_SCOPES ?? {})) for (const field of def.fields ?? []) required.push(`cred.${scope}.${field.name}`);
const kinds = Object.keys((await import(new URL('../src/shared/models.js', import.meta.url))).MODEL_CATALOG ?? {});
for (const k of kinds) required.push(`settings.models.kind.${k}`);
for (let i = 0; i < 7; i++) required.push(`date.weekday.${i}`);
for (const v of ['ready', 'starting', 'stopped', 'stopping', 'error']) required.push(`settings.env.engine.${v}`);
for (const v of ['auto', 'always', 'never']) required.push(`settings.keepWav.${v}`);
for (const s of ['general', 'engines', 'diarization', 'output', 'storage', 'advanced']) required.push(`st.${s}`, `st.${s}.desc`);
for (const k of kinds) required.push(`settings.models.kind.${k}.desc`, `settings.models.kind.${k}.when`, `settings.models.kind.${k}.without`);
for (const p of ['queued', 'probing', 'decoding', 'downloading', 'uploading', 'diarizing', 'transcribing', 'punctuating', 'merging', 'exporting']) required.push(`phase.${p}`);
for (const f of ['all', 'active', 'done', 'failed']) required.push(`filter.${f}`);
for (const k of required) if (!(k in zh)) problems.push(`missing enumeration key: ${k}`);

// 5. report
const unused = Object.keys(zh).filter((k) => !used.has(k) && ![...bases].some((b) => k.startsWith(b)));
console.log(`keys: zh ${Object.keys(zh).length}, en ${Object.keys(en).length}; literal t() keys: ${used.size}; dynamic prefixes: ${bases.size}`);
if (unused.length) console.log(`unused (informational): ${unused.join(', ')}`);
if (problems.length) {
  console.error(`i18n problems (${problems.length}):`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('i18n OK');
