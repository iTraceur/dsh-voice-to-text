import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/host/job-store.js';

/** Minimal valid JobRecord body. @param {Partial<any>} over */
function record(over = {}) {
  return { state: 'queued', provider: 'whisper', model: 'm', request: {}, input: {}, progress: {}, error: null, result: null, cancelRequested: false, timings: {}, ...over };
}

test('remove serialises behind in-flight updates; later updates see job/not-found', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-jobs-'));
  const store = new JobStore(dir);
  await store.init();
  try {
    const job = await store.create(record());
    // An update is already queued when remove is called: it must run first, not interleave.
    const pending = store.update(job.id, (r) => ({ ...r, state: 'running' }));
    await store.remove(job.id);
    await pending; // settles before the removal runs — no ghost job.json re-created afterwards
    assert.equal(await store.get(job.id), undefined);
    await assert.rejects(() => stat(join(dir, job.id, 'job.json')), { code: 'ENOENT' });
    await assert.rejects(
      () => store.update(job.id, (r) => ({ ...r })),
      (/** @type {any} */ e) => e.code === 'job/not-found',
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('load restores a job whose re-split was interrupted to done, not failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-jobs-'));
  const store = new JobStore(dir);
  await store.init();
  try {
    const job = await store.create(record({ state: 'done', progress: { phase: 'done', percent: 100 }, result: { outputs: [] } }));
    // Simulate a re-split in flight when the Host died: active state + the rediarizing marker.
    await store.update(job.id, (r) => ({ ...r, state: 'diarizing', progress: { phase: 'diarizing', percent: 40 }, rediarizing: true }));
    store.loading = undefined; // force the startup scan to run again
    const { interrupted } = await store.load();
    assert.equal(interrupted, 1);
    const r = await store.get(job.id);
    assert.equal(r.state, 'done');
    assert.equal(r.error, null);
    assert.equal(r.progress.phase, 'done');
    assert.equal(r.rediarizing, false);
    assert.equal(r.lastDiarizeError.code, 'job/interrupted');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
