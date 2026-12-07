// Syntax-check every JavaScript source and the client bundle with `node --check`.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

/** @param {string} dir @returns {Promise<string[]>} */
async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

const files = ['index.js', 'client.js', ...(await walk('src')), ...(await walk('scripts'))].filter((f) => f !== 'scripts/check-syntax.mjs');
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) { failed++; console.error(`✗ ${f}\n${r.stderr}`); } else console.log(`✓ ${f}`);
}
process.exit(failed ? 1 : 0);
