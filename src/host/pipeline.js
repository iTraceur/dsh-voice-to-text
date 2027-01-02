/**
 * Job pipeline: probing → decoding → (diarization) → transcription → merging → exporting. Every
 * phase updates the job record through the store and notifies the change sink.
 */
import { readFile, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { alignSegmentsToTurns, dropEmpty, filterHallucinations, groupSpeakerTurns, mergeAdjacentSentences, renumberSpeakers, sentencesFromWords, smoothTimestamps, splitSentencesAtGaps, withConfidence } from '../shared/align.js';
import { REJUDGE_MIN_SECONDS, rejudgeSegmentsByEmbedding } from '../shared/speaker-refine.js';
import { buildTranscript, refreshTranscript } from '../shared/transcript.js';
import { TERMINAL_STATES } from '../shared/constants.js';
import { writeAtomic } from '../shared/fs.js';
import { decodeToWav, probeMedia } from './ffmpeg.js';
import { isCancellation, SttError, toSttError } from './errors.js';
import { chooseUploaders } from './uploaders.js';
import { embedSpans, localDiarize, resolveEmbeddingModel } from './providers/local-common.js';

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
    // A cancelled re-split is not a failure: keep the pre-existing banner (if any) instead of
    // recording the cancellation as a diarize error.
    ...(err.code === 'job/cancelled' ? {} : { lastDiarizeError: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } }),
  } : r);
}

/** Write-chain guard shared by every terminal-sensitive store.update (progress writes, the
 *  transcribe and re-diarize success writes): once a terminal state — a cancellation or finish
 *  that raced past the pipeline steps — is in, a late write must never overwrite it. */
