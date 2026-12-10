// Visual smoke: renders the real client bundle in headless Chromium against a mocked API and the real
// DSH theme sheets, then saves screenshots (light + dark) to .shots/ for design review.
import http from 'node:http';
import { readFile, mkdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { dictionaries } from '../src/client/i18n.js';
import { API_PREFIX } from '../src/shared/constants.js';
import * as fx from './fixtures.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const OUT = path.join(root, '.shots');
const AUDIO = '/tmp/dsh-voice-to-text-test/dialogue.wav';
const WIDTH = Number(process.env.STT_SHOT_WIDTH || 1440);
const HEIGHT = Number(process.env.STT_SHOT_HEIGHT || 900);

const themeCss = (file, fallback) => {
  try {
    return execFileSync('node', [path.join(root, '.tools/asar.mjs'), 'cat', `dsh/node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/${file}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    console.warn('[visual-smoke] DSH theme sheet unavailable, falling back to a minimal sheet');
    return existsSync(fallback) ? require('node:fs').readFileSync(fallback, 'utf8') : 'body{--dsw-alias-bg-base:#fff;--dsw-alias-label-primary:#111}';
  }
};

const clientJs = await readFile(path.join(root, 'client.js'), 'utf8');
// React ships with the DSH profile rather than with this bundle (the browser supplies it at runtime).
const home = process.env.HOME || '~';
const resolveFrom = (req, id) => { try { return req.resolve(id); } catch { return undefined; } };
// `exports` in react 18.3.1 hides ./umd, so locate the package root and read the file next to it.
const packageFile = (name, file) => {
  const candidates = [require, ...['profiles/web', 'profiles', 'profiles/desktop'].map((dir) => createRequire(path.join(home, '.dsh', dir, 'node_modules/dsh-voice-to-text-resolve.cjs')))];
  for (const req of candidates) {
    const entry = resolveFrom(req, name);
    const found = entry ? path.join(path.dirname(entry), file) : undefined;
    if (found && existsSync(found)) return found;
  }
  return undefined;
};
const reactPath = packageFile('react', 'umd/react.development.js');
const reactDomPath = packageFile('react-dom', 'umd/react-dom.development.js');
if (!reactPath || !reactDomPath) { console.error('react / react-dom UMD builds not found (need a DSH profile with react)'); process.exit(2); }
const reactJs = await readFile(reactPath, 'utf8');
const reactDomJs = await readFile(reactDomPath, 'utf8');
const baseCss = themeCss('base.css', '/tmp/dsw-base.css');
const dpCss = themeCss('design-platform.css', '/tmp/dsw-dp.css');

const html = `<!doctype html><html lang="zh-CN" data-platform="darwin"><head><meta charset="utf-8"><title>dsh-voice-to-text</title>
<link rel="stylesheet" href="/theme/base.css"><link rel="stylesheet" href="/theme/dp.css">
<style>html,body,#root{height:100%;margin:0}:root{--dsh-frame-leading-clearance:${process.env.STT_CLEARANCE ?? '72px'}}</style>
</head><body><div id="root"></div>
<script>window.__pageErrors=[];window.addEventListener('error',(e)=>window.__pageErrors.push(String(e.message)));
let def=null;window.__ModuleLoader__={load(d){def=d;}};</script>
<script src="/react.js"></script><script src="/react-dom.js"></script>
<script>const R=window.React;const make=(type,props,key)=>{if(!props)return R.createElement(type,null);const {children,...rest}=props;const cfg=key===undefined?rest:{...rest,key};return children===undefined?R.createElement(type,cfg):R.createElement(type,cfg,...(Array.isArray(children)?children:[children]));};
window.ReactJSX={Fragment:R.Fragment,jsx:make,jsxs:make};</script>
<script src="/client.js"></script>
<script>(async()=>{const zh=await (await fetch('/zh.json')).json();
const t=(k,p)=>{let s=zh[k]??k;if(p)for(const [n,v] of Object.entries(p))s=s.split('{'+n+'}').join(String(v));return s;};
const req=(id)=>{if(id==='react')return window.React;if(id==='react/jsx-runtime')return window.ReactJSX;throw new Error('unexpected require: '+id);};
const mod=def.factory(req);const registrations=[];
const ctx={effect(fn){try{const d=fn();return typeof d==='function'?d:()=>{};}catch(e){window.__pageErrors.push(String(e.stack||e));return()=>{};}},
inject(names,cb){return cb(names.includes('uiWorkspace')?{...ctx,uiWorkspace:{pickDirectory:async()=>'/Users/me/Media'}}:ctx);},locale:{register(){return ()=>{};},bind(){return (k,p)=>t(k,p);}},
slots:{inject(name,fn){return fn();},register(options,Component){registrations.push({options,Component});return ()=>{};}}};
mod.apply(ctx);const main=registrations.find((r)=>r.options.name==='main');
window.ReactDOM.createRoot(document.getElementById('root')).render(window.React.createElement(main.Component,{}));window.__ready=true;})();
</script></body></html>`;

const findJob = (id) => fx.jobs.find((j) => j.id === id);
const credentials = Object.fromEntries(fx.providers.filter((p) => p.credentials.scope).map((p) => [p.credentials.scope, { fields: p.credentials.fields }]));
const json = (res, body, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify(body)); };

function handleApi(pathname, res) {
  const rest = pathname.replace(new RegExp(`^${API_PREFIX}/?`), '');
  const parts = rest.split('/').filter(Boolean);
  if (rest === '' || rest === 'env') return json(res, { ...fx.env });
  if (rest === 'config') return json(res, { config: fx.config });
  if (rest === 'providers') return json(res, { providers: fx.providers });
  if (rest === 'credentials') return json(res, { credentials });
  if (rest === 'models') return json(res, { models: fx.models, catalog: {} });
  if (/^providers\/[^/]+\/models$/.test(rest)) return json(res, { supported: true, source: 'remote', models: ['paraformer-v2', 'fun-asr', 'qwen3-asr-flash-filetrans', 'qwen-audio-3.1-asr-flash-filetrans', 'qwen-audio-3.0-asr-flash-filetrans', 'paraformer-8k-v2'], fetched: 6, total: 236 });
  if (parts[0] === 'jobs' && parts.length === 1) return json(res, { jobs: fx.jobs, total: fx.jobs.length });
  if (parts[0] === 'jobs' && parts.length >= 2) {
    const job = findJob(parts[1]);
    if (!job) return json(res, { error: { code: 'job/not-found', message: 'not found' } }, 404);
    if (parts[2] === 'transcript.json') return json(res, { transcript: { ...fx.transcript, jobId: job.id, input: job.input } });
    if (parts[2] === 'transcript') return json(res, { text: fx.transcript.segments.map((s) => s.text).join('\n'), truncated: false, total: fx.transcript.segments.length });
    if (parts[2] === 'audio') {
      if (!existsSync(AUDIO)) return json(res, { error: { code: 'job/not-found', message: 'no audio' } }, 404);
      res.setHeader('content-type', 'audio/wav');
      return res.end(require('node:fs').readFileSync(AUDIO));
    }
    return json(res, { job });
  }
  return json(res, { ok: true });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  const send = (type, body) => { res.setHeader('content-type', type); res.end(body); };
  if (pathname === '/') return send('text/html; charset=utf-8', html);
  if (pathname === '/client.js') return send('text/javascript; charset=utf-8', clientJs);
  if (pathname === '/react.js') return send('text/javascript; charset=utf-8', reactJs);
  if (pathname === '/react-dom.js') return send('text/javascript; charset=utf-8', reactDomJs);
  if (pathname === '/theme/base.css') return send('text/css; charset=utf-8', baseCss);
  if (pathname === '/theme/dp.css') return send('text/css; charset=utf-8', dpCss);
  if (pathname === '/zh.json') return send('application/json', JSON.stringify(dictionaries.zh));
  if (pathname === '/favicon.ico') { res.statusCode = 204; return res.end(); }
  if (pathname.startsWith(API_PREFIX)) { req.resume(); return handleApi(pathname, res); }
  res.statusCode = 404; res.end('not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

const launch = () => chromium.launch({ channel: 'chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required'] })
  .catch(() => chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] }));
const browser = await launch();
const errors = [];
let failed = 0;
const check = (ok, label) => { console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`); if (!ok) failed++; };

async function newPage(dark) {
  const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, locale: 'zh-CN' });
  const page = await context.newPage();
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`[pageerror] ${err.message}`));
  await page.goto(base + '/');
  await page.waitForSelector('.stt-root', { timeout: 15000 });
  if (dark) await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''));
  await page.waitForTimeout(900);
  return page;
}
const shot = async (page, name, opts = {}) => { await page.waitForTimeout(700); await page.screenshot({ path: path.join(OUT, `${name}.png`), ...opts }); console.log(`  shot ${name}.png`); };

