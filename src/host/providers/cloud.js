/**
 * Cloud ASR providers (design §5.3). Every provider returns sentences with absolute timestamps; speakers come
 * either from the engine (A1: `speaker_id` per sentence) or from the local diarisation (A2, aligned in the pipeline).
 *
 * Provider shape:
 *   { id, label, path, input: 'url' | 'direct', diarizes: boolean, accepts: string[],
 *     fragmentGapSeconds?: number,  // caption-style A1 output: pipeline merge gap relaxes to at least this
 *     transcribe(o: RunOptions) → { segments, provider, model, language, path, raw? } }
 */
import { createHmac, createHash, randomUUID, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { buildUnits } from '../../shared/align.js';
import { UPLOAD_AUDIO_FORMATS } from '../../shared/constants.js';
import { pad2, stripTrailingSlash } from '../../shared/format.js';
import { catalogEntry } from '../../shared/models.js';
import { readWavSlice } from '../../shared/wav.js';
import { SttError, httpFailure } from '../errors.js';
import { ensureModels, modelPath, runVad } from './local-common.js';

const OPENAI_MAX_BYTES = 25 * 1024 * 1024;

const sleep = (/** @type {number} */ ms, /** @type {AbortSignal} */ signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
});

/** Cloud endpoints carry the raw audio plus the API key; refuse anything but https. @param {string} url @param {string} provider */
export function assertHttpsBaseUrl(url, provider) {
  if (!url.startsWith('https://')) throw new SttError('config/invalid', `${provider} baseUrl must use https (got ${url})`);
}

/** Read a JSON HTTP error into a SttError. @param {Response} res @param {string} what */
async function httpError(res, what) {
  const text = (await res.text().catch(() => '')).slice(0, 400);
  return httpFailure(res.status, `${what}: HTTP ${res.status} ${text}`, { status: res.status });
}

/** Vendor payloads are untrusted and unbounded; each error message already interpolates the
 *  operative fields, so keep only a bounded preview for the details box (review M2).
 *  @param {unknown} payload @returns {undefined | { preview: string }} */
export function vendorDetails(payload) {
  if (payload == null) return undefined;
  const text = JSON.stringify(payload) ?? String(payload);
  return { preview: text.length > 600 ? `${text.slice(0, 600)}…` : text };
}

/** Parse a vendor JSON body (a fetch Response or a raw string field), mapping HTML/garbage error pages to a retryable provider error. */
async function jsonBody(/** @type {Response | string} */ res, /** @type {string} */ what) {
  const text = typeof res === 'string' ? String(res) : await res.text().catch(() => '');
  try {
    return JSON.parse(text);
  } catch {
    throw new SttError('provider/request-failed', `${what}: response was not valid JSON (${text.slice(0, 120)})`, { retryable: true });
  }
}

/** Wall-clock cap for vendor polling: a wedged task fails as retryable instead of hanging the job. */
function pollDeadline(/** @type {any} */ o) {
  const minutes = Number(o.config.jobs?.maxDurationMinutes) || 240;
  return { deadline: Date.now() + minutes * 60_000, minutes };
}

/**
 * Vendor poll loop shared by every async provider: tick progress, sleep `pollSeconds`, fail past
 * the deadline, and surface the query's outcome. `query` returns `{ value }` when the task is
 * finished, `{ error }` on a vendor-side failure, or undefined to keep polling.
 * @param {any} o
 * @param {{ what: string, pollSeconds: number, deadline: number, minutes: number }} p
 * @param {() => Promise<{ value: any } | { error: any } | undefined>} query
 */
async function pollUntil(o, p, query) {
  const ticker = progressTicker(o.onProgress, () => o.startedAt);
  for (;;) {
    await ticker(o.media.durationSeconds);
    await sleep(p.pollSeconds * 1000, o.signal);
    if (Date.now() > p.deadline) throw new SttError('provider/timeout', `${p.what} 未在 ${p.minutes} 分钟内完成`, { retryable: true });
    const r = await query();
    if (r?.error) throw r.error;
    if (r) return r.value;
  }
}

/** Path A1 when the vendor itself returned speakers, else A2; diarization bookkeeping follows the same test.
 *  @param {{ speaker?: string }[]} segments @param {string} method */
function diarizationMeta(segments, method) {
  const diarized = segments.some((s) => s.speaker);
  return { path: diarized ? 'A1' : 'A2', diarization: diarized ? { method } : null };
}

