// DOM-level client check: mounts the built client.js (the exact artifact the GUI loads) in jsdom against the real
// Host entry running on a local HTTP server, lets its effects run with real API data, clicks through the job list,
// the transcript view and the settings tab, and reports every error React or the page logs.
// Usage: node scripts/dom-smoke.mjs [dataRoot=/tmp/dsh-voice-to-text-host] [whisperModel=tiny] [audio=/tmp/dsh-voice-to-text-test/dialogue.wav]
import { spawn as nodeSpawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { apply } from '../index.js';
import { API_PREFIX, API_ROUTE } from '../src/shared/constants.js';

const dataRoot = process.argv[2] ?? '/tmp/dsh-voice-to-text-host';
const whisperModel = process.argv[3] ?? 'tiny';
const audio = process.argv[4] ?? '/tmp/dsh-voice-to-text-test/dialogue.wav';

// ───────────────────────── real Host entry on a fake cordis context (same harness as host-smoke.mjs) ─────────────────────────
const routes = [];
const tools = new Map();
const records = new Map();
const credentials = {
  resolve: async () => undefined,
  readRecord: async (k) => records.get(k),
  describeRecord: async (k) => ({ configured: records.has(k), writable: true }),
  listRecords: async () => [...records.keys()],
  modifyRecord: async (k, fn) => { const next = await fn(records.get(k)); if (next) records.set(k, next); else records.delete(k); },
  deleteRecord: async (k) => records.delete(k),
};
const services = {
  credentials,
  subprocess: {
    spawn(spec) {
      const child = nodeSpawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout: child.stdout, stderr: child.stderr, done: new Promise((r) => child.on('exit', (exitCode, signal) => r({ exitCode, signal }))), terminate: () => child.kill('SIGKILL') };
    },
  },
  tools: { register(def) { tools.set(def.name, def); } },
};
const hostCtx = {
  effect(fn) { return fn(); },
  subprocess: services.subprocess,
  credentials,
  get(name) { return services[name]; },
  inject(names, callback) { return names.every((n) => services[n]) ? callback(hostCtx) : undefined; },
  provide() {},
  fiber: { entry: null },
  connection: { requestRejection: () => undefined },
  webServer: { register({ kind, path, handler }) { routes.push({ kind, path, handler }); return () => {}; } },
  logger: console,
};
apply(hostCtx, { dataRoot, modelOrigins: ['https://hf-mirror.com', 'https://huggingface.co'], whisperModel, defaultProvider: 'whisper', output: { formats: ['md', 'srt', 'json', 'txt'] } });
await new Promise((r) => setTimeout(r, 300));

const PREFIX = API_PREFIX;
const server = createServer((req, res) => {
  const route = routes.find((r) => r.kind === 'prefix' && (req.url === r.path || req.url.startsWith(`${r.path}/`)));
  if (!route) { res.statusCode = 404; res.end('no route'); return; }
  Promise.resolve(route.handler(req, res)).catch((e) => { res.statusCode = 500; res.end(JSON.stringify({ error: { code: e.code, message: e.message, stack: e.stack } })); });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}${PREFIX}`;

// ───────────────────────── jsdom page + the exact client.js artifact ─────────────────────────
const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
  url: `${base}/`, pretendToBeVisual: true, runScripts: 'outside-only',
});
const { window } = dom;
const errors = [];
const notes = [];
const origError = console.error;
console.error = (...args) => { errors.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' ')); origError('[console.error]', ...args.map((a) => (a instanceof Error ? a.stack : a))); };
window.console.error = console.error;
window.console.warn = (...args) => notes.push(args.map(String).join(' '));
window.addEventListener('error', (event) => errors.push(`window error: ${event.error?.stack ?? event.message}`));
window.addEventListener('unhandledrejection', (event) => errors.push(`unhandled rejection: ${event.reason?.stack ?? event.reason}`));
process.on('unhandledRejection', (reason) => errors.push(`node unhandled rejection: ${reason?.stack ?? reason}`));

// jsdom has no fetch: route document-relative URLs to the real server above.
window.structuredClone = globalThis.structuredClone; // jsdom lacks it; every real browser has it
window.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url, `${base}/`).href;
  // The client runs in the jsdom realm, so AbortSignal.timeout() yields a jsdom signal; undici's
  // fetch rejects cross-realm signals with a TypeError. Node's fetch cannot honor it anyway —
  // drop it (aborted signals still surface as an AbortError, like a real browser would).
  let safeInit = init;
  if (init?.signal && !(init.signal instanceof AbortSignal)) {
    const aborted = init.signal.aborted;
    safeInit = { ...init, signal: undefined };
    if (aborted) { const e = new Error('The operation was aborted.'); e.name = 'AbortError'; throw e; }
  }
  try { return await fetch(url, safeInit); } catch (error) { errors.push(`fetch ${url}: ${error?.stack ?? error}`); throw error; }
};
let loaded;
window.__ModuleLoader__ = { load(definition) { loaded = definition; } };

// react-dom reads window/document/navigator from Node globals at import time: expose jsdom's first.
for (const key of Object.getOwnPropertyNames(window)) {
  if (!(key in globalThis)) { try { globalThis[key] = window[key]; } catch { /* read-only */ } }
}
globalThis.window = window; globalThis.document = window.document;
const profileRequire = createRequire(resolve(homedir(), '.dsh/profiles/desktop/package.json'));
const React = profileRequire('react');
const { createRoot } = profileRequire('react-dom/client');
const external = { react: React, 'react/jsx-runtime': profileRequire('react/jsx-runtime') };

window.eval(await readFile(new URL('../client.js', import.meta.url), 'utf8'));
if (!loaded) throw new Error('client.js did not call window.__ModuleLoader__.load');

const registrations = [];
const locale = { register: () => () => {}, bind: () => (key) => key };
const clientCtx = {
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {}; },
  // the host directory picker is available in this run, so path fields get a browse button
  inject(names, callback) {
    const extra = {};
    for (const n of names) { if (n === 'locale') extra.locale = locale; else if (n === 'uiWorkspace') extra.uiWorkspace = { pickDirectory: async () => '/Users/me/Media' }; else return undefined; }
    return callback({ ...clientCtx, ...extra });
  },
  locale,
  slots: {
    inject(name, fn) { return fn(); },
    register(options, Component) { registrations.push({ options, Component }); return () => {}; },
  },
};
const clientModule = loaded.factory((id) => { if (!(id in external)) throw new Error(`client.js requires an unbundled module: ${id}`); return external[id]; });
clientModule.apply(clientCtx);

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? '  ✓' : '  ✗'} ${ok ? '' : ' '}${what}`); if (!ok) failures++; };

