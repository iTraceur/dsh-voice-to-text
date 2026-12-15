// Sync the plugin source tree into the local DSH desktop install (plain directory install only).
// Rewritten + hardened after the 2026-12 data-loss incident: the previous copy ran
// `rsync -a --delete` blind against DEST, and DEST was a symlink to this very repository (DSH
// link-mode install), so rsync followed the link and deleted everything outside FILES straight
// out of the repo (.git/scripts/test/...). The lstat guard below makes that impossible: a
// link-mode install needs no sync at all — the app already loads the repository directly.
// Usage: node scripts/sync-local.mjs
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

// Exactly the npm publish list: the plugin runtime never needs more than this.
const FILES = ['client.js', 'cordis.patch.yml', 'icon.svg', 'index.js', 'LICENSE', 'locale', 'package.json', 'README.md', 'src'];
const DEST = join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-voice-to-text');

if (!FILES.every((f) => existsSync(f))) { console.error('STOP: run from the repository root (some FILES entries are missing)'); process.exit(1); }
const destStat = lstatSync(DEST, { throwIfNoEntry: false });
if (!destStat) { console.error(`STOP: ${DEST} does not exist — install the plugin in DSH first`); process.exit(1); }
if (destStat.isSymbolicLink()) {
  console.error(`STOP: ${DEST} is a symlink → ${readlinkSync(DEST)} (DSH link-mode install).`);
  console.error('The app already loads this repository directly; syncing through the link would delete repository files outside FILES. Aborting.');
  process.exit(1);
}
if (!destStat.isDirectory()) { console.error(`STOP: ${DEST} is not a directory`); process.exit(1); }

// Stage a trimmed copy, then rsync it over DEST: --delete prunes exactly the stale files of a
// previous sync and nothing else (staging holds only FILES). rsync --delete follows symlinks,
// so after staging walk every DEST path component and refuse any symlink — a swapped parent
// (e.g. node_modules turned into a link) must not redirect the sync (review L3).
const staging = mkdtempSync(join(tmpdir(), 'stt-sync-'));
try {
  for (const f of FILES) cpSync(f, join(staging, f), { recursive: true });
  let walk = '';
  for (const part of DEST.split(sep)) {
    walk = walk ? join(walk, part) : part;
    const st = lstatSync(walk, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      console.error(`STOP: ${walk} is a symlink → ${readlinkSync(walk)}.`);
      console.error('Syncing through a link could delete files outside the plugin tree (link-mode installs load this repository directly). Aborting.');
      process.exit(1);
    }
  }
  const r = spawnSync('rsync', ['-a', '--delete', `${staging}/`, `${DEST}/`], { stdio: 'inherit' });
  if (r.status !== 0) { console.error(`STOP: rsync exited ${r.status}`); process.exit(1); }
} finally { rmSync(staging, { recursive: true, force: true }); }

// Content fingerprint over both trees, so "SYNC OK" proves the copy actually landed.
const hashTree = (/** @type {string} */ root) => {
  const h = createHash('sha256');
  const walk = (/** @type {string} */ dir, /** @type {string} */ rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r); else { h.update(r); h.update(readFileSync(p)); }
    }
  };
  for (const f of FILES) {
    const p = join(root, f);
    if (statSync(p).isDirectory()) walk(p, f); else { h.update(f); h.update(readFileSync(p)); }
  }
  return h.digest('hex').slice(0, 8);
};
const local = hashTree(process.cwd());
const dest = hashTree(DEST);
if (local !== dest) { console.error(`STOP: hash mismatch local=${local} dest=${dest}`); process.exit(1); }
console.log(`SYNC OK local=${local} dest=${dest}`);
