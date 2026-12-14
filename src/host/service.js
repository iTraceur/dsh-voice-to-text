/**
 * The `stt` service: job queue + every operation the HTTP routes and the Agent tools expose.
 * It is the single place that knows the job lifecycle; routes and tools are thin adapters over it.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { ACTIVE_STATES, CLOUD_PROVIDERS, PROVIDER_IDS, PROVIDER_LABELS, PROVIDER_SECRET_SCOPE, SECRET_SCOPES, TERMINAL_STATES } from '../shared/constants.js';
import { extensionOf, sanitizeFileName } from '../shared/format.js';
import { render } from '../shared/formats.js';
import { DEFAULT_MODELS, MODEL_CATALOG, catalogEntry, entrySize } from '../shared/models.js';
import { SttError, httpFailure, toSttError } from './errors.js';
import { remuxFaststart, resolveFfmpeg } from './ffmpeg.js';
import { playableType, raceTimeout } from './http.js';
import { dashscopeBase } from './providers/cloud.js';
import { writeAtomic } from './providers/local-common.js';
import { createSecrets } from './secrets.js';
import { listProviderModels } from './provider-models.js';
import { LOCAL_PROVIDERS } from '../shared/constants.js';
import { parseStoredJson, rediarizeRecovery } from './pipeline.js';
import { chooseUploaders } from './uploaders.js';

/** Plugin version from the package manifest, read once at startup. */
const PLUGIN_VERSION = /** @type {string} */ (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '');

const sleep = (/** @type {number} */ ms, /** @type {AbortSignal} */ signal) => new Promise((res, rej) => {
  const onAbort = () => { clearTimeout(t); rej(signal.reason ?? new Error('aborted')); };
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); res(); }, ms);
  signal.addEventListener('abort', onAbort, { once: true });
});

export class SttService {
  /**
   * @param {{ config: any, dataRoot: string, store: any, models: any, engine: any, pipeline: any, providers: Map<string, any>, credentials?: any, log: (msg: string, err?: unknown) => void, onChange?: (job: any) => void }} deps
   */
  constructor(deps) {
    this.config = deps.config;
    this.dataRoot = deps.dataRoot;
    this.store = deps.store;
    this.models = deps.models;
    this.engine = deps.engine;
    this.pipeline = deps.pipeline;
    this.providers = deps.providers;
    this.secrets = createSecrets(deps.credentials);
    /** @type {import('./audioserver.js').AudioServer | undefined} direct-playback side server */
    this.audio = deps.audio;
    /** @type {Map<string, { file: string, url: string }>} stable direct audio URLs, by job id */
    this.directUrls = new Map();
    this.log = deps.log ?? (() => {});
    this.onChange = deps.onChange ?? (() => {});
    /** @type {string[]} */
    this.waiting = [];
    /** @type {{ id: string, params: any, controller: AbortController }[]} */ this.pendingRedi = [];
    /** @type {Map<string, AbortController>} */
    this.active = new Map();
    /** @type {Record<string, any>} model downloads in flight, by `${kind}/${id}` */
    this.modelDownloads = {};
  }

  maxConcurrent() { return Math.max(1, Number(this.config.jobs.maxConcurrent) || 1); }

  // ───────────────────────── jobs ─────────────────────────

  /**
   * Create a job and queue it.
   * @param {{ type: 'upload'|'path'|'url', uploadId?: string, path?: string, url?: string, name?: string, options?: any }} input
   *   a flat source plus optional `options`; the HTTP route flattens `{ source, options }` before calling.
   * @returns {Promise<any>} the created record
   */
  async submit(input) {
    const options = { ...(input.options ?? {}) };
    try {
      const provider = options.provider ?? this.config.defaultProvider;
      if (!this.providers.has(provider)) throw new SttError('provider/unknown', `unknown provider "${provider}" (expected one of ${PROVIDER_IDS.join(', ')})`);
      // Refused before anything is decoded or uploaded: a cloud engine needs the user's explicit confirmation.
      if (this.providers.get(provider)?.cloud && options.cloudConsent !== true) {
        throw new SttError('provider/consent-required', 'cloud engines need an explicit confirmation that the audio may be uploaded (cloudConsent)');
      }
      const id = randomUUID();
      const source = await this.resolveSource(input, options, id);
      const record = await this.store.create({
        id, state: 'queued', provider, model: options.model ?? null, language: options.language ?? null,
        request: options, input: source, progress: { phase: 'queued', percent: 0 },
        error: null, result: null, cancelRequested: false, timings: {}, speakerNames: {},
      });
      this.log(`job ${record.id} queued (${provider}, ${record.input.source})`);
      this.onChange(record);
      this.enqueue(record.id);
      return record;
    } catch (/** @type {any} */ e) {
      // A refused submission must not strand the uploaded temporary file.
      await this.removeUpload(input).catch(() => {});
      throw e;
    }
  }

