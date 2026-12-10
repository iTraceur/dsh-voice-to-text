import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOpenAiProvider } from '../src/host/providers/cloud.js';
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
