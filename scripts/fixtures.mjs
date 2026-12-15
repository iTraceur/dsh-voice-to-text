// Shared sample data for the client smoke and visual checks. Shapes mirror the Host responses.
const now = Date.now();
const H = 3600000;

export const env = { storage: false, aliyunTemp: true,
  ffmpeg: { ok: true, path: '/opt/homebrew/bin/ffmpeg' }, engine: { state: 'ready' },
  dataRoot: '/Users/demo/.dsh/data/dsh-voice-to-text', jobsDir: '/Users/demo/.dsh/data/dsh-voice-to-text/jobs', outputsDir: '/Users/demo/.dsh/data/dsh-voice-to-text/transcripts',
  threads: 8, platform: 'darwin', arch: 'arm64', nodeVersion: 'v24.11.0', activeJobs: 2, queuedJobs: 1,
};

export const config = {
  dataRoot: env.dataRoot, threads: 8, defaultProvider: 'paraformer', defaultLanguage: '', whisperModel: 'small', whisperPinLanguage: true, uploadMaxBytes: 2147483648,
  diarization: { enabled: true, threshold: 0.5, embeddingModel: 'auto', maxSpeakers: 10 },
  units: { maxSeconds: 20, padSeconds: 0.2, minSeconds: 0.3, mergeGapSeconds: 0.5 }, chunkMaxSeconds: 30,
  output: { formats: ['md', 'srt'], dir: '', timestamps: 'segment', srtSpeakerPrefix: 'name: ' },
  jobs: { maxConcurrent: 1, maxDurationMinutes: 240, keepWav: 'auto', retentionDays: 30 },
  cloudConsent: false,
  providers: {
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-transcribe', responseFormat: 'auto', temperature: 0 },
    dashscope: { baseUrl: 'https://dashscope.aliyuncs.com', model: 'paraformer-v2', temporaryOss: true },
    volcengine: { baseUrl: 'https://openspeech.bytedance.com', model: 'bigmodel', resourceId: 'volc.bigasr.auc.trellis' },
    xfyun: { baseUrl: 'https://raasr.xfyun.cn', roleType: '' },
  },
  storage: { enabled: false, preset: 'custom', endpoint: '', region: 'us-east-1', bucket: '', forcePathStyle: false, publicBaseUrl: '', presignTtlHours: 24, deleteAfter: true },
  modelOrigins: ['https://huggingface.co', 'https://hf-mirror.com'], filters: { hallucinationPhrases: [], repeatLimit: 4 }, paraformer: { hotwords: {}, hotwordsScore: 1.5 },
};

export const providers = [
  { id: 'whisper', label: 'Whisper (本地, sherpa-onnx)', cloud: false, input: 'local', diarizes: false, defaultModel: 'small', credentials: { scope: null, configured: true, fields: [] } },
  { id: 'paraformer', label: 'Paraformer 中文 (本地, sherpa-onnx)', cloud: false, input: 'local', diarizes: false, defaultModel: 'paraformer-zh-2023-09-14', credentials: { scope: null, configured: true, fields: [] } },
  { id: 'sensevoice', label: 'SenseVoice 多语 (本地, sherpa-onnx)', cloud: false, input: 'local', diarizes: false, defaultModel: 'small', credentials: { scope: null, configured: true, fields: [] } },
  { id: 'openai', label: 'OpenAI 兼容接口', cloud: true, input: 'direct', diarizes: false, defaultModel: 'gpt-4o-transcribe', credentials: { scope: 'openai', configured: false, fields: [{ name: 'apiKey', label: 'API Key', secret: true, configured: false }] } },
  { id: 'dashscope', label: '阿里云 Paraformer', cloud: true, input: 'url', diarizes: true, defaultModel: 'paraformer-v2', credentials: { scope: 'dashscope', configured: true, fields: [{ name: 'apiKey', label: 'API Key', secret: true, configured: true }] } },
  { id: 'volcengine', label: '火山引擎 豆包录音文件识别', cloud: true, input: 'url', diarizes: true, defaultModel: 'bigmodel', credentials: { scope: 'volcengine', configured: false, fields: [{ name: 'appId', label: 'App ID', secret: false, configured: false }, { name: 'apiKey', label: 'Access Key', secret: true, configured: false }] } },
  { id: 'xfyun', label: '讯飞 长语音转写', cloud: true, input: 'direct', diarizes: true, defaultModel: '', credentials: { scope: 'xfyun', configured: false, fields: [{ name: 'appId', label: 'APPID', secret: false, configured: false }, { name: 'secretKey', label: 'Secret Key', secret: true, configured: false }] } },
];

