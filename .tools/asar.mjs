// Minimal asar reader: list (ls) or print (cat) entries inside an Electron app.asar without native deps.
// usage: node asar.mjs ls <asar> <prefix>     |  node asar.mjs cat <asar> <path>  |  node asar.mjs find <asar> <regex>
import fs from 'node:fs';

const ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
const [cmd, a, b] = process.argv.slice(2);

const fd = fs.openSync(ASAR, 'r');
const head = Buffer.alloc(16);
fs.readSync(fd, head, 0, 16, 0);
const headerSize = head.readUInt32LE(4);
const jsonLen = head.readUInt32LE(12);
const jsonBuf = Buffer.alloc(jsonLen);
fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
const header = JSON.parse(jsonBuf.toString('utf8'));
const base = 8 + headerSize;

function walk(node, prefix, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const p = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, p, out);
    else out.push({ path: p, ...entry });
  }
  return out;
}

function readEntry(entry) {
  if (entry.unpacked) {
    return fs.readFileSync(ASAR + '.unpacked/' + curPath(entry));
  }
  const buf = Buffer.alloc(entry.size);
  fs.readSync(fd, buf, 0, entry.size, base + Number(entry.offset));
  return buf;
}
function curPath(entry) { return entry.path; }

if (cmd === 'ls') {
  const prefix = a.replace(/\/$/, '');
  const all = walk(header, '', []).filter((e) => !prefix || e.path.startsWith(prefix + '/'));
  const rel = all.map((e) => e.path.slice(prefix ? prefix.length + 1 : 0));
  const depth = (b ? Number(b) : 1);
  const shown = new Set();
  for (const r of rel) {
    const parts = r.split('/');
    if (parts.length <= depth) shown.add(r);
    else shown.add(parts.slice(0, depth).join('/') + '/');
  }
  console.log([...shown].sort().join('\n'));
} else if (cmd === 'find') {
  const re = new RegExp(a);
  for (const e of walk(header, '', [])) if (re.test(e.path)) console.log(`${e.size}\t${e.path}`);
} else if (cmd === 'grep') {
  // grep <regex> <prefix> [maxHits]  — scan text files under prefix (skips .map and binaries)
  const re = new RegExp(a);
  const prefix = (b ?? '').replace(/\/$/, '');
  const max = Number(process.argv[5] ?? 60);
  let hits = 0;
  for (const e of walk(header, '', [])) {
    if (prefix && !e.path.startsWith(prefix + '/')) continue;
    if (e.path.endsWith('.map') || e.size > 3_000_000) continue;
    const text = readEntry(e).toString('utf8');
    if (text.includes('\0')) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && hits < max; i++) {
      if (re.test(lines[i])) { console.log(`${e.path}:${i + 1}: ${lines[i].trim().slice(0, 220)}`); hits++; }
    }
    if (hits >= max) break;
  }
} else if (cmd === 'cat') {
  const entry = walk(header, '', []).find((e) => e.path === a);
  if (!entry) { console.error('not found'); process.exit(1); }
  process.stdout.write(readEntry(entry));
}
else if (cmd === 'tokens') {
  // tokens <prefix> — count every custom property NAME referenced by CSS files under the prefix
  const prefix = (a ?? '').replace(/\/$/, '');
  const counts = new Map();
  for (const e of walk(header, '', [])) {
    if (!e.path.startsWith(prefix + '/') || !/\.css$/.test(e.path)) continue;
    for (const m of readEntry(e).toString('utf8').matchAll(/var\((--[A-Za-z0-9-]+)/g)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }
  console.log([...counts].sort((x, y) => y[1] - x[1]).map(([k, v]) => `${v}\t${k}`).join('\n'));
}
