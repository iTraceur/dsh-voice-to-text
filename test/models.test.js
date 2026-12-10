import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MODELS, MODEL_CATALOG, catalogEntry, modelsForJob } from '../src/shared/models.js';

test('modelsForJob lists vad plus the provider models in download order', () => {
  const local = modelsForJob({ provider: 'whisper', diarization: false, whisperModel: 'tiny' });
  assert.deepEqual(local, [{ kind: 'vad', id: DEFAULT_MODELS.vad }, { kind: 'whisper', id: 'tiny' }]);
  const para = modelsForJob({ provider: 'paraformer', diarization: false });
  assert.deepEqual(para.map((m) => m.kind), ['vad', 'paraformer', 'punctuation']);
});

test('modelsForJob adds diarization and picks the embedding language', () => {
  const zh = modelsForJob({ provider: 'paraformer', diarization: true, language: 'zh' });
  assert.equal(zh.find((m) => m.kind === 'embedding').id, 'zh');
  assert.equal(modelsForJob({ provider: 'paraformer', diarization: true, language: 'Chinese' }).find((m) => m.kind === 'embedding').id, 'zh');
  // The alternation is anchored: `cn` anywhere else must not win, and other languages get en.
  assert.equal(modelsForJob({ provider: 'paraformer', diarization: true, language: 'en' }).find((m) => m.kind === 'embedding').id, 'en');
  assert.equal(modelsForJob({ provider: 'paraformer', diarization: true }).find((m) => m.kind === 'embedding').id, 'en');
});

test('catalogEntry returns the full entry and rejects unknown kinds and ids', () => {
  const entry = catalogEntry('vad', DEFAULT_MODELS.vad);
  assert.equal(entry.kind, 'vad');
  assert.ok(entry.dir.length > 0 && entry.files.length > 0);
  assert.ok(MODEL_CATALOG[entry.kind][entry.id]);
  assert.throws(() => catalogEntry('vad', 'made-up'), /unknown model/);
  assert.throws(() => catalogEntry('made-up', 'x'), /unknown model/);
});
