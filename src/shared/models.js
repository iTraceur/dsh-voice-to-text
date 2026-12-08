/**
 * Model catalog: every downloadable model file with its Hugging Face repository path and exact
 * size, so the Host can verify an install and the UI can show download sizes before starting.
 *
 * File entry shape:
 * - `repo` + `name` + optional `rev` → downloaded from `${origin}/${repo}/resolve/${rev|main}/${name}`
 * - `archive` + `members`   → a `.tar.bz2` (GitHub release) extracted with the system `tar`
 * - `size`                  → expected byte length (verified after download); `sha256` when known
 */

/** Hugging Face-compatible origins, probed concurrently; the first to answer 2xx wins. */
import { SttError } from './errors.js';

export const DEFAULT_DIARIZATION = Object.freeze({ threshold: 0.5, shortTurnSeconds: 1.5 });

export const MODEL_ORIGINS = ['https://modelscope.cn', 'https://huggingface.co', 'https://hf-mirror.com'];

const hf = (repo, name, size, extra = {}) => ({ repo: `csukuangfj/${repo}`, name, size, ...extra });

/**
 * Single source of truth for speaker-embedding model options. Every UI select (settings page,
 * rediarize dialog) renders from this list, so adding an entry to MODEL_CATALOG.embedding plus
 * one line here is all it takes — there is no second hand-written options array to fall out of sync.
 * `zh-v2` etc. must exist in MODEL_CATALOG.embedding and EMBEDDING_FILES (local-common.js).
 */
export const EMBEDDING_OPTIONS = [
  { value: 'auto', labelKey: 'common.auto' },
  { value: 'zh', labelKey: 'emb.zh' },
  { value: 'zh-v2', labelKey: 'emb.zhV2' },
  { value: 'en', labelKey: 'emb.en' },
];

