/**
 * Job pipeline: probing → decoding → (diarization) → transcription → merging → exporting. Every
 * phase updates the job record through the store and notifies the change sink.
 */
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { alignSegmentsToTurns, dropEmpty, filterHallucinations, renumberSpeakers, smoothTimestamps } from '../shared/align.js';
import { render } from '../shared/formats.js';
import { buildTranscript, refreshTranscript } from '../shared/transcript.js';
import { decodeToWav, probeMedia } from './ffmpeg.js';
import { SttError, toSttError } from './errors.js';
import { chooseUploaders } from './uploaders.js';
import { localDiarize, writeAtomic } from './providers/local-common.js';

/** Phase → [from, to] share of the whole job, in percent. */
export const PHASE_RANGE = {
  queued: [0, 0],
  probing: [0, 3],
  decoding: [3, 15],
  downloading: [15, 25],
  uploading: [15, 25],
  diarizing: [25, 35],
  transcribing: [35, 92],
  merging: [92, 96],
  exporting: [96, 100],
  done: [100, 100],
};

/** @param {string} phase @param {number} ratio 0..1 within the phase */
export function phasePercent(phase, ratio) {
  const [from, to] = PHASE_RANGE[phase] ?? [0, 0];
  return Math.round(from + (to - from) * Math.min(1, Math.max(0, ratio)));
}

export const DIARIZATION_LABEL = 'sherpa-onnx pyannote segmentation + embedding';

/** Recovery update map for a failed speaker re-split: back to state=done (re-splits only run on
 *  finished jobs, so the previous transcript stays intact) with the failure recorded in
 *  lastDiarizeError. Guarded on state==='diarizing' so service.pump's last-resort catch stays
 *  idempotent with pipeline.rediarize's own catch. */
export function rediarizeRecovery(/** @type {any} */ err) {
  return (/** @type {any} */ r) => (r.state === 'diarizing' ? {
    ...r,
    cancelRequested: false,
    state: 'done',
    progress: { phase: 'done', percent: 100 },
    error: null,
    lastDiarizeError: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
  } : r);
}

