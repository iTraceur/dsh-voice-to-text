/** Route prefix registered on the DSH webServer; the browser uses the document-relative form. */
export const API_PREFIX = '/dsh-voice-to-text';
export const API_ROUTE = API_PREFIX.slice(1);

export const PLUGIN_ID = 'stt-transcriber';
export const PACKAGE_NAME = 'dsh-voice-to-text';
export const SERVICE_NAME = 'stt';
export const PANEL_ID = 'stt-transcriber';

/** Provider ids, labels (for UI + tool descriptions) and which one is the default. */
export const PROVIDER_LABELS = /** @type {Record<string, string>} */ ({
  whisper: 'Whisper',
  paraformer: 'Paraformer 中文',
  sensevoice: 'SenseVoice 多语',
  openai: 'OpenAI 兼容接口',
  dashscope: '阿里云百炼',
  volcengine: '火山引擎',
  tencent: '腾讯云 ASR',
  xfyun: '讯飞录音转写',
});
export const PROVIDER_IDS = Object.keys(PROVIDER_LABELS);
export const CLOUD_PROVIDERS = ['openai', 'dashscope', 'volcengine', 'tencent', 'xfyun'];
/** Engines that run on this device (vs vendor cloud APIs). One id per engine, not per location. */
export const LOCAL_PROVIDERS = PROVIDER_IDS.filter((id) => !CLOUD_PROVIDERS.includes(id));
/** Records written before the local→whisper rename carry provider 'local'; map it for display/gating. */
export const normalizeProvider = (id) => (id === 'local' ? 'whisper' : id);
/** Display order of the cloud engines (Home tray and Settings pickers share it; same members as CLOUD_PROVIDERS). */
export const CLOUD_ORDER = ['dashscope', 'tencent', 'xfyun', 'volcengine', 'openai'];
/** Display order of the local engines, default first. */
export const LOCAL_ORDER = ['paraformer', 'sensevoice', 'whisper'];
/** Base URLs assumed when a saved provider config has none. dashscope stores the bare domain
 *  (providers append /api/v1/... themselves; normalize through dashscopeBase() before use). */
export const PROVIDER_DEFAULT_BASE_URLS = /** @type {Record<string, string>} */ ({
  openai: 'https://api.openai.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com',
});
/** Model kinds whose download progress the Home tray shows as ASR downloads. */
export const ASR_MODEL_KINDS = ['whisper', 'paraformer', 'sensevoice', 'punctuation'];

/** Secret records of the DSH credential seam (`<plugin id>/<scope>` → grant payload fields). */
export const SECRET_SCOPES = /** @type {Record<string, { label: string, fields: { name: string, label: string, secret: boolean }[] }>} */ ({
  openai: { label: 'OpenAI 兼容接口', fields: [{ name: 'apiKey', label: 'API Key', secret: true }] },
  dashscope: { label: '阿里云 DashScope', fields: [{ name: 'apiKey', label: 'API Key', secret: true }] },
  volcengine: { label: '火山引擎', fields: [{ name: 'apiKey', label: 'API Key', secret: true }] },
  tencent: { label: '腾讯云', fields: [{ name: 'secretId', label: 'Secret ID', secret: false }, { name: 'secretKey', label: 'Secret Key', secret: true }] },
  xfyun: { label: '讯飞', fields: [{ name: 'appId', label: 'APPID', secret: false }, { name: 'accessKeyId', label: 'Access Key ID', secret: false }, { name: 'accessKeySecret', label: 'Access Key Secret', secret: true }] },
  storage: { label: '对象存储 (S3 兼容)', fields: [{ name: 'accessKeyId', label: 'Access Key ID', secret: false }, { name: 'secretAccessKey', label: 'Secret Access Key', secret: true }, { name: 'sessionToken', label: 'Session Token (可选)', secret: true }] },
});
/** Which secret scope a provider reads. */
export const PROVIDER_SECRET_SCOPE = /** @type {Record<string, string>} */ ({ openai: 'openai', dashscope: 'dashscope', volcengine: 'volcengine', tencent: 'tencent', xfyun: 'xfyun' });

export const OUTPUT_FORMATS = ['md', 'srt', 'txt', 'json'];