/** Whole-file fallback: a vendor that answered with one blob of text instead of per-sentence output.
 *  @param {{ text: string }[]} segments @param {string | undefined} text @param {number} durationSeconds */
function wholeTextFallback(segments, text, durationSeconds) {
  if (!segments.length && text) segments.push({ start: 0, end: durationSeconds, text: String(text).trim() });
}

/** Read one secret field, e.g. `openai/apiKey`. @param {any} o @param {string} ref @returns {Promise<string|undefined>} */
function credential(o, ref) {
  const i = ref.indexOf('/');
  return o.secrets?.get(ref.slice(0, i), ref.slice(i + 1));
}

/** @param {any} o @param {string} ref @param {string} label @returns {Promise<string>} */
async function requireCredential(o, ref, label) {
  const v = await credential(o, ref);
  if (!v) throw new SttError('provider/credentials-missing', `${label} 凭据未设置（${ref}）`);
  return v;
}

/**
 * Cloud progress is indeterminate; approximate it from elapsed time vs. an assumed 5× realtime.
 * @param {(ratio: number, extra?: any) => Promise<any>} onProgress @param {() => number} startedAt
 */
function progressTicker(onProgress, startedAt, factor = 5) {
  return async (/** @type {number} */ durationSeconds) => {
    const elapsed = (Date.now() - startedAt()) / 1000;
    const ratio = Math.min(0.9, elapsed / Math.max(5, durationSeconds / factor));
    await onProgress(ratio, { indeterminate: true });
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* OpenAI-compatible (OpenAI, Groq, SiliconFlow, …)                                                  */
/* ------------------------------------------------------------------------------------------------ */

/** @param {typeof fetch} [fetchImpl] */
export function createOpenAiProvider(fetchImpl = fetch) {
  return {
    id: 'openai', label: 'OpenAI 兼容接口', path: 'A2', input: 'direct', diarizes: false, cloud: true, accepts: [],
    async transcribe(o) {
      const cfg = o.config.providers.openai;
      const apiKey = await requireCredential(o, 'openai/apiKey', 'OpenAI 兼容');
      const model = o.job.request.model ?? cfg.model;
      const language = (o.job.request.language ?? o.config.defaultLanguage ?? '').trim();
      const baseUrl = stripTrailingSlash(cfg.baseUrl);
      assertHttpsBaseUrl(baseUrl, 'openai');
      // unitFallback is a plain boolean (config schema): false disables the per-unit fallback, so an oversized
      // file is still sent whole and any vendor size error surfaces as-is.
      const whole = cfg.unitFallback === false || (await stat(o.inputPath)).size <= (cfg.maxFileBytes ?? OPENAI_MAX_BYTES);
      if (whole) {
        await o.onPhase('transcribing', { detail: 'uploading to ASR' });
        const segments = await transcribeFile(fetchImpl, baseUrl, apiKey, model, language, cfg, o.inputPath, o.signal, o.job.request.prompt);
        return { segments, provider: 'openai', model, language: language || 'auto', path: 'A2', unitSpeakers: undefined };
      }
      // Path B fallback: ≤ 20 s units cut from the decoded WAV, recognised one by one.
      if (!o.vadSpans?.length) {
        const dirs = await ensureModels(o.models, [catalogEntry('vad', 'silero')], { onPhase: o.onPhase, signal: o.signal });
        o.vadSpans = (await runVad(o.engine, modelPath(dirs, 'vad', 'silero', 'silero_vad.onnx'), o.wavPath, o.signal, o.config.vad)).spans;
      }
      const units = buildUnits(o.vadSpans, o.turns ?? [], { ...o.config.units, durationSeconds: o.media.durationSeconds });
      let done = 0;
      const results = new Array(units.length);
      const concurrency = Math.max(1, Math.min(4, o.config.jobs.maxConcurrent * 2));
      let next = 0;
      const worker = async () => {
        while (next < units.length) {
          o.signal.throwIfAborted();
          const i = next++;
          const wav = await readWavSlice(o.wavPath, units[i].sliceStart, units[i].sliceEnd);
          const text = await transcribeUnit(fetchImpl, baseUrl, apiKey, model, language, cfg, wav, o.signal, o.job.request.prompt);
          results[i] = text ? { start: units[i].start, end: units[i].end, text, unit: i, speaker: units[i].speaker } : null;
          done++;
          // Fire-and-forget progress write; never let it become an unhandled rejection.
          void o.onProgress?.(done / units.length, { unit: done, unitTotal: units.length })?.catch(() => {});
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
      const segments = results.filter(Boolean);
      return { segments, provider: 'openai', model, language: language || 'auto', path: 'A', unitSpeakers: units.map((u) => ({ start: u.start, end: u.end, speaker: u.speaker })) };
    },
  };
}

/** @returns {Promise<any[]>} */
async function transcribeFile(fetchImpl, baseUrl, apiKey, model, language, cfg, file, signal, prompt) {
  const form = new FormData();
  form.set('file', new Blob([await readFile(file)]), 'audio');
  form.set('model', model);
  const responseFormat = cfg.responseFormat ?? (model.startsWith('gpt-4o') ? 'json' : 'verbose_json');
  form.set('response_format', responseFormat);
  if (language) form.set('language', language);
  if (prompt && !model.startsWith('gpt-4o')) form.set('prompt', prompt);
  if (cfg.temperature != null) form.set('temperature', String(cfg.temperature));
  if (responseFormat === 'json' && model.startsWith('gpt-4o')) form.set('timestamp_granularities[]', 'segment');
  const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal });
  if (!res.ok) throw await httpError(res, 'transcription');
  const data = await res.json();
  const segments = Array.isArray(data.segments) && data.segments.length ? data.segments : data.text ? [{ start: 0, end: 0, text: data.text }] : [];
  return segments.map((s, i) => ({ id: i, start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text ?? '').trim(), ...(s.speaker != null ? { speaker: `spk_${s.speaker}` } : {}) })).filter((s) => s.text);
}

async function transcribeUnit(fetchImpl, baseUrl, apiKey, model, language, cfg, wav, signal, prompt) {
  const form = new FormData();
  form.set('file', new Blob([wav], { type: 'audio/wav' }), 'unit.wav');
  form.set('model', model);
  form.set('response_format', 'json');
  if (language) form.set('language', language);
  if (prompt && !model.startsWith('gpt-4o')) form.set('prompt', prompt);
  const res = await fetchImpl(`${baseUrl}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form, signal });
  if (!res.ok) throw await httpError(res, 'transcription');
  const data = await res.json();
  return String(data.text ?? '').trim();
}

/* ------------------------------------------------------------------------------------------------ */
/* Aliyun DashScope paraformer-v2 (async task + polling)                                              */
/* ------------------------------------------------------------------------------------------------ */

/** @param {typeof fetch} [fetchImpl] */
/**
 * Normalize a DashScope base URL: users commonly paste it with or without the `/api/v1` prefix,
 * and the API paths below already include it — strip the suffix so both forms work.
 * @param {string} url
 */
export function dashscopeBase(url) {
  return url.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
}

export function createDashscopeProvider(fetchImpl = fetch) {
  return {
    id: 'dashscope', label: '阿里云百炼', path: 'A1', input: 'url', diarizes: true, cloud: true, fragmentGapSeconds: 1.2, accepts: [...UPLOAD_AUDIO_FORMATS, '.wv', '.mp2'],
    async transcribe(o) {
      const cfg = o.config.providers.dashscope;
      const apiKey = await requireCredential(o, 'dashscope/apiKey', '阿里云');
      const baseUrl = dashscopeBase(cfg.baseUrl);
      assertHttpsBaseUrl(baseUrl, 'dashscope');
      const model = o.job.request.model ?? cfg.model;
      // Request shape per the current "非实时语音识别" reference. language_hints is paraformer-v2 only.
      const params = { channel_id: [0] };
      const language = (o.job.request.language ?? '').trim();
      if (language && model === 'paraformer-v2') params.language_hints = [language];
      const numSpeakers = numSpeakersOf(o);
      if (o.job.request.diarization !== false && (cfg.enableSpeakerDiary || numSpeakers)) {
        params.diarization_enabled = true;
        if (numSpeakers) params.speaker_count = numSpeakers;
      }
      if (cfg.vocabularyId) params.vocabulary_id = cfg.vocabularyId;
      const res = await fetchImpl(`${baseUrl}/api/v1/services/audio/asr/transcription`, {
        method: 'POST', signal: o.signal,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-DashScope-Async': 'enable' },
        body: JSON.stringify({ model, input: { file_urls: [o.upload.url] }, parameters: params }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.output?.task_id) throw new SttError('provider/request-failed', `DashScope submit failed (${res.status}): ${body?.message ?? ''}`, { details: vendorDetails(body) });
      const taskId = body.output.task_id;
      const { deadline, minutes } = pollDeadline(o);
      const transcriptionUrl = await pollUntil(o, { what: 'DashScope', pollSeconds: 5, deadline, minutes }, async () => {
        const poll = await fetchImpl(`${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: o.signal });
        const task = await poll.json().catch(() => ({}));
        const status = task?.output?.task_status;
        if (status === 'SUCCEEDED') return { value: task.output.results?.[0]?.transcription_url };
        if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') return { error: new SttError('provider/request-failed', `DashScope task ${status}: ${task?.output?.message ?? ''}`, { details: vendorDetails(task) }) };
        if (!poll.ok) return { error: await httpError(poll, 'DashScope poll') };
        return undefined;
      });
      if (!transcriptionUrl) throw new SttError('provider/request-failed', 'DashScope returned no transcription_url');
      const tr = await fetchImpl(transcriptionUrl, { signal: o.signal });
      if (!tr.ok) throw await httpError(tr, 'DashScope result');
      const raw = await jsonBody(tr, 'DashScope result');
      const diarized = params.diarization_enabled === true;
      const segments = [];
      for (const t of raw.transcripts ?? []) {
        for (const s of t.sentences ?? t.utterances ?? []) {
          const text = String(s.text ?? '').trim();
          if (!text) continue;
          segments.push({ start: Number(s.begin_time) / 1000, end: Number(s.end_time) / 1000, text, ...(s.speaker_id != null ? { speaker: `spk_${s.speaker_id}` } : {}) });
        }
      }
      return { segments, provider: 'dashscope', model, language: language || 'zh', path: diarized ? 'A1' : 'A2', raw: o.config.debug ? raw : undefined, diarization: diarized ? { method: 'dashscope', numSpeakers: numSpeakers ?? null } : null };
    },
  };
}

