import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { recognize } = await import('../src/host/providers/local-common.js');
const token = randomUUID();
const child = spawn(process.execPath, ['src/worker/main.js'], { env: { ...process.env, DSH_STT_WORKER_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
child.stderr.on('data', (d) => process.stderr.write(d));
const port = await new Promise((r) => child.stdout.once('data', (d) => r(JSON.parse(d.toString().trim().split('\n')[0]).port)));
const wav = process.argv[2];
const engine = process.argv[3] ?? 'whisper';
const models = '/tmp/dsh-voice-to-text-data/models';
const body = engine === 'whisper'
  ? { engine, files: { encoder: `${models}/whisper-small-int8/small-encoder.int8.onnx`, decoder: `${models}/whisper-small-int8/small-decoder.int8.onnx`, tokens: `${models}/whisper-small-int8/small-tokens.txt` }, wavPath: wav, language: '', pinLanguage: true, numThreads: 4, units: JSON.parse(process.argv[4]) }
  : { engine, files: { model: `${models}/paraformer-zh-2023-09-14/model.int8.onnx`, tokens: `${models}/paraformer-zh-2023-09-14/tokens.txt` }, wavPath: wav, numThreads: 4, units: JSON.parse(process.argv[4]), chunkSeconds: 15 };
const res = await fetch(`http://127.0.0.1:${port}/asr`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const text = await res.text();
console.log(text.split('\n').filter((l) => l.startsWith('{"type":"done"')).map((l) => JSON.parse(l)).map((d) => JSON.stringify({ language: d.language, segments: d.segments.map((s) => [s.start.toFixed(2), s.end.toFixed(2), s.text]) }, null, 0)).join('\n') || text);
child.kill();