export const models = [
  { kind: 'whisper', id: 'tiny', label: 'Whisper tiny', bytes: 102792773, installed: true, dir: '/m/whisper-tiny-int8' },
  { kind: 'whisper', id: 'small', label: 'Whisper small', bytes: 374668597, installed: true, dir: '/m/whisper-small-int8' },
  { kind: 'whisper', id: 'medium', label: 'Whisper medium', bytes: 945255540, installed: false, dir: '/m/whisper-medium-int8', missing: ['medium-encoder.int8.onnx', 'medium-decoder.int8.onnx', 'medium-tokens.txt'] },
  { kind: 'paraformer', id: 'zh-2023-09-14', label: 'Paraformer 中文', bytes: 247509390, installed: true, dir: '/m/paraformer-zh-2023-09-14' },
  { kind: 'sensevoice', id: 'small', label: 'SenseVoice small · int8', bytes: 239233841, installed: true, dir: '/m/sensevoice-small-int8' },
  { kind: 'punctuation', id: 'ct-transformer-zh-en-2024-04-12', label: 'CT-Transformer 中英标点', bytes: 298579999, installed: true, dir: '/m/punct-ct-transformer-zh-en-int8' },
  { kind: 'diarization', id: 'pyannote-seg-3-0', label: 'pyannote 分段', bytes: 1540506, installed: true, dir: '/m/diar-pyannote-seg-3-0' },
  { kind: 'embedding', id: 'zh', label: 'ERes2Net 中文声纹', bytes: 39593762, installed: true, dir: '/m/emb-eres2net-zh-cn' },
  { kind: 'embedding', id: 'en', label: 'TitaNet 英文声纹', bytes: 40257283, installed: false, dir: '/m/emb-titanet-en', downloading: { progress: { percent: 0.46, phase: 'download', file: 'nemo_en_titanet_small.onnx', downloadedBytes: 18518370, totalBytes: 40257283 } } },
  { kind: 'vad', id: 'silero', label: 'Silero VAD', bytes: 1807522, installed: true, dir: '/m/silero-vad' },
];

export const sample = {
  id: '5399c39a-ec5b-4aaa-b036-c4c6b79aca85', state: 'done', createdAt: now - 3 * H, updatedAt: now - 3 * H + 95000, provider: 'paraformer', model: 'paraformer-zh-2023-09-14',
  progress: { phase: 'done', percent: 100 },
  input: { name: '产品周会-录制.wav', originalPath: '/Users/demo/Downloads/产品周会-录制.wav', size: 481689600, durationSeconds: 3725.2 },
  request: { diarization: true, formats: ['md', 'srt'], language: '', speakerCount: undefined },
  result: { model: 'paraformer-zh-2023-09-14', durationSeconds: 3725.2, segments: 214, speakers: 3, elapsedMs: 84000, transcriptPath: '/Users/demo/.dsh/data/dsh-voice-to-text/transcripts/产品周会-录制.json', outputs: [{ format: 'md', path: '/Users/demo/.dsh/data/dsh-voice-to-text/transcripts/产品周会-录制.md' }, { format: 'srt', path: '/Users/demo/.dsh/data/dsh-voice-to-text/transcripts/产品周会-录制.srt' }], outputDir: '/Users/demo/.dsh/data/dsh-voice-to-text/transcripts' },
  speakerNames: { spk_0: '主持人', spk_2: 'Vincent' },
  error: null,
  timings: { queuedAt: now - 3 * H, startedAt: now - 3 * H + 1200, finishedAt: now - 3 * H + 95000 },
};