function numSpeakersOf(/** @type {any} */ o) {
  const n = Number(o.job.request.speakerCount ?? o.job.request.numSpeakers);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/* ------------------------------------------------------------------------------------------------ */
/* Volcengine 豆包大模型录音文件识别 (submit + query)                                                   */
/* ------------------------------------------------------------------------------------------------ */

const VOLC_FORMATS = ['wav', 'mp3', 'ogg', 'spx', 'amr', 'aac', 'm4a'];

/** @param {typeof fetch} [fetchImpl] */
export function createVolcengineProvider(fetchImpl = fetch) {
  return {
    id: 'volcengine', label: '火山引擎', path: 'A1', input: 'url', diarizes: true, cloud: true, fragmentGapSeconds: 1.2, accepts: VOLC_FORMATS.map((f) => `.${f}`),
    async transcribe(o) {
      const cfg = o.config.providers.volcengine;
      const apiKey = await requireCredential(o, 'volcengine/apiKey', '火山引擎');
      const baseUrl = stripTrailingSlash(cfg.baseUrl ?? 'https://openspeech.bytedance.com');
      assertHttpsBaseUrl(baseUrl, 'volcengine');
      // 2.0 resources: API Key is the only credential; model and resource id are fixed, not user-visible.
      const headers = {
        'X-Api-Resource-Id': 'volc.seedasr.auc', 'X-Api-Request-Id': randomUUID(), 'X-Api-Key': apiKey, 'Content-Type': 'application/json',
      };
      const numSpeakers = numSpeakersOf(o);
      const diarized = numSpeakers || o.job.request.diarization !== false;
      const request = {
        model_name: o.job.request.model ?? 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true,
        ...(diarized ? { enable_speaker_info: true, ssd_version: numSpeakers > 5 ? '300' : '200' } : {}), // separation model follows speaker count
        // Hotwords ride in a serialized corpus.context (documented cap: 5000 words).
        ...(Object.keys(o.job.request.hotwords ?? {}).length ? { corpus: { context: JSON.stringify({ hotwords: Object.keys(o.job.request.hotwords).slice(0, 5000).map((w) => ({ word: w })) }) } } : {}),
      };
      const ext = extname(o.upload.fileName ?? '').slice(1).toLowerCase();
      if (!VOLC_FORMATS.includes(ext)) throw new SttError('input/unsupported', `火山引擎仅支持 ${VOLC_FORMATS.join('/')} 音频（收到 .${ext || '未知'}），请改用本地引擎或其它云端引擎`);
      // Speaker separation only works when `language` is absent or zh-CN, so separation-on tasks stay in auto-dialect mode.
      const volcLang = diarized ? undefined : { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP', ko: 'ko-KR', yue: 'yue-CN', id: 'id-ID', es: 'es-MX', pt: 'pt-BR', de: 'de-DE', fr: 'fr-FR', fil: 'fil-PH', ms: 'ms-MY', th: 'th-TH', ar: 'ar-SA', it: 'it-IT', bn: 'bn-BD', el: 'el-GR', nl: 'nl-NL', ru: 'ru-RU', tr: 'tr-TR', vi: 'vi-VN', pl: 'pl-PL', ro: 'ro-RO', ne: 'ne-NP', uk: 'uk-UA' }[o.job.request.language];
      const submit = await fetchImpl(`${baseUrl}/api/v3/auc/bigmodel/submit`, {
        method: 'POST', headers: { ...headers, 'X-Api-Sequence': '-1' }, signal: o.signal,
        // Only the container format is declared; the vendor probes stream params itself. A real-credential
        // smoke (2026-12-14) showed a 44.1kHz mp3 transcribes correctly without codec/rate/bits/channel —
        // the previous raw/16000/16/1 constants described no file this pipeline ever uploads.
        body: JSON.stringify({ user: { uid: 'dsh-voice-to-text' }, audio: { url: o.upload.url, format: ext, ...(volcLang ? { language: volcLang } : {}) }, request }),
      });
      const submitted = await submit.json().catch(() => ({}));
      const submitStatus = submit.headers.get('x-api-status-code');
      if (!(submit.ok || submitStatus === '20000000')) throw new SttError('provider/request-failed', `Volcengine submit failed (${submit.status} ${submitStatus ?? ''}): ${submitted.message ?? submit.headers.get('x-api-message') ?? ''}`, { details: vendorDetails(submitted) });
      const { deadline, minutes } = pollDeadline(o);
      return pollUntil(o, { what: 'Volcengine', pollSeconds: cfg.pollSeconds ?? 5, deadline, minutes }, async () => {
        const query = await fetchImpl(`${baseUrl}/api/v3/auc/bigmodel/query`, { method: 'POST', headers, body: '{}', signal: o.signal });
        const status = query.headers.get('x-api-status-code');
        const data = await query.json().catch(() => ({}));
        if (status === '20000000') {
          const utterances = data.result?.utterances ?? [];
          const speakerOf = (/** @type {any} */ u) => u.additions?.speaker ?? u.speaker ?? u.speaker_id;
          const segments = utterances.map((u) => ({ start: Number(u.start_time) / 1000, end: Number(u.end_time) / 1000, text: String(u.text ?? '').trim(), ...(speakerOf(u) != null ? { speaker: `spk_${speakerOf(u)}` } : {}) })).filter((s) => s.text);
          wholeTextFallback(segments, data.result?.text, o.media.durationSeconds);
          return { value: { segments, provider: 'volcengine', model: request.model_name, language: o.job.request.language ?? 'zh', ...diarizationMeta(segments, 'volcengine'), raw: o.config.debug ? data : undefined } };
        }
        // A response with no status header failed at the HTTP layer: surface the real cause.
        if (status == null) return { error: await httpError(query, 'Volcengine query') };
        if (status !== '20000002' && status !== '20000001') return { error: new SttError('provider/request-failed', `Volcengine query failed (${status}): ${query.headers.get('x-api-message') ?? data.message ?? ''}`, { details: vendorDetails(data) }) };
        return undefined;
      });
    },
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* iFlytek 录音文件转写大模型 (/v2/upload urlLink → poll /v2/getResult, lattice → sentences)            */
/* ------------------------------------------------------------------------------------------------ */

/** Local time in the strict `yyyy-MM-dd'T'HH:mm:ss±HHmm` format the API requires. */
function xfyunDateTime() {
  const d = new Date();
  const off = -d.getTimezoneOffset(), sign = off >= 0 ? '+' : '-', oh = Math.trunc(Math.abs(off) / 60), om = Math.abs(off) % 60;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${pad2(oh)}${pad2(om)}`;
}

/** Documented signature: drop empty values + `signature`, sort keys, `k=encodeURIComponent(v)` joined by `&`, HMAC-SHA1 → Base64. */
function xfyunSignature(/** @type {Record<string, string>} */ params, /** @type {string} */ secret) {
  const base = Object.keys(params).filter((k) => k !== 'signature' && params[k] !== '' && params[k] != null).sort()
    .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`).join('&');
  return createHmac('sha1', secret).update(base, 'utf8').digest('base64');
}

// Signature nonce — CSPRNG bytes folded into the documented 62-char alphabet (review L1).
const XF_RANDOM_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const xfyunRandom = () => Array.from(randomBytes(16), (b) => XF_RANDOM_ALPHABET[b % 62]).join('');

/** @param {typeof fetch} [fetchImpl] */
export function createXfyunProvider(fetchImpl = fetch) {
  return {
    id: 'xfyun', label: '讯飞录音转写', path: 'A1', input: 'url', diarizes: true, cloud: true, fragmentGapSeconds: 1.2, accepts: UPLOAD_AUDIO_FORMATS,
    async transcribe(o) {
      const cfg = o.config.providers.xfyun;
      const appId = await requireCredential(o, 'xfyun/appId', '讯飞');
      const accessKeyId = await requireCredential(o, 'xfyun/accessKeyId', '讯飞');
      const accessKeySecret = await requireCredential(o, 'xfyun/accessKeySecret', '讯飞');
      const baseUrl = stripTrailingSlash(cfg.baseUrl ?? 'https://office-api-ist-dx.iflyaisol.com');
      assertHttpsBaseUrl(baseUrl, 'xfyun');
      const numSpeakers = numSpeakersOf(o);
      const rand = xfyunRandom();
      // fileSize signs the upload request. The size rides on the upload record — stat'ed once in
      // the pipeline, next to the very file that was uploaded — instead of re-stat'ing here where
      // the file could have been replaced or removed between upload and sign. A record without a
      // usable size must fail before any HTTP call, never sign a bogus value.
      const fileSize = o.upload.size;
      if (!Number.isInteger(fileSize) || fileSize < 0) throw new SttError('upload/failed', `the audio file size is unknown: ${o.inputPath}`);
      const uploadParams = {
        appId, accessKeyId, dateTime: xfyunDateTime(), signatureRandom: rand,
        fileSize: String(fileSize), fileName: o.upload.fileName ?? 'audio.wav',
        durationCheckDisable: 'true', language: cfg.language ?? 'autodialect',
        audioMode: 'urlLink', audioUrl: o.upload.url,
        ...(o.job.request.diarization !== false ? { roleType: '1' } : {}), // role separation follows the job's diarization toggle
        ...(numSpeakers ? { roleNum: String(numSpeakers) } : {}),
      };
      const call = async (/** @type {string} */ path, /** @type {Record<string, string>} */ params, /** @type {string | undefined} */ body, /** @type {string} */ contentType) => {
        const res = await fetchImpl(`${baseUrl}${path}?${Object.keys(params).sort().map((k) => `${k}=${encodeURIComponent(params[k])}`).join('&')}`, {
          method: 'POST', headers: { 'Content-Type': contentType, signature: xfyunSignature(params, accessKeySecret) }, body, signal: o.signal,
        });
        if (!res.ok) throw await httpError(res, 'Xfyun');
        const data = await res.json().catch(() => ({}));
        if (String(data.code) !== '000000') throw new SttError(/签名|signature|密钥|auth/i.test(String(data.descInfo)) ? 'provider/auth-failed' : 'provider/request-failed', `Xfyun${path === '/v2/upload' ? ' upload' : ''} failed (${data.code}): ${data.descInfo ?? ''}`, { details: vendorDetails(data) });
        return data;
      };
      await o.onPhase('transcribing', { detail: 'uploading to ASR' });
      const uploaded = await call('/v2/upload', uploadParams, undefined, 'application/octet-stream');
      const orderId = uploaded.content?.orderId;
      if (!orderId) throw new SttError('provider/request-failed', 'Xfyun upload returned no orderId', { details: vendorDetails(uploaded) });
      const { deadline, minutes } = pollDeadline(o);
      return pollUntil(o, { what: '讯飞', pollSeconds: cfg.pollSeconds ?? 15, deadline, minutes }, async () => {
        const data = await call('/v2/getResult', { accessKeyId, dateTime: xfyunDateTime(), signatureRandom: rand, orderId, resultType: 'transfer' }, '{}', 'application/json');
        const order = data.content?.orderInfo;
        const st = Number(order?.status); // docs type status as an integer; tolerate string quoting rather than poll to the deadline
        if (st === -1) return { error: new SttError('provider/request-failed', `讯飞任务失败 (failType ${order?.failType}): ${data.descInfo ?? ''}`, { details: vendorDetails(order) }) };
        if (st !== 4) return undefined;
        let lattice = [];
        try { lattice = JSON.parse(String(data.content?.orderResult ?? ''))?.lattice ?? []; } catch { /* malformed orderResult → surface it below */ }
        // Docs say json_1best is a JSON string, but the live API returns it already parsed — accept both.
        const segments = lattice.map((/** @type {any} */ x) => {
          const raw = x.json_1best;
          try { return (typeof raw === 'string' ? JSON.parse(raw) : raw)?.st ?? null; } catch { return null; }
        })
          .filter(Boolean)
          .map((/** @type {any} */ st) => ({
            start: Number(st.bg) / 1000, end: Number(st.ed) / 1000,
            text: (st.rt ?? []).flatMap((/** @type {any} */ rt) => rt.ws ?? []).flatMap((/** @type {any} */ w) => w.cw ?? []).filter((/** @type {any} */ c) => c.wp !== 'g').map((/** @type {any} */ c) => String(c.w ?? '')).join('').trim(),
            ...(st.rl != null && Number(st.rl) > 0 ? { speaker: `spk_${Number(st.rl) - 1}` } : {}),
          })).filter((/** @type {{ text: string }} */ s) => s.text);
        if (!segments.length) {
          // A finished task with no text means our lattice parsing missed the vendor's shape —
          // fail loudly with a preview instead of silently returning an empty transcript.
          const preview = String(data.content?.orderResult ?? '').slice(0, 300);
          return { error: new SttError('provider/request-failed', `讯飞任务完成但没有可解析的文字 (orderResult 预览: ${preview || '空'})`, { details: vendorDetails(data.content?.orderInfo ?? order) }) };
        }
        return { value: { segments, provider: 'xfyun', model: 'lfasr-llm', language: 'auto', ...diarizationMeta(segments, 'xfyun'), raw: o.config.debug ? data : undefined } };
      });
    },
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* Tencent Cloud ASR (录音文件识别, API 3.0): CreateRecTask → poll DescribeTaskStatus                  */
/* ------------------------------------------------------------------------------------------------ */

const TENCENT_HOST = 'asr.tencentcloudapi.com';
const TENCENT_VERSION = '2019-06-14';
const TENCENT_CONTENT_TYPE = 'application/json; charset=utf-8';
const TENCENT_SIGNED_HEADERS = 'content-type;host;x-tc-action;x-tc-timestamp;x-tc-version';

/**
 * TC3-HMAC-SHA256 signature (Tencent Cloud API 3.0). Derives the UTC date from the timestamp and
 * walks the documented key chain: TC3+SecretKey → date → service → "tc3_request" → StringToSign.
 * @param {{ secretId: string, secretKey: string, timestamp: number, payload: string, action: string,
 *           service?: string, host?: string }} p
 * @returns {string} the full Authorization header value
 */
export function tc3Sign({ secretId, secretKey, timestamp, payload, action, service = 'asr', host = TENCENT_HOST }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  // Official TC3 canonical format: every header line ends with \n, so a blank line precedes SignedHeaders.
  const canonical = ['POST', '/', '', `content-type:${TENCENT_CONTENT_TYPE}\nhost:${host}\nx-tc-action:${action.toLowerCase()}\nx-tc-timestamp:${timestamp}\nx-tc-version:${TENCENT_VERSION}\n`, TENCENT_SIGNED_HEADERS, createHash('sha256').update(payload).digest('hex')].join('\n');
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), `${date}/${service}/tc3_request`, createHash('sha256').update(canonical).digest('hex')].join('\n');
  let key = createHmac('sha256', `TC3${secretKey}`).update(date).digest();
  key = createHmac('sha256', key).update(service).digest();
  key = createHmac('sha256', key).update('tc3_request').digest();
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${date}/${service}/tc3_request, SignedHeaders=${TENCENT_SIGNED_HEADERS}, Signature=${signature}`;
}

/** @param {typeof fetch} [fetchImpl] */
export function createTencentProvider(fetchImpl = fetch) {
  return {
    id: 'tencent', label: '腾讯云 ASR', path: 'A1', input: 'url', diarizes: true, cloud: true, fragmentGapSeconds: 1.2, accepts: UPLOAD_AUDIO_FORMATS,
    async transcribe(o) {
      const cfg = o.config.providers.tencent;
      const secretId = await requireCredential(o, 'tencent/secretId', '腾讯云');
      const secretKey = await requireCredential(o, 'tencent/secretKey', '腾讯云');
      const baseUrl = stripTrailingSlash(cfg.baseUrl ?? `https://${TENCENT_HOST}`);
      assertHttpsBaseUrl(baseUrl, 'tencent');
      // The TC3 canonical request's host line must name the host the request actually hits, or a
      // custom baseUrl (gateway/proxy) produces a signature the endpoint rejects.
      const host = new URL(`${baseUrl}/`).host;
      const region = 'ap-shanghai'; // ASR is a global service; Region is not a user-visible setting.
      /** One signed API-3.0 call; unwraps the {Response:{…}} envelope, throwing on Error. */
      const call = async (/** @type {string} */ action, /** @type {any} */ body) => {
        const timestamp = Math.floor(Date.now() / 1000);
        const payload = JSON.stringify(body);
        const res = await fetchImpl(`${baseUrl}/`, {
          method: 'POST', signal: o.signal, body: payload,
          headers: {
            'Content-Type': TENCENT_CONTENT_TYPE,
            'X-TC-Action': action, 'X-TC-Version': TENCENT_VERSION, 'X-TC-Timestamp': String(timestamp), 'X-TC-Region': region,
            Authorization: tc3Sign({ secretId, secretKey, timestamp, payload, action, host }),
          },
        });
        const data = await res.json().catch(() => ({}));
        if (data?.Response?.Error) {
          if (data.Response.Error.Code === 'FailedOperation.UserHasNoAmount') {
            throw new SttError('provider/quota', '腾讯云资源包已用尽：可改用有免费额度的通用引擎（如 16k_zh）。', { details: vendorDetails(data.Response) });
          }
          throw new SttError('provider/request-failed', `Tencent ${action} failed: ${data.Response.Error.Code} ${data.Response.Error.Message}`, { details: vendorDetails(data.Response) });
        }
        if (!res.ok) throw await httpError(res, `Tencent ${action}`);
        return data.Response;
      };
      const engineType = o.job.request.model ?? cfg.engineType;
      const numSpeakers = numSpeakersOf(o);
      const diarized = o.job.request.diarization !== false;
      await o.onPhase('transcribing', { detail: 'uploading to ASR' });
      const submitted = await call('CreateRecTask', {
        EngineModelType: engineType, ChannelNum: 1, ResTextFormat: 3, SourceType: 0, Url: o.upload.url,
        ...(diarized ? { SpeakerDiarization: 1, ...(numSpeakers ? { SpeakerNumber: Math.min(10, numSpeakers) } : {}) } : { SpeakerDiarization: 0 }), // API accepts 1–10 only
      });
      const taskId = submitted?.Data?.TaskId;
      if (!taskId) throw new SttError('provider/request-failed', 'Tencent CreateRecTask returned no TaskId', { details: vendorDetails(submitted) });
      const { deadline, minutes } = pollDeadline(o);
      return pollUntil(o, { what: '腾讯云', pollSeconds: cfg.pollSeconds ?? 5, deadline, minutes }, async () => {
        const data = (await call('DescribeTaskStatus', { TaskId: taskId })).Data;
        if (data?.Status === 2) {
          const detail = data.ResultDetail ?? [];
          const segments = detail.map((/** @type {any} */ s) => ({
            start: Number(s.StartMs) / 1000, end: Number(s.EndMs) / 1000, text: String(s.FinalSentence ?? '').trim(),
            ...(s.SpeakerId != null && diarized ? { speaker: `spk_${s.SpeakerId}` } : {}),
          })).filter((/** @type {any} */ s) => s.text);
          wholeTextFallback(segments, data.Result, o.media.durationSeconds);
          return { value: { segments, provider: 'tencent', model: engineType, language: o.job.request.language ?? 'zh', ...diarizationMeta(segments, 'tencent'), raw: o.config.debug ? data : undefined } };
        }
        if (data?.Status === 3) return { error: new SttError('provider/request-failed', `Tencent task failed: ${data.Msg ?? 'unknown error'}`, { details: vendorDetails(data) }) };
        return undefined;
      });
    },
  };
}