  /** Removes an uploaded temporary file when a submission is refused before it becomes a job. @param {any} input */
  async removeUpload(input) {
    if (input?.type !== 'upload') return;
    const dir = join(this.dataRoot, 'uploads');
    const prefix = String(input.uploadId ?? '');
    for (const f of (await readdir(dir).catch(() => [])).filter((x) => prefix && x.startsWith(prefix))) await rm(join(dir, f), { force: true });
  }

  /** @param {any} input @param {any} options @param {string} jobId */
  async resolveSource(input, options, jobId) {
    if (input.type === 'upload') {
      const uploadId = String(input.uploadId ?? '');
      if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw new SttError('upload/invalid-file', 'invalid uploadId');
      const dir = join(this.dataRoot, 'uploads');
      const entries = (await readdir(dir).catch(() => [])).filter((f) => f.startsWith(uploadId));
      if (entries.length === 0) throw new SttError('upload/invalid-file', 'upload not found; please upload the file again');
      const file = join(dir, entries[0]);
      const ext = extname(file);
      const jobFile = this.store.file(jobId, `input${ext}`);
      await mkdir(this.store.dir(jobId), { recursive: true });
      await copyFile(file, jobFile);
      await rm(file, { force: true }); // the job directory now owns the only copy
      return { source: 'upload', name: input.name ?? basename(file, ext), ext, originalPath: jobFile };
    }
    if (input.type === 'path') {
      const p = resolve(String(input.path ?? ''));
      const s = await stat(p).catch(() => undefined);
      if (!s?.isFile()) throw new SttError('upload/invalid-file', `file not found: ${p}`);
      if (s.size > Number(this.config.uploadMaxBytes)) throw new SttError('upload/too-large', `file is ${s.size} bytes; the limit is ${this.config.uploadMaxBytes}`);
      return { source: 'path', name: basename(p, extname(p)), ext: extname(p), originalPath: p };
    }
    if (input.type === 'url') {
      const url = String(input.url ?? '');
      if (!/^https?:\/\//i.test(url)) throw new SttError('upload/invalid-file', 'url must start with http(s)://');
      const name = sanitizeFileName(decodeURIComponent(new URL(url).pathname.split('/').pop() || 'audio')) || 'audio';
      const provider = this.providers.get(options.provider ?? this.config.defaultProvider);
      if (provider && provider.input !== 'url') throw new SttError('upload/invalid-file', 'this engine needs a local file; download the audio first');
      return { source: 'url', name, ext: extensionOf(url), url };
    }
    throw new SttError('upload/invalid-file', 'source.type must be upload, path or url');
  }

  /** @param {string} id @returns {Promise<any>} */
  async get(id) {
    const job = await this.store.get(id);
    if (!job) throw new SttError('job/not-found', `job ${id} not found`);
    return job;
  }

  /** @param {{ limit?: number, offset?: number, states?: string[] }} [filter] */
  list(filter = {}) { return this.store.list(filter); }

  /** @param {string} id */
  async cancel(id) {
    const job = await this.get(id);
    if (TERMINAL_STATES.includes(job.state)) return job;
    await this.store.update(id, (/** @type {any} */ r) => ({ ...r, cancelRequested: true }));
    const controller = this.active.get(id);
    if (controller) { controller.abort(new SttError('job/cancelled', 'cancelled by user')); return this.store.get(id); }
    const wi = this.pendingRedi.findIndex((w) => w.id === id);
    if (wi >= 0) {
      const [w] = this.pendingRedi.splice(wi, 1);
      const record = await this.store.update(id, (/** @type {any} */ r) => ({ ...r, state: 'done', rediarizing: false, cancelRequested: false, progress: { phase: 'done', percent: 100 } }));
      this.onChange(record);
      return this.store.get(id);
    }
    const i = this.waiting.indexOf(id);
    if (i >= 0) {
      this.waiting.splice(i, 1);
      // A retry that never started restores the transcript it was going to replace.
      const record = await this.store.update(id, (/** @type {any} */ r) => r.previous
        ? { ...r, state: r.previous.state, progress: r.previous.progress, previous: undefined, cancelRequested: false }
        : { ...r, state: 'cancelled', progress: { phase: 'cancelled', percent: r.progress?.percent ?? 0 }, error: null });
      this.onChange(record);
    }
    return this.store.get(id);
  }

  /** Re-run a finished job with the same input (optionally overriding options). @param {string} id @param {any} [patch] */
  async retry(id, patch = {}) {
    const job = await this.get(id);
    if (!TERMINAL_STATES.includes(job.state)) throw new SttError('job/invalid-state', 'only finished jobs can be retried');
    if (patch.provider && !this.providers.has(patch.provider)) throw new SttError('provider/unknown', `unknown provider "${patch.provider}"`);
    const options = { ...job.request, ...patch };
    const provider = options.provider ?? job.provider;
    // Keep the previous transcript in place: `result` and the speaker names survive until the new
    // run overwrites them, so a cancelled or failed re-run doesn't destroy the old transcript.
    // `previous` lets cancel() below restore a queued (not yet started) retry to its done state.
    const record = await this.store.update(id, (/** @type {any} */ r) => ({
      ...r, state: 'queued', progress: { phase: 'queued', percent: 0 }, error: null, cancelRequested: false, timings: {},
      previous: { state: r.state, progress: r.progress },
      provider, model: options.model ?? null, language: options.language ?? null, request: options,
    }));
    this.onChange(record);
    this.enqueue(id);
    return record;
  }

  /** @param {string} id */
  async remove(id) {
    await this.cancel(id);
    await this.store.remove(id);
    this.active.delete(id);
    this.forgetDirectUrl(id);
  }

  /** Wait for a terminal state. @param {string} id @param {number} timeoutMs @param {AbortSignal} signal */
  async wait(id, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const job = await this.store.get(id);
      if (!job || TERMINAL_STATES.includes(job.state)) return job;
      if (Date.now() >= deadline) return job;
      await sleep(1000, signal);
    }
  }

