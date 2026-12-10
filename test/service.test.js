import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SttError } from '../src/host/errors.js';
import { SttService } from '../src/host/service.js';
import { registerTools } from '../src/host/tools.js';
import { catalogEntry } from '../src/shared/models.js';

/* ───────────────────────── H1: removeModel must never touch the models root ───────────────────────── */

/** Minimal service over a temp dataRoot — enough for removeModel and tool-path branches. */
async function serviceFixture() {
  const dataRoot = await mkdtemp(join(tmpdir(), 'stt-service-'));
  const service = new SttService({
    config: { jobs: {} }, dataRoot, store: {}, models: {}, engine: {}, pipeline: {}, providers: new Map(), log: () => {},
  });
  return { dataRoot, service, cleanup: () => rm(dataRoot, { recursive: true, force: true }) };
}

test('removeModel refuses unknown kind/id instead of deleting the models root', async () => {
  const { dataRoot, service, cleanup } = await serviceFixture();
  try {
    const root = join(dataRoot, 'models');
    await mkdir(join(root, 'keep'), { recursive: true });
    await writeFile(join(root, 'keep', 'model.onnx'), 'x');
    await assert.rejects(
      () => service.removeModel('bogus-kind', 'bogus-id'),
      (/** @type {any} */ e) => e instanceof SttError && e.code === 'model/not-found',
    );
    // Root content survived the refused call.
    assert.equal(await readFile(join(root, 'keep', 'model.onnx'), 'utf8'), 'x');
  } finally { await cleanup(); }
});

test('removeModel deletes exactly the catalog dir of a known model', async () => {
  const { dataRoot, service, cleanup } = await serviceFixture();
  try {
    const entry = catalogEntry('vad', 'silero');
    const dir = join(dataRoot, 'models', entry.dir);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'model.onnx'), 'x');
    await mkdir(join(dataRoot, 'models', 'other'), { recursive: true });
    await writeFile(join(dataRoot, 'models', 'other', 'keep.onnx'), 'x');
    await service.removeModel('vad', 'silero');
    await assert.rejects(() => readFile(join(dir, 'model.onnx')), /ENOENT/);
    assert.equal(await readFile(join(dataRoot, 'models', 'other', 'keep.onnx'), 'utf8'), 'x');
  } finally { await cleanup(); }
});

/* ───────────────────────── S1: get_transcript path strict extension whitelist ───────────────────────── */

