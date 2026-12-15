import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODELS,
  MODEL_CATALOG,
  PROVIDER_MODEL_PRESETS,
  catalogEntry,
  dedupeByValue,
  modelsForJob,
  normalizeModelPreset,
  providerModelListSupported,
} from '../src/shared/models.js';
import { listProviderModels } from '../src/host/provider-models.js';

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

/* ───────────────────────── normalizeModelPreset / dedupeByValue ───────────────────────── */

test('normalizeModelPreset 把纯字符串模型 id 归一化为 { value, label } 同值对象', () => {
  assert.deepEqual(normalizeModelPreset('whisper-1'), { value: 'whisper-1', label: 'whisper-1' });
});

test('normalizeModelPreset 原样返回 { value, label } 对象，不合成缺失的 label', () => {
  const labeled = { value: 'fun-asr', label: 'Fun-ASR' };
  assert.equal(normalizeModelPreset(labeled), labeled); // 同一引用，不做拷贝
  const bare = { value: '16k_zh' };
  assert.equal(normalizeModelPreset(bare), bare);
  assert.equal(bare.label, undefined);
});

test('dedupeByValue 按 value 去重：保留首次出现顺序，同 value 以最后出现者为准', () => {
  const vendor = [{ value: 'a', label: 'vendor' }, { value: 'b' }];
  const curated = [{ value: 'a', label: 'curated' }, { value: 'c', label: 'c' }];
  // 调用方约定（provider-models.js 把 presets 放在后面）："要保留的放最后"。
  assert.deepEqual(dedupeByValue(vendor, curated), [
    { value: 'a', label: 'curated' }, // 同 value 后者覆盖前者，但位置仍是首次出现处
    { value: 'b' },
    { value: 'c', label: 'c' },
  ]);
  // 单列表内部重复同样后者胜。
  assert.deepEqual(dedupeByValue([{ value: 'x' }, { value: 'x', label: 'dup' }]), [{ value: 'x', label: 'dup' }]);
});

test('dedupeByValue 无输入或全空列表时返回空数组', () => {
  assert.deepEqual(dedupeByValue(), []);
  assert.deepEqual(dedupeByValue([], []), []);
});

test('预设数据与辅助函数联动：openai 纯 id 全部可归一化，后传的预设行覆盖 vendor 行', () => {
  // volcengine/xfyun 没有预设（模型固定或全靠 vendor 列表）。
  assert.deepEqual(PROVIDER_MODEL_PRESETS.volcengine, []);
  assert.deepEqual(PROVIDER_MODEL_PRESETS.xfyun, []);
  const normalized = PROVIDER_MODEL_PRESETS.openai.map(normalizeModelPreset);
  assert.ok(normalized.every((m) => m.value === m.label));
  // provider-models.js:144 的传参顺序：(hits, presets) → presets 标签存活。
  const merged = dedupeByValue([{ value: 'whisper-1', label: 'vendor row' }], normalized);
  assert.equal(merged.length, PROVIDER_MODEL_PRESETS.openai.length);
  assert.equal(merged.find((m) => m.value === 'whisper-1').label, 'whisper-1');
  // 只有 openai/dashscope 有插件可读取的模型列表端点。
  assert.equal(providerModelListSupported('openai'), true);
  assert.equal(providerModelListSupported('dashscope'), true);
  assert.equal(providerModelListSupported('volcengine'), false);
  assert.equal(providerModelListSupported('whisper'), false);
});

/* ───────────────────────── listProviderModels（远端模型列表） ───────────────────────── */

/** 生成 count 个不会被 DASHSCOPE_DROP 过滤的 ASR 模型行。 */
const asrRows = (/** @type {string} */ prefix, /** @type {number} */ count) =>
  Array.from({ length: count }, (_, i) => ({ model: `fun-asr-${prefix}-${i}`, name: `Fun-ASR ${prefix}-${i}` }));