  /**
   * Guard shared by transcript-edit entry points (rename, reassign): refuse while the job is
   * queued, running or re-splitting — the edit would be lost, or applied to a transcript a
   * re-run is about to replace (same exclusivity rediarize enforces).
   * @param {string} id
   */
  async assertEditable(id) {
    const job = await this.get(id); // throws job/not-found
    if (this.isActive(id) || this.pendingRedi.some((w) => w.id === id)) throw new SttError('job/busy', `job ${id} is already queued, running or re-splitting`);
    return job;
  }

  /** @param {string} id @param {Record<string,string>} names */
  async renameSpeakers(id, names) { await this.assertEditable(id); return this.pipeline.renameSpeakers(id, names); }
  /** @param {string} id @param {{ id: number, speaker: string }[]} changes */
  async reassignSegments(id, changes) { await this.assertEditable(id); return this.pipeline.reassignSegmentSpeakers(id, changes); }
  /**
   * Re-split speakers with a registered abort controller so cancel() works while it runs.
   * Re-splits share the queue's `active` slots: entry is mutually exclusive with queued or
   * running work, and releasing the slot re-kicks the pump so waiting jobs proceed.
   * @param {string} id @param {any} params
   */
  async rediarize(id, params) {
    // Validate before flipping the record to 'diarizing' (H-3): the pump path can only recover
    // a job the pipeline can reach — an unknown or still-running job would otherwise wedge in
    // diarizing forever once the record moved.
    const job = await this.assertEditable(id); // throws job/not-found, job/busy
    if (job.state !== 'done') throw new SttError('job/invalid-state', `re-splitting needs a finished job (state is ${job.state})`);
    // Re-split re-aligns against the stored unit alignment, which only host-side local diarisation
    // persists — cloud jobs (vendor-side speakers) have no alignment.json and would only fail after
    // the record was flipped to 'diarizing'. Refuse them here, before any state change.
    if (!LOCAL_PROVIDERS.includes(job.provider)) throw new SttError('job/invalid-state', `re-splitting only supports local providers (whisper/paraformer/sensevoice), not "${job.provider}"`);
    const controller = new AbortController();
    // Queue the re-split behind running transcriptions (shares the same maxConcurrent slots):
    // the HTTP route 202s immediately and the client watches the job record like any
    // transcription. Holding the HTTP request open for a minutes-long re-split guarantees a
    // bogus "connection lost" error from whatever proxy layer cuts first.
    this.pendingRedi.push({ id, params, controller });
    // state stays an active one (diarizing) so pollers keep watching; phase=queued until the slot frees
    void this.store.update(id, (r) => ({ ...r, state: 'diarizing', rediarizing: true, progress: { phase: 'queued', percent: 0 } })).catch(() => {});
    queueMicrotask(() => this.pump());
    return { started: true };
  }

