// Host-level integration check: runs the real Host entry (index.js) against a fake cordis context and a real
// HTTP server, then walks the API end to end — upload → submit → poll → transcript → download → audio range →
// rename → re-diarise → Agent tools. Usage: node scripts/host-smoke.mjs [dataRoot] [whisperModel] [provider] [audio]
import { spawn as nodeSpawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { apply } from '../index.js';
import { API_PREFIX } from '../src/shared/constants.js';

const dataRoot = process.argv[2] ?? '/tmp/dsh-voice-to-text-host';
const whisperModel = process.argv[3] ?? 'tiny';
const providerId = process.argv[4] ?? 'whisper';
const audio = process.argv[5] ?? '/tmp/dsh-voice-to-text-test/dialogue.wav';

const routes = [];
const provided = {};
// stands in for a vendor's model-list endpoint during the "vendor model lists" section
const VENDOR_MODELS = ['gpt-4o-mini-transcribe', 'gpt-4.1', 'whisper-1', 'gpt-4o-transcribe', 'text-embedding-3-large'];
const tools = new Map();
const records = new Map();
const credentials = {
  resolve: async () => undefined,
  readRecord: async (k) => records.get(k),
  describeRecord: async (k) => ({ configured: records.has(k), writable: true }),
  listRecords: async () => [...records.keys()],
  modifyRecord: async (k, fn) => { const next = await fn(records.get(k)); if (next) records.set(k, next); else records.delete(k); },
  deleteRecord: async (k) => records.delete(k),
};
const services = {
  credentials,
  // Mimics the DSH subprocess handle (done/terminate) on top of node:child_process.
  subprocess: {
    spawn(spec) {
      const child = nodeSpawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout: child.stdout, stderr: child.stderr, done: new Promise((r) => child.on('exit', (exitCode, signal) => r({ exitCode, signal }))), terminate: () => child.kill('SIGKILL') };
    },
  },
  tools: { register(def) { tools.set(def.name, def); } },
};
const ctx = {
  effect(fn) { return fn(); },
  subprocess: services.subprocess,
  credentials,
  get(name) { return services[name]; },
  inject(names, callback) { return names.every((n) => services[n]) ? callback(ctx) : undefined; },
  provide(name, value) { provided[name] = value; },
  fiber: { entry: null },
  connection: { requestRejection: () => undefined },
  webServer: { register({ kind, path, handler }) { routes.push({ kind, path, handler }); return () => {}; } },
  logger: console,
};

apply(ctx, { dataRoot, modelOrigins: ['https://hf-mirror.com', 'https://huggingface.co'], whisperModel, defaultProvider: providerId, output: { formats: ['md', 'srt', 'json', 'txt'] } });
await new Promise((r) => setTimeout(r, 300));

const PREFIX = API_PREFIX;
const server = createServer((req, res) => {
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: VENDOR_MODELS.map((id) => ({ id })) })); return; }
  const route = routes.find((r) => r.kind === 'prefix' && (req.url === r.path || req.url.startsWith(`${r.path}/`)));
  if (!route) { res.statusCode = 404; res.end('no route'); return; }
  Promise.resolve(route.handler(req, res)).catch((e) => { res.statusCode = 500; res.end(JSON.stringify({ error: { code: e.code, message: e.message, stack: e.stack } })); });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}${PREFIX}`;

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? '  ✓' : '  ✗'} ${ok ? '' : ' '}${what}`); if (!ok) failures++; };
const json = async (res) => { const text = await res.text(); try { return JSON.parse(text); } catch { return text; } };

