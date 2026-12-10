// Client bundle smoke test: loads client.js the way the DSH browser module loader does,
// runs apply() against a fake slot/locale context and server-renders every panel state.
// Usage: node scripts/client-smoke.mjs
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const profileRequire = createRequire(resolve(process.env.HOME, '.dsh/profiles/desktop/package.json'));

const React = profileRequire('react');
const { renderToStaticMarkup } = profileRequire('react-dom/server');
const clientJs = await readFile(resolve(here, '../client.js'), 'utf8');

let definition;
const window = { __ModuleLoader__: { load(def) { definition = def; } } };
const document = {
  createElement() { return { setAttribute() {}, remove() {}, set textContent(v) { this._text = v; }, get textContent() { return this._text; } }; },
  head: { appendChild() {} },
};
vm.runInNewContext(clientJs, { window, document, console, setTimeout, clearTimeout, setInterval, clearInterval, fetch: () => Promise.reject(new Error('offline')), URL, Blob, File, FormData, XMLHttpRequest: class { open() {} send() {} setRequestHeader() {} } }, { filename: 'client.js' });

if (!definition) throw new Error('client.js did not call window.__ModuleLoader__.load');
console.log('module id:', definition.id);

const externals = { react: React, 'react/jsx-runtime': profileRequire('react/jsx-runtime'), 'react-dom': profileRequire('react-dom'), 'react-dom/client': profileRequire('react-dom/client') };
const mod = definition.factory((/** @type {string} */ name) => {
  if (!(name in externals)) throw new Error(`unexpected require("${name}") — must be declared in dsh.client.external`);
  return externals[name];
});
console.log('exports:', Object.keys(mod).join(', '));
console.log('inject:', JSON.stringify(mod.inject));

const registrations = [];
const effects = [];
const disposers = [];
const ctx = {
  effect(fn, label) { const d = fn(); effects.push(label); if (typeof d === 'function') disposers.push(d); return d; },
  inject(names, cb) { return cb(ctx); },
  locale: {
    register(ns, dicts) { console.log('locale.register:', ns, Object.keys(dicts).join(',')); return () => {}; },
    bind() { return (key) => key; },
  },
  slots: {
    inject(slot, fn) { registrations.push([slot, fn]); const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {}; },
    register(spec, component) { registrations.push(['register', spec, component]); return () => {}; },
  },
};
mod.apply(ctx);
console.log('effects:', effects.join(' | '));
for (const r of registrations) console.log('slot:', r[0] === 'register' ? `${r[1].name} ${JSON.stringify({ ...r[1], children: undefined, label: typeof r[1].label === 'function' ? r[1].label() : undefined })} -> ${r[2]?.name || 'component'}` : r[0]);

const main = registrations.find((r) => r[0] === 'register' && r[1].name === 'main');
const App = main?.[2];
if (!App) throw new Error('main panel not registered');

// Inner components are not reachable through the loader factory, so bundle them separately for rendering checks.
const { build } = await import('esbuild');
const inner = await build({
  stdin: { contents: "export { App, JobItem, Side } from './src/client/App.jsx'; export { Home, Progress, Failed } from './src/client/Home.jsx'; export { Transcript } from './src/client/Transcript.jsx'; export { Settings } from './src/client/Settings.jsx'; export { bindDirectoryPicker } from './src/client/components.jsx';", resolveDir: resolve(here, '..'), loader: 'jsx' },
  bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', loader: { '.css': 'text' },
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'], logLevel: 'silent',
});
const innerModule = { exports: {} };
new Function('require', 'module', 'exports', inner.outputFiles[0].text)(profileRequire, innerModule, innerModule.exports);
const { JobItem, Side, Home, Progress, Failed, Transcript, Settings, bindDirectoryPicker } = innerModule.exports;

