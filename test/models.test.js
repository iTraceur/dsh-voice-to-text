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
