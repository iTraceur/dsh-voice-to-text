/**
 * Plugin configuration (schemastery). Secrets are NOT part of this schema: they live in the DSH
 * credential store under the keys in `CREDENTIAL_KEYS` and are edited from the plugin page.
 */
import Schema from '@deepseek-ai/schemastery';
import { DEFAULT_HALLUCINATION_PHRASES, PROVIDER_DEFAULT_BASE_URLS } from '../shared/constants.js';
import { DEFAULT_DIARIZATION, DIARIZATION_RANGES, MODEL_CATALOG, MODEL_ORIGINS } from '../shared/models.js';

const provider = (list) => Schema.union(list).description('Which provider handles a new job by default.');
const num = (fallback, min, max, step = 0.1) => Schema.number().min(min).max(max).step(step).default(fallback);
const nat = (fallback, min, max) => Schema.natural().min(min).max(max).default(fallback);
const ranged = (fallback, /** @type {{ min: number, max: number, step: number }} */ r) => Schema.number().min(r.min).max(r.max).step(r.step).default(fallback);

export const Config = Schema.object({
  dataRoot: Schema.string().description('Where models, uploads, transcripts and job state live. Empty = ~/.dsh/data/dsh-voice-to-text.').default(''),
  threads: nat(4, 1, 32).description('ONNX Runtime intra-op threads for local models (0 = auto).'),
  debug: Schema.boolean().description('Keep raw cloud provider responses in task data for diagnosis (bigger transcripts).').default(false),
  defaultProvider: provider(['whisper', 'paraformer', 'sensevoice', 'openai', 'dashscope', 'volcengine', 'tencent', 'xfyun']).default('paraformer'),
  defaultLanguage: Schema.string().description('Default language hint for Whisper (ISO code such as zh, en, ja). Empty = detect automatically and keep one language for the whole recording.').default(''),
  whisperModel: Schema.union(['tiny', 'base', 'small', 'medium', 'large-v3']).description('Default local Whisper model (int8).').default('small'),
  whisperPinLanguage: Schema.boolean().description('Pin Whisper\'s detected language after the first unit so every unit is transcribed in the same language.').default(true),
  ffmpegPath: Schema.string().description('Path to ffmpeg. Empty = bundled binary, then PATH.').default(''),
  modelOrigins: Schema.array(Schema.string().pattern(/^https:\/\/./)).description('Hugging Face-compatible origins probed for model downloads (first to answer wins).').default([...MODEL_ORIGINS]),

  paraformer: Schema.object({
    hotwords: Schema.dict(Schema.string()).description('Hotword → boosting score (e.g. 20). Empty score = use default).').default({}),
    hotwordsScore: num(1.5, 0.1, 10, 0.1),
  }),

  diarization: Schema.object({
    enabled: Schema.boolean().description('Run speaker diarization for new jobs.').default(true),
    shortTurnSeconds: ranged(DEFAULT_DIARIZATION.shortTurnSeconds, DIARIZATION_RANGES.shortTurnSeconds).description('Short-turn smoothing cap: turns below this join the temporally closer neighbour longer than 3s; 0 disables.'),
    embeddingModel: Schema.union(['auto', ...Object.keys(MODEL_CATALOG.embedding)]).description('Speaker embedding model; auto picks by language.').default('auto'),
    threshold: ranged(DEFAULT_DIARIZATION.threshold, DIARIZATION_RANGES.threshold).description('Clustering threshold: higher = fewer speakers (clusters merge more easily).'),
    maxSpeakers: nat(10, DIARIZATION_RANGES.maxSpeakers.min, DIARIZATION_RANGES.maxSpeakers.max).description('Upper bound when speakerCount is not given.'),
  }),

  units: Schema.object({
    maxSeconds: num(20, 5, 60, 1).description('Longest diarization unit (turns are split at silences to stay under this).'),
    padSeconds: num(0.2, 0, 1, 0.05).description('Context padding around each unit (not transcribed).'),
    minSeconds: num(0.3, 0.1, 2, 0.05).description('Speech spans shorter than this are dropped.'),
    mergeGapSeconds: num(0.5, 0, 5, 0.1).description('Gaps shorter than this between same-speaker spans are merged.'),
  }),

  merging: Schema.object({
    enabled: Schema.boolean().description('Merge same-speaker fragments back into whole sentences after recognition (by ending punctuation and gap).').default(true),
    gapSeconds: num(0.8, 0, 3, 0.1).description('Gaps shorter than this between same-speaker sentences are merged when the earlier one has no sentence-final punctuation.'),
    maxSeconds: num(7, 2, 30, 1).description('A merged sentence longer than this is re-split at clause punctuation.'),
  }),

  vad: Schema.object({
    minSilenceSeconds: num(0.5, 0.1, 2, 0.05).description('Silence that ends a speech segment (higher = fewer, longer segments).'),
    minSpeechSeconds: num(0.25, 0.05, 1, 0.05).description('Speech shorter than this is discarded.'),
    maxSpeechSeconds: num(15, 5, 60, 1).description('Speech longer than this is split into segments.'),
  }),

  chunkMaxSeconds: nat(30, 10, 60).description('Longest audio chunk sent to the ASR model in one call.'),

  output: Schema.object({
    // B1: no `formats`/`dir` keys — exports render on demand; transcript.json is the only artifact.
    timestamps: Schema.union(['segment', 'none']).description('Timestamps in the Markdown export.').default('segment'),
    srtSpeakerPrefix: Schema.string().description('Speaker prefix per SRT cue ("name: ", "[name] " or empty).').default('name: '),
  }),

  jobs: Schema.object({
    maxConcurrent: nat(1, 1, 4).description('Jobs transcribing at the same time (local engines are CPU-bound).'),
    maxDurationMinutes: nat(240, 5, 1440).description('Jobs whose audio is longer than this are refused.'),
    keepWav: Schema.union(['auto', 'always', 'never']).description('Keep the decoded 16 kHz WAV: auto = only when the source is not streamable.').default('auto'),
    retentionDays: nat(30, 1, 365).description('Finished job folders are deleted after this many days (0 = never).'),
  }),
  uploadMaxBytes: nat(2 * 1024 ** 3, 1024 ** 2, 64 * 1024 ** 3).description('Largest upload accepted by the page.'),

  filters: Schema.object({
    hallucinationPhrases: Schema.array(Schema.string()).description('Segments consisting only of these phrases are removed.').default([...DEFAULT_HALLUCINATION_PHRASES]),
    repeatLimit: nat(4, 1, 20).description('Drop a segment whose text is a phrase repeated more than this many times.'),
  }),


  providers: Schema.object({
    openai: Schema.object({
      baseUrl: Schema.string().pattern(/^https:\/\/./).default(PROVIDER_DEFAULT_BASE_URLS.openai),
      model: Schema.string().default('gpt-4o-transcribe'),
      responseFormat: Schema.union(['auto', 'verbose_json', 'json', 'text']).description('Response format for /audio/transcriptions; auto = verbose_json unless the model is gpt-4o*.').default('auto'),
      temperature: num(0, 0, 1, 0.1).description('Sampling temperature (0 = greedy).'),
      maxFileBytes: nat(25 * 1024 ** 2, 1024 ** 2, 512 * 1024 ** 2).description('Files up to this size are sent whole; larger ones are split into per-speaker units.'),
      unitFallback: Schema.boolean().description('Fall back to per-unit uploads when the file is too large or timestamps are unavailable.').default(true),
    }),
    dashscope: Schema.object({
      baseUrl: Schema.string().pattern(/^https:\/\/./).default(PROVIDER_DEFAULT_BASE_URLS.dashscope), // provider appends /api/v1/... itself
      workspaceId: Schema.string().description('Bailian workspace subdomain for model listing (console → API Key management). Empty = use the compatible-mode listing.').default(''),
      model: Schema.string().default('paraformer-v2'),
      enableSpeakerDiary: Schema.boolean().description('Use DashScope built-in speaker diarization instead of the local one.').default(false),
      temporaryOss: Schema.boolean().description('Fall back to DashScope\'s built-in temporary OSS when own object storage is not enabled or its upload fails.').default(true),
      vocabularyId: Schema.string().description('DashScope hot-word vocabulary (vocabulary_id). Empty = none.').default(''),
    }),
    volcengine: Schema.object({
      baseUrl: Schema.string().pattern(/^https:\/\/./).default('https://openspeech.bytedance.com'), // provider appends /api/v3/... itself
      pollSeconds: nat(5, 1, 30).description('Polling interval while the vendor transcribes.'),
    }),
    tencent: Schema.object({
      baseUrl: Schema.string().pattern(/^https:\/\/./).default('https://asr.tencentcloudapi.com'),
      engineType: Schema.string().description('EngineModelType of the recording-file ASR (e.g. 16k_zh, 16k_zh_en_2.0).').default('16k_zh'),
      pollSeconds: nat(5, 1, 30).description('Polling interval while the vendor transcribes.'),
    }),
    xfyun: Schema.object({
      baseUrl: Schema.string().pattern(/^https:\/\/./).default('https://office-api-ist-dx.iflyaisol.com'),
      language: Schema.string().description('Recognition language: autodialect (Chinese + dialects), autominor (37 languages), or a specific dialect code.').default('autodialect'),
      pollSeconds: nat(5, 1, 30).description('Polling interval while the vendor transcribes.'),
    }),
  }),

  storage: Schema.object({
    enabled: Schema.boolean().description('Upload audio to your own S3-compatible bucket before calling cloud providers.').default(false),
    preset: Schema.union(['custom', 'aws', 'r2', 'aliyun', 'tencent', 'minio']).default('custom'),
    endpoint: Schema.string().description('e.g. https://oss-cn-hangzhou.aliyuncs.com or http://127.0.0.1:9000').default(''),
    region: Schema.string().default('us-east-1'),
    bucket: Schema.string().default(''),
    forcePathStyle: Schema.boolean().description('Use endpoint/bucket/key URLs (needed for MinIO and most private deployments).').default(true),
    publicBaseUrl: Schema.string().description('Public base URL of the bucket if it differs from the endpoint.').default(''),
    presignTtlHours: nat(24, 1, 168).description('Lifetime of presigned download links handed to providers.'),
    deleteAfter: Schema.boolean().description('Delete uploaded audio when the job finishes.').default(true),
  }),
});