const h = React.createElement;
const now = Date.now();
const sample = {
  id: '5399c39a-ec5b-4aaa-b036-c4c6b79aca85', state: 'done', createdAt: now - 86400000 * 2, updatedAt: now - 3600000, provider: 'paraformer', model: 'paraformer-zh-2023-09-14',
  progress: { phase: 'done', percent: 100 },
  input: { name: 'dialogue.wav', originalPath: '/tmp/dsh-voice-to-text-test/dialogue.wav', size: 2515200, durationSeconds: 28.54 },
  request: { diarization: true, formats: ['md', 'srt'], language: '', speakerCount: undefined },
  result: { durationSeconds: 28.54, segments: 5, speakers: 2, outputs: [{ format: 'md', path: '/tmp/x.md' }, { format: 'srt', path: '/tmp/x.srt' }], outputDir: '/tmp' },
  error: null,
};
const transcript = {
  version: 1, jobId: sample.id, createdAt: sample.createdAt, generatedAt: sample.updatedAt,
  input: sample.input,
  engine: { provider: 'paraformer', model: sample.model, language: 'zh', diarization: true, path: 'A2' },
  speakers: [
    { id: 'spk_0', name: null, label: null, segments: 3, seconds: 12.5 },
    { id: 'spk_1', name: '甲方', label: '说话人 2', segments: 2, seconds: 9.1 },
  ],
  segments: [
    { id: 1, start: 0.17, end: 5.48, speaker: 'spk_0', text: '大家好，今天我们来讨论一下语音转写的开发进度。' },
    { id: 2, start: 5.6, end: 11.2, speaker: 'spk_1', text: '好的，本地识别引擎的测试结果已经出来了，准确率不错。' },
    { id: 3, start: 13.35, end: 15.82, speaker: 'spk_0', text: '说话人分离的效果怎么样？' },
    { id: 4, start: 17.01, end: 22.92, speaker: 'spk_1', text: '两个人对话的场景基本都能正确分开。' },
    { id: 5, start: 24.97, end: 28.51, speaker: 'spk_0', text: '接下来我们看看云端引擎的情况。' },
  ],
  diarization: { method: 'pyannote-seg-3-0', embedding: 'zh', threshold: 0.5, numSpeakers: 2 },
};
const running = { ...sample, id: 'b39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4d', state: 'transcribing', progress: { phase: 'transcribing', percent: 61, unit: 12, unitTotal: 20 }, result: null, input: { ...sample.input, name: 'weekly-sync.m4a', durationSeconds: 3725 } };
const downloading = { ...sample, id: 'a39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4a', state: 'transcribing', provider: 'whisper', model: 'whisper-small-int8', progress: { phase: 'downloading', percent: 18, file: 'small-decoder.int8.onnx', downloadedBytes: 96400000, totalBytes: 262226114 } };
const failed = { ...sample, id: 'c39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4e', state: 'failed', error: { code: 'provider/credentials-missing', message: '缺少 API Key', retryable: true }, result: null };
const cancelled = { ...sample, id: 'd39aa0f9-8a7f-4a8a-9f8c-3d1a1a2b3c4f', state: 'cancelled', error: { code: 'job/cancelled', message: 'cancelled' }, result: null };
const jobs = [running, downloading, sample, failed, cancelled];

