/**
 * Shared pieces of the local providers: model installation with progress, VAD, diarisation and
 * hotword file writing.
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeTurns, renumberSpeakers, smoothTurns } from '../../shared/align.js';
import { DEFAULT_DIARIZATION, catalogEntry, modelsForJob } from '../../shared/models.js';
import { SttError } from '../errors.js';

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
        void hooks.onPhase?.('downloading', {
          model: entry.label, file: p.file, downloadedBytes: p.bytes, totalBytes: p.totalBytes,
          modelBytes: Math.round(totalBytes * ratio), modelTotalBytes: totalBytes,
        });
      },
    });
    dirs[`${entry.kind}/${entry.id}`] = (await models.status(entry.kind, entry.id)).dir;
  }
  return dirs;
}

/** @param {Record<string, string>} dirs @param {string} kind @param {string} id @param {...string} files */
/** Names of the files that exist in `dir`, in the given order. @param {string} dir @param {string[]} names */
export async function firstExisting(dir, names) {
  const out = [];
  for (const name of names) {
    const ok = await stat(join(dir, name)).then((s) => s.isFile(), () => false);
    if (ok) out.push(name);
  }
  if (out.length === 0) throw new SttError('model/missing', `none of ${names.join(', ')} found in ${dir}`);
  return out;
}

export function modelPath(dirs, kind, id, ...files) {
  const dir = dirs[`${kind}/${id}`];
  if (!dir) throw new SttError('model/missing', `model ${kind}/${id} was not installed`);
  return join(dir, ...files);
}

/**
 * Write the hotword list in the format sherpa-onnx reads: one `phrase score` pair per line.
 * @param {string} dataRoot @param {Record<string, number>} hotwords @param {number} defaultScore
 * @returns {Promise<string|undefined>} file path, or undefined when there are no hotwords
 */
export async function writeHotwords(dataRoot, hotwords, defaultScore) {
  const entries = Object.entries(hotwords ?? {}).map(([w, s]) => [w.trim(), Number(s)]).filter(([w]) => w);
  if (entries.length === 0) return undefined;
  const dir = join(dataRoot, 'hotwords');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'paraformer-hotwords.txt');
  await writeFile(path, entries.map(([w, s]) => `${w} ${Number.isFinite(s) && s > 0 ? s : defaultScore}`).join('\n') + '\n');
  return path;
}

/**
 * Run VAD over the decoded WAV.
 * @param {import('../engine.js').EngineClient} engine
 * @param {string} model silero_vad.onnx path
 * @param {string} wavPath
 * @param {AbortSignal} signal
 */
export async function runVad(engine, model, wavPath, signal) {
  // /vad answers as ndjson (coarse progress lines + one done line); we only need the done line.
  const r = await engine.request('/vad', { model, wavPath }, { signal });
  return { spans: r.spans ?? [], durationSeconds: r.durationSeconds };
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
  // Auto: Chinese (or an unknown language, since Chinese recordings are the primary use case) uses the
  // 3D-Speaker ERes2Net model; every other language uses TitaNet.
  const kind = params.embedding === 'auto' ? (!language || /zh|cn|chinese|中文/i.test(language) ? 'zh' : 'en') : params.embedding;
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
  r.vadSpans = (await runVad(o.engine, modelPath(dirs, 'vad', 'silero', 'silero_vad.onnx'), o.wavPath, o.signal)).spans;
  return r;
}

/** Keep the `n` speakers with the most speech time; reassign the others to the temporally nearest kept speaker. */
function limitSpeakers(/** @type {{start:number,end:number,speaker:string}[]} */ turns, /** @type {number} */ n) {
  const totals = new Map();
  for (const t of turns) totals.set(t.speaker, (totals.get(t.speaker) ?? 0) + (t.end - t.start));
  const kept = new Set([...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([s]) => s));
  if (kept.size === 0) return turns;
  const centroids = new Map();
  for (const [s, total] of totals) if (kept.has(s)) centroids.set(s, { sum: 0, total });
  for (const t of turns) {
    const c = centroids.get(t.speaker);
    if (c) c.sum += ((t.start + t.end) / 2) * (t.end - t.start);
  }
  const center = (/** @type {string} */ s) => { const c = centroids.get(s); return c && c.total ? c.sum / c.total : 0; };
  return turns.map((t) => (kept.has(t.speaker) ? t : { ...t, speaker: nearest(t, kept, center) }));
}

function nearest(/** @type {{start:number,end:number}} */ t, /** @type {Set<string>} */ kept, /** @type {(s: string) => number} */ center) {
  const mid = (t.start + t.end) / 2;
  let best = 'spk_0';
  let bestDist = Infinity;
  for (const s of kept) {
    const d = Math.abs(center(s) - mid);
    if (d < bestDist) { bestDist = d; best = s; }
  }
  return best;
}

export { catalogEntry };
