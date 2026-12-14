import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertHttpsBaseUrl,
  createDashscopeProvider,
  createOpenAiProvider,
  createTencentProvider,
  createVolcengineProvider,
  createXfyunProvider,
  tc3Sign,
} from '../src/host/providers/cloud.js';
import { httpFailure } from '../src/host/errors.js';
import { Pipeline } from '../src/host/pipeline.js';
import { encodeWav } from '../src/shared/wav.js';

/* ── Regression guard (R2 H-2): the unitFallback boolean must route whole-vs-slice the right way round ──
 * History: R1's P7 rewrite inverted the condition — `unitFallback !== false || size <= max` short-circuits
 * to "always whole" under the schema default (true), so oversized files were re-sent whole (vendor 413) and
 * the per-unit fallback path was unreachable. These tests pin: default + oversized → slices; false +
 * oversized → whole as-is; small file → always whole. */

/** Build a transcribe() run against a stubbed fetch, recording every request body. */
async function run({ unitFallback, inputBytes }) {
  const dir = await mkdtemp(join(tmpdir(), 'stt-cloud-'));
  const calls = [];
  try {
    const inputPath = join(dir, 'audio.mp3');
    await writeFile(inputPath, Buffer.alloc(inputBytes, 0x55));
    const wavPath = join(dir, 'audio-16k.wav');
    await writeFile(wavPath, encodeWav(Buffer.alloc(64000), 16000)); // 4 s of silence
    const o = {
      config: { providers: { openai: { baseUrl: 'https://asr.example.com', model: 'whisper-1', ...(unitFallback === undefined ? {} : { unitFallback }) , maxFileBytes: 10 } }, units: undefined, jobs: { maxConcurrent: 1 } },
      job: { request: {} },
      secrets: { get: async () => 'sk-test' },
      onPhase: async () => {}, onProgress: async () => {},
      inputPath, wavPath,
      signal: new AbortController().signal,
      media: { durationSeconds: 4 },
      vadSpans: [{ start: 0, end: 1 }, { start: 3, end: 4 }], // preset: Path B skips local VAD; 2 s gap keeps the units apart
      turns: [],
    };
    const provider = createOpenAiProvider(async (url, init) => {
      calls.push({ url, body: init.body });
      return { ok: true, json: async () => ({ text: 'hello' }) };
    });
    const result = await provider.transcribe(o);
    return { result, calls };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Filename the provider attached to the multipart file field ('audio' = whole upload, 'unit.wav' = per-unit). */
function uploadedAs(/** @type {any[]} */ calls) {
  return calls.map((c) => c.body.get('file').name);
}

test('default unitFallback + oversized file falls back to per-unit slicing', async () => {
  const { result, calls } = await run({ unitFallback: true, inputBytes: 64 });
  assert.equal(result.path, 'A');
  assert.equal(result.unitSpeakers.length, 2); // one unit per VAD span
  assert.deepEqual(uploadedAs(calls), ['unit.wav', 'unit.wav']);
});

test('unitFallback=false + oversized file is still sent whole, vendor errors surface as-is', async () => {
  const { result, calls } = await run({ unitFallback: false, inputBytes: 64 });
  assert.equal(result.path, 'A2');
  assert.equal(result.unitSpeakers, undefined);
  assert.deepEqual(uploadedAs(calls), ['audio']);
});

test('small file is sent whole regardless of unitFallback', async () => {
  const { result, calls } = await run({ unitFallback: true, inputBytes: 5 });
  assert.equal(result.path, 'A2');
  assert.deepEqual(uploadedAs(calls), ['audio']);
});

test('absent unitFallback behaves like true (schema-default defensive)', async () => {
  const { calls } = await run({ unitFallback: undefined, inputBytes: 64 });
  assert.deepEqual(uploadedAs(calls), ['unit.wav', 'unit.wav']);
});

/* ================================================================================================= */
/* 通用助手：stub fetch 的 Response 形状、请求记录器、transcribe() 运行上下文                          */
/* ================================================================================================= */

/** 构造 fetch stub 用的 Response 形状；headers 的 get() 键统一小写。 */
const resp = (json, { ok = true, status = 200, headers = {}, text } = {}) => ({
  ok, status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => json,
  text: async () => text ?? (json === undefined ? '' : JSON.stringify(json)),
});

/** 包装 fetchImpl，按调用顺序记录每次 {url, init}，并把序号透传给 stub。 */
function recorder(fetchImpl) {
  const calls = [];
  const impl = async (url, init) => { calls.push({ url, init }); return fetchImpl(url, init, calls.length); };
  return { calls, impl };
}

/** url 型云端 provider 的 transcribe() 运行上下文（media/durationSeconds 30，debug 关闭）。 */
function baseO({ request = {}, cfg = {}, secrets, upload, durationSeconds = 30 }) {
  return {
    config: { providers: cfg, jobs: {}, debug: false },
    job: { request },
    secrets,
    onPhase: async () => {}, onProgress: async () => {},
    signal: new AbortController().signal,
    media: { durationSeconds },
    startedAt: () => Date.now(),
    upload: upload ?? { url: 'https://bucket.example.com/in.mp3', fileName: 'audio.mp3', size: 12345 },
  };
}

/** dashscope：默认 baseUrl + paraformer-v2；注意轮询间隔硬编码 5s，完整流测试约 5s。 */
const dashscopeRun = (fetchImpl, { request, cfg, secrets } = {}) => {
  const { calls, impl } = recorder(fetchImpl);
  const provider = createDashscopeProvider(impl);
  const o = baseO({
    request, secrets: secrets ?? { get: async () => 'ds-key' },
    cfg: { dashscope: { baseUrl: 'https://dashscope.aliyuncs.com', model: 'paraformer-v2', ...cfg } },
  });
  return { provider, o, calls };
};

const volcRun = (fetchImpl, { request, cfg, fileName, upload } = {}) => {
  const { calls, impl } = recorder(fetchImpl);
  const provider = createVolcengineProvider(impl);
  const o = baseO({
    request, secrets: { get: async () => 'vk' },
    cfg: { volcengine: { pollSeconds: 0.005, ...cfg } },
    upload: upload ?? { url: 'https://bucket.example.com/in.mp3', fileName: fileName ?? 'audio.mp3', size: 12345 },
  });
  return { provider, o, calls };
};

const XF_SECRETS = { appId: 'app-1', accessKeyId: 'ak-1', accessKeySecret: 'xfs' };

const xfyunRun = (fetchImpl, { request, cfg, upload, secrets } = {}) => {
  const { calls, impl } = recorder(fetchImpl);
  const provider = createXfyunProvider(impl);
  const o = baseO({
    request,
    secrets: { get: async (_vendor, field) => (secrets ?? XF_SECRETS)[field] },
    cfg: { xfyun: { pollSeconds: 0.01, ...cfg } },
    upload: upload ?? { url: 'https://bucket.example.com/in.wav', fileName: 'audio.wav', size: 12345 },
  });
  return { provider, o, calls };
};

const tencentRun = (fetchImpl, { request, cfg } = {}) => {
  const { calls, impl } = recorder(fetchImpl);
  const provider = createTencentProvider(impl);
  const o = baseO({
    request,
    secrets: { get: async (_vendor, field) => (field === 'secretId' ? 'AKID-test' : 'sk-test') },
    cfg: { tencent: { pollSeconds: 0.005, ...cfg } },
  });
  return { provider, o, calls };
};

/* ================================================================================================= */
/* baseUrl 校验与错误分类（httpFailure 映射表）                                                        */
/* ================================================================================================= */

test('assertHttpsBaseUrl 放行 https、拒绝 http 的云端 baseUrl', () => {
  assert.doesNotThrow(() => assertHttpsBaseUrl('https://api.example.com/v1', 'openai'));
  assert.throws(() => assertHttpsBaseUrl('http://api.example.com', 'openai'), (/** @type {any} */ e) => e.code === 'config/invalid' && /must use https/.test(e.message));
});

test('httpFailure 状态码映射：401/403→auth-failed、413→too-large、429→rate-limited、5xx 可重试', () => {
  assert.equal(httpFailure(401, 'm').code, 'provider/auth-failed');
  assert.equal(httpFailure(403, 'm').code, 'provider/auth-failed');
  assert.equal(httpFailure(401, 'm').retryable, false);
  assert.equal(httpFailure(413, 'm').code, 'upload/too-large');
  assert.equal(httpFailure(429, 'm').code, 'provider/rate-limited');
  assert.equal(httpFailure(429, 'm').retryable, true);
  assert.equal(httpFailure(400, 'm').code, 'provider/request-failed');
  assert.equal(httpFailure(400, 'm').retryable, false);
  assert.equal(httpFailure(500, 'm').code, 'provider/request-failed');
  assert.equal(httpFailure(503, 'm').retryable, true);
});

/* ================================================================================================= */
/* OpenAI 兼容：整文件路径的 multipart 构造与 verbose_json 解析                                        */
/* ================================================================================================= */

/** 小文件（永远走整文件路径）的 openai transcribe 运行。 */
async function runOpenAiWhole(fetchImpl, { model = 'whisper-1', request = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'stt-cloud-openai-'));
  try {
    const inputPath = join(dir, 'audio.mp3');
    await writeFile(inputPath, Buffer.alloc(5, 0x77));
    const provider = createOpenAiProvider(fetchImpl);
    return await provider.transcribe({
      config: { providers: { openai: { baseUrl: 'https://asr.example.com', model } }, jobs: { maxConcurrent: 1 } },
      job: { request },
      secrets: { get: async () => 'sk-test' },
      onPhase: async () => {}, onProgress: async () => {},
      inputPath,
      signal: new AbortController().signal,
      media: { durationSeconds: 4 },
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('openai 整文件路径：multipart 字段、verbose_json 默认与 segments 解析', async () => {
  const calls = [];
  const result = await runOpenAiWhole(async (url, init) => {
    calls.push({ url, init });
    return resp({ segments: [{ start: '0.5', end: '1.5', text: ' 你好 ', speaker: 0 }, { start: 2, end: 3, text: '   ' }], text: 'ignored' });
  }, { request: { language: 'zh', prompt: '提示词' } });
  assert.equal(calls[0].url, 'https://asr.example.com/audio/transcriptions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  const form = calls[0].init.body;
  assert.equal(form.get('file').name, 'audio');
  assert.equal(form.get('model'), 'whisper-1');
  assert.equal(form.get('response_format'), 'verbose_json'); // 非 gpt-4o 模型的默认
  assert.equal(form.get('language'), 'zh');
  assert.equal(form.get('prompt'), '提示词');
  assert.equal(form.get('timestamp_granularities[]'), null);
  // 空/空白 text 的分段被过滤；speaker 加 spk_ 前缀；字符串时间戳转数字
  assert.deepEqual(result.segments, [{ id: 0, start: 0.5, end: 1.5, text: '你好', speaker: 'spk_0' }]);
  assert.equal(result.provider, 'openai');
  assert.equal(result.model, 'whisper-1');
  assert.equal(result.language, 'zh');
  assert.equal(result.path, 'A2');
  assert.equal(result.unitSpeakers, undefined);
});

test('openai gpt-4o：response_format 收敛为 json、附 timestamp_granularities、无 segments 时用 text 兜底', async () => {
  const calls = [];
  const result = await runOpenAiWhole(async (url, init) => {
    calls.push({ url, init });
    return resp({ text: '整段文字' });
  }, { model: 'gpt-4o-transcribe', request: { language: 'zh', prompt: '提示词' } });
  const form = calls[0].init.body;
  assert.equal(form.get('response_format'), 'json');
  assert.equal(form.get('timestamp_granularities[]'), 'segment');
  assert.equal(form.get('prompt'), null); // gpt-4o 不接受 prompt
  assert.deepEqual(result.segments, [{ id: 0, start: 0, end: 0, text: '整段文字' }]);
});

/* ================================================================================================= */
/* DashScope（阿里云百炼）：提交/轮询/结果三段流                                                        */
/* ================================================================================================= */

test('dashscope 元数据：url 输入、A1 路径、13 种上传格式（.wv/.mp2 追加）、fragmentGapSeconds 1.2', () => {
  const { provider } = dashscopeRun(async () => resp({}));
  assert.equal(provider.id, 'dashscope');
  assert.equal(provider.input, 'url');
  assert.equal(provider.path, 'A1');
  assert.equal(provider.diarizes, true);
  assert.equal(provider.fragmentGapSeconds, 1.2);
  assert.deepEqual(provider.accepts, ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.mp4', '.mov', '.amr', '.wma', '.wv', '.mp2']);
});

test('dashscope 凭据缺失：不发任何请求即抛 credentials-missing', async () => {
  const { provider, o, calls } = dashscopeRun(async () => resp({}), { secrets: { get: async () => undefined } });
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => e.code === 'provider/credentials-missing' && /dashscope\/apiKey/.test(e.message));
  assert.equal(calls.length, 0);
});

test('dashscope 提交失败：非 2xx 与缺少 task_id 都归为 request-failed 且不再轮询', async () => {
  // 非 2xx
  const a = dashscopeRun(() => resp({ message: 'bad' }, { ok: false, status: 400 }));
  await assert.rejects(a.provider.transcribe(a.o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && /DashScope submit failed \(400\)/.test(e.message) && /bad/.test(e.message));
  assert.equal(a.calls.length, 1);
  // 2xx 但响应里没有 output.task_id
  const b = dashscopeRun(() => resp({}));
  await assert.rejects(b.provider.transcribe(b.o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && /DashScope submit failed \(200\)/.test(e.message));
  assert.equal(b.calls.length, 1);
});

test('dashscope 完整成功流：提交头/参数、轮询 URL、说话人与语言映射（约 5s，真实轮询间隔）', async () => {
  const { provider, o, calls } = dashscopeRun((_url, _init, n) => {
    if (n === 1) return resp({ output: { task_id: 'task-1' } });
    if (n === 2) return resp({ output: { task_status: 'SUCCEEDED', results: [{ transcription_url: 'https://result.example.com/tr.json' }] } });
    return resp({ transcripts: [{ sentences: [
      { begin_time: 100, end_time: 900, text: '你好', speaker_id: 0 },
      { begin_time: 1200, end_time: 2000, text: '世界', speaker_id: 1 },
    ] }] });
  }, {
    request: { language: 'zh', speakerCount: 2 },
    cfg: { baseUrl: 'https://dashscope.aliyuncs.com/api/v1/', enableSpeakerDiary: true, vocabularyId: 'voc-1' }, // 尾缀 /api/v1/ 顺带钉 dashscopeBase 归一化
  });
  const result = await provider.transcribe(o);
  // 提交：URL、鉴权与异步头、payload 参数
  assert.equal(calls[0].url, 'https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ds-key');
  assert.equal(calls[0].init.headers['X-DashScope-Async'], 'enable');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    model: 'paraformer-v2',
    input: { file_urls: ['https://bucket.example.com/in.mp3'] },
    parameters: { channel_id: [0], language_hints: ['zh'], diarization_enabled: true, speaker_count: 2, vocabulary_id: 'voc-1' },
  });
  // 轮询：task_id 进 URL、同样带鉴权
  assert.equal(calls[1].url, 'https://dashscope.aliyuncs.com/api/v1/tasks/task-1');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer ds-key');
  // 结果：毫秒时间戳 → 秒、speaker_id → spk_N
  assert.deepEqual(result.segments, [
    { start: 0.1, end: 0.9, text: '你好', speaker: 'spk_0' },
    { start: 1.2, end: 2, text: '世界', speaker: 'spk_1' },
  ]);
  assert.equal(result.provider, 'dashscope');
  assert.equal(result.model, 'paraformer-v2');
  assert.equal(result.language, 'zh');
  assert.equal(result.path, 'A1');
  assert.deepEqual(result.diarization, { method: 'dashscope', numSpeakers: 2 });
  assert.equal(result.raw, undefined); // debug 关闭时不回传原始载荷
});

/* ================================================================================================= */
/* 火山引擎：格式门禁、提交头、语言映射、轮询状态机                                                     */
/* ================================================================================================= */

test('volcengine 元数据：A1/url/开启分离，accepts 为七种音频格式', () => {
  const { provider } = volcRun(async () => resp({}));
  assert.equal(provider.id, 'volcengine');
  assert.equal(provider.path, 'A1');
  assert.equal(provider.input, 'url');
  assert.equal(provider.diarizes, true);
  assert.deepEqual(provider.accepts, ['.wav', '.mp3', '.ogg', '.spx', '.amr', '.aac', '.m4a']);
});

test('volcengine 格式门禁：flac 与未知扩展名在请求前即拒绝', async () => {
  const a = volcRun(async () => resp({}), { fileName: 'audio.flac' }); // flac 属通用上传格式但火山不收
  await assert.rejects(a.provider.transcribe(a.o), (/** @type {any} */ e) => e.code === 'input/unsupported' && /仅支持/.test(e.message) && /\.flac/.test(e.message));
  assert.equal(a.calls.length, 0);
  const b = volcRun(async () => resp({}), { upload: { url: 'https://bucket.example.com/in.mp3', size: 12345 } }); // 上传记录无文件名
  await assert.rejects(b.provider.transcribe(b.o), (/** @type {any} */ e) => /未知/.test(e.message));
});

test('volcengine 提交失败：HTTP 层失败归 request-failed；x-api-status-code=20000000 头可豁免', async () => {
  const a = volcRun(() => resp({ message: 'quota' }, { ok: false, status: 403 }));
  await assert.rejects(a.provider.transcribe(a.o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && /403/.test(e.message) && /quota/.test(e.message));
  assert.equal(a.calls.length, 1);
  // ok:false 但平台头返回成功码：按平台语义继续轮询
  const b = volcRun((_url, _init, n) => n === 1
    ? resp({}, { ok: false, status: 500, headers: { 'x-api-status-code': '20000000' } })
    : resp({ result: { text: '兜底。' } }, { headers: { 'x-api-status-code': '20000000' } }));
  const result = await b.provider.transcribe(b.o);
  assert.equal(result.provider, 'volcengine');
});

test('volcengine 完整成功流：提交体（热词/分离参数）、查询体、utterances 解析', async () => {
  const { provider, o, calls } = volcRun((_url, _init, n) => {
    if (n === 1) return resp({});
    return resp({
      result: {
        utterances: [
          { start_time: 0, end_time: 1500, text: '你好', additions: { speaker: '0' } },
          { start_time: 2000, end_time: 3500, text: '世界', speaker: '1' },
        ],
        text: '你好。世界。',
      },
    }, { headers: { 'x-api-status-code': '20000000' } });
  }, { request: { speakerCount: 2, hotwords: { '魔都': 3 } } });
  const result = await provider.transcribe(o);
  // 提交：默认 baseUrl、资源/请求头、payload
  assert.equal(calls[0].url, 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit');
  assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'volc.seedasr.auc');
  assert.equal(calls[0].init.headers['X-Api-Key'], 'vk');
  assert.equal(calls[0].init.headers['X-Api-Sequence'], '-1');
  assert.match(calls[0].init.headers['X-Api-Request-Id'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  const submitted = JSON.parse(calls[0].init.body);
  assert.deepEqual(submitted.user, { uid: 'dsh-voice-to-text' });
  assert.deepEqual(submitted.audio, { url: 'https://bucket.example.com/in.mp3', format: 'mp3', codec: 'raw', rate: 16000, bits: 16, channel: 1 }); // 分离开启时不带 language
  assert.deepEqual(submitted.request, {
    model_name: 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true,
    enable_speaker_info: true, ssd_version: '200', // 说话人数 ≤5 用 200 分离模型
    corpus: { context: JSON.stringify({ hotwords: [{ word: '魔都' }] }) },
  });
  // 查询：无 X-Api-Sequence、空 JSON 体
  assert.equal(calls[1].url, 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/query');
  assert.equal(calls[1].init.body, '{}');
  assert.equal(calls[1].init.headers['X-Api-Sequence'], undefined);
  // 结果：utterances → 秒级分段，additions.speaker / speaker 两种载体都能取到
  assert.deepEqual(result.segments, [
    { start: 0, end: 1.5, text: '你好', speaker: 'spk_0' },
    { start: 2, end: 3.5, text: '世界', speaker: 'spk_1' },
  ]);
  assert.equal(result.model, 'bigmodel');
  assert.equal(result.language, 'zh');
  assert.equal(result.path, 'A1');
  assert.deepEqual(result.diarization, { method: 'volcengine' });
});

test('volcengine 提交体：语言映射只在关闭分离时生效，ssd 版本与 model 覆盖各就各位', async () => {
  /** 提交即失败（400）以截获请求体；只关心 calls[0] 的 payload。 */
  const capture = async (request) => {
    const r = volcRun(() => resp({}, { ok: false, status: 400 }), { request });
    await assert.rejects(r.provider.transcribe(r.o));
    return JSON.parse(r.calls[0].init.body);
  };
  let body = await capture({ diarization: false, language: 'ja' });
  assert.equal(body.audio.language, 'ja-JP');
  assert.equal('enable_speaker_info' in body.request, false);
  body = await capture({ diarization: false, language: 'xx' }); // 未映射语言 → 不带 language
  assert.equal('language' in body.audio, false);
  body = await capture({ diarization: true, language: 'ja' }); // 分离开启 → 强制自动方言、开说话人
  assert.equal('language' in body.audio, false);
  assert.equal(body.request.enable_speaker_info, true);
  body = await capture({ speakerCount: 6 }); // >5 人切换 300 分离模型
  assert.equal(body.request.ssd_version, '300');
  body = await capture({ model: 'bigmodel-x' });
  assert.equal(body.request.model_name, 'bigmodel-x');
});

test('volcengine 轮询：pending 状态（20000001/20000002）继续等待，直至 20000000 完成', async () => {
  const { provider, o, calls } = volcRun((_url, _init, n) => {
    if (n === 1) return resp({});
    if (n === 2) return resp({}, { headers: { 'x-api-status-code': '20000001' } });
    if (n === 3) return resp({}, { headers: { 'x-api-status-code': '20000002' } });
    return resp({ result: { utterances: [{ start_time: 0, end_time: 500, text: '好' }] } }, { headers: { 'x-api-status-code': '20000000' } });
  });
  const result = await provider.transcribe(o);
  assert.equal(calls.length, 4); // 提交 + 两次 pending 查询 + 最终一次
  assert.deepEqual(result.segments, [{ start: 0, end: 0.5, text: '好' }]); // 该 utterance 未带说话人字段
});

test('volcengine 查询失败：未知状态码连同 x-api-message 归为 request-failed', async () => {
  const { provider, o } = volcRun((_url, _init, n) => n === 1
    ? resp({})
    : resp({}, { headers: { 'x-api-status-code': '45000001', 'x-api-message': 'denied' } }));
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && /Volcengine query failed \(45000001\)/.test(e.message) && /denied/.test(e.message));
});

test('volcengine 查询 HTTP 层 401：经 httpFailure 归为 auth-failed', async () => {
  const { provider, o } = volcRun((_url, _init, n) => n === 1
    ? resp({})
    : resp({}, { ok: false, status: 401, headers: {} }));
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => e.code === 'provider/auth-failed' && /HTTP 401/.test(e.message) && e.retryable === false);
});

test('volcengine 整段兜底：无 utterances 时用 result.text 生成单段，路径退回 A2', async () => {
  const { provider, o } = volcRun((_url, _init, n) => n === 1
    ? resp({})
    : resp({ result: { text: '整段文字。' } }, { headers: { 'x-api-status-code': '20000000' } }));
  const result = await provider.transcribe(o);
  assert.deepEqual(result.segments, [{ start: 0, end: 30, text: '整段文字。' }]);
  assert.equal(result.path, 'A2');
  assert.equal(result.diarization, null);
});

/* ================================================================================================= */
/* 讯飞：上传/查询双态、签名、lattice 解析                                                             */
/* ================================================================================================= */

test('xfyun 与 tencent 共享同一组 11 种上传格式', () => {
  const { provider: xf } = xfyunRun(async () => resp({}));
  const { provider: tc } = tencentRun(async () => resp({}));
  assert.deepEqual(xf.accepts, ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.mp4', '.mov', '.amr', '.wma']);
  assert.deepEqual(tc.accepts, xf.accepts);
});

test('xfyun 前置校验：文件大小未知与凭据缺失都在请求前拦截', async () => {
  const a = xfyunRun(async () => resp({}), { upload: { url: 'https://bucket.example.com/in.wav', fileName: 'audio.wav' } }); // 无 size
  await assert.rejects(a.provider.transcribe(a.o), (/** @type {any} */ e) => e.code === 'upload/failed' && /the audio file size is unknown/.test(e.message));
  assert.equal(a.calls.length, 0);
  const b = xfyunRun(async () => resp({}), { secrets: {} });
  await assert.rejects(b.provider.transcribe(b.o), (/** @type {any} */ e) => e.code === 'provider/credentials-missing' && /xfyun\/appId/.test(e.message));
  assert.equal(b.calls.length, 0);
});

/** 从已签名 URL 里还原参数并按讯飞规则重算签名（独立于实现，锁定 HMAC-SHA1 算法）。 */
function recomputeXfyunSignature(url, secret) {
  const params = Object.fromEntries(new URL(url).searchParams);
  const base = Object.keys(params)
    .filter((k) => k !== 'signature' && params[k] !== '' && params[k] != null)
    .sort()
    .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  return createHmac('sha1', secret).update(base, 'utf8').digest('base64');
}

test('xfyun 完整成功流：上传参数/签名重算、getResult 双态、lattice 解析（wp=g 过滤、rl→spk）', async () => {
  const lattice = [
    { json_1best: JSON.stringify({ st: { bg: 100, ed: 1800, rl: '1', rt: [{ ws: [{ cw: [{ w: '你', wp: '0' }, { w: '们', wp: 'g' }] }] }] } }) },
    { json_1best: { st: { bg: 2000, ed: 3000, rl: 2, rt: [{ ws: [{ cw: [{ w: '世界', wp: 's' }] }] }] } } }, // 文档说字符串，实况可能已是对象：两种都收
  ];
  const { provider, o, calls } = xfyunRun((_url, _init, n) => {
    if (n === 1) return resp({ code: '000000', content: { orderId: 'order-9' } });
    if (n === 2) return resp({ code: '000000', content: { orderInfo: { status: 2 } } }); // 未完成 → 继续轮询
    return resp({ code: '000000', content: { orderInfo: { status: 4 }, orderResult: JSON.stringify({ lattice }) } });
  }, { request: { speakerCount: 2 } });
  const result = await provider.transcribe(o);
  // 上传：默认 baseUrl、按字母序展开的签名参数
  assert.match(calls[0].url, /^https:\/\/office-api-ist-dx\.iflyaisol\.com\/v2\/upload\?/);
  const uploadUrl = new URL(calls[0].url);
  assert.equal(uploadUrl.searchParams.get('appId'), 'app-1');
  assert.equal(uploadUrl.searchParams.get('accessKeyId'), 'ak-1');
  assert.equal(uploadUrl.searchParams.get('fileSize'), '12345');
  assert.equal(uploadUrl.searchParams.get('fileName'), 'audio.wav');
  assert.equal(uploadUrl.searchParams.get('durationCheckDisable'), 'true');
  assert.equal(uploadUrl.searchParams.get('language'), 'autodialect');
  assert.equal(uploadUrl.searchParams.get('audioMode'), 'urlLink');
  assert.equal(uploadUrl.searchParams.get('audioUrl'), 'https://bucket.example.com/in.wav');
  assert.equal(uploadUrl.searchParams.get('roleType'), '1'); // 分离默认开启
  assert.equal(uploadUrl.searchParams.get('roleNum'), '2');
  assert.equal(uploadUrl.searchParams.get('signatureRandom').length, 16);
  assert.equal(calls[0].init.headers['Content-Type'], 'application/octet-stream');
  // 签名：本地按文档算法重算，与请求头一致（上传与 getResult 两处）
  assert.equal(calls[0].init.headers.signature, recomputeXfyunSignature(calls[0].url, 'xfs'));
  assert.match(calls[1].url, /\/v2\/getResult\?/);
  const resultUrl = new URL(calls[1].url);
  assert.equal(resultUrl.searchParams.get('orderId'), 'order-9');
  assert.equal(resultUrl.searchParams.get('resultType'), 'transfer');
  assert.equal(calls[1].init.body, '{}');
  assert.equal(calls[1].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[1].init.headers.signature, recomputeXfyunSignature(calls[1].url, 'xfs'));
  // lattice 解析：wp=g 的“们”被过滤；json_1best 字符串/对象两形态；rl 1/2 → spk_0/1
  assert.deepEqual(result.segments, [
    { start: 0.1, end: 1.8, text: '你', speaker: 'spk_0' },
    { start: 2, end: 3, text: '世界', speaker: 'spk_1' },
  ]);
  assert.equal(result.provider, 'xfyun');
  assert.equal(result.model, 'lfasr-llm');
  assert.equal(result.language, 'auto');
  assert.equal(result.path, 'A1');
  assert.deepEqual(result.diarization, { method: 'xfyun' });
  assert.equal(calls.length, 3);
});

test('xfyun 业务码分类：签名类 descInfo 归 auth-failed，其余归 request-failed（getResult 无 upload 前缀）', async () => {
  const a = xfyunRun(() => resp({ code: '100000', descInfo: 'signature verify failed' }));
  await assert.rejects(a.provider.transcribe(a.o), (/** @type {any} */ e) => e.code === 'provider/auth-failed' && /Xfyun upload failed \(100000\)/.test(e.message));
  const b = xfyunRun(() => resp({ code: '100000', descInfo: 'order not found' }));
  await assert.rejects(b.provider.transcribe(b.o), (/** @type {any} */ e) => e.code === 'provider/request-failed');
  // 上传成功但查询失败：错误消息不再带 ' upload' 前缀
  const c = xfyunRun((_url, _init, n) => n === 1
    ? resp({ code: '000000', content: { orderId: 'order-9' } })
    : resp({ code: '10043', descInfo: 'order not found' }));
  await assert.rejects(c.provider.transcribe(c.o), (/** @type {any} */ e) => /^Xfyun failed \(10043\)/.test(e.message));
});

test('xfyun status=-1：任务失败信息包含 failType', async () => {
  const { provider, o } = xfyunRun((_url, _init, n) => n === 1
    ? resp({ code: '000000', content: { orderId: 'order-9' } })
    : resp({ code: '000000', content: { orderInfo: { status: -1, failType: 3 } } }));
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && /讯飞任务失败 \(failType 3\)/.test(e.message));
});

test('xfyun 空解析：任务完成但 lattice 解析不出文字时带预览报错', async () => {
  const { provider, o } = xfyunRun((_url, _init, n) => n === 1
    ? resp({ code: '000000', content: { orderId: 'order-9' } })
    : resp({ code: '000000', content: { orderInfo: { status: 4 }, orderResult: '{}' } }));
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => /讯飞任务完成但没有可解析的文字/.test(e.message) && /\{\}/.test(e.message));
});

test('xfyun 上传无 orderId：立即失败', async () => {
  const { provider, o, calls } = xfyunRun(() => resp({ code: '000000', content: {} }));
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => /Xfyun upload returned no orderId/.test(e.message));
  assert.equal(calls.length, 1);
});

/* ================================================================================================= */
/* 腾讯云：TC3 签名、CreateRecTask/DescribeTaskStatus                                                  */
/* ================================================================================================= */

test('tc3Sign 走文档密钥链：canonical 结构、密钥派生与 Authorization 头格式', () => {
  const p = { secretId: 'AKIDz8krbsJ5QQlZLbXpVHgK2hBwJKOZn1LmN', secretKey: 'Gu5t9xGARNpq86cd98joQYCN3dDmDCDy', timestamp: 1551113065, payload: '{"Limit":1,"Offset":0}', action: 'CreateRecTask' };
  const authorization = tc3Sign(p);
  // 独立按腾讯云文档重算（不引用实现），锁定 canonical 每行以 \n 结尾、空 canonical query 等细节
  const date = new Date(p.timestamp * 1000).toISOString().slice(0, 10);
  const canonical = [
    'POST', '/', '',
    `content-type:application/json; charset=utf-8\nhost:asr.tencentcloudapi.com\nx-tc-action:${p.action.toLowerCase()}\nx-tc-timestamp:${p.timestamp}\nx-tc-version:2019-06-14\n`,
    'content-type;host;x-tc-action;x-tc-timestamp;x-tc-version',
    createHash('sha256').update(p.payload).digest('hex'),
  ].join('\n');
  const stringToSign = ['TC3-HMAC-SHA256', String(p.timestamp), `${date}/asr/tc3_request`, createHash('sha256').update(canonical).digest('hex')].join('\n');
  let key = createHmac('sha256', `TC3${p.secretKey}`).update(date).digest();
  key = createHmac('sha256', key).update('asr').digest();
  key = createHmac('sha256', key).update('tc3_request').digest();
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  assert.equal(authorization, `TC3-HMAC-SHA256 Credential=${p.secretId}/${date}/asr/tc3_request, SignedHeaders=content-type;host;x-tc-action;x-tc-timestamp;x-tc-version, Signature=${signature}`);
  assert.match(authorization, /Signature=[0-9a-f]{64}$/);
});

test('tencent CreateRecTask：请求头/体构造、Authorization 可复算、SpeakerNumber 上限 10', async () => {
  const { provider, o, calls } = tencentRun((_url, _init, n) => n === 1
    ? resp({ Response: { Data: { TaskId: 't-9' } } })
    : resp({ Response: { Data: { Status: 2, ResultDetail: [] } } }), { request: { speakerCount: 15 }, cfg: { engineType: '16k_zh' } });
  const result = await provider.transcribe(o);
  assert.equal(calls[0].url, 'https://asr.tencentcloudapi.com/');
  assert.equal(calls[0].init.headers['X-TC-Action'], 'CreateRecTask');
  assert.equal(calls[0].init.headers['X-TC-Version'], '2019-06-14');
  assert.equal(calls[0].init.headers['X-TC-Region'], 'ap-shanghai');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json; charset=utf-8');
  // 用记录下来的 timestamp/payload 复算签名：证明签名绑定的是真正发出的请求
  assert.equal(calls[0].init.headers.Authorization, tc3Sign({
    secretId: 'AKID-test', secretKey: 'sk-test',
    timestamp: Number(calls[0].init.headers['X-TC-Timestamp']),
    payload: calls[0].init.body, action: 'CreateRecTask',
  }));
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    EngineModelType: '16k_zh', ChannelNum: 1, ResTextFormat: 3, SourceType: 0,
    Url: 'https://bucket.example.com/in.mp3',
    SpeakerDiarization: 1, SpeakerNumber: 10, // API 只接受 1–10，超出收敛到上限
  });
  assert.equal(calls[1].init.headers['X-TC-Action'], 'DescribeTaskStatus');
  assert.deepEqual(JSON.parse(calls[1].init.body), { TaskId: 't-9' });
  assert.deepEqual(result.segments, []);
  assert.equal(result.provider, 'tencent');
  assert.equal(result.model, '16k_zh');
  assert.equal(result.language, 'zh');
  assert.equal(result.path, 'A2'); // 空分段无说话人 → A2
  assert.equal(result.diarization, null);
});

test('tencent 关闭分离：SpeakerDiarization=0、结果不带 speaker、路径 A2', async () => {
  const { provider, o, calls } = tencentRun((_url, _init, n) => n === 1
    ? resp({ Response: { Data: { TaskId: 't-1' } } })
    : resp({ Response: { Data: { Status: 2, ResultDetail: [{ StartMs: 0, EndMs: 1000, FinalSentence: '你好', SpeakerId: 0 }] } } }),
  { request: { diarization: false }, cfg: { engineType: '16k_zh' } });
  const result = await provider.transcribe(o);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.SpeakerDiarization, 0);
  assert.equal('SpeakerNumber' in body, false);
  assert.equal(result.segments.length, 1);
  assert.equal('speaker' in result.segments[0], false); // 关闭分离时丢弃 SpeakerId
  assert.equal(result.path, 'A2');
  assert.equal(result.diarization, null);
});

test('tencent 轮询与解析：Status 1 继续、Status 2 解析分段并过滤空句', async () => {
  const { provider, o, calls } = tencentRun((_url, _init, n) => {
    if (n === 1) return resp({ Response: { Data: { TaskId: 't-1' } } });
    if (n === 2) return resp({ Response: { Data: { Status: 1 } } });
    return resp({ Response: { Data: { Status: 2, ResultDetail: [
      { StartMs: 0, EndMs: 1500, FinalSentence: ' 你好 ', SpeakerId: 1 },
      { StartMs: 2000, EndMs: 3000, FinalSentence: '', SpeakerId: 1 },
    ] } } });
  }, { request: { speakerCount: 2, language: 'en' }, cfg: { engineType: '16k_en' } });
  const result = await provider.transcribe(o);
  assert.equal(calls.length, 3);
  assert.deepEqual(result.segments, [{ start: 0, end: 1.5, text: '你好', speaker: 'spk_1' }]);
  assert.equal(result.model, '16k_en');
  assert.equal(result.language, 'en');
  assert.equal(result.path, 'A1');
  assert.deepEqual(result.diarization, { method: 'tencent' }); // tencent 用 diarizationMeta，不带 numSpeakers（dashscope 才有）
});

test('tencent Status 3：任务失败消息原样上抛', async () => {
  const { provider, o } = tencentRun((_url, _init, n) => n === 1
    ? resp({ Response: { Data: { TaskId: 't-1' } } })
    : resp({ Response: { Data: { Status: 3, Msg: 'audio decode failed' } } }));
  await assert.rejects(provider.transcribe(o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && e.message === 'Tencent task failed: audio decode failed');
});

test('tencent Error 信封：欠费归 provider/quota，其余错误归 request-failed', async () => {
  const a = tencentRun(() => resp({ Response: { Error: { Code: 'FailedOperation.UserHasNoAmount', Message: 'no package' } } }));
  await assert.rejects(a.provider.transcribe(a.o), (/** @type {any} */ e) => e.code === 'provider/quota' && /资源包已用尽/.test(e.message));
  const b = tencentRun(() => resp({ Response: { Error: { Code: 'AuthFailure.SignatureFailure', Message: 'sig mismatch' } } }));
  await assert.rejects(b.provider.transcribe(b.o), (/** @type {any} */ e) => e.code === 'provider/request-failed' && /Tencent CreateRecTask failed: AuthFailure\.SignatureFailure/.test(e.message));
});

/* ================================================================================================= */
/* pipeline.merge：dashscope 的 fragmentGapSeconds 能力字段被 A1 路径消费                              */
/* ================================================================================================= */

test('pipeline.merge 在 A1 按 fragmentGapSeconds 放宽合并阈值，A2 仍用默认 0.8s', () => {
  const pipeline = new Pipeline({
    dataRoot: '/tmp/unused', store: {}, models: {}, engine: {},
    config: { filters: {}, merging: { enabled: true } },
    spawn: async () => {}, providers: new Map(), resolveFfmpeg: async () => 'ffmpeg',
    secrets: {}, log: () => {}, onChange: () => {},
  });
  const mkRaw = () => [
    { start: 0, end: 1, text: '你好', speaker: 'spk_0' },
    { start: 2, end: 3, text: '世界', speaker: 'spk_0' }, // 间隙 1.0s：落在 0.8 与 1.2 之间
  ];
  const a1 = pipeline.merge(mkRaw(), [], 'A1', { fragmentGapSeconds: 1.2 });
  assert.equal(a1.length, 1); // 1.0s ≤ 1.2s → 合并
  assert.equal(a1[0].text, '你好世界');
  const a2 = pipeline.merge(mkRaw(), [], 'A2', { fragmentGapSeconds: 1.2 });
  assert.equal(a2.length, 2); // 非 A1 忽略能力字段，1.0s > 0.8s → 不合并
});
