// End-to-end smoke test of the local pipeline without DSH: node scripts/smoke.mjs <audio> [provider] [model]
// Downloads the needed models into /tmp/dsh-voice-to-text-data and prints the transcript.
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineClient } from '../src/host/engine.js';
import { resolveConfig } from '../src/host/config.js';
import { JobStore } from '../src/host/job-store.js';
import { ModelStore } from '../src/host/model-store.js';
import { Pipeline } from '../src/host/pipeline.js';
import { nodeSpawnFn } from '../src/host/process.js';
import { createParaformerProvider, createWhisperProvider } from '../src/host/providers/local.js';
import { resolveFfmpeg } from '../src/host/ffmpeg.js';
import { render } from '../src/shared/formats.js';

const scriptDir = dirname(fileURLToPath(import.meta.url)); // repo/scripts — CWD-independent
const [audio, providerId = 'whisper', model = 'tiny'] = process.argv.slice(2);
if (!audio) { console.error('usage: node scripts/smoke.mjs <audio> [whisper|paraformer] [whisper model]'); process.exit(2); }

const dataRoot = process.env.STT_DATA_ROOT ?? '/tmp/dsh-voice-to-text-data';
await mkdir(dataRoot, { recursive: true });
const log = (msg, err) => (err ? console.error('[smoke]', msg, err) : console.log('[smoke]', msg));
const config = resolveConfig({
  dataRoot, whisperModel: model, defaultProvider: providerId, output: { dir: resolve(dataRoot, 'transcripts') },
  jobs: { keepWav: 'always' }, threads: 4,
});
const store = new JobStore(resolve(dataRoot, 'jobs'));
await store.init();
const models = new ModelStore(dataRoot, { origins: ['https://hf-mirror.com', 'https://huggingface.co'], fetch, log, spawn: nodeSpawnFn });
const engine = new EngineClient({ spawn: nodeSpawnFn, workerPath: resolve(scriptDir, '../src/worker/main.js'), cwd: dataRoot, log });
const providers = new Map([['whisper', createWhisperProvider({ dataRoot })], ['paraformer', createParaformerProvider({ dataRoot })]]);
const pipeline = new Pipeline({
  dataRoot, store, models, engine, config, spawn: nodeSpawnFn, providers, resolveFfmpeg,
  secrets: { get: async () => undefined }, log,
  onChange: (job) => { if (job.progress) console.log(`[${job.state}] ${Math.round(job.progress.percent)}% ${JSON.stringify(job.progress).slice(0, 140)}`); },
});
const job = await store.create({ state: 'queued', provider: providerId, request: { diarization: true }, input: { source: 'path', name: audio.split('/').pop(), ext: '.wav', originalPath: resolve(audio) }, progress: { phase: 'queued', percent: 0 } });
const t0 = Date.now();
const record = await pipeline.run(job.id, new AbortController().signal);
console.log(`\nstate=${record.state} elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (record.error) console.log('error:', JSON.stringify(record.error, null, 2));
if (record.result) {
  console.log('timings:', JSON.stringify(record.timings));
  console.log('outputs:', record.result.outputs.map((o) => o.path).join(', '));
  console.log('\n' + render('md', JSON.parse(await (await import('node:fs/promises')).readFile(resolve(store.dir(job.id), 'transcript.json'), 'utf8')), { timestamps: 'segment' }));
}
engine.stop();
// A failed run must fail the script (non-zero exit): a silently green smoke test is worse than none.
process.exitCode = record.state === 'done' && !record.error ? 0 : 1;