  /** Parse the job's transcript.json, mapping a missing or corrupt file to a proper error. @param {string} id @returns {Promise<any>} */
  async parsedTranscript(id) {
    return parseStoredJson(join(this.store.dir(id), 'transcript.json'), 'transcript.json');
  }

  /** @param {string} id @param {string} format */
  async readTranscript(id, format = 'md') {
    const job = await this.get(id);
    if (!job.result) throw new SttError('job/not-found', 'the job has no transcript yet');
    // transcript.json 是唯一事实源：始终按当前代码与输出设置现场渲染，导出永远是最新结果。
    return render(format, await this.parsedTranscript(id), this.pipeline.renderOptions());
  }

  /** @param {string} id */
  async transcriptJson(id) {
    const job = await this.get(id);
    if (!job.result) throw new SttError('job/not-found', 'the job has no transcript yet');
    return this.parsedTranscript(id);
  }

  /** The audio the player should play: the original input when browsers can decode it, else the decoded WAV. @param {string} id */
  /** MP4-family containers need a faststart playback copy; see ensureFaststart. */
  static #FASTSTART_EXT = new Set(['.m4a', '.mp4', '.m4v', '.mov', '.m4b']);

  async playbackSource(id) {
    const job = await this.get(id);
    const candidates = [];
    if (job.input.source !== 'url' && job.input.originalPath) {
      const original = { file: job.input.originalPath, ext: job.input.ext ?? extname(job.input.originalPath), kind: 'input' };
      // Masters whose index sits behind the media data make Chromium seeks unreliable (a seek can
      // restart playback from the beginning), so prefer a stream-copy faststart remux of them.
      if (SttService.#FASTSTART_EXT.has(original.ext.toLowerCase())) {
        const fast = await this.ensureFaststart(id, original.file);
        if (fast) candidates.push({ file: fast, ext: '.m4a', kind: 'faststart' });
      }
      candidates.push(original);
    }
    candidates.push({ file: this.store.file(id, 'audio-16k.wav'), ext: '.wav', kind: 'wav' });
    for (const c of candidates) {
      if ((await stat(c.file).catch(() => undefined))?.isFile()) return { ...c, name: job.input.name };
    }
    throw new SttError('job/not-found', job.input.source === 'url' ? 'the audio was fetched from a URL; nothing is stored locally' : 'no playable audio is stored for this job');
  }

