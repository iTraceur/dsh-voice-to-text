import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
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

test('write retries a transient EPERM rename and succeeds, cleaning leftover tmp files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-jobs-'));
  const store = new JobStore(dir);
  await store.init();
  try {
    const job = await store.create(record());
    const next = { ...job, state: 'downloading' };
    let failures = 2;
    const flakyRename = async (from, to) => {
      if (failures-- > 0) {
        const e = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
        e.code = 'EPERM';
        throw e;
      }
      return rename(from, to);
    };
    // A few transient EPERM failures (AV scanner holding job.json on Windows) must not fail
    // the write: it retries and eventually replaces job.json.
    await store.write(next, flakyRename);
    const saved = JSON.parse(await readFile(store.file(job.id, 'job.json'), 'utf8'));
    assert.equal(saved.state, 'downloading');
    // No *.tmp litter left behind, even for the attempts that failed the rename.
    const entries = await readdir(store.dir(job.id));
    assert.ok(!entries.some((n) => n.endsWith('.tmp')), `tmp files left: ${entries}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('write gives up on a permanent rename failure, removing the tmp file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-jobs-'));
  const store = new JobStore(dir);
  await store.init();
  try {
    const job = await store.create(record());
    const next = { ...job, state: 'running' };
    let calls = 0;
    const alwaysFailingRename = async () => {
      calls += 1;
      const e = new Error('EISDIR: illegal operation on a directory');
      e.code = 'EISDIR'; // not in the transient set — no retry
      throw e;
    };
    await assert.rejects(() => store.write(next, alwaysFailingRename), { code: 'EISDIR' });
    assert.equal(calls, 1);
    const entries = await readdir(store.dir(job.id));
    assert.ok(!entries.some((n) => n.endsWith('.tmp')), `tmp files left: ${entries}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
