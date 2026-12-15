import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/host/config.js';
import { statusFor } from '../src/host/http.js';

/* ───────────────────────── resolveConfig legacy migrations ───────────────────────── */

test('resolveConfig migrates legacy http:// modelOrigins and provider baseUrls to https', () => {
  const cfg = resolveConfig({
    modelOrigins: ['http://old.example', 'https://kept.example'],
    providers: { openai: { baseUrl: 'http://api.example/v1' } },
  });
  assert.deepEqual(cfg.modelOrigins, ['https://old.example', 'https://kept.example']);
  assert.equal(cfg.providers.openai.baseUrl, 'https://api.example/v1');
});

test('resolveConfig keeps already-valid values untouched', () => {
  const cfg = resolveConfig({ modelOrigins: ['https://huggingface.co'], defaultProvider: 'whisper' });
  assert.deepEqual(cfg.modelOrigins, ['https://huggingface.co']);
  assert.equal(cfg.defaultProvider, 'whisper');
});

test('resolveConfig migrates the legacy local provider id and dashscope phraseId', () => {
  const cfg = resolveConfig({ defaultProvider: 'local', providers: { dashscope: { phraseId: '123' } } });
  assert.equal(cfg.defaultProvider, 'whisper');
  assert.equal(cfg.providers.dashscope.vocabularyId, '123');
  assert.equal('phraseId' in cfg.providers.dashscope, false);
});

/* ───────────────────────── statusFor → HTTP status mapping ───────────────────────── */

test('statusFor maps job/model codes to proper HTTP statuses', () => {
  assert.equal(statusFor('job/not-found'), 404);
  assert.equal(statusFor('job/busy'), 409);
  assert.equal(statusFor('job/invalid-state'), 409);
  assert.equal(statusFor('job/wav-missing'), 409);
  assert.equal(statusFor('job/interrupted'), 404); // legacy catch-all stays
  assert.equal(statusFor('model/not-found'), 404);
  assert.equal(statusFor('model/missing'), 404);
  assert.equal(statusFor('model/download-failed'), 500); // upstream failure: retryable-server
  assert.equal(statusFor('model/checksum-mismatch'), 500);
  assert.equal(statusFor('upload/too-large'), 400);
  assert.equal(statusFor('provider/rate-limited'), 429);
  assert.equal(statusFor('provider/invalid-input'), 400); // 配置值未过白名单：调用方可修复的输入错误
  assert.equal(statusFor('env/ffmpeg-missing'), 409);
  assert.equal(statusFor('internal/error'), 500);
});
