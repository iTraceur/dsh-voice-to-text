/**
 * Local providers (sherpa-onnx, inside the engine worker):
 *  - whisper: path A, per-unit recognition (≤ 20 s units from VAD ∩ turns)
 *  - paraformer: path A2, longer chunks (≤ 30 s) with char-level timestamps + punctuation model
 *  - sensevoice: path A2, like paraformer but multi-lingual (zh/en/ja/ko/yue) with native punctuation
 * Speaker diarisation is shared (local-common.js `localDiarize`) and driven by the pipeline.
 */
import { buildChunks, buildUnits, withConfidence } from '../../shared/align.js';
import { catalogEntry } from '../../shared/models.js';
import { SttError } from '../errors.js';
import { ensureModels, firstExisting, modelPath, runVad, writeHotwords } from './local-common.js';

/**
 * @typedef {{
 *   job: any, wavPath: string, signal: AbortSignal, config: any, engine: import('../engine.js').EngineClient,
 *   models: import('../model-store.js').ModelStore, media: any, turns: any[], vadSpans: any[],
 *   onProgress: (ratio: number, extra?: Record<string, any>) => Promise<any>, onPhase: (phase: string, extra?: Record<string, any>) => Promise<any>,
 * }} RunOptions
 */

async function vad(o) {
  const dirs = await ensureModels(o.models, [catalogEntry('vad', 'silero')], { onPhase: o.onPhase, signal: o.signal });
  return runVad(o.engine, modelPath(dirs, 'vad', 'silero', 'silero_vad.onnx'), o.wavPath, o.signal, o.config.vad);
}

/** Shared CTC chunk pipeline for the A2 local engines: backfill VAD spans, cut chunks, run /asr on
 *  the engine, return the raw segments plus the engine-reported language. `req` carries the
 *  engine-specific fields (engine name, files, punctModel, hotwords).
 *  @param {RunOptions} o @param {Record<string, any>} req @returns {Promise<{ segments: any[], language?: string }>} */
async function runCtcChunks(o, req) {
  if (!o.vadSpans?.length) o.vadSpans = (await vad(o)).spans;
  const chunks = buildChunks(o.vadSpans, o.turns, { maxSeconds: o.config.chunkMaxSeconds, mergeGapSeconds: 1 });
  if (chunks.length === 0) throw new SttError('env/no-audio-stream', 'no speech was detected in the audio');
  const result = await o.engine.request('/asr', {
    wavPath: o.wavPath, numThreads: o.config.threads, units: chunks, chunkSeconds: 15, ...req,
  }, {
    signal: o.signal,
    onProgress: o.onProgress,
  });
  return { segments: result.segments.map((/** @type {any} */ s) => ({ ...s })), language: result.language };
}

/** @param {{ dataRoot: string }} deps */
export function createWhisperProvider(deps) {
  return {
    id: 'whisper', label: 'Whisper', path: 'A', diarizes: false, cloud: false, input: 'local', vad,
    /** @param {RunOptions} o */
    async transcribe(o) {
      const model = o.job.request.model ?? o.config.whisperModel;
      const language = (o.job.request.language ?? o.config.defaultLanguage ?? '').trim();
      const dirs = await ensureModels(o.models, [catalogEntry('whisper', model)], { onPhase: o.onPhase, signal: o.signal });
      const dir = modelPath(dirs, 'whisper', model);
      if (!o.vadSpans?.length) o.vadSpans = (await vad(o)).spans;
      const units = buildUnits(o.vadSpans, o.turns, { ...o.config.units, durationSeconds: o.media.durationSeconds });
      if (units.length === 0) throw new SttError('env/no-audio-stream', 'no speech was detected in the audio');
      const result = await o.engine.request('/asr', {
        engine: 'whisper',
        files: { encoder: `${dir}/${model}-encoder.int8.onnx`, decoder: `${dir}/${model}-decoder.int8.onnx`, tokens: `${dir}/${model}-tokens.txt` },
        wavPath: o.wavPath, language, pinLanguage: o.config.whisperPinLanguage !== false, numThreads: o.config.threads, units,
      }, {
        signal: o.signal,
        onProgress: o.onProgress,
      });
      const segments = result.segments.map((/** @type {any} */ s, /** @type {number} */ i) => ({ ...s, unit: i }));
      return { segments, provider: 'whisper', model: `whisper-${model}`, language: result.language || language || 'auto', path: 'A', unitSpeakers: units.map((u) => ({ start: u.start, end: u.end, speaker: u.speaker, ...withConfidence(u) })) };
    },
  };
}

/** @param {{ dataRoot: string }} deps */
export function createParaformerProvider(deps) {
  return {
    id: 'paraformer', label: 'Paraformer 中文', path: 'A2', diarizes: false, cloud: false, input: 'local', vad,
    /** @param {RunOptions} o */
    async transcribe(o) {
      const dirs = await ensureModels(o.models, [catalogEntry('paraformer', 'zh-2023-09-14'), catalogEntry('punctuation', 'ct-transformer-zh-en-2024-04-12')], { onPhase: o.onPhase, signal: o.signal });
      const dir = modelPath(dirs, 'paraformer', 'zh-2023-09-14');
      const punctModel = modelPath(dirs, 'punctuation', 'ct-transformer-zh-en-2024-04-12', await firstExisting(modelPath(dirs, 'punctuation', 'ct-transformer-zh-en-2024-04-12'), ['model.int8.onnx', 'model.onnx']));
      const hotwordsFile = await writeHotwords(deps.dataRoot, { ...(o.config.paraformer.hotwords ?? {}), ...(o.job.request.hotwords ?? {}) }, o.config.paraformer.hotwordsScore);
      const { segments } = await runCtcChunks(o, {
        engine: 'paraformer',
        files: { model: `${dir}/model.int8.onnx`, tokens: `${dir}/tokens.txt` },
        punctModel,
        ...(hotwordsFile ? { hotwords: { file: hotwordsFile, modelingUnit: 'cjkchar', bpeVocab: `${dir}/tokens.txt` } } : {}),
      });
      return { segments, provider: 'paraformer', model: 'paraformer-zh-2023-09-14', language: 'zh', path: 'A2' };
    },
  };
}

/** @param {{ dataRoot: string }} deps */
export function createSenseVoiceProvider(deps) {
  return {
    id: 'sensevoice', label: 'SenseVoice 多语', path: 'A2', diarizes: false, cloud: false, input: 'local', vad,
    /** @param {RunOptions} o */
    async transcribe(o) {
      const dirs = await ensureModels(o.models, [catalogEntry('sensevoice', 'small')], { onPhase: o.onPhase, signal: o.signal });
      const dir = modelPath(dirs, 'sensevoice', 'small');
      // SenseVoice prints its own punctuation and number normalisation (ITN), so no punctuator
      // model is needed; the worker strips the <|…|> rich tags it wraps output in.
      const { segments, language } = await runCtcChunks(o, {
        engine: 'sensevoice',
        files: { model: `${dir}/model.int8.onnx`, tokens: `${dir}/tokens.txt` },
      });
      return { segments, provider: 'sensevoice', model: 'sensevoice-small', language: language || 'auto', path: 'A2' };
    },
  };
}
