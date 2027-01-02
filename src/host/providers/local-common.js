/**
 * Shared pieces of the local providers: model installation with progress, VAD, diarisation and
 * hotword file writing.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { mergeAdjacentTurns, normalizeTurns, renumberSpeakers, smoothTurns } from '../../shared/align.js';
import { writeAtomic } from '../../shared/fs.js';
import { limitSpeakers, refineSpeakers } from '../../shared/speaker-refine.js';
import { DEFAULT_DIARIZATION, catalogEntry, modelsForJob } from '../../shared/models.js';
import { isCancellation, SttError } from '../errors.js';

/**
 * Install every model a job needs, reporting download progress through `onPhase('downloading')`.
 * @param {import('../model-store.js').ModelStore} models
 * @param {ReturnType<typeof modelsForJob>} entries
 * @param {{ onPhase?: (phase: string, extra: Record<string, any>) => Promise<any>, signal?: AbortSignal }} [hooks]
 * @returns {Promise<Record<string, string>>} kind/id → directory
 */
export async function ensureModels(models, entries, hooks = {}) {
  /** @type {Record<string, string>} */
  const dirs = {};
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const status = await models.status(entry.kind, entry.id);
    dirs[`${entry.kind}/${entry.id}`] = status.dir;
    if (status.installed) continue;
    const totalBytes = entry.size;
    await models.ensure(entry.kind, entry.id, {
      signal: hooks.signal,
      onProgress: (p) => {
        if (p.phase !== 'download') return;
        const ratio = (p.fileIndex + (p.totalBytes ? p.bytes / p.totalBytes : 0)) / Math.max(1, p.fileCount);
        // Fire-and-forget progress write: a transient failure must never surface as an
        // unhandled rejection (the Host treats those as fatal), so swallow it here.
        void hooks.onPhase?.('downloading', {
          model: entry.label, kind: entry.kind, file: p.file, downloadedBytes: p.bytes, totalBytes: p.totalBytes,
          modelBytes: Math.round(totalBytes * ratio), modelTotalBytes: totalBytes,
        })?.catch(() => {});
      },
    });
    dirs[`${entry.kind}/${entry.id}`] = (await models.status(entry.kind, entry.id)).dir;
  }
  return dirs;
}

/** Resolve the embedding model a diarisation run needs: map the configured preset to a catalog
 *  entry, install it on demand, and return the model path. Shared by the pipeline's per-sentence
 *  speaker re-judgement; callers that batch-install diarisation + embedding entries together
 *  (runDiarization) inline the same three steps instead, to keep one download progress stream. */
export async function resolveEmbeddingModel(models, { embedding, language, config, signal }) {
  const kind = embeddingKindFor(embedding, language, config);
  const embEntry = catalogEntry('embedding', kind);
  const dirs = await ensureModels(models, [embEntry], { signal });
  return { kind, embModel: modelPath(dirs, 'embedding', kind, embEntry.files[0].name) };
}

/**
 * First of `names` that exists as a file in `dir`.
 * @param {string} dir @param {string[]} names @returns {Promise<string>}
 */
export async function firstExisting(dir, names) {
  for (const name of names) {
    if (await stat(join(dir, name)).then((s) => s.isFile(), () => false)) return name;
  }
  throw new SttError('model/missing', `none of ${names.join(', ')} found in ${dir}`);
}

/** @param {Record<string, string>} dirs @param {string} kind @param {string} id @param {...string} files */
export function modelPath(dirs, kind, id, ...files) {
  const dir = dirs[`${kind}/${id}`];
  if (!dir) throw new SttError('model/missing', `model ${kind}/${id} was not installed`);
  return join(dir, ...files);
}

/** Hotword files are content-addressed and outlive their job (concurrent workers share them); prune by mtime so distinct sets don't accumulate forever. */
const HOTWORDS_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Write the hotword list in the format sherpa-onnx reads: one `phrase score` pair per line.
 * @param {string} dataRoot @param {Record<string, number>} hotwords @param {number} defaultScore
 * @returns {Promise<string|undefined>} file path, or undefined when there are no hotwords
 */
