import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diarizationParams } from '../src/host/pipeline.js';

const config = { diarization: { threshold: 0.7, minSpeakers: 1, maxSpeakers: 10, embeddingModel: 'auto' } };

test('diarizationParams prefers rediarize overrides over global defaults', () => {
  const p = diarizationParams({ diarization: { threshold: 0.75, numSpeakers: 2 } }, config);
  assert.equal(p.threshold, 0.75);
  assert.equal(p.numSpeakers, 2);
  // Per-run explicit speakerCount still wins over the persisted override.
  const q = diarizationParams({ diarization: { numSpeakers: 2 }, request: { speakerCount: 3 } }, config);
  assert.equal(q.numSpeakers, 3);
  // No override → plain defaults, count auto.
  const r = diarizationParams({ request: {} }, config);
  assert.equal(r.threshold, 0.7);
  assert.equal(r.numSpeakers, undefined);
});
