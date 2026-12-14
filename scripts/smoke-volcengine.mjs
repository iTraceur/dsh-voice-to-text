// One-shot real-credential smoke for the volcengine provider. Answers the review's open question about
// the `codec:'raw'` declaration on compressed audio (cloud.js): if the vendor truly decoded mp3 as raw
// PCM the transcript would be noise or empty, so a transcript matching the known TTS text closes it.
// Generates a TTS sentence with macOS `say`, transcodes it to mp3, uploads through the configured
// object-storage relay, submits a cloud job and checks the transcript against the known text.
// Usage: node scripts/smoke-volcengine.mjs
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveFfmpeg } from '../src/host/ffmpeg.js';
import { json, serveHost } from './host-harness.mjs';

const SENTENCE = '今天下午三点在第一会议室讨论季度总结，请提前准备资料，明天早上九点出发去上海出差。';
const KEYWORDS = ['会议室', '季度', '资料', '上海', '出差'];

const run = (/** @type {string} */ cmd, /** @type {string[]} */ args) => new Promise((res, rej) => {
  const p = nodeSpawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  // Without an 'error' listener a failed spawn leaves the promise pending forever.
  p.on('error', (/** @type {any} */ e) => rej(new Error(`${cmd} spawn failed: ${e.code ?? e.message}`)));
  p.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} exited ${code}: ${err.slice(-400)}`))));
});

const castYaml = (/** @type {string} */ v) => (v === 'true' ? true : v === 'false' ? false : v.replace(/^['"]|['"]$/g, ''));

/** Pull one flat scalar block out of a yaml subset (record/section keyed by an exact `key:` line). */
function readSection(/** @type {string} */ text, /** @type {string} */ key) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `${key}:`);
  if (start < 0) return null;
  const indent = lines[start].match(/^ */)[0].length;
  const cfg = {};
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() && line.match(/^ */)[0].length <= indent) break;
    const m = line.match(/^ *([\w-]+): (.*)$/);
    if (m && m[1] !== 'kind' && m[1] !== 'payload') cfg[m[1]] = castYaml(m[2]);
  }
  return Object.keys(cfg).length ? cfg : null;
}

// Read the two needed grants straight from the DSH credential file; values stay inside this process.
const credText = await readFile(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
const volc = readSection(credText, 'stt-transcriber/volcengine');
const storageRec = readSection(credText, 'stt-transcriber/storage');
if (!volc?.apiKey) { console.error('STOP: no volcengine apiKey in ~/.dsh/.credentials.yaml'); process.exit(1); }
if (!storageRec?.accessKeyId) { console.error('STOP: no storage credential (volcengine is url-only)'); process.exit(1); }
const records = new Map([
  ['stt-transcriber/volcengine', { kind: 'grant', payload: volc }],
  ['stt-transcriber/storage', { kind: 'grant', payload: storageRec }],
]);

// storage section: the desktop deployment is the source of truth for the relay configuration.
const patchPath = join(homedir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml');
const storageCfg = readSection(await readFile(patchPath, 'utf8'), 'storage');
if (!storageCfg?.enabled) { console.error(`STOP: no enabled storage section in ${patchPath}`); process.exit(1); }

const tmp = await mkdtemp(join(tmpdir(), 'stt-volc-smoke-'));
const dataRoot = join(tmp, 'data');
const cleanup = () => rm(tmp, { recursive: true, force: true });
process.on('exit', () => { /* keep tmp on failure for debugging; removed on success below */ });

// TTS → mp3. Compressed container is the point: it is what makes the `codec:'raw'` declaration wrong.
const aiff = join(tmp, 'tts.aiff');
console.log('step: tts');
await run('say', ['-v', 'Tingting', '-o', aiff, SENTENCE]);
console.log('step: resolve ffmpeg');
const ffmpeg = await resolveFfmpeg(undefined); // resolves to a binary path string
console.log(`step: ffmpeg (${ffmpeg})`);
const mp3 = join(tmp, 'tts.mp3');
await run(ffmpeg, ['-y', '-i', aiff, '-codec:a', 'libmp3lame', mp3]);
console.log(`step: tts mp3 ready ${(await readFile(mp3)).length} bytes`);
const bytes = await readFile(mp3);
console.log(`tts mp3: ${bytes.length} bytes, text: ${SENTENCE}`);

console.log('step: apply host');
// Read-only harness credentials: the smoke runs on real grants and must never rewrite them.
const { server, base } = await serveHost({
  records,
  config: { dataRoot, whisperModel: 'tiny', defaultProvider: 'paraformer', storage: storageCfg, output: { formats: ['md', 'json'] } },
});
console.log('step: host ready');

try {
  const up = await json(await fetch(`${base}/upload?name=tts.mp3`, { method: 'PUT', body: bytes }));
  if (!up.uploadId) throw new Error(`upload failed: ${JSON.stringify(up)}`);
  console.log(`upload: ${up.uploadId}`);
  const sub = await json(await fetch(`${base}/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'upload', uploadId: up.uploadId, name: 'tts.mp3', options: { provider: 'volcengine', cloudConsent: true } }),
  }));
  const jobId = sub.job?.id;
  if (!jobId) throw new Error(`submit failed: ${JSON.stringify(sub)}`);
  console.log(`job: ${jobId}`);

  const started = Date.now();
  const deadline = started + 10 * 60_000;
  let job;
  for (;;) {
    job = (await json(await fetch(`${base}/jobs/${jobId}`))).job;
    const line = `${job.state} ${Math.round(job.progress?.percent ?? 0)}% ${job.progress?.file ?? ''}`;
    console.log(`  ${((Date.now() - started) / 1000).toFixed(0)}s ${line}`);
    if (['done', 'failed', 'cancelled'].includes(job.state)) break;
    if (Date.now() > deadline) { console.error(`STOP: job still ${job.state} after 10m`); process.exit(1); }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (job.state !== 'done') {
    console.error(`STOP: ${job.state} ${job.error?.code ?? ''} ${job.error?.message ?? ''}`);
    console.error(`debug artefacts kept in ${tmp}`);
    process.exit(1);
  }

  const { transcript } = await json(await fetch(`${base}/jobs/${jobId}/transcript.json`));
  const text = transcript.segments.map((/** @type {any} */ s) => s.text).join('');
  const hits = KEYWORDS.filter((k) => text.includes(k));
  console.log(`transcript (${transcript.segments.length} segments, ${((job.result?.elapsedMs ?? 0) / 1000).toFixed(1)}s): ${text}`);
  console.log(`keywords: ${hits.length}/${KEYWORDS.length} (${hits.join(', ')})`);
  const ok = transcript.segments.length > 0 && hits.length >= 2;
  if (ok) {
    console.log("\nVOLCENGINE SMOKE PASSED: the vendor decodes compressed audio correctly, so the codec:'raw' declaration is ignored or harmless — review open question closed");
    cleanup();
    server.close();
  } else {
    console.error(`\nVOLCENGINE SMOKE FAILED: transcript does not match the TTS text — codec:'raw' is likely honoured and wrong`);
    console.error(`debug artefacts kept in ${tmp}`);
    server.close();
    process.exit(1);
  }
} catch (/** @type {any} */ e) {
  console.error(`STOP: ${e.message}`);
  console.error(`debug artefacts kept in ${tmp}`);
  server.close();
  process.exit(1);
}