console.log('env'); {
  const env = await json(await fetch(`${base}/env`));
  check(env.storage === false && env.aliyunTemp === false, 'env reports which upload relays are usable (storage=' + env.storage + ', aliyunTemp=' + env.aliyunTemp + ')');
  check(env.ffmpeg?.ok, `ffmpeg: ${env.ffmpeg?.path ?? env.ffmpeg?.error}`);
  check(typeof env.engine?.state === 'string', `engine: ${env.engine?.state}`);
  const models = await json(await fetch(`${base}/models`));
  check(Array.isArray(models.models) && models.models.length > 0, `models listed: ${models.models?.length}`);
  const providers = await json(await fetch(`${base}/providers`));
  check(providers.providers?.some((p) => p.id === 'whisper'), `providers: ${providers.providers?.map((p) => p.id).join(',')}`);
  const cfg = await json(await fetch(`${base}/config`));
  check(cfg.config?.defaultProvider === providerId, 'config readable');
}

let jobId;
console.log('upload + submit'); {
  const bytes = await readFile(audio);
  const up = await json(await fetch(`${base}/upload?name=dialogue.wav`, { method: 'PUT', body: bytes }));
  check(Boolean(up.uploadId), `upload ${bytes.length} bytes → ${up.uploadId}`);
  const sub = await json(await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'upload', uploadId: up.uploadId, name: 'dialogue.wav' }, ) }));
  check(Boolean(sub.job?.id), `job queued: ${sub.job?.id ?? JSON.stringify(sub)}`);
  jobId = sub.job?.id;
}