  /**
   * Remux the original into `<job>/playback.m4a` (moov at front, stream copy = lossless and fast).
   * Created lazily on first playback and reused afterwards; concurrent requests share one run.
   * Returns null when ffmpeg is unavailable or the container cannot be remuxed — the caller then
   * falls back to serving the original.
   * @param {string} id @param {string} originalPath @returns {Promise<string | null>}
   */
  async ensureFaststart(id, originalPath) {
    const out = this.store.file(id, 'playback.m4a');
    if ((await stat(out).catch(() => undefined))?.isFile()) return out;
    this.faststartRuns ??= new Map();
    let run = this.faststartRuns.get(id);
    if (!run) {
      run = (async () => {
        try {
          const ffmpeg = await resolveFfmpeg(this.config.ffmpegPath, this.pipeline.spawn);
          return await remuxFaststart(ffmpeg, originalPath, out, { spawn: this.pipeline.spawn });
        } catch (/** @type {any} */ e) {
          this.log(`faststart remux unavailable for job ${id}: ${e?.code ?? e?.message ?? e}`);
          return null;
        } finally {
          this.faststartRuns.delete(id);
        }
      })();
      this.faststartRuns.set(id, run);
    }
    return run;
  }

  /**
   * Stable direct-play URL for a job's audio, served by the plugin's own loopback HTTP server.
   * The app's request forward strips `content-length`, which breaks Chromium media seeking, so
   * the player must bypass it. Cached per job until the resolved file changes.
   * @param {string} id @returns {Promise<string | null>}
   */
  async audioDirectUrl(id) {
    try {
      if (!this.audio) return null;
      const src = await this.playbackSource(id);
      const cached = this.directUrls.get(id);
      if (cached && cached.file === src.file) return cached.url;
      const url = await this.audio.url(src.file, playableType(src.ext) ?? 'application/octet-stream', `${src.name}.m4a`);
      // Retire the previous token so stale loopback routes don't accumulate or outlive their file.
      if (cached) this.audio.revoke(cached.url);
      this.directUrls.set(id, { file: src.file, url });
      return url;
    } catch {
      return null;
    }
  }

  /** @param {string} id */
  forgetDirectUrl(id) {
    const cached = this.directUrls.get(id);
    this.directUrls.delete(id);
    if (cached) this.audio?.revoke(cached.url);
  }

  // ───────────────────────── queue ─────────────────────────

  /** @param {string} id */
  enqueue(id) {
    if (!this.waiting.includes(id)) this.waiting.push(id);
    queueMicrotask(() => this.pump());
  }

  async pump() {
    while (this.active.size < this.maxConcurrent() && this.pendingRedi.length > 0) {
      const { id, params, controller } = this.pendingRedi.shift();
      this.active.set(id, controller);
      void this.pipeline.rediarize(id, params, controller.signal)
        .catch((e) => {
          this.log(`job ${id}: rediarize failed: ${e?.message ?? e}`);
          // Last-resort recovery (H-3) for failures thrown before pipeline.rediarize's own
          // catch (unknown job, missing wav, unreadable files, …): without this the record
          // would stay state=diarizing forever. Idempotent with that inner catch — once the
          // job is back to done, this update is a no-op.
          const err = toSttError(e, 'internal');
          void this.store.update(id, rediarizeRecovery(err)).catch(() => {});
        })
        .finally(() => {
          this.active.delete(id);
          void this.store.update(id, (r) => ({ ...r, rediarizing: false })).catch(() => {});
          queueMicrotask(() => this.pump());
        });
      await new Promise((r) => setImmediate(r));
    }
    while (this.active.size < this.maxConcurrent() && this.waiting.length > 0) {
      const id = /** @type {string} */ (this.waiting.shift());
      if (this.active.has(id)) {
        // The slot is still held (e.g. a re-split owns it): retry on the next pump instead of dropping the job.
        this.waiting.unshift(id);
        break;
      }
      const controller = new AbortController();
      this.active.set(id, controller);
      this.pipeline.run(id, controller.signal)
        .catch((/** @type {any} */ e) => this.log(`job ${id} crashed`, e))
        .finally(() => { this.active.delete(id); queueMicrotask(() => this.pump()); });
      // Let the queue state settle so that `submit()` resolves before the first phase update.
      await new Promise((r) => setImmediate(r));
    }
  }

  /** @param {string} id */
  isActive(id) { return this.active.has(id) || this.waiting.includes(id); }