export class Pipeline {
  /**
   * @param {{
   *   dataRoot: string, store: import('./job-store.js').JobStore, models: import('./model-store.js').ModelStore,
   *   engine: import('./engine.js').EngineClient, config: any, spawn: import('./process.js').SpawnFn,
   *   providers: Map<string, any>, resolveFfmpeg: (configured?: string) => Promise<string>, secrets: any,
   *   log: (msg: string, err?: unknown) => void, onChange: (job: any) => void,
   * }} deps
   */
  constructor(deps) {
    this.dataRoot = deps.dataRoot;
    this.store = deps.store;
    this.models = deps.models;
    this.engine = deps.engine;
    this.config = deps.config;
    this.spawn = deps.spawn;
    this.providers = deps.providers;
    this.resolveFfmpeg = deps.resolveFfmpeg;
    this.secrets = deps.secrets;
    this.log = deps.log ?? (() => {});
    this.onChange = deps.onChange ?? (() => {});
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /** Set the phase (ratio 0) and persist. @param {string} jobId @param {string} phase @param {Record<string, any>} [extra] */
  async phase(jobId, phase, extra = {}) {
    const { ratio, ...detail } = extra;
    const percent = phasePercent(phase, ratio ?? 0);
    return this.set(jobId, phase, percent, detail);
  }

  /** Update progress within the current phase. @param {string} jobId @param {string} phase @param {number} ratio @param {Record<string, any>} [extra] */
  async progress(jobId, phase, ratio, extra = {}) {
    return this.set(jobId, phase, phasePercent(phase, ratio), extra);
  }

  async set(jobId, phase, percent, detail) {
    const record = await this.store.update(jobId, (r) => ({ ...r, state: phase, progress: { phase, percent, ...detail } }));
    this.onChange(record);
    return record;
  }

  /** @param {any} job */
  diarizationEnabled(job) {
    return Boolean(job.request.diarization ?? this.config.diarization.enabled);
  }

  /**
   * Run a job to a terminal state. Expected failures never throw: they land in `job.error`.
   * @param {string} jobId
   * @param {AbortSignal} signal
   * @returns {Promise<any>} the final record
   */
  async run(jobId, signal) {
    const startedAt = Date.now();
    /** @type {Record<string, number>} */
    const timings = {};
    let phaseStarted = startedAt;
    const mark = () => { const name = timings.__current; if (name) timings[name] = (timings[name] ?? 0) + (Date.now() - phaseStarted); phaseStarted = Date.now(); };
    try {
      await this.enter(jobId, 'probing', timings);
      const job = await this.store.get(jobId);
      const provider = this.providers.get(job.provider);
      if (!provider) throw new SttError('provider/unknown', `no provider named "${job.provider}"`);
      // Cloud engines send the audio to the vendor, so every job must carry the user's explicit confirmation
      // (`request.cloudConsent`); there is no global switch that could silently allow it.
      if (provider.cloud && !job.request.cloudConsent) {
        throw new SttError('provider/consent-required', 'cloud engines need an explicit confirmation that the audio may be uploaded (request.cloudConsent)');
      }
      const input = await this.resolveInput(job);
      const ffmpeg = await this.resolveFfmpeg(this.config.ffmpegPath);
      const media = await this.probe(ffmpeg, input);
      mark();

      await this.enter(jobId, 'decoding', timings, { durationSeconds: media.durationSeconds });
      const wavPath = this.store.file(jobId, 'audio-16k.wav');
      await decodeToWav(ffmpeg, input, wavPath, {
        spawn: this.spawn, durationSeconds: media.durationSeconds, signal,
        onProgress: (seconds) => { if (media.durationSeconds > 0) void this.progress(jobId, 'decoding', seconds / media.durationSeconds).catch(() => {}); },
      });
      mark();

      const options = {
        job, wavPath, signal, config: this.config, engine: this.engine, models: this.models, secrets: this.secrets, media, inputPath: input,
        startedAt, fetchImpl: this.fetchImpl,
        onProgress: (ratio, extra) => this.progress(jobId, 'transcribing', ratio, extra),
        onPhase: (phase, extra) => this.phase(jobId, phase, extra),
      };
      /** @type {any[]} */
      let turns = [];
      /** @type {any[]} */
      let vadSpans = [];
      /** @type {any} */
      let upload;
      /** @type {any} */
      let output;
      try {
        // Local diarisation runs before recognition unless the engine labels speakers itself (A1).
        if (this.diarizationEnabled(job) && provider.diarizes === false) {
          await this.enter(jobId, 'diarizing', timings);
          const d = await localDiarize({ ...options, language: job.request.language, onProgress: (ratio, extra) => this.progress(jobId, 'diarizing', ratio, extra) }, diarizationParams(job, this.config));
          turns = d.turns;
          vadSpans = d.vadSpans;
          mark();
        }
        // Providers that fetch the audio themselves need a public URL.
        if (provider.input === 'url') {
          await this.enter(jobId, 'uploading', timings);
          upload = job.input.source === 'url' && job.input.url
            ? { url: job.input.url, fileName: job.input.name, cleanup: async () => {} }
            : await this.uploadInput(job, provider, input, wavPath, signal);
          mark();
        }
        signal.throwIfAborted();

        await this.enter(jobId, 'transcribing', timings, turns.length > 0 ? { speakers: countSpeakers(turns) } : {});
        output = await provider.transcribe({ ...options, turns, vadSpans, upload });
        mark();
      } finally {
        await upload?.cleanup?.().catch(() => {});
      }

      await this.enter(jobId, 'merging', timings);
      const segments = this.merge(output.segments, turns, output.path);
      mark();

      await this.enter(jobId, 'exporting', timings);
      const transcript = buildTranscript({
        jobId: job.id,
        createdAt: job.createdAt,
        input: { name: job.input.name, durationSeconds: media.durationSeconds, container: media.container, audioCodec: media.audioCodec },
        engine: {
          provider: output.provider ?? provider.id, model: output.model, language: output.language,
          diarization: turns.length > 0 ? DIARIZATION_LABEL : output.diarization ? output.diarization.method : null, path: output.path ?? provider.path,
        },
        segments,
        diarization: turns.length > 0
          ? { method: 'pyannote-seg-3-0', embedding: dEmbedding(job, this.config), threshold: dThreshold(job, this.config), numSpeakers: job.request.speakerCount ?? null }
          : output.diarization ?? null,
        speakerNames: job.speakerNames ?? {},
      });
      const result = await this.export(job, transcript, turns, vadSpans, output);
      mark();

      const elapsedMs = Date.now() - startedAt;
      delete timings.__current;
      const record = await this.store.update(jobId, (r) => ({
        ...r, state: 'done', progress: { phase: 'done', percent: 100 }, error: null, result: { ...result, elapsedMs }, timings, previous: undefined,
      }));
      await this.cleanupWav(job, true);
      this.onChange(record);
      return record;
    } catch (e) {
      const err = toSttError(e, 'internal');
      const cancelled = signal.aborted && err.code === 'job/cancelled';
      delete timings.__current;
      const record = await this.store.update(jobId, (r) => {
        // A cancelled re-run puts back the transcript it was replacing (the files were never touched).
        if (cancelled && r.previous) return { ...r, state: r.previous.state, progress: r.previous.progress, previous: undefined, cancelRequested: false };
        return {
          ...r,
          state: cancelled ? 'cancelled' : 'failed',
          progress: { phase: cancelled ? 'cancelled' : 'failed', percent: r.progress?.percent ?? 0 },
          error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
          timings,
        };
      });
      if (!cancelled) this.log(`job ${jobId} failed: ${err.code} ${err.message}`, e);
      await this.cleanupWav(record, false);
      this.onChange(record);
      return record;
    }
  }

  async enter(jobId, phase, timings, extra) {
    timings.__current = phase;
    await this.phase(jobId, phase, extra);
  }

  /** Locate the input: an uploaded copy inside the job directory, or the original path given by the caller. @param {any} job */
  async resolveInput(job) {
    const uploaded = this.store.file(job.id, `input${job.input.ext ?? ''}`);
    if (job.input.source === 'upload') {
      if (!(await exists(uploaded))) throw new SttError('upload/invalid-file', 'the uploaded file is missing');
      return uploaded;
    }
    const p = job.input.originalPath;
    if (!p) throw new SttError('upload/invalid-file', 'the job has no input');
    const s = await stat(p).catch(() => undefined);
    if (!s?.isFile()) throw new SttError('upload/invalid-file', `input file not found: ${p}`);
    return p;
  }

  /** @param {string} ffmpeg @param {string} input */
  async probe(ffmpeg, input) {
    const media = await probeMedia(ffmpeg, input, this.spawn);
    const limit = Number(this.config.jobs.maxDurationMinutes) * 60;
    if (media.durationSeconds > limit) {
      throw new SttError('upload/too-long', `the audio is ${Math.round(media.durationSeconds / 60)} minutes long; the limit is ${this.config.jobs.maxDurationMinutes} minutes`);
    }
    return media;
  }

  /** Merge raw provider segments into the final list. @param {any[]} raw @param {any[]} turns @param {'A'|'A1'|'A2'|'B'|undefined} path */
  merge(raw, turns, path) {
    let segments = raw.map((s) => ({ ...s }));
    if (path !== 'A' && path !== 'A1' && turns.length > 0) segments = alignSegmentsToTurns(segments, turns);
    segments = filterHallucinations(segments, { phrases: this.config.filters.hallucinationPhrases, repeatLimit: this.config.filters.repeatLimit });
    segments = smoothTimestamps(segments);
    segments = dropEmpty(segments);
    // Speakers → `spk_0..` in order of first appearance; unlabelled segments share one speaker.
    const labelled = segments.map((s) => ({ ...s, speaker: s.speaker || 'spk_?' }));
    const { renumber } = renumberSpeakers(labelled);
    segments = labelled.map((s) => ({ ...s, speaker: renumber(s.speaker) }));
    return segments.map((s, i) => {
      const { ambiguous, ...rest } = s;
      return { ...rest, id: i + 1, ...(ambiguous ? { ambiguous } : {}) };
    });
  }

  /**
   * Make the audio reachable for URL-based providers: own bucket (S3 compatible) or DashScope temporary OSS.
   * @param {any} job @param {any} provider @param {string} input @param {string} wavPath @param {AbortSignal} signal
   */
  async uploadInput(job, provider, input, wavPath, signal) {
    const srcExt = extname(input).toLowerCase();
    const useOriginal = !provider.accepts?.length || provider.accepts.includes(srcExt);
    const file = useOriginal ? input : wavPath;
    const fileName = `${basename(input, srcExt)}${useOriginal ? srcExt : '.wav'}`;
    const candidates = (await chooseUploaders({ sourceUrl: null, provider, cfg: this.config, secrets: this.secrets, fetchImpl: this.fetchImpl }))
      .filter((/** @type {any} */ c) => c.kind !== 'direct');
    if (candidates.length === 0 || candidates[0].kind === 'none') {
      const hint = provider.id === 'dashscope' ? '阿里云百炼支持其内置的临时存储，也可以配置自有对象存储' : '该引擎只接受文件链接，需要先配置对象存储中转';
      throw new SttError('upload/no-uploader', `${provider.label} needs a publicly reachable audio URL: ${hint} (设置 › 对象存储中转), or submit an audio URL directly`);
    }
    const size = (await stat(file)).size;
    signal.throwIfAborted();
    /** @type {any[]} */
    const failures = [];
    for (const [index, relay] of candidates.entries()) {
      const last = index === candidates.length - 1;
      try {
        const upload = await relay.uploader.upload(file, job.id, fileName, (sent) => { void this.progress(job.id, 'uploading', size ? sent / size : 0).catch(() => {}); });
        this.log(`job ${job.id}: uploaded ${size} bytes via ${relay.kind}${upload.key ? ` (key ${upload.key})` : ''}`);
        return { ...upload, fileName };
      } catch (/** @type {any} */ e) {
        signal.throwIfAborted();
        if (e?.code === 'job/cancelled' || last) {
          if (!last) failures.push(`${relay.kind}: ${e?.message ?? e}`);
          e.details = { ...(e.details ?? {}), relays: [...failures, `${relay.kind}`] };
          throw e;
        }
        failures.push(`${relay.kind}: ${e?.message ?? e}`);
        this.log(`job ${job.id}: relay ${relay.kind} failed, falling back (${failures[failures.length - 1]})`);
      }
    }
    // The loop rethrows on the final relay's failure, so the only way to get here is an empty
    // relay list — a configuration bug, not a transient upload failure.
    throw new SttError('upload/failed', 'no upload relay is configured');
  }

  /**
   * Render every requested format, persist `transcript.json` and the alignment inputs needed for
   * re-diarisation.
   */
  async export(job, transcript, turns, vadSpans, output) {
    const jobDir = this.store.dir(job.id);
    const formats = job.request.formats?.length ? job.request.formats : this.config.output.formats;
    const base = basename(job.input.name || 'transcript').replace(/\.[^.]+$/, '') || 'transcript';
    const outDir = job.request.outputDir || this.config.output.dir || join(this.dataRoot, 'transcripts');
    await mkdir(outDir, { recursive: true });
    /** @type {{ format: string, path: string }[]} */
    const outputs = [];
    for (const format of formats) {
      const text = render(format, transcript, this.renderOptions(format));
      const target = await uniqueTarget(join(outDir, `${base}.${format}`));
      await writeAtomic(target, text);
      await writeAtomic(join(jobDir, `transcript.${format}`), text);
      outputs.push({ format, path: target });
    }
    await writeAtomic(join(jobDir, 'transcript.json'), JSON.stringify(transcript, null, 2));
    if (turns.length > 0 || vadSpans.length > 0) {
      await writeAtomic(join(jobDir, 'alignment.json'), JSON.stringify({ path: output.path ?? 'A', turns, vadSpans, unitSpeakers: output.unitSpeakers ?? [] }));
    }
    return {
      transcriptPath: join(jobDir, 'transcript.json'),
      outputs,
      outputDir: outDir,
      durationSeconds: transcript.input.durationSeconds,
      segments: transcript.segments.length,
      speakers: transcript.speakers.length,
    };
  }

  /** @param {string} format */
  renderOptions(format) {
    const o = this.config.output;
    if (format === 'md') return { timestamps: o.timestamps, generatedAt: new Date().toISOString() };
    if (format === 'srt') return { speakerPrefix: o.srtSpeakerPrefix };
    return {};
  }

  /** Remove the decoded WAV unless it is kept for re-diarisation. @param {any} job @param {boolean} success */
  async cleanupWav(job, success) {
    const keep = this.config.jobs.keepWav;
    const needed = keep === 'always' || (keep === 'auto' && success && this.diarizationEnabled(job));
    if (needed) return;
    await rm(this.store.file(job.id, 'audio-16k.wav'), { force: true });
  }

  /**
   * Re-run diarisation on a finished job with new parameters and re-align the existing segments.
   * @param {any} job @param {{ threshold?: number, numSpeakers?: number, embedding?: string }} params @param {AbortSignal} signal
   */
  /** @param {string | any} jobOrId @param {any} params @param {AbortSignal} [signal] */
  async rediarize(jobOrId, params, signal) {
    const job = typeof jobOrId === 'string' ? await this.store.get(jobOrId) : jobOrId;
    if (!job) throw new SttError('job/not-found', 'job not found');
    // Everything after this point runs inside the try, so a validation failure (missing wav,
    // unreadable stored files, unknown provider — anything that can happen after the record
    // was flipped to 'diarizing') routes through the recovery path instead of wedging the job.
    try {
      const wavPath = this.store.file(job.id, 'audio-16k.wav');
      if (!(await exists(wavPath))) throw new SttError('job/wav-missing', 'the decoded audio for this job was not kept; run the transcription again to change speakers');
      const alignment = await parseStoredJson(this.store.file(job.id, 'alignment.json'), 'alignment.json');
      const transcript = await parseStoredJson(this.store.file(job.id, 'transcript.json'), 'transcript.json');
      const provider = this.providers.get(job.provider);
      if (!provider) throw new SttError('provider/unknown', `no provider named "${job.provider}"`);
      await this.phase(job.id, 'diarizing');
      const d = await localDiarize({
        job, wavPath, signal, config: this.config, engine: this.engine, models: this.models, secrets: this.secrets,
        onProgress: (ratio, extra) => this.progress(job.id, 'diarizing', ratio, extra), onPhase: (phase, extra) => this.phase(job.id, phase, extra),
        language: job.request.language,
      }, { ...diarizationParams(job, this.config), ...params });
      const turns = d.turns;
      let segments = transcript.segments.map((s) => ({ ...s, ambiguous: undefined }));
      if (alignment.path === 'A') {
        // Path A segments carry their unit; re-assign each unit's speaker from the new turns.
        const unitSpeakers = alignment.unitSpeakers.map((u) => speakerForSpan(u, turns));
        segments = segments.map((s) => ({ ...s, speaker: unitSpeakers[s.unit] !== undefined ? unitSpeakers[s.unit] : speakerForSpan(s, turns) }));
      } else {
        segments = alignSegmentsToTurns(segments, turns);
      }
      segments = segments.map((s, i) => ({ ...s, id: i + 1 }));
      const next = refreshTranscript({
        ...transcript, segments,
        diarization: { method: 'pyannote-seg-3-0', embedding: params.embedding ?? this.config.diarization.embeddingModel, threshold: params.threshold ?? this.config.diarization.threshold, numSpeakers: params.numSpeakers ?? null },
      });
      await this.persist(job, next);
      // Remember the parameters that produced this (user-corrected) speaker split so a later
      // re-transcription reuses them instead of falling back to the job's original request /
      // the global defaults and undoing the fix.
      const record = await this.store.update(job.id, (r) => ({
        ...r, state: 'done', progress: { phase: 'done', percent: 100 },
        lastDiarizeError: null, // the stale banner from a previous failed re-split no longer applies
        diarization: {
          threshold: params.threshold ?? this.config.diarization.threshold,
          numSpeakers: params.numSpeakers ?? null,
          embedding: params.embedding ?? this.config.diarization.embeddingModel,
        },
        result: { ...r.result, speakers: next.speakers.length },
      }));
      this.onChange(record);
      return { record, transcript: next };
    } catch (/** @type {any} */ e) {
      // rediarize only ever runs on finished jobs, so the previous transcript is still intact:
      // keep the job in state=done (the reader stays usable) and remember the re-split error for
      // diagnostics. Flipping the job to failed/cancelled here threw away a perfectly good
      // transcript over an optional refinement — and let an app restart mislabel it interrupted.
      const err = toSttError(e, 'internal');
      try {
        const record = await this.store.update(job.id, rediarizeRecovery(err));
        this.onChange(record);
      } catch (persistError) {
        // A failing recovery write must never mask the real error — log it and rethrow `e`.
        this.log(`job ${job.id}: failed to persist the rediarize failure state: ${toSttError(persistError, 'internal').message}`);
      }
      throw err;
    }
  }

  /** @param {any} job @param {Record<string, string>} names speaker id → display name ('' clears) */
  /** @param {string | any} jobOrId @param {Record<string, string>} names */
  async renameSpeakers(jobOrId, names) {
    const job = typeof jobOrId === 'string' ? await this.store.get(jobOrId) : jobOrId;
    if (!job) throw new SttError('job/not-found', 'job not found');
    const transcript = await parseStoredJson(this.store.file(job.id, 'transcript.json'), 'transcript.json');
    const speakers = transcript.speakers.map((/** @type {any} */ s) => {
      if (!(s.id in names)) return s;
      const name = names[s.id]?.trim();
      const { name: _previous, ...rest } = s;
      return name ? { ...rest, name } : rest;
    });
    const next = refreshTranscript({ ...transcript, speakers });
    await this.persist(job, next);
    const stored = Object.fromEntries(Object.entries(names).map(([k, v]) => [k, v.trim()]));
    const record = await this.store.update(job.id, (r) => ({ ...r, speakerNames: { ...(r.speakerNames ?? {}), ...stored } }));
    this.onChange(record);
    return { record, transcript: next };
  }

  /** @param {any} job @param {any} transcript */
  async persist(job, transcript) {
    await writeAtomic(this.store.file(job.id, 'transcript.json'), JSON.stringify(transcript, null, 2));
    for (const f of job.result?.outputs ?? []) {
      const text = render(f.format, transcript, this.renderOptions(f.format));
      await writeAtomic(f.path, text).catch(() => {});
      await writeAtomic(this.store.file(job.id, `transcript.${f.format}`), text);
    }
  }
}

function countSpeakers(/** @type {any[]} */ turns) {
  return new Set(turns.map((t) => t.speaker)).size;
}

export function diarizationParams(/** @type {any} */ job, /** @type {any} */ config) {
  const d = config.diarization;
  const count = job.request?.speakerCount;
  // Overrides persisted by a user-corrected re-diarisation beat the global defaults but lose to
  // explicit per-run options (request.speakerCount) so the UI can still take a different count.
  const ov = job.diarization ?? {};
  const params = {
    threshold: ov.threshold ?? d.threshold,
    maxSpeakers: d.maxSpeakers,
    embedding: ov.embedding ?? d.embeddingModel,
    shortTurnSeconds: d.shortTurnSeconds,
  };
  if (count && count > 0) params.numSpeakers = Math.min(count, d.maxSpeakers);
  else if (ov.numSpeakers && ov.numSpeakers > 0) params.numSpeakers = Math.min(ov.numSpeakers, d.maxSpeakers);
  return params;
}

function dThreshold(job, config) { return diarizationParams(job, config).threshold; }
function dEmbedding(job, config) { return diarizationParams(job, config).embedding; }

/** Speaker of the turn that overlaps `span` the most, else the nearest turn's speaker in time.
 *  A plain `spk_0` fallback used to inject a phantom speaker that no turn ever mentions.
 *  @param {{start:number,end:number}} span @param {any[]} turns */
export function speakerForSpan(span, turns) {
  let best;
  let bestOverlap = 0;
  for (const t of turns) {
    const o = Math.min(span.end, t.end) - Math.max(span.start, t.start);
    if (o > bestOverlap) { bestOverlap = o; best = t.speaker; }
  }
  if (best !== undefined) return best;
  const mid = (span.start + span.end) / 2;
  let nearest;
  let bestDist = Infinity;
  for (const t of turns) {
    const d = Math.abs((t.start + t.end) / 2 - mid);
    if (d < bestDist) { bestDist = d; nearest = t.speaker; }
  }
  return nearest ?? 'spk_0'; // no turns at all: the single default speaker
}

async function exists(/** @type {string} */ p) {
  try { await stat(p); return true; } catch { return false; }
}

/** Parse a stored JSON file, mapping missing or corrupt data to a proper error. @param {string} file @param {string} what @returns {Promise<any>} */
export async function parseStoredJson(file, what) {
  let raw;
  try { raw = await readFile(file, 'utf8'); } catch { throw new SttError('internal/error', `${what} is missing for this job`); }
  try { return JSON.parse(raw); } catch (/** @type {any} */ e) { throw new SttError('internal/error', `${what} is not valid JSON (${e?.message ?? e})`); }
}

/** Reserve a nonexistent path for an exported file via exclusive create (no TOCTOU race between
 *  concurrent jobs writing the same name). @param {string} target */
async function uniqueTarget(target) {
  const ext = extname(target);
  const stem = target.slice(0, -ext.length);
  let candidate = target;
  for (let i = 1; i < 1000; i++) {
    try {
      const fh = await open(candidate, 'wx'); // exclusive create decides the winner
      await fh.close();
      return candidate;
    } catch (/** @type {any} */ e) {
      if (e?.code !== 'EEXIST') throw e;
      candidate = `${stem}-${i + 1}${ext}`;
    }
  }
  return `${stem}-${Date.now()}${ext}`;
}

export { exists as fileExists };