console.log('wait'); {
  const started = Date.now(); let last = '';
  if (!jobId) { console.error('\nSTOP: no job id from submit'); server.close(); process.exit(1); }
  const deadline = started + 15 * 60_000; // fail instead of polling forever when the host wedges
  for (;;) {
    const { job } = await json(await fetch(`${base}/jobs/${jobId}`));
    const line = `${job.state} ${Math.round(job.progress?.percent ?? 0)}% ${job.progress?.file ?? ''} ${job.progress?.unitTotal ? `${job.progress.unit}/${job.progress.unitTotal}` : ''}`;
    if (line.replace(/\s+/g, ' ') !== last) { console.log(`  ${((Date.now() - started) / 1000).toFixed(0)}s ${line}`); last = line.replace(/\s+/g, ' '); }
    if (['done', 'failed', 'cancelled'].includes(job.state)) {
      console.log(`  timings ${JSON.stringify(job.timings ?? {})}  result=${JSON.stringify({ segments: job.result?.segments, speakers: job.result?.speakers, elapsedMs: job.result?.elapsedMs })}`);
      check(job.state === 'done', `state=${job.state} ${job.error?.code ?? ''} ${job.error?.message ?? ''}`);
      if (job.state !== 'done') { console.log('\nSTOP: job did not finish'); server.close(); process.exit(1); }
      break;
    }
    if (Date.now() > deadline) { console.error(`\nSTOP: job still ${job.state} after 15m`); server.close(); process.exit(1); }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

console.log('results'); {
  const { transcript } = await json(await fetch(`${base}/jobs/${jobId}/transcript.json`));
  check(transcript.segments.length > 0, `segments: ${transcript.segments.length}, speakers: ${transcript.speakers.length}`);
  for (const seg of transcript.segments) console.log(`  [${seg.start.toFixed(2)}–${seg.end.toFixed(2)}] ${seg.speaker}${seg.ambiguous ? '?' : ''}: ${seg.text}`);
  const md = await (await fetch(`${base}/jobs/${jobId}/download?format=md`)).text();
  check(md.includes('说话人') || md.includes('Speaker'), `markdown ${md.length} chars, attachment=${(await fetch(`${base}/jobs/${jobId}/download?format=md`)).headers.get('content-disposition')}`);
  const srt = await (await fetch(`${base}/jobs/${jobId}/download?format=srt`)).text();
  check(/^\d+\n\d\d:\d\d:\d\d,\d{3} --> /m.test(srt), `srt cues:\n${srt.split('\n').slice(0, 4).map((l) => `    ${l}`).join('\n')}`);
  const range = await fetch(`${base}/jobs/${jobId}/audio`, { headers: { range: 'bytes=0-99' } });
  check(range.status === 206 && (await range.arrayBuffer()).byteLength === 100, `audio range: ${range.status} ${range.headers.get('content-type')} ${range.headers.get('content-range')}`);
  const list = await json(await fetch(`${base}/jobs?limit=5`));
  check(list.total >= 1, `jobs list total=${list.total}`);
}

console.log('speakers'); {
  const before = await json(await fetch(`${base}/jobs/${jobId}/transcript.json`));
  const renamed = await json(await fetch(`${base}/jobs/${jobId}/speakers`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [before.transcript.speakers[0].id]: '张三' }) }));
  check(renamed.job?.speakerNames?.[before.transcript.speakers[0].id] === '张三', 'rename persisted on job');
  const after = await json(await fetch(`${base}/jobs/${jobId}/transcript.json`));
  check(after.transcript.speakers[0].name === '张三', 'rename visible in transcript.json');
  const md = await (await fetch(`${base}/jobs/${jobId}/download?format=md`)).text();
  check(md.includes('张三'), 'rename in markdown');
  // 202 fire-and-forget: the POST acks immediately; poll the job until the re-split settles.
  const re = await json(await fetch(`${base}/jobs/${jobId}/rediarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ numSpeakers: 2 }) }));
  check(re.started === true && re.job === undefined, `rediarize acked 202 (${JSON.stringify(re)})`);
  let reJob = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 120 && reJob?.state !== 'done' && reJob?.state !== 'failed'; i += 1) { await sleep(1000); reJob = (await (await fetch(`${base}/jobs/${jobId}`)).json()).job; }
  check(reJob?.state === 'done', `rediarize → ${reJob?.state} speakers=${reJob?.result?.speakers}`);
}

console.log('tools'); {
  const tool = tools.get('transcribe_audio');
  check(Boolean(tool), `tools registered: ${[...tools.keys()].join(', ')}`);
  const exec = { signal: new AbortController().signal, agent: {} };
  const res = await tool.execute({ input: audio, provider: providerId, wait: true, waitSeconds: 600 }, exec);
  check(res.isError !== true && JSON.stringify(res).includes(jobId.slice(0, 8)) === false, `transcribe_audio → ${JSON.stringify(res).slice(0, 200)}`);
  const got = await tools.get('get_transcript').execute({ path: resolve(dataRoot, 'transcripts', 'dialogue.md'), maxChars: 200 }, exec);
  check(JSON.stringify(got).includes('dialogue') || JSON.stringify(got).length > 50, `get_transcript(path) → ${JSON.stringify(got).slice(0, 120)}`);
  const listed = await tools.get('list_transcripts').execute({ limit: 3 }, exec);
  check(JSON.stringify(listed).length > 20, `list_transcripts → ${JSON.stringify(listed).slice(0, 120)}`);
  const cfg = await json(await fetch(`${base}/credentials`));
  check(cfg.credentials?.openai?.configured === false, 'credentials describe');
}

console.log('vendor model lists'); {
  const missing = await json(await fetch(`${base}/providers/openai/models`));
  check(missing.error?.code === 'provider/credentials-missing', `without a key: ${missing.error?.code ?? JSON.stringify(missing)}`);
  const fixed = await json(await fetch(`${base}/providers/xfyun/models`));
  check(fixed.supported === false && Array.isArray(fixed.models), 'vendors without a list endpoint report presets only');
  check(fixed.models?.length === 0, `xfyun has no model choice (${fixed.models?.length} models)`);
  await credentials.modifyRecord('stt-transcriber/openai', () => ({ kind: 'grant', payload: { apiKey: 'test-key' } }));
  provided.stt.config.providers.openai.baseUrl = `${base.split(PREFIX)[0]}/v1`;
  const live = await json(await fetch(`${base}/providers/openai/models`));
  check(live.source === 'remote' && live.fetched === 3, `fetched from the vendor: ${live.source}, ${live.fetched} of ${live.total}`);
  check(['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe-diarize'].every((id) => live.models?.includes(id)) && !live.models?.includes('gpt-4.1'), `merged with presets and filtered to speech: ${live.models?.join(',')}`);
}

console.log('typed credentials, relay order, cloud consent'); {
  await credentials.deleteRecord('stt-transcriber/openai');
  const gone = await json(await fetch(`${base}/providers/openai/models`));
  check(gone.error?.code === 'provider/credentials-missing', `saved key removed: ${gone.error?.code}`);
  const typed = await json(await fetch(`${base}/providers/openai/models`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credentials: { apiKey: 'typed-key' } }) }));
  check(typed.source === 'remote' && typed.fetched === 3, `a key that is typed but not saved lists models: ${typed.source}, ${typed.fetched}`);
  await credentials.modifyRecord('stt-transcriber/openai', () => ({ kind: 'grant', payload: { apiKey: 'test-key' } }));

  const { chooseUploaders } = await import('../src/host/uploaders.js');
  const secretsFor = (saved) => ({ get: async (id, field) => saved[`${id}.${field}`] });
  const relay = (providerId, storage, saved = {}) => chooseUploaders({ sourceUrl: null, provider: { id: providerId, input: 'url' }, secrets: secretsFor(saved), fetchImpl: fetch,
    cfg: { storage, providers: { dashscope: { temporaryOss: true, baseUrl: 'https://dashscope.aliyuncs.com/api/v1', model: 'paraformer-v2' } } } }).then((list) => list.map((c) => c.kind).join('>'));
  const own = { enabled: true, endpoint: 'https://oss.example.com', bucket: 'b', region: 'cn', forcePathStyle: true };
  const keys = { 'storage.accessKeyId': 'ak', 'storage.secretAccessKey': 'sk', 'dashscope.apiKey': 'k' };
  const off = { enabled: false };
  check(await relay('dashscope', own, keys) === 's3>dashscope', `own storage first, Alibaba temporary storage as fallback: ${await relay('dashscope', own, keys)}`);
  check(await relay('dashscope', own, { 'dashscope.apiKey': 'k' }) === 'dashscope', `own storage without keys is skipped: ${await relay('dashscope', own, { 'dashscope.apiKey': 'k' })}`);
  check(await relay('dashscope', off, keys) === 'dashscope', `without own storage Alibaba uses its temporary storage: ${await relay('dashscope', off, keys)}`);
  check(await relay('volcengine', off) === 'none', `a url-only vendor without relay has no route: ${await relay('volcengine', off)}`);
  check(await relay('volcengine', own, keys) === 's3', `a url-only vendor goes through own storage: ${await relay('volcengine', own, keys)}`);

  const tool = tools.get('transcribe_audio');
  check(Boolean(tool.parameters.confirmCloudUpload), 'the Agent tool asks for an explicit upload confirmation');
  const uploadsDir = `${dataRoot}/uploads`;
  const { readdir: listUploads } = await import('node:fs/promises');
  const up = await json(await fetch(`${base}/upload?name=refused.wav`, { method: 'PUT', body: await readFile(audio) }));
  const leftBefore = (await listUploads(uploadsDir)).filter((f) => f.startsWith(up.uploadId)).length;
  const refused = await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: { type: 'upload', uploadId: up.uploadId, name: 'refused.wav' }, options: { provider: 'openai' } }) });
  const refusal = await json(refused);
  check(refused.status === 403 && refusal.error?.code === 'provider/consent-required', `a cloud job without confirmation is refused: ${refused.status} ${refusal.error?.code}`);
  check(leftBefore === 1 && (await listUploads(uploadsDir)).filter((f) => f.startsWith(up.uploadId)).length === 0, 'the refused upload is removed');
  let threw = null;
  try { await tool.execute({ input: audio, provider: 'openai', wait: true, waitSeconds: 30 }, { signal: new AbortController().signal, agent: {} }); } catch (/** @type {any} */ e) { threw = e; }
  check(threw?.code === 'provider/consent-required', `the tool reports the refusal: ${threw?.code ?? threw}`);
}

console.log(failures ? `\nFAILED: ${failures} check(s)` : '\nALL CHECKS PASSED');
server.close();
process.exit(failures ? 1 : 0);