  // ───────────────────────── environment / models / providers ─────────────────────────

  /** @returns {Promise<any>} */
  async env() {
    let ffmpeg = { ok: false, path: null, error: null };
    try { ffmpeg = { ok: true, path: await resolveFfmpeg(this.config.ffmpegPath, this.pipeline.spawn), error: null }; } catch (/** @type {any} */ e) { ffmpeg.error = e.code ?? 'env/ffmpeg-missing'; }
    const relay = await this.relayStatus();
    return {
      ffmpeg, engine: await Promise.resolve(this.engine.status()).catch(() => ({ state: 'error' })),
      // upload relays the Host can use right now (keys included); the workbench words its upload notice from these
      storage: relay.storage, aliyunTemp: relay.aliyun,
      dataRoot: this.dataRoot, jobsDir: this.store.root,
      threads: this.config.threads, platform: process.platform, arch: process.arch, nodeVersion: process.version,
      // Plugin version straight from the package manifest (the Settings footer used to hard-code one).
      version: PLUGIN_VERSION,
      activeJobs: this.active.size, queuedJobs: this.waiting.length,
    };
  }

  /** @returns {Promise<{ storage: boolean, aliyun: boolean }>} */
  async relayStatus() {
    const secrets = this.secrets;
    const fetchImpl = this.pipeline.fetchImpl;
    const cfg = this.config;
    try {
      const url = (/** @type {string} */ id) => chooseUploaders({ sourceUrl: null, provider: { id, input: 'url' }, secrets, fetchImpl, cfg });
      const [own, aliyun] = await Promise.all([url('volcengine'), url('dashscope')]);
      return { storage: own.some((c) => c.kind === 's3'), aliyun: aliyun.some((c) => c.kind === 'dashscope') };
    } catch {
      return { storage: false, aliyun: false };
    }
  }

  /** @returns {Promise<any[]>} */
  async listModels() {
    const out = [];
    for (const [kind, entries] of Object.entries(MODEL_CATALOG)) {
      for (const [id, entry] of Object.entries(entries)) {
        const status = await this.models.status(kind, id);
        const dl = this.modelDownloads[`${kind}/${id}`];
        out.push({ kind, id, label: entry.label, bytes: entrySize(entry), ...status, ...(dl ? { downloading: dl } : {}) });
      }
    }
    return out;
  }

  /** Start a background download; progress is visible through `listModels()`. @param {string} kind @param {string} id */
  async downloadModel(kind, id) {
    if (!MODEL_CATALOG[kind]?.[id]) throw new SttError('model/not-found', `unknown model ${kind}/${id}`);
    const key = `${kind}/${id}`;
    if (this.modelDownloads[key]) return { started: false, progress: this.modelDownloads[key] };
    const controller = new AbortController();
    const progress = { percent: 0, phase: 'probe', file: null, bytes: 0, totalBytes: entrySize(MODEL_CATALOG[kind][id]), startedAt: Date.now() };
    this.modelDownloads[key] = { controller, progress };
    this.models.ensure(kind, id, {
      signal: controller.signal,
      onProgress: (/** @type {any} */ p) => { Object.assign(progress, { percent: p.totalBytes ? p.bytes / p.totalBytes : 0, phase: p.phase, file: p.file, bytes: p.bytes }); this.onChange({ type: 'model-download', kind, id, progress: { ...progress } }); },
    }).then(() => { progress.phase = 'done'; progress.percent = 1; })
      .catch((/** @type {any} */ e) => { progress.phase = e.code === 'job/cancelled' ? 'idle' : 'error'; progress.error = { code: e.code, message: e.message }; })
      .finally(() => { if (progress.phase !== 'error') setTimeout(() => { if (this.modelDownloads[key]?.progress === progress) delete this.modelDownloads[key]; }, 1500); });
    return { started: true, progress };
  }

  /** @param {string} kind @param {string} id */
  async cancelDownload(kind, id) {
    this.modelDownloads[`${kind}/${id}`]?.controller.abort(new SttError('job/cancelled', 'download cancelled'));
    delete this.modelDownloads[`${kind}/${id}`];
  }