test('listProviderModels：MaaS 列表带 Authorization 头，按 total 单页即止', async () => {
  const calls = [];
  const fetchImpl = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, headers: init?.headers });
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, output: { total: 2, models: asrRows('a', 2) } }) };
  };
  const r = await listProviderModels({ id: 'dashscope', cfg: { workspaceId: 'ws-demo' }, secrets: { get: async () => 'k-test' }, fetchImpl });
  assert.equal(calls.length, 1); // total=2 < 100，无第二页
  assert.equal(calls[0].headers.authorization, 'Bearer k-test');
  assert.match(calls[0].url, /^https:\/\/ws-demo\.cn-beijing\.maas\.aliyuncs\.com\/api\/v1\/models\?capabilities=ASR&page_no=1&page_size=100$/);
  // vendor 命中在前，内置 dashscope 预设合并在后（dedupeByValue(models, presets) 的调用序）。
  assert.deepEqual(r.models.slice(0, 2), [{ value: 'fun-asr-a-0', label: 'Fun-ASR a-0' }, { value: 'fun-asr-a-1', label: 'Fun-ASR a-1' }]);
  assert.equal(r.models.length, 2 + PROVIDER_MODEL_PRESETS.dashscope.length);
  assert.equal(r.source, 'remote');
});

test('listProviderModels：total 驱动翻页且每页都带鉴权头', async () => {
  const calls = [];
  const fetchImpl = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, headers: init?.headers });
    const pageNo = Number(new URL(url).searchParams.get('page_no'));
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, output: { total: 150, models: asrRows(String(pageNo), pageNo === 1 ? 100 : 50) } }) };
  };
  const r = await listProviderModels({ id: 'dashscope', cfg: { workspaceId: 'ws-demo' }, secrets: { get: async () => 'k' }, fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.authorization, 'Bearer k');
  assert.equal(calls[1].headers.authorization, 'Bearer k');
  assert.equal(calls[1].url.includes('page_no=2'), true);
  assert.equal(r.fetched, 150);
  assert.equal(r.total, 150);
});

test('listProviderModels：total 非数值（NaN）时视为最后一页，不再翻页', async () => {
  const calls = [];
  const fetchImpl = async () => {
    calls.push(1);
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, output: { total: 'oops', models: asrRows('x', 100) } }) };
  };
  await listProviderModels({ id: 'dashscope', cfg: { workspaceId: 'ws-demo' }, secrets: { get: async () => 'k' }, fetchImpl });
  // 修复前：pageNo*100 >= NaN 恒 false 且 rows 满页 → 无限翻页；修复后：NaN 即终止。
  assert.equal(calls.length, 1);
});

test('listProviderModels：页数硬上限 MAX_LIST_PAGES 防厂商异常打转', async () => {
  const calls = [];
  const fetchImpl = async (/** @type {string} */ url) => {
    calls.push(1);
    const pageNo = Number(new URL(url).searchParams.get('page_no'));
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, output: { total: 999999, models: asrRows(`p${pageNo}`, 100) } }) };
  };
  const r = await listProviderModels({ id: 'dashscope', cfg: { workspaceId: 'ws-demo' }, secrets: { get: async () => 'k' }, fetchImpl });
  assert.equal(calls.length, 20);
  assert.equal(r.fetched, 2000);
});

test('listProviderModels：workspace 未通过白名单即拒绝，且不发起任何请求', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must not be called'); };
  await assert.rejects(
    listProviderModels({ id: 'dashscope', cfg: { workspaceId: 'evil.com/x' }, secrets: { get: async () => 'k' }, fetchImpl }),
    (/** @type {any} */ e) => e.code === 'provider/invalid-input',
  );
  // 表单未保存（typed credentials）路径同样拦截——这是审查发现的实际攻击入口。
  await assert.rejects(
    listProviderModels({ id: 'dashscope', credentials: { workspaceId: '@ns' }, secrets: { get: async () => 'k' }, fetchImpl }),
    /Invalid DashScope workspace/,
  );
  assert.equal(called, false);
});

test('listProviderModels：OpenAI-compatible 列表同样带 Authorization 头', async () => {
  const calls = [];
  const fetchImpl = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, headers: init?.headers });
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'whisper-1' }, { id: 'tts-1' }] }) };
  };
  const r = await listProviderModels({ id: 'openai', secrets: { get: async () => 'k-openai' }, fetchImpl });
  assert.equal(calls[0].headers.authorization, 'Bearer k-openai');
  // tts-1 被 LIST_KEEP.openai 过滤；vendor 命中的 whisper-1 与内置预设同名去重（保留首现位置）。
  assert.equal(r.models[0].value, 'whisper-1');
  assert.equal(r.models.length, PROVIDER_MODEL_PRESETS.openai.length);
  assert.equal(r.total, 2);
});
