import test from 'node:test';
import assert from 'node:assert/strict';
import { diffConfig, set } from '../src/shared/config-diff.js';

test('set deletes empty-string values (back to schema default semantics)', () => {
  const cfg = { output: { dir: '/tmp/x', srtSpeakerPrefix: 'name: ' } };
  set(cfg, 'output.dir', '');
  assert.equal(cfg.output.dir, undefined);
  assert.equal(cfg.output.srtSpeakerPrefix, 'name: ');
});

test('set writes non-empty values and creates intermediate objects', () => {
  const cfg = {};
  set(cfg, 'output.timestamps', 'none');
  assert.deepEqual(cfg, { output: { timestamps: 'none' } });
});

test('diffConfig emits changed leaves only, including explicit empty strings', () => {
  const base = { output: { dir: '/a', timestamps: 'segment', srtSpeakerPrefix: 'name: ' } };
  // Empty string is a real value (no SRT speaker prefix) and must reach the patch.
  const patch = diffConfig(base, { output: { dir: '/a', timestamps: 'segment', srtSpeakerPrefix: '' } });
  assert.deepEqual(patch, { output: { srtSpeakerPrefix: '' } });
});

test('set keepEmpty stores an explicit empty string', () => {
  const cfg = {};
  set(cfg, 'output.srtSpeakerPrefix', '', true);
  assert.equal(cfg.output.srtSpeakerPrefix, '');
  set(cfg, 'output.dir', '');
  assert.equal(cfg.output.dir, undefined);
});

test('diffConfig turns keys absent from the draft into explicit nulls', () => {
  // A key missing from the draft is a DELIBERATE deletion: it must reach the patch as null so the
  // host clears it. Treating it as unchanged instead is what made the「不带说话人」selection
  // bounce back — the removal never reached the stored config.
  const base = { output: { srtSpeakerPrefix: 'name: ' } };
  assert.deepEqual(diffConfig(base, { output: {} }), { output: { srtSpeakerPrefix: null } });
  assert.deepEqual(diffConfig(base, undefined), { output: null });
});

test('diffConfig treats reordered arrays as unchanged (set-valued settings)', () => {
  const base = { output: { formats: ['md', 'srt'] } };
  assert.deepEqual(diffConfig(base, { output: { formats: ['srt', 'md'] } }), {});
  // Same elements in the same order, or an actually different element set, still behave.
  assert.deepEqual(diffConfig(base, { output: { formats: ['md', 'srt'] } }), {});
  assert.deepEqual(diffConfig(base, { output: { formats: ['md'] } }), { output: { formats: ['md'] } });
});

/* ───────────────────────── diffConfig 边界 ───────────────────────── */

test('diffConfig 对嵌套对象逐键比较：深层缺失键同样写 null，全等子对象整体省略', () => {
  const base = { output: { dir: '/a', timestamps: 'segment', srtSpeakerPrefix: 'name: ' } };
  assert.deepEqual(
    diffConfig(base, { output: { dir: '/b', timestamps: 'segment' } }),
    { output: { dir: '/b', srtSpeakerPrefix: null } }, // 缺失键在嵌套层同样显式置 null
  );
  // 无任何差异时子对象为空，整个键不挂到补丁上。
  assert.deepEqual(diffConfig(base, { output: { dir: '/a', timestamps: 'segment', srtSpeakerPrefix: 'name: ' } }), {});
});

test('diffConfig 把草稿新增的键视为变更写入补丁', () => {
  assert.deepEqual(diffConfig({ a: 1 }, { a: 1, b: 2 }), { b: 2 });
  assert.deepEqual(diffConfig({}, { output: { dir: '/a' } }), { output: { dir: '/a' } });
  // base 里值本就是 undefined 的键，draft 缺失不算删除（现状：undefined 不触发 null 回填）。
  assert.deepEqual(diffConfig({ ghost: undefined }, {}), {});
});

test('diffConfig 的数组按整体值比较：元素对象顺序不敏感，数组被删则写 null', () => {
  const base = { output: { filters: [{ a: 1 }, { b: 2 }] } };
  assert.deepEqual(diffConfig(base, { output: { filters: [{ b: 2 }, { a: 1 }] } }), {});
  // 元素集合真有差异时整体替换（数组不做逐键 diff）。
  assert.deepEqual(diffConfig(base, { output: { filters: [{ a: 1 }, { b: 3 }] } }), { output: { filters: [{ a: 1 }, { b: 3 }] } });
  assert.deepEqual(diffConfig(base, { output: {} }), { output: { filters: null } });
});
