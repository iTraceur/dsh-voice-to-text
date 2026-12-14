import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SttError, httpFailure } from '../src/host/errors.js';
import { SttService } from '../src/host/service.js';
import { registerTools } from '../src/host/tools.js';
import { DEFAULT_MODELS, catalogEntry } from '../src/shared/models.js';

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

/* ───────────────────────── providerModel：默认模型从 DEFAULT_MODELS 派生 ───────────────────────── */

/** Service over a temp root with injectable config/credentials/providers — for providerModel and testProvider probes. */
async function probeFixture({ config = {}, credentials, providers } = {}) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'stt-probe-'));
  const service = new SttService({
    config, dataRoot, store: {}, models: {}, engine: {}, pipeline: {}, providers: providers ?? new Map(), credentials, log: () => {},
  });
  return { service, cleanup: () => rm(dataRoot, { recursive: true, force: true }) };
}

test('providerModel 按派生规则给出默认模型：whisper 读 config，其余按 DEFAULT_MODELS 键', async () => {
  const { service, cleanup } = await probeFixture({
    config: {
      whisperModel: 'tiny',
      providers: {
        whisper: { model: 'large-v3' }, // whisper 分支只读 config.whisperModel，不看 cfg.model
        paraformer: { model: 'custom-x' }, // DEFAULT_MODELS 命中的键同样不读 cfg.model
      },
    },
  });
  try {
    assert.equal(service.providerModel('whisper'), 'tiny');
    assert.equal(service.providerModel('paraformer'), DEFAULT_MODELS.paraformer);
    assert.equal(service.providerModel('sensevoice'), DEFAULT_MODELS.sensevoice);
  } finally { await cleanup(); }
});

test('providerModel 对无预设默认的 provider 回退到 cfg.model，最终为 null', async () => {
  const withCfg = await probeFixture({ config: { providers: { openai: { model: 'gpt-4o-mini-transcribe' } } } });
  try {
    assert.equal(withCfg.service.providerModel('openai'), 'gpt-4o-mini-transcribe');
  } finally { await withCfg.cleanup(); }
  const bare = await probeFixture({ config: { providers: {} } });
  try {
    assert.equal(bare.service.providerModel('tencent'), null);
    assert.equal(bare.service.providerModel('whisper'), undefined); // config.whisperModel 缺失时原样透传 undefined
  } finally { await bare.cleanup(); }
});

/* ───────────────────────── 编辑类操作共享 assertEditable 守卫 ───────────────────────── */

test('renameSpeakers/reassignSegments 走同一个 assertEditable 守卫拒绝不可编辑任务', async () => {
  const { service, cleanup } = await queueFixture();
  try {
    const renames = []; const reassigns = [];
    service.pipeline.renameSpeakers = async (/** @type {any} */ ...args) => { renames.push(args); };
    service.pipeline.reassignSegmentSpeakers = async (/** @type {any} */ ...args) => { reassigns.push(args); };
    service.store.get = async (/** @type {string} */ id) => (id === 'nope' ? undefined : { id, state: 'done', provider: 'whisper' });
    // 未知任务 → not-found；活跃中的任务 → busy，且 pipeline 不得被触达。
    await assert.rejects(() => service.renameSpeakers('nope', {}), (/** @type {any} */ e) => e.code === 'job/not-found');
    service.active.set('j1', new AbortController());
    await assert.rejects(() => service.renameSpeakers('j1', { A: 'B' }), (/** @type {any} */ e) => e.code === 'job/busy');
    await assert.rejects(() => service.reassignSegments('j1', []), (/** @type {any} */ e) => e.code === 'job/busy');
    assert.deepEqual(renames, []);
    assert.deepEqual(reassigns, []);
    // 空闲的已完成任务放行到 pipeline（queueFixture 的 store.get 默认返回 done/whisper）。
    await service.renameSpeakers('j2', { A: 'B' });
    assert.deepEqual(renames, [['j2', { A: 'B' }]]);
    await service.reassignSegments('j3', [{ id: 1, speaker: 'B' }]);
    assert.deepEqual(reassigns, [['j3', [{ id: 1, speaker: 'B' }]]]);
  } finally { await cleanup(); }
});

test('rediarize 拒绝 failed 终态任务且不翻记录', async () => {
  const { service, cleanup } = await queueFixture();
  try {
    const updates = [];
    service.store.update = async (/** @type {string} */ id, /** @type {(r: any) => any} */ mutate) => { const next = mutate({ id }); updates.push(next); return next; };
    service.store.get = async () => ({ id: 'j1', state: 'failed', provider: 'whisper' });
    await assert.rejects(
      () => service.rediarize('j1', {}),
      (/** @type {any} */ e) => e.code === 'job/invalid-state' && e.message === 're-splitting needs a finished job (state is failed)',
    );
    assert.equal(updates.length, 0); // 拒绝发生在记录被翻成 diarizing 之前
  } finally { await cleanup(); }
});

