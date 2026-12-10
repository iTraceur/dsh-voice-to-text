// Debug helper: dump VAD spans and diarization turns for a WAV through the engine worker.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { EngineClient } from '../src/host/engine.js';
import { nodeSpawnFn } from '../src/host/process.js';

const scriptDir = dirname(fileURLToPath(import.meta.url)); // repo/scripts — CWD-independent
const wav = resolve(process.argv[2] ?? '/tmp/dsh-voice-to-text-test/dialogue.wav');
const threads = Number(process.argv[3] ?? 4);
const root = '/tmp/dsh-voice-to-text-data/models/models';
const engine = new EngineClient({ spawn: nodeSpawnFn, workerPath: resolve(scriptDir, '../src/worker/main.js'), cwd: '/tmp/dsh-voice-to-text-data', log: (m) => console.log('[engine]', m) });
const t0 = Date.now();
const vad = await engine.request('/vad', { model: `${root}/silero-vad/silero_vad.onnx`, wavPath: wav, numThreads: threads }, {});
console.log('vad', Date.now() - t0, 'ms', vad.spans.map((s) => `${s.start.toFixed(2)}-${s.end.toFixed(2)}`).join(' '));
for (const [seg, emb] of [['model.int8.onnx', '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx'], ['model.onnx', '3dspeaker_speech_eres2net_base_sv_zh-cn_3speaker_16k.onnx']]) {
  try {
    const t1 = Date.now();
    const r = await engine.request('/diarize', { segModel: `${root}/diar-pyannote-seg-3-0/${seg}`, embModel: `${root}/emb-eres2net-zh-cn/${emb}`, wavPath: wav, numThreads: threads, threshold: 0.5 }, {});
    console.log(`diarize(${seg})`, Date.now() - t1, 'ms', r.turns.map((t) => `${t.start.toFixed(2)}-${t.end.toFixed(2)}:${t.speaker}`).join(' '));
  } catch (e) { console.log('diarize failed', seg, e.message, e.details); }
}
const list = await readFile(`${root}/diar-pyannote-seg-3-0/../diar-pyannote-seg-3-0/manifest.json`, 'utf8').catch(() => '');
console.log(list.slice(0, 300));
engine.stop();