export async function writeHotwords(dataRoot, hotwords, defaultScore) {
  const entries = Object.entries(hotwords ?? {}).map(([w, s]) => [w.trim(), Number(s)]).filter(([w]) => w);
  if (entries.length === 0) return undefined;
  const text = entries.map(([w, s]) => `${w} ${Number.isFinite(s) && s > 0 ? s : defaultScore}`).join('\n') + '\n';
  const dir = join(dataRoot, 'hotwords');
  await mkdir(dir, { recursive: true });
  // Content-addressed name + atomic replace: concurrent jobs with different sets cannot clobber
  // each other's file while a worker is building its recognizer from it.
  const name = `${createHash('sha256').update(text).digest('hex').slice(0, 16)}.txt`;
  const path = join(dir, name);
  await writeAtomic(path, text);
  // No natural owner deletes these files (a worker may read them across jobs), so fall back to age.
  const cutoff = Date.now() - HOTWORDS_TTL_MS;
  for (const f of await readdir(dir)) {
    if (f === name) continue;
    const mtime = await stat(join(dir, f)).then((/** @type {import('node:fs').Stats} */ s) => s.mtimeMs, () => 0);
    if (mtime && mtime < cutoff) await rm(join(dir, f), { force: true }).catch(() => {});
  }
  return path;
}

/**
 * Run VAD over the decoded WAV.
 * @param {import('../engine.js').EngineClient} engine
 * @param {string} model silero_vad.onnx path
 * @param {string} wavPath
 * @param {AbortSignal} signal
 */
export async function runVad(engine, model, wavPath, signal, vadConfig) {
  // /vad answers as ndjson (coarse progress lines + one done line); we only need the done line.
  // `vadConfig` is the `vad` config section; the config schema always materialises it with defaults.
  const r = await engine.request('/vad', {
    model, wavPath,
    minSilence: vadConfig.minSilenceSeconds,
    minSpeech: vadConfig.minSpeechSeconds,
    maxSpeech: vadConfig.maxSpeechSeconds,
  }, { signal });
  return { spans: r.spans ?? [], durationSeconds: r.durationSeconds };
}

/** POST a /embed request: one speaker embedding per [start, end] span of the 16 kHz wav.
 *
 * Embedding inference memory scales with span length — a long monologue folded into one turn
 * (162 s in the wild) pushed a single Conv pass past the worker's onnxruntime arena limit and
 * hard-crashed the process (a native abort no JS catch can intercept). Spans longer than
 * `MAX_EMBED_SPAN_SECONDS` are therefore split into chunks and their embeddings merged back to
 * one per input span by duration-weighted mean, which matches the model's own mean-pooling over
 * frames. The returned `embeddings` still correspond one-to-one with the input spans.
 * @type {number}
 */
export const MAX_EMBED_SPAN_SECONDS = 15;

export async function embedSpans(/** @type {{ request(path: string, body: Record<string, unknown>, opts?: Record<string, unknown>): Promise<any> }} */ engine, /** @type {string} */ embModel, /** @type {string} */ wavPath, /** @type {{ start: number, end: number }[]} */ spans, /** @type {number} */ numThreads, /** @type {AbortSignal} */ signal) {
  if (spans.every((s) => s.end - s.start <= MAX_EMBED_SPAN_SECONDS)) {
    return engine.request('/embed', { embModel, wavPath, numThreads, spans }, { signal });
  }
  /** @type {{ span: number, start: number, end: number }[]} */
  const jobs = [];
  spans.forEach((s, i) => {
    let start = s.start;
    while (s.end - start > MAX_EMBED_SPAN_SECONDS) {
      jobs.push({ span: i, start, end: start + MAX_EMBED_SPAN_SECONDS });
      start += MAX_EMBED_SPAN_SECONDS;
    }
    jobs.push({ span: i, start, end: s.end });
  });
  const r = await engine.request('/embed', { embModel, wavPath, numThreads, spans: jobs.map(({ start, end }) => ({ start, end })) }, { signal });
  /** @type {{ sum: number[], weight: number }[]} */
  const acc = spans.map(() => ({ sum: [], weight: 0 }));
  jobs.forEach((j, k) => {
    const vec = r.embeddings[k];
    const weight = j.end - j.start;
    const a = acc[j.span];
    if (a.sum.length === 0) a.sum = Array.from(vec, (v) => v * weight);
    else vec.forEach((v, d) => { a.sum[d] += v * weight; });
    a.weight += weight;
  });
  return { ...r, embeddings: acc.map((a) => a.sum.map((v) => v / a.weight)) };
}

/**
 * Run speaker diarisation (pyannote segmentation + embedding, clustering inside sherpa-onnx).
 * @param {{ engine: import('../engine.js').EngineClient, models: import('../model-store.js').ModelStore, config: any, onPhase?: any, onProgress?: (ratio: number, extra?: Record<string, any>) => void, signal?: AbortSignal, language?: string }} deps
 * @param {string} wavPath
 * @param {{ threshold: number, numSpeakers?: number, maxSpeakers: number, embedding: string, shortTurnSeconds?: number }} params
 */