/* ───────────────────────── testProvider 的鉴权失败分类（httpFailure 映射） ─────────────────────────
 * openai/dashscope 分支的超时包装为 probeTimeout（共享 raceTimeout，service.js:558），
 * 401/403→auth-failed 可经 testProvider 用桩 fetch 直接观察。 */

test('httpFailure 把 401/403 归为鉴权失败，其余按状态码分类', () => {
  for (const status of [401, 403]) {
    const e = httpFailure(status, `HTTP ${status}`);
    assert.equal(e.code, 'provider/auth-failed');
    assert.equal(e.retryable, false);
  }
  assert.equal(httpFailure(429, 'HTTP 429').code, 'provider/rate-limited');
  assert.equal(httpFailure(429, 'HTTP 429').retryable, true);
  assert.equal(httpFailure(413, 'HTTP 413').code, 'upload/too-large');
  assert.equal(httpFailure(500, 'HTTP 500').code, 'provider/request-failed');
  assert.equal(httpFailure(500, 'HTTP 500').retryable, true);
  assert.equal(httpFailure(404, 'HTTP 404').code, 'provider/request-failed');
  assert.equal(httpFailure(404, 'HTTP 404').retryable, false);
});

test('testProvider 对本地 provider 先查 whisper 模型再报引擎端口，未知 provider 直接拒绝', async () => {
  const statusCalls = [];
  const { service, cleanup } = await probeFixture({
    config: { whisperModel: 'small' },
    providers: new Map([['whisper', { cloud: false }], ['paraformer', { cloud: false }]]),
  });
  service.models = { status: async (/** @type {any} */ kind, /** @type {any} */ id) => { statusCalls.push([kind, id]); } };
  service.engine = { ensure: async () => ({ port: 9 }) };
  try {
    assert.deepEqual(await service.testProvider('whisper'), { ok: true, detail: 'engine ready on port 9' });
    assert.deepEqual(statusCalls, [['whisper', 'small']]); // 只有 whisper 需要模型状态检查
    statusCalls.length = 0;
    assert.deepEqual(await service.testProvider('paraformer'), { ok: true, detail: 'engine ready on port 9' });
    assert.deepEqual(statusCalls, []);
    await assert.rejects(
      () => service.testProvider('nope'),
      (/** @type {any} */ e) => e.code === 'provider/unknown' && /unknown provider/.test(e.message),
    );
  } finally { await cleanup(); }
});

test('testProvider 对 cloud provider 校验凭据存在性', async () => {
  // 无凭据服务：openai 缺 API Key、volcengine 字段全缺（凭据检查不触达网络）。
  const bare = await probeFixture({
    config: { providers: { openai: { baseUrl: 'https://api.example.com/v1' } } },
    providers: new Map([['openai', { cloud: true }], ['volcengine', { cloud: true }]]),
  });
  try {
    await assert.rejects(
      () => bare.service.testProvider('openai'),
      (/** @type {any} */ e) => e.code === 'provider/credentials-missing' && e.message === 'API Key 未设置',
    );
    await assert.rejects(
      () => bare.service.testProvider('volcengine'),
      (/** @type {any} */ e) => e.code === 'provider/credentials-missing' && e.message === '未设置：API Key',
    );
  } finally { await bare.cleanup(); }
  // 凭据齐全：volcengine 无免费连通性检查，只报"已设置"。
  const full = await probeFixture({
    config: { providers: { volcengine: {} } },
    providers: new Map([['volcengine', { cloud: true }]]),
    credentials: { async readRecord() { return { kind: 'grant', payload: { apiKey: 'k' } }; } },
  });
  try {
    assert.deepEqual(await full.service.testProvider('volcengine'), { ok: true, detail: '凭据已设置（该服务商无免费连通性检查，提交任务时验证）' });
  } finally { await full.cleanup(); }
});

test('testProvider 对 openai/dashscope 的 401/403 经 probeTimeout 后归为鉴权失败', async () => {
  for (const [id, cfg] of [['openai', { baseUrl: 'https://api.example.com/v1' }], ['dashscope', { baseUrl: 'https://dashscope.aliyuncs.com', model: 'paraformer-zh' }]]) {
    for (const status of [401, 403]) {
      const fx = await probeFixture({
        config: { providers: { [id]: cfg } },
        providers: new Map([[id, { cloud: true }]]),
        credentials: { async readRecord() { return { kind: 'grant', payload: { apiKey: 'k' } }; } },
      });
      fx.service.pipeline = { fetchImpl: async () => ({ ok: false, status }) };
      try {
        await assert.rejects(
          () => fx.service.testProvider(id),
          (/** @type {any} */ e) => e.code === 'provider/auth-failed' && e.retryable === false,
        );
      } finally { await fx.cleanup(); }
    }
  }
});