/** Hard cap for JSON request bodies, in bytes; host and worker both enforce it (SEC2). */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

export const JOB_STATES = [
  'queued', 'probing', 'decoding', 'uploading', 'diarizing', 'transcribing', 'merging', 'exporting',
  'done', 'failed', 'cancelled',
];
export const ACTIVE_STATES = ['queued', 'probing', 'decoding', 'uploading', 'diarizing', 'transcribing', 'merging', 'exporting'];
export const TERMINAL_STATES = ['done', 'failed', 'cancelled'];

/** Error codes with their retryability and user-facing hint keys. */
export const ERROR_CODES = /** @type {const} */ ({
  ENV_FFMPEG_MISSING: 'env/ffmpeg-missing',
  ENV_FFPROBE_MISSING: 'env/ffprobe-missing',
  ENV_DECODE_FAILED: 'env/decode-failed',
  INPUT_NOT_FOUND: 'input/not-found',
  INPUT_PATH_DENIED: 'input/path-denied',
  INPUT_TOO_LARGE: 'input/too-large',
  INPUT_TOO_LONG: 'input/too-long',
  INPUT_UNSUPPORTED: 'input/unsupported',
  MODEL_NOT_DOWNLOADED: 'model/not-downloaded',
  MODEL_DOWNLOAD_FAILED: 'model/download-failed',
  MODEL_CHECKSUM_MISMATCH: 'model/checksum-mismatch',
  STORAGE_NOT_CONFIGURED: 'storage/not-configured',
  STORAGE_UPLOAD_FAILED: 'storage/upload-failed',
  PROVIDER_NOT_CONFIGURED: 'provider/not-configured',
  PROVIDER_AUTH: 'provider/auth',
  PROVIDER_QUOTA: 'provider/quota',
  PROVIDER_REJECTED: 'provider/rejected',
  PROVIDER_SERVER: 'provider/server',
  PROVIDER_TIMEOUT: 'provider/timeout',
  PROVIDER_URL_REQUIRED: 'provider/url-required',
  PROVIDER_CLOUD_CONSENT: 'provider/cloud-consent',
  WORKER_CRASHED: 'worker/crashed',
  WORKER_TIMEOUT: 'worker/timeout',
  JOB_CANCELLED: 'job/cancelled',
  JOB_INTERRUPTED: 'job/interrupted',
  JOB_NO_SPEECH: 'job/no-speech',
  JOB_NOT_FOUND: 'job/not-found',
  JOB_BUSY: 'job/busy',
  NETWORK_TIMEOUT: 'network/timeout',
  NETWORK_UNREACHABLE: 'network/unreachable',
  UPLOAD_CANCELLED: 'upload/cancelled',
  UPLOAD_TOO_LARGE: 'upload/too-large',
  CONFIG_INVALID: 'config/invalid',
  INTERNAL: 'internal/error',
});

/** Browser-playable extensions by MIME type; anything else falls back to the decoded WAV. */
export const PLAYABLE_MIME = /** @type {Record<string, string>} */ ({
  m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', oga: 'audio/ogg', aac: 'audio/aac', webm: 'video/webm',
});

/** Audio extensions the upload-based cloud vendors accept. xfyun and tencent use this exact set;
 *  dashscope adds .wv/.mp2, volcengine keeps its own narrower list. Subset of routes.js
 *  ACCEPTED_AUDIO (local decode supports more containers than the vendors take for upload). */
export const UPLOAD_AUDIO_FORMATS = ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.mp4', '.mov', '.amr', '.wma'];

/** Phrases a segment must not contain any of (whole-segment match, order-insensitive). Kept sorted
 * in pinyin order at export so the settings textarea shows a stable, scannable list; new entries
 * can be appended anywhere. Custom user lists keep whatever order the user saved. */
export const DEFAULT_HALLUCINATION_PHRASES = [
  '请不吝点赞', '订阅并转发', '字幕由Amara.org社区提供', '谢谢观看', '请不吝点赞 订阅并转发', '由 Amara.org 社区提供',
  '谢谢收看', '感谢观看', '字幕由Amara.org用户提供',
].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN-u-co-pinyin'));
