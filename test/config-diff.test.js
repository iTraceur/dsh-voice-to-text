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

test('diffConfig ignores keys absent from the draft', () => {
  // Keys missing from the draft count as unchanged — only explicit values reach the patch
  // (deleting the key instead of sending '' is what made the「不带说话人」selection bounce back).
  const base = { output: { srtSpeakerPrefix: 'name: ' } };
  assert.deepEqual(diffConfig(base, { output: {} }), {});
  assert.deepEqual(diffConfig(base, undefined), {});
});

test('diffConfig treats reordered arrays as unchanged (set-valued settings)', () => {
  const base = { output: { formats: ['md', 'srt'] } };
  assert.deepEqual(diffConfig(base, { output: { formats: ['srt', 'md'] } }), {});
  // Same elements in the same order, or an actually different element set, still behave.
  assert.deepEqual(diffConfig(base, { output: { formats: ['md', 'srt'] } }), {});
  assert.deepEqual(diffConfig(base, { output: { formats: ['md'] } }), { output: { formats: ['md'] } });
});