/** Top-level config keys the PUT /config endpoint may edit — derived from the schema so the
 *  whitelist can never drift from `Config` itself (the schemastery fork exposes sub-schemas on `.dict`). */
export const CONFIG_KEYS = new Set(Object.keys(Config.dict));

/** Resolve a config against defaults (the Host passes a plain object). Legacy shapes are migrated so a saved
 *  config keeps working: renamed dashscope keys, and provider baseUrls / modelOrigins saved under http://
 *  before the schema enforced https (credentials must not cross plain http; storage.endpoint still allows
 *  it for local MinIO).
 *  @param {any} raw */
export function resolveConfig(raw) {
  const providers = raw?.providers && Object.fromEntries(Object.entries(raw.providers).map(([name, p]) => [
    name,
    typeof p?.baseUrl === 'string' && p.baseUrl.startsWith('http://') ? { ...p, baseUrl: `https://${p.baseUrl.slice('http://'.length)}` } : p,
  ]));
  const modelOrigins = Array.isArray(raw?.modelOrigins)
    ? raw.modelOrigins.map((/** @type {unknown} */ o) => (typeof o === 'string' && o.startsWith('http://') ? `https://${o.slice('http://'.length)}` : o))
    : undefined;
  const migrated = { ...raw, ...(providers ? { providers } : {}), ...(modelOrigins ? { modelOrigins } : {}) };
  if (migrated?.defaultProvider === 'local') migrated.defaultProvider = 'whisper'; // legacy provider id
  // B1 (2026-12-14): exports render on demand — `output.formats`/`output.dir` are dead keys; strip them.
  if (migrated?.output && typeof migrated.output === 'object') {
    const { formats, dir, ...restOutput } = migrated.output;
    migrated.output = restOutput;
  }
  const dashscope = migrated?.providers?.dashscope;
  if (dashscope && 'phraseId' in dashscope) {
    const { phraseId, ...rest } = dashscope;
    if (phraseId && !rest.vocabularyId) rest.vocabularyId = phraseId;
    return Config({ ...migrated, providers: { ...migrated.providers, dashscope: rest } });
  }
  return Config(migrated);
}
