/**
 * Model catalog: every downloadable model file with its Hugging Face repository path and exact
 * size, so the Host can verify an install and the UI can show download sizes before starting.
 *
 * File entry shape:
 * - `repo` + `name` + `rev` (pinned HF commit) → downloaded from `${origin}/${repo}/resolve/${rev}/${name}`
 * - `archive` + `members`   → a `.tar.bz2` (GitHub release tag) extracted with the system `tar`
 * - `size` + `sha256`       → expected byte length and content hash, verified on every download
 *
 * Supply-chain pinning: every source (HF, mirrors, GitHub releases) is pinned to an exact
 * `sha256`; HF sources additionally to a commit `rev`. Mirror hashes were captured from the
 * HF/ModelScope APIs on 2026-12-08 — re-pin them whenever bumping a model version. Existing
 * installs stay valid (status checks size only); fresh downloads are hash-verified, so a
 * tampered or drifted mirror fails as model/checksum-mismatch instead of installing.
 */

/** Hugging Face-compatible origins, probed concurrently; the first to answer 2xx wins. All are https-enforced by the model store. */
import { SttError } from './errors.js';

export const DEFAULT_DIARIZATION = Object.freeze({ threshold: 0.5, shortTurnSeconds: 1.5 });

/** UI + schema bounds for diarization fields, shared by the config schema (config.js) and the client fields (components.jsx). */
export const DIARIZATION_RANGES = Object.freeze({
  threshold: { min: 0.3, max: 0.9, step: 0.01 },
  shortTurnSeconds: { min: 0, max: 5, step: 0.1 },
  maxSpeakers: { min: 1, max: 50 },
});

export const MODEL_ORIGINS = ['https://modelscope.cn', 'https://huggingface.co', 'https://hf-mirror.com'];

