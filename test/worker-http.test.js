import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWav } from '../src/shared/wav.js';

const workerPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/worker/main.js');
const TOKEN = 'test-worker-token';

/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
let port = 0;

before(async () => {
  child = spawn(process.execPath, [workerPath], {
    env: { ...process.env, DSH_STT_WORKER_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  port = await new Promise((res, rej) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const m = /"port":(\d+)/.exec(buf);
      if (m) res(Number(m[1]));
    });
    child.on('exit', (c) => rej(new Error(`worker exited early with code ${c}`)));
    setTimeout(() => rej(new Error('worker did not report a port within 10s')), 10_000);
  });
});

after(() => { child?.kill(); });

const call = (path, options = {}) => fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(15_000), ...options });

test('worker answers /ping only with the bearer token', async () => {
  const noAuth = await call('/ping', { method: 'POST' });
  assert.equal(noAuth.status, 401);
  const ok = await call('/ping', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.loaded, []);
});

test('worker rejects non-POST methods and unknown paths with 404', async () => {
  const h = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await call('/ping', { headers: h })).status, 404);
  assert.equal((await call('/nope', { method: 'POST', headers: h })).status, 404);
});

test('a malformed JSON body fails with a 500 and an error payload', async () => {
  const res = await call('/vad', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.ok(body.error && typeof body.error.message === 'string');
});

test('a handler that throws after headers streams an ndjson error line', async () => {
  // body.files is missing, so /asr throws synchronously before any model is touched.
  const res = await call('/asr', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' });
  assert.equal(res.status, 200); // ndjson headers were already written
  assert.match(res.headers.get('content-type') ?? '', /ndjson/);
  const text = await res.text();
  const line = JSON.parse(text.trim().split('\n').find((l) => l.includes('"type":"error"')));
  assert.ok(line.error.message.length > 0);
});

/* ───────────────────────── 请求形状分支（不触达任何本地模型） ───────────────────────── */

test('当 spans 缺失或为空时，/embed 直接回 done 空结果而不加载模型', async () => {
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  for (const body of ['{}', '{"spans":[]}']) {
    const res = await call('/embed', { method: 'POST', headers, body });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /ndjson/);
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1); // 只有 done 行，没有任何 error 行
    assert.deepEqual(lines[0], { type: 'done', embeddings: [], elapsedMs: 0 });
  }
});

test('wavPath 指向不存在的文件时，/vad 与 /diarize 在流式头之后回 error 行', async () => {
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  for (const path of ['/vad', '/diarize']) {
    const res = await call(path, { method: 'POST', headers, body: JSON.stringify({ wavPath: '/nonexistent/clip.wav' }) });
    assert.equal(res.status, 200); // ndjson 头已先写出
    const line = JSON.parse((await res.text()).trim().split('\n').find((l) => l.includes('"type":"error"')));
    assert.equal(line.error.code, 'ENOENT'); // fs 错误码原样透传
    assert.ok(line.error.message.length > 0);
  }
});

test('非 16 kHz 的 wav 被拒并标注 env/decode-failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-worker-'));
  try {
    const wavPath = join(dir, '8k.wav');
    await writeFile(wavPath, encodeWav(Buffer.alloc(8), 8000)); // 合法 16-bit mono WAV，但采样率是 8 kHz
    const res = await call('/vad', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ wavPath }),
    });
    assert.equal(res.status, 200);
    const line = JSON.parse((await res.text()).trim().split('\n').find((l) => l.includes('"type":"error"')));
    assert.equal(line.error.code, 'env/decode-failed');
    assert.match(line.error.message, /expected 16 kHz WAV, got 8000/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
