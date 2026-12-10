#!/usr/bin/env node
// 生成 Release 说明:Install/Update + What's New(按 commit 类型分组)+ Commits。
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

const lines = git(['log', '--no-merges', '--date=short', '--pretty=%h%x09%s', range])
  .split('\n')
  .filter(Boolean)
  .map((l) => {
    const [sha, subject] = l.split('\t');
    return { sha, subject };
  });

// 解析 conventional commit: type(scope)!: subject
const TYPES = {
  feat: { title: 'New', rank: 0 },
  fix: { title: 'Fixes', rank: 1 },
  perf: { title: 'Performance', rank: 2 },
  refactor: { title: 'Changes', rank: 3 },
  change: { title: 'Changes', rank: 3 },
  docs: { title: 'Documentation', rank: 4 },
  chore: { title: 'Maintenance', rank: 5 },
  test: { title: 'Maintenance', rank: 5 },
  ci: { title: 'Maintenance', rank: 5 },
};
const groups = new Map();
const commits = [];
for (const { sha, subject } of lines) {
  commits.push({ sha, subject });
  const m = /^(\w+)(?:\([^)]*\))?(!)?:\s*(.+)$/.exec(subject);
  if (!m) {
    const g = groups.get('other') ?? { title: 'Other', rank: 6, items: [] };
    g.items.push(`- ${subject} (${sha})`);
    groups.set('other', g);
    continue;
  }
  const [, rawType, bang, desc] = m;
  const type = TYPES[rawType] ? rawType : 'other';
  const g = groups.get(type) ?? { ...TYPES[type] ?? { title: 'Other', rank: 6 }, items: [] };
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

parts.push(`**Full changelog**: ${prev || '初版'}…${tag} · ${commits.length} commit${commits.length > 1 ? 's' : ''}\n`);

const notes = parts.join('\n');
if (out) {
  fs.writeFileSync(out, notes, 'utf8');
} else {
  process.stdout.write(notes);
}