/** Catalog file from a csukuangfj Hugging Face repo, with its pinned integrity data. */
const hf = (repo, name, size, sha256, rev, extra = {}) => ({ repo: `csukuangfj/${repo}`, name, size, sha256, rev, ...extra });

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
    tiny: { dir: 'whisper-tiny-int8', label: 'Whisper tiny · int8', files: [hf('sherpa-onnx-whisper-tiny', 'tiny-encoder.int8.onnx', 12937772, 'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434', '65176e2deb88badc814a94058666cadccc29b61c', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-tiny' } }), hf('sherpa-onnx-whisper-tiny', 'tiny-decoder.int8.onnx', 89855401, 'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925', '65176e2deb88badc814a94058666cadccc29b61c', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-tiny' } }), hf('sherpa-onnx-whisper-tiny', 'tiny-tokens.txt', 816730, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', '65176e2deb88badc814a94058666cadccc29b61c', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-tiny' } })] },
    base: { dir: 'whisper-base-int8', label: 'Whisper base · int8', files: [
      // The modelscope mirror of the base encoder was re-quantized upstream: identical size, different
      // bytes — it needs its own pinned sha256 instead of inheriting the HF one.
      hf('sherpa-onnx-whisper-base', 'base-encoder.int8.onnx', 29120534, '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11', 'bb53ee204431c90d314c1cc08d28d23e5b7927cc', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-base', sha256: '8dd58f75cfe74a7eb01bf0379c560d5c93c374f731f21e397e1a3c60b1e5747f' } }),
      hf('sherpa-onnx-whisper-base', 'base-decoder.int8.onnx', 130672026, '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d', 'bb53ee204431c90d314c1cc08d28d23e5b7927cc', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-base' } }),
      hf('sherpa-onnx-whisper-base', 'base-tokens.txt', 816730, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', 'bb53ee204431c90d314c1cc08d28d23e5b7927cc', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-base' } }),
    ] },
    small: { dir: 'whisper-small-int8', label: 'Whisper small · int8', files: [hf('sherpa-onnx-whisper-small', 'small-encoder.int8.onnx', 112442483, '4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9', '8f3c18b358db4d1f2fc1eae49d75cd20989e4309', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-small' } }), hf('sherpa-onnx-whisper-small', 'small-decoder.int8.onnx', 262226114, 'acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee', '8f3c18b358db4d1f2fc1eae49d75cd20989e4309', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-small' } }), hf('sherpa-onnx-whisper-small', 'small-tokens.txt', 816730, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', '8f3c18b358db4d1f2fc1eae49d75cd20989e4309', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-small' } })] },
    medium: { dir: 'whisper-medium-int8', label: 'Whisper medium · int8', files: [hf('sherpa-onnx-whisper-medium', 'medium-encoder.int8.onnx', 374196283, '1c54582b4d829de0089f6cb63bbbdb3bf7555398bacaf855fbecf1a84dfd193e', '8c31d28503847560985df21f90e14f0c736e075e', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-medium' } }), hf('sherpa-onnx-whisper-medium', 'medium-decoder.int8.onnx', 571059257, '595d00a338a365a7bfa0ca7f296cabc639583bef770ab6130df90f49a6412747', '8c31d28503847560985df21f90e14f0c736e075e', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-medium' } }), hf('sherpa-onnx-whisper-medium', 'medium-tokens.txt', 816730, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', '8c31d28503847560985df21f90e14f0c736e075e', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-medium' } })] },
    'large-v3': { dir: 'whisper-large-v3-int8', label: 'Whisper large-v3 · int8', files: [hf('sherpa-onnx-whisper-large-v3', 'large-v3-encoder.int8.onnx', 766671985, 'd531cf17248acc43e8c09b472a0877055e770877857a5332fc1304b36534ec85', '2a6507094dd6020d939d78e3f1834a1d06267fca', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-large-v3' } }), hf('sherpa-onnx-whisper-large-v3', 'large-v3-decoder.int8.onnx', 1008265203, 'ebc6bfd88e162a46cb3edee8a7e727e1dcbc65cabecb19e2573695e4d495e1af', '2a6507094dd6020d939d78e3f1834a1d06267fca', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-large-v3' } }), hf('sherpa-onnx-whisper-large-v3', 'large-v3-tokens.txt', 816730, 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126', '2a6507094dd6020d939d78e3f1834a1d06267fca', { ms: { repo: 'pengzhendong/sherpa-onnx-whisper-large-v3' } })] },
  },
  paraformer: {
    // The modelscope mirror ships different builds of both files (own sha256+size pinned from the mirror).
    'zh-2023-09-14': { dir: 'paraformer-zh-2023-09-14', label: 'Paraformer zh · int8 (2023-09-14)', files: [hf('sherpa-onnx-paraformer-zh-2023-09-14', 'model.int8.onnx', 243371218, 'f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945', 'def027084691107096b5ebba69785756d63de6c5', { ms: { repo: 'pengzhendong/sherpa-onnx-paraformer-zh', size: 227330205, sha256: '90bc03034ae1bef9575f8cc798cd1519c8be8aa9e8b458a033e32017ff4d584c' } }), hf('sherpa-onnx-paraformer-zh-2023-09-14', 'tokens.txt', 75756, '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6', 'def027084691107096b5ebba69785756d63de6c5', { ms: { repo: 'pengzhendong/sherpa-onnx-paraformer-zh', size: 75354, sha256: '6c0e3b35cece259829e6cb5b8d90d13db88f61ea3a2953d11898e4b2bfd7a2e2' } })] },
  },
  sensevoice: {
    // SenseVoice-Small: CTC, zh/en/ja/ko/yue, token-level timestamps, inverse-text normalization in
    // the 2024-07-17 export. No ModelScope mirror exists for this repo (checked 2026-12-13), so it
    // downloads from the two HF origins only (hf-mirror.com covers slow HF links). Sizes/hashes
    // measured from the pinned rev.
    small: { dir: 'sensevoice-small-int8', label: 'SenseVoice small · int8 (zh/en/ja/ko/yue)', files: [hf('sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17', 'model.int8.onnx', 239233841, 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51', '2365baeacb507f821a0c8120fcee3d484dba7a07'), hf('sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17', 'tokens.txt', 315894, 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc', '2365baeacb507f821a0c8120fcee3d484dba7a07')] },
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
          sha256: 'c0d5aa5f8eeb686032345e180bedf39319dc2e0556781c6264bcadba8328a6e1',
          members: { 'model.int8.onnx': 'model.int8.onnx', 'tokens.json': 'tokens.json' },
          alt: { repo: 'csukuangfj/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12', name: 'model.onnx', as: 'model.onnx', size: 294372519, rev: '432aeba669265e7aeb06b9359753419683b38597', sha256: 'e93593a6dbd69a07f8734ef269dbe861a379755f8d1c8354719432116f2c44bd' },
          msAlt: { repo: 'pengzhendong/punct-ct-transformer-zh-en', name: 'model.onnx', as: 'model.onnx', size: 294372519, sha256: 'e93593a6dbd69a07f8734ef269dbe861a379755f8d1c8354719432116f2c44bd' },
        },
        hf('sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12', 'tokens.json', 4207480, 'c960ab87bccea4aa15cf49a59f71973c2c330b46668048cd8da253749ec71ee3', '432aeba669265e7aeb06b9359753419683b38597', { ms: { repo: 'pengzhendong/punct-ct-transformer-zh-en' } }),
      ],
    },
  },
  diarization: {
    'pyannote-seg-3-0': { dir: 'diar-pyannote-seg-3-0', label: 'pyannote segmentation 3.0 · int8', files: [hf('sherpa-onnx-pyannote-segmentation-3-0', 'model.int8.onnx', 1540506, 'd582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d', '9403a6902bb58e3d5ae8c7e77c3422de279db2e0')] },
  },
  embedding: {
    zh: { dir: 'emb-eres2net-zh-cn', label: '3D-Speaker ERES2Net zh-cn', files: [hf('speaker-embedding-models', '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx', 39593762, 'f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498', '7829dca2f727a909e19d85983779c16db91a8f98')] },
    'zh-v2': { dir: 'emb-eres2netv2-zh-cn', label: '3D-Speaker ERes2NetV2 zh-cn', files: [hf('speaker-embedding-models', '3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx', 71441527, 'eda0bf86422a9725a3523d5a1d3d75dedf340664e0ba65cfc1c7b2a78b6cf0b5', '7829dca2f727a909e19d85983779c16db91a8f98')] },
    en: { dir: 'emb-titanet-en', label: 'NeMo TitaNet en (small)', files: [hf('speaker-embedding-models', 'nemo_en_titanet_small.onnx', 40257283, 'ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e', '7829dca2f727a909e19d85983779c16db91a8f98')] },
  },
  vad: {
    silero: {
      dir: 'silero-vad',
      label: 'Silero VAD v4',
      files: [hf('vad', 'silero_vad.onnx', 1807522, 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28', 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc', { ms: { repo: 'pengzhendong/silero-vad', name: 'v4/silero_vad.onnx' } })],
    },
  },
};

