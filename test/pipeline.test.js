import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SttError } from '../src/host/errors.js';
import { Pipeline, diarizationParams } from '../src/host/pipeline.js';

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

/* ───────────────────────── rediarize failure recovery ───────────────────────── */

const rediarConfig = { diarization: { enabled: true, threshold: 0.5, maxSpeakers: 10, embeddingModel: 'auto' } };

/**
 * Minimal fixture: a job with its wav/alignment/transcript on disk; the models store always fails,
 * so `rediarize` exercises the real failure path (runDiarization → ensureModels → status throws).
 * @param {{ failUpdateAt?: number }} [opts] failUpdateAt: make the n-th store.update call throw
 */
async function rediarizeFixture({ failUpdateAt } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'stt-rediarize-'));
  const jobDir = join(root, 'j1');
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'audio-16k.wav'), '');
  await writeFile(join(jobDir, 'alignment.json'), JSON.stringify({ path: 'B', unitSpeakers: [] }));
  await writeFile(join(jobDir, 'transcript.json'), JSON.stringify({ segments: [] }));
  /** @type {any} */
  let record = {
    // Matches what service.rediarize guarantees before it calls pipeline.rediarize: only a done
    // job may re-split (job/invalid-state otherwise), and it flips the record to 'diarizing'
    // (state: 'diarizing', queued progress) in the same update that sets rediarizing: true.
    id: 'j1', provider: 'cloud-x', state: 'diarizing', cancelRequested: true,
    progress: { phase: 'queued', percent: 0 }, request: { language: 'zh', diarization: true },
  };
  let updateCalls = 0;
  const store = {
    get: async () => ({ ...record }),
    file: (/** @type {string} */ id, ...parts) => join(root, id, ...parts),
    update: async (/** @type {string} */ _id, /** @type {(r: any) => any} */ mutate) => {
      updateCalls += 1;
      if (updateCalls === failUpdateAt) throw new Error('store down');
      record = mutate({ ...record });
      return { ...record };
    },
  };
  const models = { status: async () => { throw new SttError('model/not-found', 'boom'); } };
  const pipeline = new Pipeline({
    dataRoot: root, store, models, engine: {}, config: rediarConfig, spawn: async () => {},
    providers: new Map([['cloud-x', { kind: 'cloud-x' }]]), resolveFfmpeg: async () => 'ffmpeg',
    secrets: {}, log: () => {}, onChange: () => {},
  });
  return { pipeline, record: () => record, root };
}

test('rediarize failure keeps the job done with the transcript intact and rethrows', async () => {
  const { pipeline, record, root } = await rediarizeFixture();
  try {
    await assert.rejects(pipeline.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'model/not-found');
    assert.equal(record().state, 'done');
    assert.equal(record().cancelRequested, false);
    assert.equal(record().error, null);
    assert.equal(record().lastDiarizeError.code, 'model/not-found');
    assert.equal(record().progress.phase, 'done');
    assert.equal(record().progress.percent, 100);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rediarize fails cleanly when alignment.json is missing (strict read)', async () => {
  // Local diarisation persists alignment.json unconditionally, so a missing file means the
  // job directory is inconsistent: the re-split must fail with a proper error and the
  // recovery path must keep the finished job usable (M7: no silent fallback to path-B logic).
  const { pipeline, record, root } = await rediarizeFixture();
  try {
    const fs = await import('node:fs/promises');
    await fs.unlink(join(root, 'j1', 'alignment.json'));
    await assert.rejects(pipeline.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'internal/error');
    assert.equal(record().state, 'done');
    assert.equal(record().lastDiarizeError.code, 'internal/error');
    assert.equal(record().progress.phase, 'done');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rediarize still reports the real error when persisting the failure state throws', async () => {
  // The recovery write is the 2nd store.update call (phase → localDiarize throws → recover).
  const { pipeline, root } = await rediarizeFixture({ failUpdateAt: 2 });
  try {
    await assert.rejects(pipeline.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'model/not-found');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