console.log('client registration');
check(loaded.id === 'dsh-voice-to-text', `module id: ${loaded.id}`);
const main = registrations.find((r) => r.options.name === 'main');
check(main?.options.key === 'stt-transcriber', `main keyed slot: ${main?.options.key}`);
check(registrations.some((r) => r.options.name === 'sidebar.panellist' && r.options.id === 'stt-transcriber'), 'sidebar.panellist entry');
check(document.querySelector('style[data-plugin-css]') !== null, 'stylesheet injected');

// ───────────────────────── mount + let effects run with real data ─────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = () => document.getElementById('root').textContent.replace(/\s+/g, ' ').trim();
const root = createRoot(document.getElementById('root'));
root.render(React.createElement(main.Component, { renderSlot: () => null }));
await sleep(1500);

console.log('initial render');
check(text().length > 20, `text rendered: ${text().slice(0, 80)}`);
check(document.querySelector('.stt-root') !== null && document.querySelector('.stt-brand-name')?.textContent === '语音转逐字稿', 'brand header rendered');
check(document.querySelector('.stt-masthead') !== null && document.querySelector('.stt-drop') !== null, 'masthead and drop zone present');
check(document.querySelector('.stt-side') !== null, 'job list rendered (empty on a fresh data root)');
check(document.querySelectorAll('.stt-engine').length === 6, 'six engine cards');
check(document.querySelectorAll('[style*="--dh-"], .stt-root').length > 0 && getComputedStyle(document.querySelector('.stt-kicker')).letterSpacing !== '', 'stylesheet applied (kicker tracking)');
check(errors.length === 0, `no errors (${errors.length})`);
for (const e of errors) console.log(`      ${e.split('\n').slice(0, 4).join('\n      ')}`);