/** Default model per engine, as chosen during design review. */
export const DEFAULT_MODELS = {
  whisper: 'small',
  paraformer: 'zh-2023-09-14',
  sensevoice: 'small',
  punctuation: 'ct-transformer-zh-en-2024-04-12',
  diarization: 'pyannote-seg-3-0',
  embedding: 'zh',
  vad: 'silero',
};

/**
 * Models a job needs, in download order.
 * @param {{ provider: string, diarization: boolean, language?: string, whisperModel?: string }} params
 * @returns {{ kind: string, id: string }[]}
 */
export function modelsForJob(params) {
  const list = [{ kind: 'vad', id: DEFAULT_MODELS.vad }];
  if (params.provider === 'paraformer') {
    list.push({ kind: 'paraformer', id: DEFAULT_MODELS.paraformer });
    list.push({ kind: 'punctuation', id: DEFAULT_MODELS.punctuation });
  } else if (params.provider === 'sensevoice') {
    list.push({ kind: 'sensevoice', id: DEFAULT_MODELS.sensevoice });
  } else {
    list.push({ kind: 'whisper', id: params.whisperModel ?? DEFAULT_MODELS.whisper });
  }
  if (params.diarization) {
    list.push({ kind: 'diarization', id: DEFAULT_MODELS.diarization });
    // Anchor the whole alternation: /^zh|cn|chinese/ would match `cn` anywhere in the string.
    list.push({ kind: 'embedding', id: /^(zh|cn|chinese)/i.test(params.language ?? '') ? 'zh' : 'en' });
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

/**
 * Supply-chain guard: refuse fresh installs whose sources lack pinned integrity data (sha256 for
 * every source including mirrors and archives, rev for HF files). Called before any download.
 * @param {{ dir: string, files: object[] }} entry
 */
export function assertPinned(entry) {
  const bad = entry.files.flatMap((f) => {
    const missing = [];
    if (!f.sha256) missing.push(`${f.name}: sha256`);
    if (!f.archive && !f.rev) missing.push(`${f.name}: rev`);
    if (f.alt && !f.alt.sha256) missing.push(`${f.alt.name}: alt sha256`);
    if (f.msAlt && !f.msAlt.sha256) missing.push(`${f.msAlt.name}: msAlt sha256`);
    return missing.map((m) => `${entry.dir}/${m}`);
  });
  if (bad.length) throw new SttError('model/download-failed', `unpinned model sources, refusing to download: ${bad.join(', ')}`);
}

/* ───────────────────────── cloud provider models ───────────────────────── */

/** Curated transcription models per cloud provider. The settings UI merges these with whatever the provider
 *  lists live (`src/host/provider-models.js`), so a stale or partial preset never blocks a newer model id. */
export const PROVIDER_MODEL_PRESETS = Object.freeze({
  openai: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe-diarize', 'whisper-1'],
  dashscope: [
    { value: 'paraformer-v2', label: 'Paraformer 2.0 · 中英为主，通用录音' },
    { value: 'fun-asr', label: 'Fun-ASR · 中英自由说，抗噪更强' },
    { value: 'qwen3-asr-flash-filetrans', label: 'Qwen3-ASR Flash · 文件转写' },
    { value: 'qwen-audio-3.1-asr-flash-filetrans', label: 'Qwen-Audio 3.1 ASR Flash · 文件转写' },
    { value: 'qwen-audio-3.0-asr-flash-filetrans', label: 'Qwen-Audio 3.0 ASR Flash · 文件转写' },
    { value: 'paraformer-8k-v2', label: 'Paraformer 8k · 电话录音专用' },
  ],
  volcengine: [], // model fixed to bigmodel (2.0 resource)
  xfyun: [],
  // Entries may be plain model ids or { value, label } for a friendlier dropdown. The label leads
  // with the engine id so the selected input value always matches what the user picked.
  tencent: [
    { value: '16k_zh', label: '中文普通话 · 通用（每月有免费额度）' },
    { value: '16k_zh_dialect', label: '中文多方言 · 通用（每月有免费额度）' },
    { value: '16k_zh-PY', label: '中英粤混合 · 通用（每月有免费额度）' },
    { value: '16k_zh_en', label: '中英 · 大模型 1.0（31 种方言）' },
    { value: '16k_zh_en_2.0', label: '中英 · 大模型 2.0（31 种方言）' },
    { value: '16k_zh_en_meeting', label: '中英会议 · 大模型 2.0（多人对话）' },
  ],
});

/** Channel filter per model-listing provider. dashscope: the plugin runs recording-file
 *  transcription over REST, so realtime websocket models and realtime-understanding flashes
 *  (asr-flash without -filetrans) must not be offered; sensevoice-v1 only speaks the local
 *  protocol. Everything else goes through. One drop predicate serves both listings
 *  (OpenAI-compatible and MaaS) so they cannot drift. */
export const DASHSCOPE_DROP = (/** @type {string} */ x) => /realtime/i.test(x) || /sensevoice/i.test(x) || /asr-flash(?!-filetrans)/.test(x);

/** Which providers expose a model-listing endpoint the plugin knows how to read, and the channel
 *  filter each listing applies. */
export const PROVIDER_MODEL_LIST_FILTERS = /** @type {Record<string, (x: string) => boolean>} */ ({
  openai: (x) => /asr|transcri|whisper|speech/i.test(x),
  dashscope: (x) => /asr|paraformer|fun-asr/i.test(x) && !DASHSCOPE_DROP(x),
});

/** Whether the provider exposes a model-listing endpoint the plugin knows how to read. @param {string} id */
export function providerModelListSupported(id) {
  return Object.hasOwn(PROVIDER_MODEL_LIST_FILTERS, id);
}

/** A preset entry may be a plain model id or `{ value, label }`; normalize to the latter form.
 *  @param {string | { value: string, label?: string }} m @returns {{ value: string, label: string }} */
export function normalizeModelPreset(m) {
  return typeof m === 'string' ? { value: m, label: m } : m;
}

/** Merge model lists by id, first occurrence wins (so curated presets keep their labels ahead of
 *  raw vendor rows). @param {{ value: string }[][]} lists @returns {{ value: string }[]} */
export function dedupeByValue(...lists) {
  return [...new Map(lists.flat().map((m) => [m.value, m])).values()];
}