/** @type {Record<string, Record<string, { dir: string, label: string, files: object[] }>>} */
export const MODEL_CATALOG = {
  whisper: {
    tiny: { dir: 'whisper-tiny-int8', label: 'Whisper tiny · int8', files: [hf('sherpa-onnx-whisper-tiny', 'tiny-encoder.int8.onnx', 12937772, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-tiny' } }), hf('sherpa-onnx-whisper-tiny', 'tiny-decoder.int8.onnx', 89855401, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-tiny' } }), hf('sherpa-onnx-whisper-tiny', 'tiny-tokens.txt', undefined, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-tiny' } })] },
    base: { dir: 'whisper-base-int8', label: 'Whisper base · int8', files: [hf('sherpa-onnx-whisper-base', 'base-encoder.int8.onnx', 29120534, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-base' } }), hf('sherpa-onnx-whisper-base', 'base-decoder.int8.onnx', 130672026, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-base' } }), hf('sherpa-onnx-whisper-base', 'base-tokens.txt', undefined, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-base' } })] },
    small: { dir: 'whisper-small-int8', label: 'Whisper small · int8', files: [hf('sherpa-onnx-whisper-small', 'small-encoder.int8.onnx', 112442483, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-small' } }), hf('sherpa-onnx-whisper-small', 'small-decoder.int8.onnx', 262226114, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-small' } }), hf('sherpa-onnx-whisper-small', 'small-tokens.txt', undefined, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-small' } })] },
    medium: { dir: 'whisper-medium-int8', label: 'Whisper medium · int8', files: [hf('sherpa-onnx-whisper-medium', 'medium-encoder.int8.onnx', 374196283, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-medium' } }), hf('sherpa-onnx-whisper-medium', 'medium-decoder.int8.onnx', 571059257, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-medium' } }), hf('sherpa-onnx-whisper-medium', 'medium-tokens.txt', undefined, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-medium' } })] },
    'large-v3': { dir: 'whisper-large-v3-int8', label: 'Whisper large-v3 · int8', files: [hf('sherpa-onnx-whisper-large-v3', 'large-v3-encoder.int8.onnx', 766671985, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-large-v3' } }), hf('sherpa-onnx-whisper-large-v3', 'large-v3-decoder.int8.onnx', 1008265203, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-large-v3' } }), hf('sherpa-onnx-whisper-large-v3', 'large-v3-tokens.txt', undefined, { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-large-v3' } })] },
  },
  paraformer: {
    'zh-2023-09-14': { dir: 'paraformer-zh-2023-09-14', label: 'Paraformer zh · int8 (2023-09-14)', files: [hf('sherpa-onnx-paraformer-zh-2023-09-14', 'model.int8.onnx', 243371218, { ms: { repo: 'pengzhendong/sherpa-onnx-paraformer-zh', size: 227330205 } }), hf('sherpa-onnx-paraformer-zh-2023-09-14', 'tokens.txt', undefined, { ms: { repo: 'pengzhendong/sherpa-onnx-paraformer-zh' } })] },
  },
  punctuation: {
    'ct-transformer-zh-en-2024-04-12': {
      dir: 'punct-ct-transformer-zh-en-int8',
      label: 'CT-Transformer punctuation zh+en · int8',
      files: [
        {
          // Primary: the int8 archive on GitHub (65 MB). Fallback: the fp32 file on Hugging Face (294 MB) when GitHub is slow or blocked.
          name: 'model.int8.onnx',
          archive: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2',
          size: 64717756,
          members: { 'model.int8.onnx': 'model.int8.onnx', 'tokens.json': 'tokens.json' },
          alt: { repo: 'csukuangfj/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12', name: 'model.onnx', as: 'model.onnx', size: 294372519 },
          msAlt: { repo: 'pengzhendong/punct-ct-transformer-zh-en', name: 'model.onnx', as: 'model.onnx', size: 294372519 },
        },
        hf('sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12', 'tokens.json', 4207480, { ms: { repo: 'pengzhendong/punct-ct-transformer-zh-en' } }),
      ],
    },
  },
  diarization: {
    'pyannote-seg-3-0': { dir: 'diar-pyannote-seg-3-0', label: 'pyannote segmentation 3.0 · int8', files: [hf('sherpa-onnx-pyannote-segmentation-3-0', 'model.int8.onnx', 1540506, { ms: { repo: 'pengzhendong/sherpa-onnx-pyannote-segmentation-3-0' } })] },
  },
  embedding: {
    zh: { dir: 'emb-eres2net-zh-cn', label: '3D-Speaker ERES2Net zh-cn', files: [hf('speaker-embedding-models', '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx', 39593762)] },
    'zh-v2': { dir: 'emb-eres2netv2-zh-cn', label: '3D-Speaker ERes2NetV2 zh-cn', files: [hf('speaker-embedding-models', '3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx', 71441527)] },
    en: { dir: 'emb-titanet-en', label: 'NeMo TitaNet en (small)', files: [hf('speaker-embedding-models', 'nemo_en_titanet_small.onnx', 40257283)] },
  },
  vad: {
    silero: {
      dir: 'silero-vad',
      label: 'Silero VAD v4',
      files: [hf('vad', 'silero_vad.onnx', 1807522, { rev: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc', sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28', ms: { repo: 'pengzhendong/silero-vad', name: 'v4/silero_vad.onnx' } })],
    },
  },
};

/** Default model per engine, as chosen during design review. */
export const DEFAULT_MODELS = {
  whisper: 'small',
  paraformer: 'zh-2023-09-14',
  punctuation: 'ct-transformer-zh-en-2024-04-12',
  diarization: 'pyannote-seg-3-0',
  embedding: 'zh',
  vad: 'silero',
};

/**
 * Models a job needs, in download order.
 * @param {{ provider: string, diarization: boolean, language: string }} params
 * @returns {{ kind: string, id: string }[]}
 */
export function modelsForJob(params) {
  const list = [{ kind: 'vad', id: DEFAULT_MODELS.vad }];
  if (params.provider === 'paraformer') {
    list.push({ kind: 'paraformer', id: DEFAULT_MODELS.paraformer });
    list.push({ kind: 'punctuation', id: DEFAULT_MODELS.punctuation });
  } else {
    list.push({ kind: 'whisper', id: params.whisperModel ?? DEFAULT_MODELS.whisper });
  }
  if (params.diarization) {
    list.push({ kind: 'diarization', id: DEFAULT_MODELS.diarization });
    list.push({ kind: 'embedding', id: /^zh|cn|chinese/i.test(params.language ?? '') ? 'zh' : 'en' });
  }
  return list;
}

/** Total download bytes for a catalog entry. @param {{ files: object[] }} entry */
export function entrySize(entry) {
  return entry.files.reduce((sum, f) => sum + (f.size ?? 0), 0);
}

/** A catalog entry as the installer likes it (`{ kind, id, dir, label, files, size }`), or a descriptive error. @param {string} kind @param {string} id */
export function catalogEntry(kind, id) {
  const entry = MODEL_CATALOG[kind]?.[id];
  if (!entry) throw new SttError('model/not-found', `unknown model: ${kind}/${id}`);
  return { kind, id, ...entry, size: entrySize(entry) };
}

/* ───────────────────────── cloud provider models ───────────────────────── */

/** Curated transcription models per cloud provider. The settings UI merges these with whatever the provider
 *  lists live (`src/host/provider-models.js`), so a stale or partial preset never blocks a newer model id. */
export const PROVIDER_MODEL_PRESETS = Object.freeze({
  openai: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe-diarize', 'whisper-1'],
  dashscope: ['paraformer-v2', 'fun-asr', 'qwen-audio-3.1-asr-flash-filetrans', 'qwen-audio-3.0-asr-flash-filetrans', 'qwen3-asr-flash-filetrans', 'paraformer-8k-v2'],
  volcengine: ['bigmodel', 'seed-asr'],
  xfyun: [],
});

/** Whether the provider exposes a model-listing endpoint the plugin knows how to read. @param {string} id */
export function providerModelListSupported(id) {
  return id === 'openai' || id === 'dashscope';
}