export async function runDiarization(deps, wavPath, params) {
  const config = deps.config;
  const language = deps.language ?? config.defaultLanguage;
  const kind = embeddingKindFor(params.embedding, language, config);
  const embEntry = catalogEntry('embedding', kind);
  const entries = [catalogEntry('diarization', 'pyannote-seg-3-0'), embEntry];
  const dirs = await ensureModels(deps.models, entries, { onPhase: deps.onPhase, signal: deps.signal });
  const segModel = modelPath(dirs, 'diarization', 'pyannote-seg-3-0', 'model.int8.onnx');
  const embModel = modelPath(dirs, 'embedding', kind, embEntry.files[0].name);
  const r = await deps.engine.request('/diarize', {
    segModel, embModel, wavPath, numThreads: config.threads, numSpeakers: params.numSpeakers, threshold: params.threshold,
  }, {
    signal: deps.signal,
    // The worker streams diarization progress as ndjson; engine.request translates the progress
    // lines into onProgress so long recordings show a moving percentage.
    onProgress: deps.onProgress,
  });
  let turns = smoothTurns(normalizeTurns(r.turns ?? []), { minTurnSeconds: 0.8, shortTurnSeconds: params.shortTurnSeconds ?? DEFAULT_DIARIZATION.shortTurnSeconds });
  if (params.numSpeakers) {
    // Oracle count requested: keep the N most talkative speakers and fold the rest into the nearest kept one.
    turns = limitSpeakers(turns, params.numSpeakers);
  } else if (params.maxSpeakers && new Set(turns.map((t) => t.speaker)).size > params.maxSpeakers) {
    turns = limitSpeakers(turns, params.maxSpeakers);
  }
  const { renumber } = renumberSpeakers(turns);
  turns = turns.map((t) => ({ ...t, speaker: renumber(t.speaker) }));
  // The fold above can leave same-speaker neighbours or nested turns that smoothTurns never saw
  // (it ran on the pre-fold labels); merge them so alignSegmentsToTurns gets a clean timeline.
  turns = mergeAdjacentTurns(turns);
  // Centroid rescoring pass (batch 1b): re-embed each turn and let per-speaker centroids re-judge
  // the labels clustering got wrong (short answers, boundary straddlers), stamping a confidence.
  // Pure refinement — any failure here keeps the clustering result untouched.
  try {
    const e = await embedSpans(deps.engine, embModel, wavPath, turns.map((t) => ({ start: t.start, end: t.end })), config.threads, deps.signal);
    const refined = refineSpeakers(turns, e.embeddings ?? [], { numSpeakers: params.numSpeakers });
    turns = turns.map((t, i) => ({ ...t, speaker: refined.speakers[i], ...(refined.speakerConfidence[i] !== undefined ? { speakerConfidence: refined.speakerConfidence[i] } : {}) }));
  } catch (err) {
    // Cancellation must propagate: the caller lands the terminal state, and swallowing the
    // abort here would let a cancelled job march on as if nothing happened (review HIGH-1).
    if (isCancellation(err, deps.signal)) throw err;
    console.error(`[dsh-voice-to-text] speaker refine skipped: ${/** @type {Error} */ (err)?.message ?? err}`);
  }
  return { turns, embedding: kind, elapsedMs: r.elapsedMs };
}

/**
 * Local speaker diarisation + VAD, shared by every provider (it does not depend on the ASR engine).
 * @param {{ engine: any, models: any, config: any, onPhase?: any, onProgress?: (ratio: number, extra?: Record<string, any>) => void, signal?: AbortSignal, language?: string }} o
 * @param {{ threshold: number, numSpeakers?: number, maxSpeakers: number, embedding: string, shortTurnSeconds?: number }} params
 * @returns {Promise<{ turns: any[], embedding: string, elapsedMs: number, vadSpans: any[] }>}
 */
export async function localDiarize(o, params) {
  const r = await runDiarization(o, o.wavPath, params);
  const dirs = await ensureModels(o.models, [catalogEntry('vad', 'silero')], { onPhase: o.onPhase, signal: o.signal });
  r.vadSpans = (await runVad(o.engine, modelPath(dirs, 'vad', 'silero', 'silero_vad.onnx'), o.wavPath, o.signal, o.config.vad)).spans;
  return r;
}

export { catalogEntry };

/** Auto embedding-model kind: Chinese (or unknown, since Chinese recordings are the primary use case) uses ERes2Net, every other language uses TitaNet. */
export function embeddingKindFor(/** @type {string|undefined} */ embedding, /** @type {string|undefined} */ language, /** @type {any} */ config) {
  const lang = language ?? config?.defaultLanguage;
  return embedding === 'auto' || embedding === undefined ? (!lang || /zh|cn|chinese|中文/i.test(lang) ? 'zh' : 'en') : embedding;
}