export const transcript = {
  version: 1, jobId: sample.id, createdAt: sample.createdAt, generatedAt: sample.updatedAt,
  input: sample.input,
  engine: { provider: 'paraformer', model: sample.model, language: 'zh', diarization: true, path: 'A2' },
  speakers: [
    { id: 'spk_0', name: '主持人', label: '说话人 1', segments: 4, seconds: 46.2 },
    { id: 'spk_1', name: null, label: '说话人 2', segments: 3, seconds: 31.7 },
    { id: 'spk_2', name: 'Vincent', label: '说话人 3', segments: 3, seconds: 28.1 },
  ],
  segments: [
    { id: 1, start: 0.17, end: 5.48, speaker: 'spk_0', text: '大家好，今天我们来过一下语音转写插件的开发进度。' },
    { id: 2, start: 5.6, end: 11.2, speaker: 'spk_1', text: '好的，本地识别引擎的测试结果已经出来了，准确率不错。' },
    { id: 3, start: 13.35, end: 15.82, speaker: 'spk_0', text: '说话人分离的效果怎么样？' },
    { id: 4, start: 17.01, end: 22.92, speaker: 'spk_2', text: '两个人对话的场景基本都能正确分开，长录音也没问题。' },
    { id: 5, start: 24.97, end: 28.51, speaker: 'spk_1', text: '接下来我们看看云端引擎的情况。' },
    { id: 6, start: 29.2, end: 34.66, speaker: 'spk_0', text: '阿里云和火山引擎都走文件链接，需要先把录音上传到对象存储。' },
    { id: 7, start: 35.1, end: 40.88, speaker: 'spk_2', text: '上传这一步我来跟进，今天先把设置页的凭据配置补齐。' },
    { id: 8, start: 41.6, end: 45.3, speaker: 'spk_1', text: '好，那我们下周同一时间再同步。' },
    { id: 9, start: 46.02, end: 49.77, speaker: 'spk_0', text: '行，今天就到这里。' },
    { id: 10, start: 50.4, end: 54.1, speaker: 'spk_2', text: '辛苦了，再见。' },
  ],
  diarization: { method: 'pyannote-seg-3-0', embedding: 'zh', threshold: 0.5, numSpeakers: 3 },
};

export const running = { ...sample, id: 'b39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4d', state: 'transcribing', createdAt: now - 14 * 60000, updatedAt: now - 20000, provider: 'whisper', model: 'whisper-small-int8', progress: { phase: 'transcribing', percent: 61, unit: 12, unitTotal: 20 }, result: null, speakerNames: {}, timings: { queuedAt: now - 14 * 60000, startedAt: now - 13 * 60000 }, input: { ...sample.input, name: 'weekly-sync.m4a', size: 89400000, durationSeconds: 1210 } };
export const downloading = { ...running, id: 'a39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4a', state: 'queued', createdAt: now - 3 * 60000, progress: { phase: 'queued', percent: 0 }, input: { ...sample.input, name: '客户访谈-0312.mp3' } };
export const failed = { ...sample, id: 'c39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4e', state: 'failed', createdAt: now - 26 * H, provider: 'dashscope', model: 'paraformer-v2', error: { code: 'provider/credentials-missing', message: '阿里云 Paraformer 还没有配置 API Key。', retryable: true }, result: null, speakerNames: {}, progress: { phase: 'done', percent: 100 }, input: { ...sample.input, name: '路演彩排.mp4' } };
export const cancelled = { ...sample, id: 'd39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4f', state: 'cancelled', createdAt: now - 5 * 86400000, error: { code: 'job/cancelled', message: 'cancelled', retryable: false }, result: null, speakerNames: {}, progress: { phase: 'done', percent: 100 }, input: { ...sample.input, name: '播客-第12期.flac' } };
export const yesterday = { ...sample, id: 'e39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c50', state: 'done', createdAt: now - 26 * H, updatedAt: now - 26 * H + 21000, provider: 'paraformer', input: { ...sample.input, name: 'interview-zh-01.wav', durationSeconds: 842 }, result: { ...sample.result, durationSeconds: 842, segments: 61, speakers: 2 } };
export const lastWeek = { ...sample, id: 'f39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c51', state: 'done', createdAt: now - 6 * 86400000, provider: 'whisper', model: 'whisper-small-int8', input: { ...sample.input, name: 'all-hands-en.m4a', durationSeconds: 3625 }, result: { ...sample.result, durationSeconds: 3625, segments: 240, speakers: 4 } };

export const jobs = [downloading, running, sample, yesterday, lastWeek, failed, cancelled];

export const draft = { file: { name: 'dialogue.wav', size: 2515200 }, provider: 'paraformer', language: '', speakers: '', diarization: true, formats: ['md', 'srt'], hotwords: '', useHotwords: false, consent: false };

export const draftEmpty = { file: null, provider: 'paraformer', language: '', speakers: '', diarization: true, formats: ['md', 'srt'], hotwords: '', useHotwords: false, consent: false };