  /** Remove a downloaded model from disk. @param {string} kind @param {string} id */
  async removeModel(kind, id) {
    const entry = catalogEntry(kind, id); // unknown kind/id throws instead of falling back to the models root
    await this.cancelDownload(kind, id);
    const modelsRoot = resolve(this.dataRoot, 'models');
    const target = resolve(modelsRoot, entry.dir);
    if (target !== modelsRoot && !target.startsWith(modelsRoot + sep)) {
      throw new SttError('model/not-found', `invalid model dir: ${entry.dir}`);
    }
    await rm(target, { recursive: true, force: true });
  }

  /** Provider list with credential state (never the values). @returns {Promise<any[]>} */
  async listProviders() {
    const out = [];
    for (const id of PROVIDER_IDS) {
      const p = this.providers.get(id);
      if (!p) continue;
      const scope = PROVIDER_SECRET_SCOPE[id];
      const fields = scope ? await this.secrets.fields(scope) : [];
      out.push({
        id, label: p.label ?? PROVIDER_LABELS[id], cloud: Boolean(p.cloud), input: p.input, diarizes: Boolean(p.diarizes), defaultModel: this.providerModel(id),
        credentials: scope ? { scope, configured: SECRET_SCOPES[scope].fields.filter((f) => f.secret).every((f) => fields.includes(f.name)), fields } : { scope: null, configured: true, fields: [] },
      });
    }
    return out;
  }

  /** Configured-or-default model id shown next to a provider in the settings list. @param {string} id */
  providerModel(id) {
    const cfg = this.config.providers?.[id];
    return id === 'whisper' ? this.config.whisperModel : DEFAULT_MODELS[id] ?? cfg?.model ?? null;
  }

  /** Live model list for a cloud provider; vendors without a listing endpoint answer from presets.
   * @param {string} id */
  /** @param {string} id @param {Record<string, string>} [credentials] typed-but-unsaved credential values */
  async listProviderModels(id, credentials) {
    if (!this.providers.has(id)) throw new SttError('provider/unknown', `unknown provider "${id}"`);
    const t0 = Date.now();
    try {
      // No fetchImpl injection: production resolves through directFetch (plain node:https, hard
      // deadline) — the harness bridge can hang past any sane deadline on vendor subdomains.
      const r = await listProviderModels({ id, cfg: this.config.providers?.[id], secrets: this.secrets, credentials });
      await this.logModelListDebug(id, credentials, { ok: true, elapsedMs: Date.now() - t0, fetched: r.fetched, total: r.total, source: r.source, workspace: this.config.providers?.[id]?.workspaceId ?? '' });
      return r;
    } catch (e) {
      await this.logModelListDebug(id, credentials, { ok: false, elapsedMs: Date.now() - t0, code: e.code, message: String(e.message).slice(0, 300), workspace: this.config.providers?.[id]?.workspaceId ?? '' });
      throw e;
    }
  }

  /** Last model-list calls on disk — the one runtime side we CAN observe when the UI misbehaves. */
  async logModelListDebug(id, credentials, result) {
    if (!this.config.debug) return; // same gate as pipeline.logDiarizeDebug
    try {
      const path = join(this.dataRoot, 'model-list-debug.json');
      let log = [];
      try { log = JSON.parse(await readFile(path, 'utf8')); } catch { /* first entry */ }
      log.push({ at: new Date().toISOString(), id, typedKeys: credentials ? Object.keys(credentials) : [], ...result });
      await writeAtomic(path, JSON.stringify(log.slice(-8), null, 1));
    } catch { /* diagnostics must never break the request */ }
  }