console.log('settings tab');
document.querySelectorAll('.stt-tab')[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(400);
check(document.querySelector('.stt-st-nav') !== null && document.querySelectorAll('.stt-st-tab').length === 6 && document.querySelectorAll('.stt-st-nav-group').length === 5, `settings nav rendered (${document.querySelectorAll('.stt-st-tab').length} sections in ${document.querySelectorAll('.stt-st-nav-group').length} groups)`);
check(document.querySelector('.stt-st-pane')?.textContent.length > 40, `general section text: ${(document.querySelector('.stt-st-pane')?.textContent ?? '').slice(0, 80)}`);
check(document.querySelectorAll('.stt-pathfield-btn').length === 1 && !document.body.textContent.includes('ffmpeg 路径'), 'the general page offers the picker for the data directory only');
const savedDataRoot = document.querySelector('.stt-pathfield input').value;
// "browse" writes the chosen folder into the field
document.querySelector('.stt-pathfield-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(300);
check(document.querySelector('.stt-pathfield input').value === '/Users/me/Media', 'data root picked through the host directory picker');
check(document.querySelector('.stt-st-foot-dirty') !== null && /已修改/.test(document.querySelector('.stt-st-foot-dirty').textContent), 'save bar lists the changed section');
// unsaved edits survive switching sections; cancel restores the saved values
document.querySelectorAll('.stt-st-tab')[4].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(250);
check(document.querySelectorAll('.stt-st-tab').length === 6 && document.querySelector('.stt-st-foot-dirty') !== null, 'unsaved marker follows across sections');
[...document.querySelectorAll('.stt-st-foot-acts button')].find((el) => el.textContent.trim() === '取消').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(250);
check(document.querySelector('.stt-st-foot-dirty') === null, 'cancel clears the save bar');
document.querySelectorAll('.stt-st-tab')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(250);
check(document.querySelectorAll('.stt-pathfield input')[0].value === savedDataRoot, `cancel discards the draft (back to "${savedDataRoot}")`);
const sectionNames = ['engines', 'diarization', 'output', 'storage', 'advanced'];
for (let i = 0; i < sectionNames.length; i += 1) {
  document.querySelectorAll('.stt-st-tab')[i + 1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await sleep(250);
  check((document.querySelector('.stt-st-pane')?.textContent ?? '').length > 40, `${sectionNames[i]} section rendered`);
}
if (text().includes('错误')) {
  // Diagnose the rejected loader: replay its steps inside the page and surface the stack.
  const probe = await window.eval(`(async () => { const out = []; for (const path of ['config', 'env', 'providers', 'credentials', 'models']) {
    try { const res = await fetch('${API_ROUTE}/' + path); const body = await res.json(); out.push(path + ' ok ' + JSON.stringify(body).length); }
    catch (error) { out.push(path + ' ERR ' + (error?.stack ?? error)); } }
    try { structuredClone({ a: 1 }); out.push('structuredClone ok'); } catch (error) { out.push('structuredClone ERR ' + (error?.stack ?? error)); } return out.join(' | '); })()`);
  console.log(`      probe: ${probe}`);
}
check(!text().includes('错误'), 'no error toast in settings');
check(errors.length === 0, `no errors after settings (${errors.length})`);
for (const e of errors) console.log(`      ${e.split('\n').slice(0, 4).join('\n      ')}`);
document.querySelectorAll('.stt-tab')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await sleep(300);
check(document.querySelector('.stt-masthead') !== null, 'back to the library');

// ───────────────────────── a real job while the page is mounted ─────────────────────────
console.log('job through the UI');
const bytes = await readFile(audio);
const upload = await fetch(`${base}/upload?name=${encodeURIComponent('dialogue.wav')}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes });
const uploaded = await upload.json();
const submitted = await (await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: { type: 'upload', uploadId: uploaded.uploadId, name: uploaded.name }, options: { provider: 'whisper', diarization: true, formats: ['md', 'srt'] } }) })).json();
check(typeof submitted.job?.id === 'string', `submitted: ${submitted.job?.id ?? JSON.stringify(submitted.error)}`);
const rowFor = () => [...document.querySelectorAll('.stt-item')].find((el) => el.textContent.includes('dialogue.wav'));
let stageSeen = false;
for (let i = 0; i < 40 && !stageSeen; i += 1) {
  await sleep(400);
  const row = rowFor();
  if (row && document.querySelector('.stt-stage') === null) { (row.querySelector('.stt-hit') ?? row).dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await sleep(500); }
  stageSeen = document.querySelector('.stt-stage') !== null && !document.querySelector('.stt-reader');
}
check(stageSeen, 'progress stage rendered while the job runs');
if (stageSeen) check(document.querySelectorAll('.stt-step-line').length >= 5 && document.querySelector('.stt-step-line.is-active') !== null, 'stage step line with an active step');
let state = '';
for (let i = 0; i < 150 && state !== 'done' && state !== 'failed'; i += 1) { await sleep(1000); state = (await (await fetch(`${base}/jobs/${submitted.job.id}`)).json()).job?.state ?? ''; }
check(state === 'done', `job state: ${state}`);
for (let i = 0; i < 20 && document.querySelector('.stt-reader') === null; i += 1) await sleep(500); // the selected job refreshes every second until it settles, then loads the transcript
check(rowFor() !== null, 'job row visible');
check(document.querySelector('.stt-reader') !== null, 'reader opened for the selected job');
check(document.querySelectorAll('audio').length === 1, `audio elements: ${document.querySelectorAll('audio').length}`);
check((document.querySelector('.stt-transcript')?.textContent ?? '').includes('说话人'), 'transcript rendered');
check(document.querySelectorAll('.stt-seg').length > 0 && document.querySelectorAll('.stt-legend-chip').length >= 1, `segments: ${document.querySelectorAll('.stt-seg').length}, legend chips: ${document.querySelectorAll('.stt-legend-chip').length}`);

console.log('rename a speaker');
(document.querySelector('.stt-spk'))?.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); // .stt-spk is the button itself — no nested .stt-hit
await sleep(200);
const nameInput = document.querySelector('.stt-spk-input');
check(nameInput !== null, 'rename input opens');
if (nameInput) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(nameInput, '主持人');
  nameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await sleep(100);
  nameInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await sleep(1500);
  check(text().includes('主持人'), 'renamed speaker persisted and re-rendered');
}
check(errors.length === 0, `no errors after transcript (${errors.length})`);
for (const e of errors) console.log(`      ${e.split('\n').slice(0, 6).join('\n      ')}`);
console.log(errors.length ? `  notes: ${notes.slice(0, 5).join(' | ')}` : '');

root.unmount();
server.close();
console.log(failures ? `DOM SMOKE FAILED (${failures})` : 'ALL DOM CHECKS PASSED');
process.exit(failures ? 1 : 0);
