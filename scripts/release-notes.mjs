#!/usr/bin/env node
// 生成 Release 说明:Install/Update + What's New(仅用户可感知变更)+ Commits。
// 用法: node scripts/release-notes.mjs <tag> [out-file]
// 依赖: git(当前 checkout 需含完整历史)

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const name = pkg.name;

const [tag, out] = process.argv.slice(2);
if (!tag) {
  console.error('usage: node scripts/release-notes.mjs <tag> [out-file]');
  process.exit(1);
}

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

// 上一个 tag(排除当前),用于圈定提交范围;首个发布则用全部历史。
let prev = '';
try {
  prev = git(['describe', '--tags', '--abbrev=0', `${tag}^`]);
} catch { /* 首个 tag */ }
const range = prev ? `${prev}..${tag}` : `${tag}`;

const all = git(['log', '--no-merges', '--date=short', '--pretty=%h%x09%s', range])
  .split('\n')
  .filter(Boolean)
  .map((l) => {
    const [sha, subject] = l.split('\t');
    return { sha, subject };
  });

// 过滤发版动作本身的提交(chore(release): x.y.z / release vX.Y.Z),不上任何区块。
const isReleaseCommit = (s) => /^(chore(\([^)]*\))?\s*[:：]\s*)?release\b/i.test(s) || /^chore\((release|version)\)/i.test(s);
const lines = all.filter(({ subject }) => !isReleaseCommit(subject));

// What's New 只放用户可感知的变更;chore/ci/test 只进 Commits。
const TYPES = {
  feat: { title: 'New', rank: 0 },
  fix: { title: 'Fixes', rank: 1 },
  perf: { title: 'Changes', rank: 2 },
  refactor: { title: 'Changes', rank: 2 },
  change: { title: 'Changes', rank: 2 },
};
const groups = new Map();
for (const { sha, subject } of lines) {
  const m = /^(\w+)(?:\([^)]*\))?(!)?:\s*(.+)$/.exec(subject);
  if (!m || !TYPES[m[1]]) continue; // 无前缀或杂务类不进 What's New
  const [, type, bang, desc] = m;
  const g = groups.get(type) ?? { ...TYPES[type], items: [] };
  g.items.push(`- ${bang ? '**' : ''}${desc}${bang ? '**（含破坏性变更）**' : ''} (${sha})`);
  groups.set(type, g);
}

const parts = [];
parts.push('## Install / Update\n');
parts.push(`Install the \`${name}\` plugin on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) with released [NPM package](https://www.npmjs.com/package/${name}):\n`);
parts.push('```sh');
parts.push(`dsh plugin --profile web add ${name}@latest`);
parts.push('```\n');
parts.push(`Update the \`${name}\` plugin (按你的 profile 名替换 \`web\`):\n`);
parts.push('```sh');
parts.push(`dsh plugin --profile web update ${name}@latest`);
parts.push('```\n');

if (groups.size) {
  parts.push("## What's New\n");
  const ordered = [...groups.values()].sort((a, b) => a.rank - b.rank);
  for (const g of ordered) {
    parts.push(`### ${g.title}\n`);
    parts.push(g.items.join('\n') + '\n');
  }
}

if (lines.length) {
  parts.push('## Commits\n');
  parts.push(lines.map(({ sha, subject }) => `- ${subject} (${sha})`).join('\n') + '\n');
}

parts.push(`**Full changelog**: ${prev || '初版'}…${tag} · ${lines.length} commit${lines.length > 1 ? 's' : ''}\n`);

const notes = parts.join('\n');
if (out) {
  fs.writeFileSync(out, notes, 'utf8');
} else {
  process.stdout.write(notes);
}