  /** Cheap connectivity check: a real authenticated call where one exists without spending quota. @param {string} id */
  async testProvider(id) {
    const p = this.providers.get(id);
    if (!p) throw new SttError('provider/unknown', `unknown provider "${id}"`);
    if (!p.cloud) {
      if (id === 'whisper') await this.models.status('whisper', this.config.whisperModel);
      const engine = await this.engine.ensure(new AbortController().signal);
      return { ok: true, detail: `engine ready on port ${engine.port}` };
    }
    const cfg = this.config.providers[id];
    const fetchImpl = this.pipeline.fetchImpl;
    // Do NOT pass AbortSignal instances into the harness fetch bridge — some bridges
    // validate the realm of the signal and reject it ("signals[0] is not of type AbortSignal").
    // Time out with a plain race instead (shared raceTimeout).
    const PROBE_TIMEOUT_MS = 15000;
    const probeTimeout = (/** @type {Promise<any>} */ p) => raceTimeout(p, PROBE_TIMEOUT_MS, () => new SttError('provider/request-failed', `no response within ${PROBE_TIMEOUT_MS / 1000}s`, { retryable: true }));
    if (id === 'openai') {
      const key = await this.secrets.get('openai', 'apiKey');
      if (!key) throw new SttError('provider/credentials-missing', 'API Key 未设置');
      const res = await probeTimeout(fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/models`, { headers: { authorization: `Bearer ${key}` } }));
      if (!res.ok) throw httpFailure(res.status, `HTTP ${res.status}`);
      return { ok: true, detail: `HTTP ${res.status}` };
    }
    if (id === 'dashscope') {
      const key = await this.secrets.get('dashscope', 'apiKey');
      if (!key) throw new SttError('provider/credentials-missing', 'API Key 未设置');
      // cfg.baseUrl is the bare domain (providers append /api/v1/... themselves) — testProvider must too.
      const dashBase = dashscopeBase(cfg.baseUrl ?? 'https://dashscope.aliyuncs.com');
      const res = await probeTimeout(fetchImpl(`${dashBase}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(cfg.model)}`, { headers: { authorization: `Bearer ${key}` } }));
      if (!res.ok) throw httpFailure(res.status, `HTTP ${res.status}`);
      return { ok: true, detail: `HTTP ${res.status}` };
    }
    if (id === 'volcengine' || id === 'xfyun' || id === 'tencent') {
      // None of these vendors has a side-effect-free authenticated ping; verify credentials are present.
      const scope = PROVIDER_SECRET_SCOPE[id];
      const fields = await this.secrets.fields(scope);
      const missing = SECRET_SCOPES[scope].fields.filter((f) => f.secret && !fields.includes(f.name)).map((f) => f.label);
      if (missing.length) throw new SttError('provider/credentials-missing', `未设置：${missing.join('、')}`);
      return { ok: true, detail: '凭据已设置（该服务商无免费连通性检查，提交任务时验证）' };
    }
    throw new SttError('provider/unknown', `cannot test ${id}`);
  }

  /** Public view of the config (no secrets). @returns {any} */
  publicConfig() { return { ...this.config, providers: { ...this.config.providers }, modelOrigins: this.config.modelOrigins ?? [] }; }

  // ───────────────────────── housekeeping ─────────────────────────

  /** Delete finished jobs and stale uploads older than the configured retention (0 = keep forever). */
  async cleanupRetention() {
    const days = Number(this.config.jobs.retentionDays ?? 0);
    if (!(days > 0)) return { removedJobs: 0, removedUploads: 0 };
    const cutoff = Date.now() - days * 86400000;
    let removedJobs = 0;
    for (const job of (await this.store.list({ limit: 100000 })).jobs) {
      if (TERMINAL_STATES.includes(job.state) && new Date(job.updatedAt ?? job.createdAt).getTime() < cutoff) { await this.store.remove(job.id); removedJobs++; }
    }
    let removedUploads = 0;
    const dir = join(this.dataRoot, 'uploads');
    for (const f of await readdir(dir).catch(() => [])) {
      const p = join(dir, f);
      const s = await stat(p).catch(() => undefined);
      if (s && s.mtimeMs < cutoff) { await rm(p, { force: true }); removedUploads++; }
    }
    if (removedJobs || removedUploads) this.log(`retention: removed ${removedJobs} job(s), ${removedUploads} upload(s)`);
    return { removedJobs, removedUploads };
  }

  /** @param {string} id @param {string} [reason] */
  describeError(id) { return this.get(id).then((/** @type {any} */ j) => j.error); }
}

export { CLOUD_PROVIDERS, ACTIVE_STATES };