test('get_transcript rejects non-transcript paths before reading and honours the whitelist', async () => {
  const registered = [];
  const ctx = {
    get: () => ({ register: (/** @type {any} */ t) => registered.push(t) }),
    effect: (/** @type {() => void} */ fn) => fn(),
  };
  registerTools(ctx, { log: () => {} });
  const gt = registered.find((/** @type {any} */ t) => t.name === 'get_transcript');
  assert.ok(gt, 'get_transcript registered');
  const dir = await mkdtemp(join(tmpdir(), 'stt-s1-'));
  const exec = { signal: new AbortController().signal };
  try {
    // Unknown extension is refused before the file is read.
    const secret = join(dir, 'secrets.conf');
    await writeFile(secret, 'token=xxx');
    await assert.rejects(
      () => gt.execute({ path: secret }, exec),
      (/** @type {any} */ e) => e instanceof SttError && e.code === 'upload/invalid-file',
    );
    // Whitelisted files still work, and format mismatch is still refused.
    const md = join(dir, 'transcript.md');
    await writeFile(md, '# hello');
    assert.equal((await gt.execute({ path: md }, exec)).text, '# hello');
    const srt = join(dir, 'a.srt');
    await writeFile(srt, '1\n00:00:00,000 --> 00:00:01,000\nhi\n');
    await assert.rejects(() => gt.execute({ path: srt, format: 'md' }, exec), /file is srt/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/* ───────────────────────── H2: re-splits and the queue share `active` safely ───────────────────────── */

/** Service with a stub pipeline whose run() blocks on a gate — enough for queue/rediarize tests. */
async function queueFixture() {
  let releaseRun = () => {};
  const runGate = new Promise((resolve) => { releaseRun = resolve; });
  const calls = { run: 0, rediarize: 0 };
  const dataRoot = await mkdtemp(join(tmpdir(), 'stt-queue-'));
  const service = new SttService({
    config: { jobs: {} }, dataRoot,
    store: { async create(/** @type {any} */ r) { return r; }, async get(/** @type {string} */ id) { return { id, state: 'done', provider: 'whisper' }; }, async update() {} },
    models: {}, engine: {}, providers: new Map(), log: () => {}, onChange: () => {},
    pipeline: {
      run: async () => { calls.run += 1; await runGate; return { state: 'done', result: {} }; },
      rediarize: async () => { calls.rediarize += 1; return { record: {}, transcript: {} }; },
    },
  });
  return { service, calls, releaseRun, cleanup: () => rm(dataRoot, { recursive: true, force: true }) };
}

test('rediarize refuses only for the same job; otherwise it queues for a free slot', async () => {
  const { service, calls, cleanup } = await queueFixture();
  try {
    service.active.set('j1', new AbortController());
    await assert.rejects(async () => service.rediarize('j1', {}), (/** @type {any} */ e) => e instanceof SttError && e.code === 'job/busy');
    service.waiting.push('j2');
    await assert.rejects(async () => service.rediarize('j2', {}), (/** @type {any} */ e) => e.code === 'job/busy');
    assert.equal(calls.rediarize, 0);
    // Slot full: the re-split now QUEUES behind running transcriptions instead of refusing.
    const ack = await service.rediarize('j3', {});
    assert.equal(ack.started, true);
    assert.equal(service.pendingRedi.length, 1);
    assert.equal(calls.rediarize, 0);
    service.active.delete('j1');
    await service.pump(); // in the real service a finishing job's finally() triggers this
    for (let i = 0; i < 40 && (calls.rediarize === 0 || service.active.has('j3')); i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(calls.rediarize, 1);
    assert.equal(service.active.has('j3'), false);
    assert.equal(service.pendingRedi.length, 0);
    // Duplicate request for a job that already has a pending re-split is refused.
    service.pendingRedi.push({ id: 'j4', params: {}, controller: new AbortController() });
    await assert.rejects(async () => service.rediarize('j4', {}), (/** @type {any} */ e) => e.code === 'job/busy');
    service.pendingRedi.length = 0;
  } finally { await cleanup(); }
});

test('rediarize rejects unknown and unfinished jobs before flipping the record (H-3)', async () => {
  const { service, cleanup } = await queueFixture();
  try {
    const updates = [];
    service.store.update = async (/** @type {string} */ id, /** @type {(r: any) => any} */ mutate) => {
      const next = mutate({ id, state: 'done', progress: { phase: 'done', percent: 100 } });
      updates.push(next);
      return next;
    };
    service.store.get = async () => undefined;
    await assert.rejects(async () => service.rediarize('nope', {}), (/** @type {any} */ e) => e.code === 'job/not-found');
    service.store.get = async () => ({ id: 'j1', state: 'running' });
    await assert.rejects(async () => service.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'job/invalid-state');
    // Cloud jobs are refused too — they have no alignment.json to re-align against, and the
    // refusal must happen before the record is flipped to 'diarizing'.
    service.store.get = async () => ({ id: 'j2', state: 'done', provider: 'dashscope' });
    await assert.rejects(async () => service.rediarize('j2', {}), (/** @type {any} */ e) => e.code === 'job/invalid-state' && /dashscope/.test(e.message));
    assert.equal(updates.length, 0); // nothing was flipped to diarizing
  } finally { await cleanup(); }
});

test('pump recovers a job whose pipeline.rediarize throws before its own catch (H-3)', async () => {
  const { service, cleanup } = await queueFixture();
  try {
    let record = { id: 'j9', state: 'diarizing', rediarizing: true, cancelRequested: false, progress: { phase: 'queued', percent: 0 }, error: null };
    service.store.update = async (/** @type {string} */ _id, /** @type {(r: any) => any} */ mutate) => { record = mutate({ ...record }); return record; };
    service.store.get = async () => ({ id: 'j9', state: 'done', provider: 'whisper' });
    service.pipeline.rediarize = async () => { throw new SttError('job/wav-missing', 'wav gone'); };
    await service.rediarize('j9', {});
    for (let i = 0; i < 40 && !(record.state === 'done' && record.rediarizing === false); i += 1) await new Promise((r) => setTimeout(r, 25));
    assert.equal(record.state, 'done');
    assert.equal(record.lastDiarizeError.code, 'job/wav-missing');
    assert.equal(record.error, null);
    assert.equal(record.progress.phase, 'done');
  } finally { await cleanup(); }
});

test('pump never drops a job whose slot is still held and starts it once freed', async () => {
  const { service, calls, releaseRun, cleanup } = await queueFixture();
  try {
    service.active.set('j1', new AbortController());
    service.waiting.push('j1');
    await service.pump();
    assert.deepEqual(service.waiting, ['j1']); // put back, not dropped
    assert.equal(calls.run, 0);
    service.active.delete('j1');
    await service.pump();
    assert.deepEqual(service.waiting, []);
    assert.equal(calls.run, 1);
    releaseRun();
  } finally { await cleanup(); }
});
