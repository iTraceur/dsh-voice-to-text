/**
 * Cloud ASR providers (design §5.3). Every provider returns sentences with absolute timestamps; speakers come
 * either from the engine (A1: `speaker_id` per sentence) or from the local diarisation (A2, aligned in the pipeline).
 *
 * Provider shape:
 *   { id, label, path, input: 'url' | 'direct', diarizes: boolean, accepts: string[],
 *     transcribe(o: RunOptions) → { segments, provider, model, language, path, raw? } }
 */
import { createHmac, createHash, randomUUID } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { buildUnits } from '../../shared/align.js';
import { catalogEntry } from '../../shared/models.js';
import { readWavSlice } from '../../shared/wav.js';
import { SttError } from '../errors.js';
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
  const code = res.status === 401 || res.status === 403 ? 'provider/auth-failed' : res.status === 413 ? 'upload/too-large' : res.status === 429 ? 'provider/rate-limited' : 'provider/request-failed';
  return new SttError(code, `${what}: HTTP ${res.status} ${text}`, { retryable: res.status >= 500 || res.status === 429, details: { status: res.status } });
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
      const baseUrl = cfg.baseUrl.replace(/\/$/, '');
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
        o.vadSpans = (await runVad(o.engine, modelPath(dirs, 'vad', 'silero', 'silero_vad.onnx'), o.wavPath, o.signal)).spans;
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
          void o.onProgress(done / units.length, { unit: done, unitTotal: units.length });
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
    id: 'dashscope', label: '阿里云百炼', path: 'A1', input: 'url', diarizes: true, cloud: true, accepts: ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.mp4', '.mov', '.amr', '.wma', '.wv', '.mp2', '.aac'],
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
      if (!res.ok || !body?.output?.task_id) throw new SttError('provider/request-failed', `DashScope submit failed (${res.status}): ${body?.message ?? ''}`, { details: body });
      const taskId = body.output.task_id;
      const ticker = progressTicker(o.onProgress, () => o.startedAt);
      const { deadline, minutes } = pollDeadline(o);
      let transcriptionUrl;
      for (;;) {
        await ticker(o.media.durationSeconds);
        await sleep(5000, o.signal);
        const poll = await fetchImpl(`${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: o.signal });
        const task = await poll.json().catch(() => ({}));
        const status = task?.output?.task_status;
        if (status === 'SUCCEEDED') { transcriptionUrl = task.output.results?.[0]?.transcription_url; break; }
        if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') throw new SttError('provider/request-failed', `DashScope task ${status}: ${task?.output?.message ?? ''}`, { details: task });
        if (!poll.ok) throw await httpError(poll, 'DashScope poll');
        if (Date.now() > deadline) throw new SttError('provider/timeout', `DashScope task did not finish within ${minutes} min`, { retryable: true });
      }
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

/** @param {typeof fetch} [fetchImpl] */
export function createVolcengineProvider(fetchImpl = fetch) {
  return {
    id: 'volcengine', label: '火山引擎', path: 'A1', input: 'url', diarizes: true, cloud: true, accepts: ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.mp4', '.mov', '.amr', '.wma'],
    async transcribe(o) {
      const cfg = o.config.providers.volcengine;
      const apiKey = await requireCredential(o, 'volcengine/apiKey', '火山引擎');
      const appId = await credential(o, 'volcengine/appId');
      const baseUrl = (cfg.baseUrl ?? 'https://openspeech.bytedance.com').replace(/\/$/, '');
      assertHttpsBaseUrl(baseUrl, 'volcengine');
      const headers = {
        'X-Api-Resource-Id': cfg.resourceId, 'X-Api-Request-Id': randomUUID(), 'X-Api-App-Id': appId ?? '', 'X-Api-Access-Key': apiKey, 'X-Api-Key': apiKey, 'Content-Type': 'application/json',
      };
      const numSpeakers = numSpeakersOf(o);
      const request = { model_name: o.job.request.model ?? cfg.model, enable_itn: true, enable_punc: true, show_utterances: true, ...(numSpeakers || o.job.request.diarization !== false ? { enable_speaker_info: true } : {}), ...(cfg.ssdVersion ? { ssd_version: String(cfg.ssdVersion) } : {}) };
      const submit = await fetchImpl(`${baseUrl}/api/v3/auc/bigmodel/submit`, {
        method: 'POST', headers, signal: o.signal,
        body: JSON.stringify({ user: { uid: 'dsh-voice-to-text' }, audio: { url: o.upload.url, format: extname(o.upload.fileName ?? '').slice(1).toLowerCase() || 'wav' }, request }),
      });
      const submitted = await submit.json().catch(() => ({}));
      const reqid = submitted.reqid ?? submitted.header?.task_id ?? submitted.task_id;
      const submitStatus = submit.headers.get('x-api-status-code');
      if (!(submit.ok || submitStatus === '20000000') || !reqid) throw new SttError('provider/request-failed', `Volcengine submit failed (${submit.status} ${submitStatus ?? ''}): ${submitted.message ?? submit.headers.get('x-api-message') ?? ''}`, { details: submitted });
      const ticker = progressTicker(o.onProgress, () => o.startedAt);
      const { deadline, minutes } = pollDeadline(o);
      for (;;) {
        await ticker(o.media.durationSeconds);
        await sleep(5000, o.signal);
        if (Date.now() > deadline) throw new SttError('provider/timeout', `Volcengine task did not finish within ${minutes} min`, { retryable: true });
        const query = await fetchImpl(`${baseUrl}/api/v3/auc/bigmodel/query`, { method: 'POST', headers: { ...headers, 'X-Api-Request-Id': randomUUID() }, body: JSON.stringify({ reqid }), signal: o.signal });
        const status = query.headers.get('x-api-status-code');
        const data = await query.json().catch(() => ({}));
        if (status === '20000000') {
          const utterances = data.result?.utterances ?? [];
          const segments = utterances.map((u) => ({ start: Number(u.start_time) / 1000, end: Number(u.end_time) / 1000, text: String(u.text ?? '').trim(), ...(u.speaker != null ? { speaker: `spk_${u.speaker}` } : u.speaker_id != null ? { speaker: `spk_${u.speaker_id}` } : {}) })).filter((s) => s.text);
          if (!segments.length && data.result?.text) segments.push({ start: 0, end: o.media.durationSeconds, text: String(data.result.text).trim() });
          return { segments, provider: 'volcengine', model: request.model_name, language: o.job.request.language ?? 'zh', path: segments.some((s) => s.speaker) ? 'A1' : 'A2', raw: o.config.debug ? data : undefined };
        }
        if (status !== '20000002' && status !== '20000001') throw new SttError('provider/request-failed', `Volcengine query failed (${status}): ${query.headers.get('x-api-message') ?? data.message ?? ''}`, { details: data });
        if (!query.ok && status == null) throw await httpError(query, 'Volcengine query');
      }
    },
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* iFlytek LFASR (语音转写): prepare → upload (slices) → merge → getProgress → getResult               */
/* ------------------------------------------------------------------------------------------------ */

/** @param {typeof fetch} [fetchImpl] */
export function createXfyunProvider(fetchImpl = fetch) {
  const signa = (/** @type {string} */ appId, /** @type {string} */ secretKey, /** @type {string} */ ts) => createHmac('sha1', secretKey).update(createHash('md5').update(`${appId}${ts}`).digest('hex')).digest('base64');
  const call = async (/** @type {string} */ base, /** @type {string} */ path, /** @type {Record<string, string>} */ params, signal) => {
    const res = await fetchImpl(`${base}/api/${path}`, { method: 'POST', signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body: new URLSearchParams(params).toString() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== 0) throw new SttError('provider/request-failed', `讯飞 ${path} 失败 (${data.err_no ?? res.status}): ${data.failed ?? ''}`, { details: data });
    return data;
  };
  return {
    id: 'xfyun', label: '讯飞长语音', path: 'A1', input: 'direct', diarizes: true, cloud: true, accepts: ['.wav', '.flac', '.opus', '.m4a', '.mp3'],
    async transcribe(o) {
      const cfg = o.config.providers.xfyun;
      const appId = await requireCredential(o, 'xfyun/appId', '讯飞');
      const secretKey = await requireCredential(o, 'xfyun/secretKey', '讯飞');
      const base = (cfg.baseUrl ?? 'https://raasr.xfyun.cn').replace(/\/$/, '');
      assertHttpsBaseUrl(base, 'xfyun');
      const file = o.upload?.filePath ?? o.inputPath;
      const s = await stat(file);
      const sliceSize = 10 * 1024 * 1024;
      const sliceNum = Math.max(1, Math.ceil(s.size / sliceSize));
      const numSpeakers = numSpeakersOf(o);
      const diarized = o.job.request.diarization !== false;
      const auth = () => { const ts = String(Math.floor(Date.now() / 1000)); return { app_id: appId, ts, signa: signa(appId, secretKey, ts) }; };
      await o.onPhase('transcribing', { detail: 'uploading to ASR' });
      const prepared = await call(base, 'prepare', {
        ...auth(), file_len: String(s.size), file_name: o.upload?.fileName ?? o.input.name, slice_num: String(sliceNum), lfasr_type: '0',
        has_participle: 'false', has_smooth: 'true', ...(diarized ? { has_seperate: 'true', speaker_number: String(numSpeakers ?? 0) } : {}),
        ...(cfg.roleType ? { role_type: String(cfg.roleType) } : {}),
        ...(o.job.request.language ? { language: o.job.request.language } : {}),
        ...(Object.keys(o.job.request.hotwords ?? {}).length ? { hotWord: Object.keys(o.job.request.hotwords).slice(0, 200).join('|') } : {}),
      }, o.signal);
      const taskId = prepared.data;
      // Slice-by-slice disk reads: the file can be gigabytes, so only one 10 MB slice lives in memory.
      const fh = await open(file, 'r');
      try {
        for (let i = 0; i < sliceNum; i++) {
        o.signal.throwIfAborted();
        const slice = Buffer.alloc(Math.min(sliceSize, s.size - i * sliceSize));
        const { bytesRead } = await fh.read(slice, 0, slice.length, i * sliceSize);
        if (bytesRead !== slice.length) throw new SttError('upload/failed', `audio file truncated mid-upload: read ${bytesRead} of ${slice.length} bytes`);
        const form = new FormData();
        for (const [k, v] of Object.entries(auth())) form.set(k, v);
        form.set('task_id', taskId);
        form.set('slice_id', sliceId(i));
        form.set('content', new Blob([slice], { type: 'application/octet-stream' }), 'slice');
        const res = await fetchImpl(`${base}/api/upload`, { method: 'POST', body: form, signal: o.signal });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok !== 0) throw new SttError('provider/request-failed', `讯飞 upload 失败 (${data.err_no ?? res.status}): ${data.failed ?? ''}`, { details: data });
        void o.onProgress(0.05 + 0.2 * ((i + 1) / sliceNum), { upload: true });
        }
      } finally {
        await fh.close();
      }
      await call(base, 'merge', { ...auth(), task_id: taskId }, o.signal);
      const ticker = progressTicker(o.onProgress, () => o.startedAt);
      const { deadline, minutes } = pollDeadline(o);
      for (;;) {
        await ticker(o.media.durationSeconds);
        await sleep(o.config.providers.xfyun.pollSeconds ?? 15, o.signal);
        if (Date.now() > deadline) throw new SttError('provider/timeout', `讯飞任务 ${minutes} 分钟内未完成`, { retryable: true });
        const progress = await call(base, 'getProgress', { ...auth(), task_id: taskId }, o.signal);
        const status = (await jsonBody(progress.data ?? '{}', '讯飞 getProgress')).status;
        if (status === 9) break;
        if ([1, 2, 3, 4, 5, 6].includes(status)) continue;
        throw new SttError('provider/request-failed', `讯飞任务失败 (status ${status}): ${progress.data ?? ''}`, { details: { status } });
      }
      const result = await call(base, 'getResult', { ...auth(), task_id: taskId }, o.signal);
      const items = await jsonBody(result.data ?? '[]', '讯飞 getResult');
      const segments = items.map((it) => ({ start: Number(it.bg) / 1000, end: Number(it.ed) / 1000, text: String(it.onebest ?? '').trim(), ...(diarized && it.speaker && it.speaker !== '0' ? { speaker: `spk_${Number(it.speaker) - 1}` } : {}) })).filter((x) => x.text);
      return { segments, provider: 'xfyun', model: 'lfasr', language: o.job.request.language ?? 'cn', path: diarized ? 'A1' : 'A2', raw: o.config.debug ? items : undefined };
    },
  };
}

/** slice_id generator from the official demo: 'aaaaaaaaaa', 'aaaaaaaaab', 'aaaaaaaaac', … @param {number} i zero-based */
function sliceId(i) {
  const chars = 'aaaaaaaaa`'.split('');
  for (let n = 0; n <= i; n++) {
    let j = chars.length - 1;
    while (j >= 0) {
      if (chars[j] !== 'z') { chars[j] = String.fromCharCode(chars[j].charCodeAt(0) + 1); break; }
      chars[j] = 'a'; j--;
    }
  }
  return chars.join('');
}