if (process.env.STT_EVAL) {
  const page = await newPage(false);
  for (const sel of (process.env.STT_CLICK || '').split('|||').filter(Boolean)) { await page.locator(sel).first().click(); await page.waitForTimeout(500); }
  console.log(JSON.stringify(await page.evaluate(process.env.STT_EVAL), null, 2));
  await browser.close(); server.closeAllConnections?.(); server.close(); process.exit(0);
}

for (const dark of [false, true]) {
  const theme = dark ? 'dark' : 'light';
  const page = await newPage(dark);
  const height = HEIGHT === 900 ? 1200 : HEIGHT;
  await page.setViewportSize({ width: WIDTH, height });
  await shot(page, `home-${theme}`);
  if (!dark) {
    // a cloud engine states where the audio goes and asks for the acknowledgement once
    await page.locator('.stt-engine', { hasText: '阿里云百炼' }).click();
    await shot(page, 'home-cloud-light');
    await page.locator('.stt-engine', { hasText: '火山引擎' }).click();
    await shot(page, 'home-cloud-norelay-light');
    await page.locator('.stt-engine', { hasText: 'Paraformer' }).first().click();
  }
  await page.locator('.stt-item', { hasText: 'weekly-sync' }).click();
  await shot(page, `progress-${theme}`);
  await page.locator('.stt-item', { hasText: '路演彩排' }).click();
  await shot(page, `failed-${theme}`);
  await page.locator('.stt-item', { hasText: '产品周会' }).click();
  await page.waitForSelector('.stt-reader', { timeout: 10000 });
  await shot(page, `reader-${theme}`);
  if (!dark) {
    await page.locator('.stt-play').click();
    await page.waitForTimeout(1500);
    await page.locator('.stt-seg').nth(1).click();
    await shot(page, 'reader-playing');
  }
  await page.setViewportSize({ width: WIDTH, height: HEIGHT });
  await page.locator('.stt-tab', { hasText: '设置' }).click();
  await page.waitForSelector('.stt-st', { timeout: 5000 });
  await shot(page, `settings-general-${theme}`);
  // the engines page starts on the local engine; open it again with a cloud engine selected
  await page.locator('.stt-st-tab', { hasText: '语音模型' }).click();
  await shot(page, `settings-engines-${theme}`);
  const pickEngine = (name) => page.evaluate((n) => [...document.querySelectorAll('.stt-picker')].find((b) => b.textContent.includes(n))?.click(), name);
  // Group tabs are .stt-tab buttons labelled 本地引擎 / 云端引擎 (exact text; the main tabs
  // 首页/任务/设置 use .stt-tab too, but no main tab shares these two labels).
  const switchGroup = (label) => page.evaluate((t) => [...document.querySelectorAll('.stt-tab')].find((b) => b.textContent.trim() === t)?.click(), label);
  if (!dark) {
    await pickEngine('Whisper');
    await shot(page, 'settings-engines-whisper-light');
  }
  await switchGroup('云端引擎');
  await page.waitForTimeout(300);
  await pickEngine('阿里云百炼');
  await shot(page, `settings-engines-cloud-${theme}`);
  if (!dark) {
    await pickEngine('火山引擎');
    await shot(page, 'settings-engines-volcengine-light');
    await switchGroup('本地引擎');
    await page.waitForTimeout(300);
  }
  await page.evaluate(() => document.querySelectorAll('.stt-st-tab')[1].click());
  await page.waitForTimeout(300);
  for (const [label, file] of [['说话人分离', 'diarization'], ['输出', 'output'], ['对象存储中转', 'storage'], ['高级', 'advanced']]) {
    await page.locator('.stt-st-tab', { hasText: label }).click();
    await shot(page, `settings-${file}-${theme}`);
  }
  // a short window must not stretch the save bar
  await page.setViewportSize({ width: WIDTH, height: 600 });
  await page.locator('.stt-st-tab', { hasText: '基本' }).locator('xpath=..').locator('~ button').first().click().catch(() => {});
  await page.locator('.stt-st-tab').first().click();
  await shot(page, `settings-short-${theme}`);
  await page.setViewportSize({ width: WIDTH, height: HEIGHT });
  if (!dark) {
    await page.setViewportSize({ width: 1024, height: 760 });
    await page.locator('.stt-tab', { hasText: /工作台|任务/ }).click();
    await page.locator('.stt-back').click();
    await shot(page, 'home-narrow');
    await page.setViewportSize({ width: WIDTH, height: HEIGHT });
  }
  await page.context().close();
}
await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 8000))]);
server.closeAllConnections?.();
server.close();

const pageErrors = errors.filter((e) => !/favicon/.test(e));
check(pageErrors.length === 0, 'no console/page errors');
if (pageErrors.length) console.log(pageErrors.slice(0, 12).join('\n'));
check((await stat(OUT)).isDirectory(), `screenshots in ${path.relative(root, OUT)}`);
console.log(failed ? `VISUAL SMOKE FAILED (${failed})` : 'ALL VISUAL CHECKS PASSED');
process.exit(failed ? 1 : 0);