const skipTerminal = (/** @type {(r: any) => any} */ mutate) => (/** @type {any} */ r) =>
  (TERMINAL_STATES.includes(r.state) ? r : mutate(r));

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
    const record = await this.store.update(jobId, skipTerminal((r) => ({ ...r, state: phase, progress: { phase, percent, ...detail } })));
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
        // Progress writes are fire-and-forget in the providers; swallow failures so a
        // transient record-write error cannot become an unhandled rejection (fatal for the Host).
        onProgress: (ratio, extra) => this.progress(jobId, 'transcribing', ratio, extra).catch(() => {}),
        onPhase: (phase, extra) => this.phase(jobId, phase, extra).catch(() => {}),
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
          const d = await localDiarize({ ...options, language: job.request.language, onProgress: (ratio, extra) => this.progress(jobId, 'diarizing', ratio, extra).catch(() => {}) }, diarizationParams(job, this.config));
          turns = d.turns;
          vadSpans = d.vadSpans;
          mark();
        }
        // Providers that fetch the audio themselves need a public URL.
        if (provider.input === 'url') {
          await this.enter(jobId, 'uploading', timings);
          upload = await this.uploadInput(job, provider, input, wavPath, signal);
          mark();
        }
        signal.throwIfAborted();

        await this.enter(jobId, 'transcribing', timings, turns.length > 0 ? { speakers: countSpeakers(turns) } : {});
        output = await provider.transcribe({ ...options, turns, vadSpans, upload });
        // Debug evidence only: a write failure must not fail the transcription itself.
        await this.debugDump(jobId, 'provider-response.json', output.raw).catch(() => {});
        mark();
      } finally {
        await upload?.cleanup?.().catch(() => {});
      }

      await this.enter(jobId, 'merging', timings);
      let segments = this.merge(output.segments, turns, output.path, provider);
      mark();

      // Sentence-level voiceprint re-judgement: turn windows straddle real speaker turns, so
      // labels derived from them mis-assign whole sentences near the boundaries. Runs for cloud
      // diarisation too — vendor labels get the same review, and a requested speaker count is
      // enforced here (vendors ignore it).
      if (turns.length > 0 || output.diarization) {
        segments = await this.rejudgeAndGroup(jobId, segments, { ...diarizationParams(job, this.config), language: job.request.language }, signal, mark);
      }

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
      const record = await this.store.update(jobId, skipTerminal((r) => ({
        ...r, state: 'done', progress: { phase: 'done', percent: 100 }, error: null, result: { ...result, elapsedMs }, timings, previous: undefined,
      })));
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
          error: { code: err.code, message: err.message, ...(err.details && Object.keys(err.details).length ? { details: err.details } : {}) },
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

  /**
   * Re-embed every sentence and let per-speaker centroids re-judge the labels (see
   * rejudgeSegmentsByEmbedding in shared/speaker-refine.js). Fetches the embedding model and
   * calls the worker /embed endpoint; callers wrap this in try/catch — a failure keeps the
   * incoming labels.
   */
  async rejudgeSegmentSpeakers(jobId, segments, { language, embedding, numSpeakers, maxSpeakers, signal }) {
    // Re-cut each segment at sentence-end marks first (jobs written before the native-
    // punctuation flush fix have whole units stuck to one speaker; re-splitting lets the
    // per-sentence re-judgement actually move the boundary sentence). Desynced text/words
    // fall back to the untouched segment inside sentencesFromWords.
    /** @type {typeof segments} */
    const recut = [];
    for (const s of segments) {
      if (!Array.isArray(s.words) || s.words.length < 4 || !s.text) { recut.push(s); continue; }
      const parts = sentencesFromWords(s.words, s.text);
      if (parts.length <= 1) { recut.push(s); continue; }
      for (const p of parts) {
        recut.push({ ...s, start: p.start, end: p.end, text: p.text, words: p.words, speakerConfidence: undefined });
      }
    }
    // Only long-enough sentences can be re-judged (rejudgeSegmentsByEmbedding's minSeconds); skip
    // the model download when there is nothing it could score. Spans still go out in full — the
    // embedding list arrives parallel to `recut`, so the index math can never desync.
    if (recut.filter((s) => s.end - s.start >= REJUDGE_MIN_SECONDS).length < 2) return segments;
    const { embModel } = await resolveEmbeddingModel(this.models, { embedding, language, config: this.config, signal });
    const e = await embedSpans(this.engine, embModel, this.store.file(jobId, 'audio-16k.wav'), recut.map((s) => ({ start: s.start, end: s.end })), this.config.threads, signal);
    return rejudgeSegmentsByEmbedding(recut, e.embeddings ?? [], { numSpeakers, maxSpeakers });
  }

  /** Debug evidence lands next to the job; gated on config.debug (same gate as service.logModelListDebug). */
  async debugDump(jobId, name, payload) {
    if (!this.config.debug || payload == null) return;
    await writeAtomic(this.store.file(jobId, name), JSON.stringify(payload, null, 2));
  }

  /**
   * Sentence-level voiceprint re-judgement, then turn grouping — shared by the transcribe main
   * path and re-diarization: the (re-run's) turns feed the initial labels, then each sentence's
   * own voiceprint gets the final say. Pure refinement: any failure keeps the incoming labels
   * and lands the cause in diarize-debug.json instead of failing the job. Cancellation is the
   * one exception: it propagates so run() can land the cancelled state instead of 'done'.
   */
  async rejudgeAndGroup(/** @type {string} */ jobId, /** @type {any[]} */ segments, /** @type {any} */ dParams, /** @type {AbortSignal|undefined} */ signal, /** @type {(() => void) | undefined} */ mark) {
    try {
      const refined = await this.rejudgeSegmentSpeakers(jobId, segments, { language: dParams.language, embedding: dParams.embedding, numSpeakers: dParams.numSpeakers, maxSpeakers: dParams.maxSpeakers, signal });
      // With corrected labels in place, fuse caption fragments into readable turn blocks.
      const grouped = groupSpeakerTurns(refined);
      // Success leaves evidence too: an empty file here means the step ran but produced nothing.
      await this.debugDump(jobId, 'diarize-debug.json', { ok: true, at: new Date().toISOString(), blocks: grouped.length, speakers: [...new Set(grouped.map((s) => s.speaker))].length });
      mark?.();
      return grouped;
    } catch (err) {
      const te = toSttError(err, 'internal');
      // Cancellation is not a refinement failure: rethrow it so run() lands the cancelled state.
      // Swallowing it here let a cancelled job march on to 'done' with stale labels (review HIGH-1).
      if (isCancellation(te, signal)) {
        await this.debugDump(jobId, 'diarize-debug.json', { ok: false, cancelled: true, at: new Date().toISOString(), code: te.code, message: te.message }).catch(() => {});
        throw te;
      }
      this.log(`job ${jobId}: sentence-level speaker re-judgement skipped: ${te.message}`);
      // The host log is not always reachable; land the failure next to the job so a support
      // session can read the real cause instead of guessing.
      await this.debugDump(jobId, 'diarize-debug.json', { ok: false, at: new Date().toISOString(), code: te.code, message: te.message, stack: String(err.stack ?? '').split('\n').slice(0, 6) }).catch(() => {});
      return segments;
    }
  }

  /** Merge raw provider segments into the final list. @param {any[]} raw @param {any[]} turns @param {'A'|'A1'|'A2'|'B'|undefined} path @param {{ fragmentGapSeconds?: number }} [provider] */
  merge(raw, turns, path, { fragmentGapSeconds } = {}) {
    let segments = raw.map((s) => ({ ...s }));
    if (path !== 'A' && path !== 'A1' && turns.length > 0) segments = alignSegmentsToTurns(segments, turns);
    segments = filterHallucinations(segments, { phrases: this.config.filters.hallucinationPhrases, repeatLimit: this.config.filters.repeatLimit });
    segments = smoothTimestamps(segments);
    segments = dropEmpty(segments);
    // A long pause inside a punctuated sentence usually marks a speaker handoff the ASR glued
    // together; split there so the voiceprint re-judgement can give the tail its real owner.
    segments = splitSentencesAtGaps(segments, { gapSeconds: 1.0 });
    // VAD cutting shreds sentences on every pause; restore sentence integrity before renumbering.
    // Caption-style output (subtitle fragment chains) arrives in comma fragments with wider gaps
    // between them, so the merge threshold relaxes to at least the provider's `fragmentGapSeconds`.
    const merging = this.config.merging ?? {};
    if (merging.enabled !== false) {
      const gapSeconds = Math.max(merging.gapSeconds ?? 0.8, fragmentGapSeconds ?? 0);
      segments = mergeAdjacentSentences(segments, { ...merging, gapSeconds });
    }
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
        const upload = await relay.uploader.upload(file, job.id, fileName, (sent) => { void this.progress(job.id, 'uploading', size ? sent / size : 0).catch(() => {}); }, signal);
        this.log(`job ${job.id}: uploaded ${size} bytes via ${relay.kind}${upload.key ? ` (key ${upload.key})` : ''}`);
        return { ...upload, fileName, size };
      } catch (/** @type {any} */ e) {
        signal.throwIfAborted();
        if (e?.code === 'job/cancelled' || last) {
          if (!last) failures.push(`${relay.kind}: ${e?.message ?? e}`);
          if (e?.code !== 'job/cancelled') e.details = { ...(e.details ?? {}), relays: [...failures, `${relay.kind}`] };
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
   * Persist `transcript.json` and the alignment inputs needed for re-diarisation. Format files are
   * never written here: download and preview render on demand from transcript.json, so exports
   * always reflect the current settings instead of a snapshot frozen at completion time.
   */
  async export(job, transcript, turns, vadSpans, output) {
    const jobDir = this.store.dir(job.id);
    await writeAtomic(join(jobDir, 'transcript.json'), JSON.stringify(transcript, null, 2));
    if (turns.length > 0 || vadSpans.length > 0) {
      await writeAtomic(join(jobDir, 'alignment.json'), JSON.stringify({ path: output.path ?? 'A', turns, vadSpans, unitSpeakers: output.unitSpeakers ?? [] }));
    }
    return {
      transcriptPath: join(jobDir, 'transcript.json'),
      durationSeconds: transcript.input.durationSeconds,
      segments: transcript.segments.length,
      speakers: transcript.speakers.length,
    };
  }

  /** Options for every renderer; each render() branch picks only the keys it knows. */
  renderOptions() {
    const o = this.config.output;
    return { timestamps: o.timestamps, speakerPrefix: o.srtSpeakerPrefix, generatedAt: new Date().toISOString() };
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
      const dParams = { ...diarizationParams(job, this.config), ...params };
      const d = await localDiarize({
        job, wavPath, signal, config: this.config, engine: this.engine, models: this.models, secrets: this.secrets,
        onProgress: (ratio, extra) => this.progress(job.id, 'diarizing', ratio, extra).catch(() => {}), onPhase: (phase, extra) => this.phase(job.id, phase, extra).catch(() => {}),
        language: job.request.language,
      }, dParams);
      const turns = d.turns;
      let segments = transcript.segments.map((s) => ({ ...s, ambiguous: undefined }));
      if (alignment.path === 'A') {
        // Path A segments carry their unit; re-assign each unit's speaker from the new turns.
        const unitSpeakerTurns = alignment.unitSpeakers.map((u) => speakerForSpan(u, turns));
        segments = segments.map((s) => {
          const pick = unitSpeakerTurns[s.unit] ?? speakerForSpan(s, turns);
          return { ...s, speaker: pick.speaker, ...withConfidence(pick) };
        });
      } else {
        segments = alignSegmentsToTurns(segments, turns);
      }
      segments = segments.map((s, i) => ({ ...s, id: i + 1 }));
      // Same sentence-level re-judgement as the main path: the re-run's turns feed the initial
      // labels, then each sentence's own voiceprint gets the final say.
      segments = await this.rejudgeAndGroup(job.id, segments, { ...dParams, language: job.request.language }, signal);
      const next = refreshTranscript({
        ...transcript, segments,
        diarization: { method: 'pyannote-seg-3-0', embedding: params.embedding ?? this.config.diarization.embeddingModel, threshold: params.threshold ?? this.config.diarization.threshold, numSpeakers: params.numSpeakers ?? null },
      });
      await this.persist(job, next);
      // Remember the parameters that produced this (user-corrected) speaker split so a later
      // re-transcription reuses them instead of falling back to the job's original request /
      // the global defaults and undoing the fix.
      const record = await this.store.update(job.id, skipTerminal((r) => ({
        ...r, state: 'done', progress: { phase: 'done', percent: 100 },
        lastDiarizeError: null, // the stale banner from a previous failed re-split no longer applies
        diarization: {
          threshold: params.threshold ?? this.config.diarization.threshold,
          numSpeakers: params.numSpeakers ?? null,
          embedding: params.embedding ?? this.config.diarization.embeddingModel,
        },
        result: { ...r.result, speakers: next.speakers.length },
      })));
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

  /** Manually reassign whole segments to a speaker (`[{ id, speaker }]`) — the per-sentence
   *  correction for diarization mistakes. Unlike rediarize this is authoritative: the stored
   *  `speakerConfidence` is dropped on edited segments (a human decision has no confidence).
   *  Validation and application live in the module-level helpers (`validateChanges`,
   *  `applyMerges` → `applySplits` → `applyReassigns`, in that order).
   *  @param {string | any} jobOrId @param {{ id: number, speaker: string }[]} changes */
  async reassignSegmentSpeakers(jobOrId, changes) {
    const job = typeof jobOrId === 'string' ? await this.store.get(jobOrId) : jobOrId;
    if (!job) throw new SttError('job/not-found', 'job not found');
    if (!Array.isArray(changes) || changes.length === 0) throw new SttError('job/invalid-state', 'no segment changes given');
    const transcript = await parseStoredJson(this.store.file(job.id, 'transcript.json'), 'transcript.json');
    const byId = validateChanges(transcript, changes);
    const segments = applyReassigns(applySplits(applyMerges(transcript.segments, changes), changes), byId);
    const next = refreshTranscript({ ...transcript, segments });
    await this.persist(job, next);
    // Identity mutate: the transcript was persisted above; this update exists to bump updatedAt
    // and fire onChange so open clients re-read the edited transcript. Do not "simplify" it away.
    const record = await this.store.update(job.id, (r) => ({ ...r }));
    this.onChange(record);
    return { record, transcript: next };
  }

  /** Persist the canonical transcript.json after a manual reassignment; exports re-render on demand. @param {any} job @param {any} transcript */
  async persist(job, transcript) {
    await writeAtomic(this.store.file(job.id, 'transcript.json'), JSON.stringify(transcript, null, 2));
  }
}

function countSpeakers(/** @type {any[]} */ turns) {
  return new Set(turns.map((t) => t.speaker)).size;
}

/**
 * Validate one reassign batch against the stored transcript; returns the speaker override map.
 * Three change kinds: `{id, speaker}` reassignment, `{id, splitAt}` word-boundary split or
 * `{id, splitChar}` character split (for engines without word timestamps), and
 * `{mergeIds: [a, b]}` merge of adjacent segments (the split undo). A merge consumes its two
 * segments, so any other change in the same batch that targets them would be silently dropped —
 * the combination is rejected outright instead.
 */
function validateChanges(/** @type {any} */ transcript, /** @type {any[]} */ changes) {
  const invalid = (/** @type {string} */ msg) => new SttError('job/invalid-state', msg);
  const knownIds = new Set(transcript.segments.map((/** @type {any} */ s) => s.id));
  const mergedIds = new Set(changes.flatMap((/** @type {any} */ c) => (Array.isArray(c.mergeIds) ? c.mergeIds : [])));
  const mergeSeen = new Set(); // merge targets claimed by an earlier entry of this same batch
  const byId = new Map();
  for (const c of changes) {
    if (Array.isArray(c.mergeIds)) {
      const [a, b] = c.mergeIds;
      // Overlapping merges (two entries sharing a segment, or the same pair twice) would make
      // applyMerges dereference a segment the earlier merge already consumed — rejected up front.
      if (mergeSeen.has(a) || mergeSeen.has(b)) throw invalid(`segments ${a}, ${b} overlap another merge in this batch`);
      mergeSeen.add(a);
      mergeSeen.add(b);
      const i = transcript.segments.findIndex((/** @type {any} */ s) => s.id === a);
      if (i < 0 || transcript.segments[i + 1]?.id !== b) throw invalid(`merge requires adjacent segments ${a}, ${b}`);
    } else {
      if (!knownIds.has(c.id)) throw invalid(`unknown segment id ${c.id}`);
      if (mergedIds.has(c.id)) throw invalid(`segment ${c.id} is merged in this batch and cannot also be split or reassigned`);
      if (c.splitAt !== undefined) {
        const ws = transcript.segments.find((/** @type {any} */ s) => s.id === c.id)?.words;
        if (!Array.isArray(ws) || !Number.isInteger(c.splitAt) || c.splitAt < 1 || c.splitAt >= ws.length) throw invalid(`splitAt ${c.splitAt} out of range for segment ${c.id}`);
      } else if (c.splitChar !== undefined) {
        const t = transcript.segments.find((/** @type {any} */ s) => s.id === c.id)?.text;
        const chars = typeof t === 'string' ? [...t] : undefined;
        if (!chars || !Number.isInteger(c.splitChar) || c.splitChar < 1 || c.splitChar >= chars.length) throw invalid(`splitChar ${c.splitChar} out of range for segment ${c.id}`);
      } else {
        if (!transcript.speakers.some((/** @type {any} */ s) => s.id === c.speaker)) throw invalid(`unknown speaker "${c.speaker}"`);
        byId.set(c.id, c.speaker);
      }
    }
  }
  return byId;
}

/** Merge the batch's adjacent pairs (`{mergeIds: [a, b]}`) — the split undo. */
function applyMerges(/** @type {any[]} */ segments, /** @type {any[]} */ changes) {
  for (const c of changes.filter((/** @type {any} */ c) => Array.isArray(c.mergeIds))) {
    const i = segments.findIndex((/** @type {any} */ s) => s.id === c.mergeIds[0]);
    // Defensive depth: validateChanges rejects conflicting merges up front; if a target ever
    // vanished anyway, fail with a proper 4xx instead of dereferencing undefined.
    if (i < 0 || !segments[i + 1]) throw new SttError('job/invalid-state', `merge target ${c.mergeIds[0]} is missing while applying the batch`);
    const a = segments[i]; const b = segments[i + 1];
    const merged = { id: a.id, start: a.start, end: b.end, text: a.text + b.text, speaker: a.speaker };
    if (a.words || b.words) merged.words = [...(a.words ?? []), ...(b.words ?? [])];
    segments = [...segments.slice(0, i), merged, ...segments.slice(i + 2)];
  }
  return segments;
}

/** Split segments per `{id, splitAt}` / `{id, splitChar}`; the right half gets a fresh id. */
function applySplits(/** @type {any[]} */ segments, /** @type {any[]} */ changes) {
  let nextId = Math.max(-1, ...segments.map((/** @type {any} */ s) => s.id)) + 1;
  return segments.flatMap((/** @type {any} */ s) => {
    const c = changes.find((/** @type {any} */ c) => c.id === s.id && (c.splitAt !== undefined || c.splitChar !== undefined));
    if (!c) return [s];
    const half = (/** @type {number} */ id, /** @type {number} */ start, /** @type {number} */ end, /** @type {string} */ text) =>
      ({ id, start, end, text, speaker: s.speaker });
    if (c.splitChar !== undefined) {
      // No word timestamps (subtitle-style cloud engines): split the text at a character index
      // and interpolate the cut time linearly across the segment's own span.
      const chars = [...s.text];
      const cut = c.splitChar;
      const mid = Math.round((s.start + (s.end - s.start) * (cut / chars.length)) * 100) / 100;
      return [half(s.id, s.start, mid, chars.slice(0, cut).join('')), half(nextId++, mid, s.end, chars.slice(cut).join(''))];
    }
    // Word timestamps can be missing (some engines emit bare words); fall back to the segment
    // bounds so halves never end up with undefined start/end (they would render as --:--).
    const ws = s.words;
    const joinText = (/** @type {any[]} */ part) => part.map((/** @type {any} */ w) => w.w).join('');
    const cutEnd = ws[c.splitAt - 1].e ?? ws[c.splitAt].s ?? s.end;
    const cutStart = ws[c.splitAt].s ?? ws[c.splitAt - 1].e ?? s.start;
    return [half(s.id, s.start, cutEnd, joinText(ws.slice(0, c.splitAt))), half(nextId++, cutStart, s.end, joinText(ws.slice(c.splitAt)))];
  });
}

/** Apply the speaker overrides; edited segments drop their stale voiceprint confidence. */
function applyReassigns(/** @type {any[]} */ segments, /** @type {Map<any, any>} */ byId) {
  return segments.map((/** @type {any} */ s) => {
    const speaker = byId.get(s.id);
    return speaker === undefined || speaker === s.speaker ? s : { ...s, speaker, speakerConfidence: undefined };
  });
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
  if (count && count > 0) {
    params.numSpeakers = Math.min(count, d.maxSpeakers);
    // An explicit request is a hard constraint: without capping maxSpeakers the same number,
    // over-split vendors (volcengine emits 6 classes for a 2-person meeting) stay uncorrected.
    params.maxSpeakers = params.numSpeakers;
  } else if (ov.numSpeakers && ov.numSpeakers > 0) params.numSpeakers = Math.min(ov.numSpeakers, d.maxSpeakers);
  return params;
}

function dThreshold(job, config) { return diarizationParams(job, config).threshold; }
function dEmbedding(job, config) { return diarizationParams(job, config).embedding; }

/** Speaker of the turn that overlaps `span` the most, else the nearest turn's speaker in time.
 *  A plain `spk_0` fallback used to inject a phantom speaker that no turn ever mentions.
 *  @param {{start:number,end:number}} span @param {any[]} turns */
/** @returns {{ speaker: string, speakerConfidence?: number }} */
export function speakerForSpan(span, turns) {
  let best;
  let bestOverlap = 0;
  for (const t of turns) {
    const o = Math.min(span.end, t.end) - Math.max(span.start, t.start);
    if (o > bestOverlap) { bestOverlap = o; best = t; }
  }
  if (best) return { speaker: best.speaker, ...withConfidence(best) };
  const mid = (span.start + span.end) / 2;
  let nearest;
  let bestDist = Infinity;
  for (const t of turns) {
    const d = Math.abs((t.start + t.end) / 2 - mid);
    if (d < bestDist) { bestDist = d; nearest = t.speaker; }
  }
  return { speaker: nearest ?? 'spk_0' }; // no turns at all: the single default speaker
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

export { exists as fileExists };
