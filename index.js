/**
 * dsh-voice-to-text — speech → speaker-separated transcript plugin for DeepSeek Harness.
 * Host entry: wires config, storage, the sherpa-onnx engine worker, the pipeline, the HTTP API and the Agent tools.
 * Design: docs/plans/2026-12-06-dsh-voice-to-text-design.md
 */
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, SERVICE_NAME } from './src/shared/constants.js';
import { Config, resolveConfig } from './src/host/config.js';
import { AudioServer } from './src/host/audioserver.js';
import { resolveFfmpeg } from './src/host/ffmpeg.js';
import { EngineClient } from './src/host/engine.js';
import { JobStore } from './src/host/job-store.js';
import { ModelStore } from './src/host/model-store.js';
import { dshSpawnFn, nodeSpawnFn } from './src/host/process.js';
import { Pipeline } from './src/host/pipeline.js';
import { createOpenAiProvider, createDashscopeProvider, createTencentProvider, createVolcengineProvider, createXfyunProvider } from './src/host/providers/cloud.js';
import { createParaformerProvider, createSenseVoiceProvider, createWhisperProvider } from './src/host/providers/local.js';
import { registerRoutes } from './src/host/routes.js';
import { SttService } from './src/host/service.js';
import { registerTools } from './src/host/tools.js';

export const name = PLUGIN_ID;
// Services read at construction time are required; `tools` and `web` are optional and attached via scoped inject below.
export const inject = ['webServer', 'connection', 'subprocess', 'credentials', 'configEditor'];
export { Config };
export const reuse = true;

const WORKER_PATH = fileURLToPath(new URL('./src/worker/main.js', import.meta.url));

/** @param {any} ctx */
function logger(ctx) {
  // The host logger exposes info/warn/error (no .log); console is the fallback.
  let base = console;
  try { if (ctx.logger && typeof ctx.logger.error === 'function') base = ctx.logger; } catch { /* logger not available */ }
  const line = typeof base.log === 'function' ? base.log.bind(base) : typeof base.info === 'function' ? base.info.bind(base) : console.log.bind(console);
  return /** @type {(msg: string, err?: unknown) => void} */ ((msg, err) => (err ? base.error(`[dsh-voice-to-text] ${msg}`, err) : line(`[dsh-voice-to-text] ${msg}`)));
}

/** @param {any} ctx @param {any} rawConfig */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  const log = logger(ctx);
  const dataRoot = resolve(expandHome(config.dataRoot) || join(homedir(), '.dsh', 'data', 'dsh-voice-to-text'));
  const jobsDir = join(dataRoot, 'jobs');
  const spawn = dshSpawnFn(ctx.subprocess);
  const fetchImpl = fetch;

  const store = new JobStore(jobsDir);
  const models = new ModelStore(dataRoot, { origins: config.modelOrigins, fetch: fetchImpl, log, spawn });
  const engine = new EngineClient({ spawn, workerPath: WORKER_PATH, cwd: dataRoot, log });
  const providers = new Map([
    ['whisper', createWhisperProvider({ dataRoot })],
    ['paraformer', createParaformerProvider({ dataRoot })],
    ['sensevoice', createSenseVoiceProvider({ dataRoot })],
    ['openai', createOpenAiProvider(fetchImpl)],
    ['dashscope', createDashscopeProvider(fetchImpl)],
    ['volcengine', createVolcengineProvider(fetchImpl)],
    ['tencent', createTencentProvider(fetchImpl)],
    ['xfyun', createXfyunProvider(fetchImpl)],
  ]);
  /** @type {SttService | undefined} */
  let service;
  const pipeline = new Pipeline({
    dataRoot, store, models, engine, config, spawn, providers,
    resolveFfmpeg,
    secrets: undefined, fetchImpl, log,
    onChange: (job) => service?.onChange?.(job),
  });
  // Serves audio bytes directly to the browser on a loopback port — the shell's request forward
  // strips content-length, which breaks `<audio>` seeking on long recordings.
  const audioServer = new AudioServer(log);
  service = new SttService({
    config, dataRoot, store, models, engine, pipeline, providers, audio: audioServer,
    credentials: ctx.credentials, log,
    onChange: () => {},
  });
  pipeline.secrets = service.secrets;

  ctx.provide(SERVICE_NAME, service);
  ctx.effect(() => () => { engine.stop(); audioServer.stop(); });

  registerRoutes(ctx, service);
  // Optional integrations: these scopes only run while the service exists and are disposed with it.
  ctx.inject(['tools'], (scope) => { registerTools(scope, service); });
  // NOTE: deliberately no `ctx.inject(['web'])` override here — the harness web-fetch bridge
  // rejects or hangs on outbound vendor/model requests ("signals[0] is not of type AbortSignal").
  // The plain global fetch (undici in the Electron main process) works for every endpoint we call.

  // Startup housekeeping runs after the routes are live so a slow disk never delays the API.
  void (async () => {
    await mkdir(jobsDir, { recursive: true });
    await mkdir(join(dataRoot, 'uploads'), { recursive: true });
    await mkdir(join(dataRoot, 'models'), { recursive: true });
    const { loaded, interrupted } = await store.load();
    if (interrupted) log(`${interrupted} interrupted job(s) marked failed`);
    const removed = await service.cleanupRetention();
    if (loaded) log(`${loaded} job(s) loaded`);
    void removed;
  })().catch((e) => log('startup housekeeping failed', e));
}

/** `~` → home directory. @param {string} p */
function expandHome(p) {
  return typeof p === 'string' ? p.replace(/^~(?=$|\/)/, homedir()) : p;
}