const providers = [
  { id: 'whisper', label: 'Whisper (本地, sherpa-onnx)', cloud: false, input: 'local', credentials: { configured: true } },
  { id: 'paraformer', label: 'Paraformer 中文 (本地, sherpa-onnx)', cloud: false, input: 'local', credentials: { configured: true } },
  { id: 'openai', label: 'OpenAI 兼容接口', cloud: true, input: 'direct', credentials: { scope: 'openai', configured: false, fields: [{ name: 'apiKey', label: 'API Key', secret: true, configured: false }] } },
  { id: 'dashscope', label: '阿里云 Paraformer', cloud: true, input: 'url', credentials: { scope: 'dashscope', configured: true, fields: [{ name: 'apiKey', label: 'API Key', secret: true, configured: true }] } },
  { id: 'volcengine', label: '火山引擎 豆包录音文件识别', cloud: true, input: 'url', credentials: { scope: 'volcengine', configured: false, fields: [] } },
  { id: 'xfyun', label: '讯飞 长语音转写', cloud: true, input: 'direct', credentials: { scope: 'xfyun', configured: false, fields: [] } },
];
const env = { ffmpeg: { ok: true, path: '/opt/homebrew/bin/ffmpeg' }, engine: { state: 'ready' }, dataRoot: '/Users/demo/.dsh/data/dsh-voice-to-text', jobsDir: '/Users/demo/.dsh/data/dsh-voice-to-text/jobs', outputsDir: '/Users/demo/.dsh/data/dsh-voice-to-text/transcripts', threads: 8, activeJobs: 2, queuedJobs: 0 };
const config = {
  dataRoot: env.dataRoot, threads: 8, defaultProvider: 'paraformer', defaultLanguage: '', whisperModel: 'small', whisperPinLanguage: true, uploadMaxBytes: 2147483648,
  diarization: { enabled: true, threshold: 0.5, embeddingModel: 'auto', maxSpeakers: 10 },
  units: { maxSeconds: 20, padSeconds: 0.2, minSeconds: 0.3, mergeGapSeconds: 0.5 }, chunkMaxSeconds: 30,
  output: { formats: ['md', 'srt'], dir: '', timestamps: 'segment', srtSpeakerPrefix: 'name: ' },
  jobs: { maxConcurrent: 1, maxDurationMinutes: 240, keepWav: 'auto', retentionDays: 30 },
  cloudConsent: false,
  providers: { openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-transcribe', responseFormat: 'auto', temperature: 0 }, dashscope: { baseUrl: 'https://dashscope.aliyuncs.com', model: 'paraformer-v2', temporaryOss: true }, volcengine: { baseUrl: 'https://openspeech.bytedance.com', model: 'bigmodel', resourceId: 'volc.bigasr.auc.trellis' }, xfyun: { baseUrl: 'https://raasr.xfyun.cn', roleType: '' } },
  storage: { enabled: false, preset: 'custom', endpoint: '', region: 'us-east-1', bucket: '', forcePathStyle: false, publicBaseUrl: '', presignTtlHours: 24, deleteAfter: true },
  modelOrigins: ['https://huggingface.co', 'https://hf-mirror.com'], filters: { hallucinationPhrases: [], repeatLimit: 4 }, paraformer: { hotwords: {}, hotwordsScore: 1.5 },
};
const draft = { file: { name: 'dialogue.wav', size: 2515200 }, provider: 'paraformer', language: '', speakers: '', diarization: true, formats: ['md', 'srt'], hotwords: '', useHotwords: false, consent: false };
const noop = () => {};

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? '  ✓' : '  ✗'} ${what}`); if (!ok) failures++; };
const clean = (html, what) => {
  check(!/NaN/.test(html), `${what}: no NaN`);
  check(!/undefined/.test(html), `${what}: no leaked undefined`);
  check(!/\[object Object\]/.test(html), `${what}: no [object Object]`);
};

console.log('render: app shell (offline)');
const shell = renderToStaticMarkup(h(App));
check(shell.includes('stt-root') && shell.includes('stt-brand'), 'root and brand rendered');
check(shell.includes('语音转逐字稿'), 'zh copy rendered through fallback table');
clean(shell, 'shell');

console.log('render: home');
const home = renderToStaticMarkup(h(Home, { jobs, config, providers, env, draft, setDraft: noop, uploading: { phase: 'upload', p: 0.42 }, onPickFile: noop, onStart: noop, onOpen: noop, onCancel: noop, onSettings: noop }));
check(home.includes('stt-masthead') && home.includes('SPEECH · TRANSCRIPT'), 'masthead with kicker');
check(home.includes('stt-recent') && home.includes('dialogue.wav'), 'recent card links the latest transcript');
check((home.match(/stt-engine\b/g) || []).length >= 8, 'six engine cards rendered');
check(home.includes('未配置凭据') && home.includes('本地'), 'engine cards show ready state');
check(home.includes('正在读取文件 42%'), 'upload progress text');
check(home.includes('stt-active-card') && home.includes('weekly-sync.m4a'), 'active strip lists running jobs');
check(home.includes('5 个任务'), 'dateline counts jobs');
const cloudHome = renderToStaticMarkup(h(Home, { jobs, config, providers, env, draft: { ...draft, provider: 'openai' }, setDraft: noop, uploading: null, onPickFile: noop, onStart: noop, onOpen: noop, onCancel: noop, onSettings: noop }));
check(cloudHome.includes('stt-engine-warn') && cloudHome.includes('去设置'), 'missing credentials call-to-action');
check(cloudHome.includes('stt-comp-consent') && cloudHome.includes('OpenAI 兼容接口'), 'cloud consent row names the provider');
clean(cloudHome, 'home (cloud)');
clean(home, 'home');
const emptyHome = renderToStaticMarkup(h(Home, { jobs: [], config, providers, env, draft: { ...draft, file: null }, setDraft: noop, uploading: null, onPickFile: noop, onStart: noop, onOpen: noop, onCancel: noop, onSettings: noop }));
check(emptyHome.includes('stt-drop-btn') && emptyHome.includes('点击选择文件'), 'drop target without file');
check(emptyHome.includes('stt-steps') && emptyHome.includes('三步得到逐字稿'), 'three-step explainer on first run');
check(!emptyHome.includes('stt-recent'), 'no recent card when empty');
clean(emptyHome, 'empty home');

console.log('render: progress and failure');
const progress = renderToStaticMarkup(h(Progress, { job: running, onCancel: noop }));
check(progress.includes('识别语音 · 61%') && progress.includes('stt-steps-line'), 'progress stage with step line');
check((progress.match(/stt-step-line is-done/g) || []).length === 3 && progress.includes('stt-step-line is-active'), 'three steps done, one active');
check(progress.includes('第 12 / 20 段'), 'segment counter');
const progressDl = renderToStaticMarkup(h(Progress, { job: downloading, onCancel: noop }));
check(progressDl.includes('small-decoder.int8.onnx') && progressDl.includes('MB'), 'model download detail');
check(/stt-step-line is-active"[^>]*>[\s\S]*?识别语音/.test(progressDl), 'whisper download counts as the transcribing step');
clean(progressDl, 'progress (download)');
const failedHtml = renderToStaticMarkup(h(Failed, { job: failed, onRetry: noop, onRemove: noop, onBack: noop }));
check(failedHtml.includes('provider/credentials-missing') && failedHtml.includes('还没有这个引擎的密钥'), 'failure card with code and hint');
const cancelledHtml = renderToStaticMarkup(h(Failed, { job: cancelled, onRetry: noop, onRemove: noop, onBack: noop }));
check(cancelledHtml.includes('任务已取消'), 'cancelled card');
clean(failedHtml, 'failed');

console.log('render: sidebar');
const side = renderToStaticMarkup(h(Side, { jobs, counts: { all: 5, active: 2, done: 1, failed: 2 }, filter: 'all', setFilter: noop, selectedId: sample.id, onSelect: noop, onCancel: noop, onRetry: noop, onRemove: noop }));
check((side.match(/stt-item\b/g) || []).length >= 5, 'job rows');
check(side.includes('is-on'), 'selected row highlighted');
check(side.includes('stt-filter') && side.includes('进行中'), 'filter chips');
clean(side, 'sidebar');
const item = renderToStaticMarkup(h(JobItem, { job: running, selected: false, onSelect: noop, onCancel: noop }));
check(item.includes('stt-item-meter') && item.includes('role="button"'), 'running row has meter and is a button');

console.log('render: transcript + player');
const html = renderToStaticMarkup(h(Transcript, { job: sample, transcript, onBack: noop, onRename: noop, onRediarize: noop, onRetry: noop, onRemove: noop, notify: noop, busy: false }));
check(html.includes('说话人'), 'default speaker label rendered');
check(html.includes('甲方'), 'custom speaker name rendered');
check((html.match(/<audio/g) || []).length === 1, 'exactly one <audio> element');
check((html.match(/class="stt-seg"/g) || []).length === 5, 'five segments rendered');
check(html.includes('说话人 1'), 'unnamed speaker falls back to a numbered label');
check(html.includes('stt-band is-speaker') && html.includes('stt-scrub'), 'speaker timeline bands and scrubber');
check(html.includes('00:05') || html.includes('0:05'), 'segment timestamps rendered');
check(html.includes('stt-legend-chip'), 'speaker legend');
clean(html, 'transcript');

console.log('render: settings (6 sections)');
const count = (html, needle) => (typeof needle === 'string' ? html.split(needle).length - 1 : (html.match(needle) ?? []).length);
for (const section of ['general', 'engines', 'diarization', 'output', 'storage', 'advanced']) {
  const settings = renderToStaticMarkup(h(Settings, { section, onSection: noop, env, config, providers, notify: noop, onSaved: noop }));
  check(settings.includes('stt-st-nav') && settings.includes('stt-st-foot'), `${section}: nav and footer`);
  check(settings.length > 1500, `${section}: markup ${settings.length} chars`);
  clean(settings, `settings.${section}`);
}
// ids kept from the previous layout resolve to the section that owns the settings now
for (const [legacy, owner] of [['cloud', '语音模型'], ['engine', '语音模型'], ['models', '本地模型文件']]) {
  const settings = renderToStaticMarkup(h(Settings, { section: legacy, onSection: noop, env, config, providers, notify: noop, onSaved: noop }));
  check((settings.match(/<button[^>]*class="stt-st-tab/g) || []).length === 6 && settings.includes(owner), `legacy section "${legacy}" opens ${owner}`);
}
// navigation groups, unsaved dots and the save bar
const nav = renderToStaticMarkup(h(Settings, { section: 'general', onSection: noop, env, config, providers: providers.map((p) => (p.id === 'openai' ? { ...p, credentials: { ...p.credentials, configured: true } } : p)), notify: noop, onSaved: noop }));
check(['基本', '识别', '产物', '云端', '其他'].every((g) => nav.includes(g)), 'navigation shows five groups');
check(!/stt-st-tab is-(?:dirty|warn)/.test(nav), 'an untouched page with a local engine shows no attention dots');
// a selected cloud engine without credentials, or an enabled relay without keys, is flagged in the navigation
const unconfigured = renderToStaticMarkup(h(Settings, { section: 'general', onSection: noop, env, config: { ...config, defaultProvider: 'openai' }, providers, notify: noop, onSaved: noop }));
check(/stt-st-tab is-warn/.test(unconfigured) && unconfigured.includes('未配置'), 'missing credentials are flagged on the engines section');
const relayOff = renderToStaticMarkup(h(Settings, { section: 'general', onSection: noop, env, config: { ...config, defaultProvider: 'whisper' }, providers, notify: noop, onSaved: noop }));
check(!relayOff.includes('stt-st-tab is-warn') && !relayOff.includes('stt-st-tab is-ready'), 'a disabled relay and a local engine raise no flag');
check(nav.includes('没有未保存的更改') && nav.includes('stt-st-foot-keys'), 'save bar shows the all-saved state and shortcuts');
check(count(nav, 'stt-pathfield') === 1 && !nav.includes('浏览'), 'path fields without the host picker are plain inputs');
check(!nav.includes('输出目录') && !nav.includes('ffmpeg 路径') && nav.includes('ffmpeg 可用'), 'the general page holds the data directory only; ffmpeg is detected, not configured');

// the host directory picker adds a browse button next to path inputs
bindDirectoryPicker(async () => '/Users/me/Media');
const withPicker = renderToStaticMarkup(h(Settings, { section: 'general', onSection: noop, env, config, providers, notify: noop, onSaved: noop }));
check(count(withPicker, 'stt-pathfield-btn') === 1 && withPicker.includes('浏览'), 'directory picker adds a browse button to the data directory');
bindDirectoryPicker(null);

// engines: picker tray, whisper ledger, per-engine settings and model file groups
const engines = renderToStaticMarkup(h(Settings, { section: 'engines', onSection: noop, env, config: { ...config, defaultProvider: 'whisper' }, providers, notify: noop, onSaved: noop }));
check(count(engines, /<button[^>]*class="stt-picker(?: is-on)?"/g) === 2 && engines.includes('role="radiogroup"'), 'local selection shows only the local engine tray');
check(count(engines, 'stt-ledger-row') === 5 && engines.includes('当前选用') && engines.includes('small'), 'whisper model ledger lists five sizes with the chosen one');
check(engines.includes('热词默认权重') === false, 'whisper selection hides paraformer-only settings');
check((engines.match(/<button[^>]*class="stt-tab/g) || []).length === 2 && engines.includes('aria-selected="true" class="stt-tab is-on">本地引擎</button>') && !engines.includes('阿里云百炼'), 'engines page shows group tabs; local keeps the cloud tray hidden');
const cloudEngines = renderToStaticMarkup(h(Settings, { section: 'engines', onSection: noop, env, config: { ...config, defaultProvider: 'dashscope' }, providers, notify: noop, onSaved: noop }));
check(cloudEngines.includes('aria-selected="true" class="stt-tab is-on">云端引擎</button>') && !cloudEngines.includes('Whisper 模型') && ['阿里云百炼', '讯飞长语音', '火山引擎', 'OpenAI 兼容接口'].every((n, i, a) => i === 0 || cloudEngines.indexOf(n) > cloudEngines.indexOf(a[i - 1])), 'cloud selection shows only the cloud group in the reviewed order');
check(count(engines, /<section class="stt-model-group">/g) === 1 && /VAD/.test(engines) && engines.includes('何时需要：') && engines.includes('缺失时：'), 'whisper shows only the model files it needs');
check(engines.includes('stt-st-foot-dirty') === false, 'untouched engines page is not dirty');

const paraformer = renderToStaticMarkup(h(Settings, { section: 'engines', onSection: noop, env, config: { ...config, defaultProvider: 'paraformer' }, providers, notify: noop, onSaved: noop }));
check(paraformer.includes('热词默认权重') && paraformer.includes('常用范围 1–3') && !paraformer.includes('stt-ledger-row'), 'paraformer selection shows hotwords and the weight explanation only');
check(count(paraformer, /<section class="stt-model-group">/g) === 3 && !paraformer.includes('large-v3'), 'paraformer shows its own models, punctuation and the shared VAD only');
const dashscope = renderToStaticMarkup(h(Settings, { section: 'engines', onSection: noop, env, config: { ...config, defaultProvider: 'dashscope' }, providers, notify: noop, onSaved: noop }));
check(dashscope.includes('type="password"') && dashscope.includes('阿里云百炼') && dashscope.includes('stt-modelfield') && dashscope.includes('aria-label="选择模型"') && dashscope.includes('value="paraformer-v2"'), 'cloud engine shows credentials, an editable model field with a picker and its key link');
check(dashscope.includes('stt-ext-link') && dashscope.includes('https://bailian.console.aliyun.com'), 'cloud engine links to where the key is issued');
check(!dashscope.includes('stt-model-group') && !dashscope.includes('本地模型文件') && !dashscope.includes('同意上传音频到云端') && !dashscope.includes('经临时存储中转'), 'cloud engines show no local model files and no upload switches');
check(dashscope.includes('stt-upload-route') && dashscope.includes('经阿里云内置临时存储中转'), 'alibaba states that uploads use its temporary storage while no own storage is enabled');
const ownRelay = renderToStaticMarkup(h(Settings, { section: 'engines', onSection: noop, env, config: { ...config, defaultProvider: 'dashscope', storage: { enabled: true, endpoint: 'https://oss.example.com', bucket: 'b' } }, providers, notify: noop, onSaved: noop }));
check(ownRelay.includes('自有对象存储已启用'), 'own storage that is enabled but incomplete is reported as not in effect yet');
const volc = renderToStaticMarkup(h(Settings, { section: 'engines', onSection: noop, env, config: { ...config, defaultProvider: 'volcengine' }, providers, notify: noop, onSaved: noop }));
check(volc.includes('该引擎只接受文件链接') && volc.includes('去配置中转'), 'a url-only vendor without relay says so and links to the relay page');
clean(engines, 'settings.engines'); clean(dashscope, 'settings.engines-dashscope');

// storage relay explains itself and holds its own credentials
const storage = renderToStaticMarkup(h(Settings, { section: 'storage', onSection: noop, env, config: { ...config, storage: { ...config.storage, enabled: true } }, providers, notify: noop, onSaved: noop }));
check(storage.includes('上传路径与优先级') && storage.includes('自有对象存储（优先生效）') && storage.includes('阿里云内置临时存储（仅阿里云百炼，作为回退）') && storage.includes('type="password"') && storage.includes('阿里云 OSS'), 'storage page states the relay priority and asks for its own keys');
for (const d of disposers) d();
console.log(failures ? `\n${failures} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
