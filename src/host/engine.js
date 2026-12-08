/**
 * Engine client: owns the local sherpa-onnx worker process and talks to it over loopback HTTP.
 * One worker per plugin; native inference blocks the worker's event loop, so the Host queues jobs
 * and streams progress lines back to the pipeline.
 */
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { SttError, toSttError } from './errors.js';
import { startProcess } from './process.js';

/** Drain an IncomingMessage to a string. @param {import('node:http').IncomingMessage} res */
async function readAll(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** @typedef {{ type: 'progress', index: number, total: number } | { type: 'done', segments: any[] } | { type: 'error', error: { code: string, message: string } } } AsrLine */

export class EngineClient {
  /**
   * @param {{ spawn: import('./process.js').SpawnFn, workerPath: string, cwd: string, log?: (msg: string, err?: unknown) => void, readyTimeoutMs?: number, idleMs?: number }} options
   */
  constructor(options) {
    this.spawn = options.spawn;
    this.workerPath = options.workerPath;
    this.cwd = options.cwd;
    this.log = options.log ?? (() => {});
    this.readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
    this.idleMs = options.idleMs ?? 15 * 60_000;
    /** @type {import('./process.js').Proc | undefined} */
    this.proc = undefined;
    /** @type {{ port: number, token: string } | undefined} */
    this.ready = undefined;
    /** @type {Promise<{ port: number, token: string }> | undefined} */
    this.starting = undefined;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    this.idleTimer = undefined;
    this.lastStderr = '';
    this.state = 'stopped';
  }

  /** @returns {{ state: string, port?: number }} */
  status() {
    return { state: this.state, ...(this.ready ? { port: this.ready.port } : {}) };
  }

  /**
   * Make sure a ready worker exists. Concurrent callers share one start.
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ port: number, token: string }>}
   */
  async ensure(signal) {
    if (this.ready && this.proc) return this.ready;
    if (!this.starting) {
      this.starting = this.start(signal).finally(() => { this.starting = undefined; });
    }
    return this.starting;
  }

  /** @param {AbortSignal} [signal] */
  async start(signal) {
    signal?.throwIfAborted();
    this.state = 'starting';
    const token = randomBytes(32).toString('hex');
    const proc = startProcess(this.spawn, [process.execPath, this.workerPath], {
      cwd: this.cwd,
      env: { DSH_STT_WORKER_TOKEN: token, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this.lastStderr = '';
    let stderr = '';
    proc.stderr?.on('data', (/** @type {Buffer} */ d) => { stderr += d.toString('utf8'); if (stderr.length > 8000) stderr = stderr.slice(-8000); this.lastStderr = stderr; });
    const exited = () => {
      if (this.proc === proc) { this.proc = undefined; this.ready = undefined; this.state = 'stopped'; }
    };
    proc.done.then(exited, exited);
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      let settled = false;
      const fail = (/** @type {Error} */ e) => { if (!settled) { settled = true; cleanup(); reject(e); } };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        proc.stdout?.off('data', onData);
      };
      const onAbort = () => fail(toSttError(signal?.reason ?? new Error('aborted'), 'job/cancelled'));
      const timer = setTimeout(() => fail(new SttError('engine/start-failed', 'the local engine did not become ready in time', { details: { stderr: stderr.slice(-2000) } })), this.readyTimeoutMs);
      const onData = (/** @type {Buffer} */ d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed.port === 'number') {
            settled = true;
            cleanup();
            resolve(parsed.port);
          }
        } catch { /* not the ready line */ }
      };
      proc.stdout?.on('data', onData);
      signal?.addEventListener('abort', onAbort, { once: true });
      proc.done.then((o) => fail(new SttError('engine/start-failed', `the local engine exited before it was ready (code ${o.code ?? o.signal})`, { details: { stderr: stderr.slice(-2000) } })), fail);
    }).catch(async (e) => {
      proc.kill();
      exited();
      throw e;
    });
    signal?.throwIfAborted();
    this.ready = { port, token };
    this.state = 'ready';
    this.log(`engine ready on 127.0.0.1:${port}`);
    return this.ready;
  }

  /** Terminate the worker (plugin unload or explicit stop). */
  async stop() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const proc = this.proc;
    this.proc = undefined;
    this.ready = undefined;
    this.state = 'stopped';
    if (proc) {
      proc.kill();
      await proc.done.catch(() => {});
    }
  }

  /** Restart the worker when the plugin is idle (for example after a config change). */
  scheduleIdleStop() {
    clearTimeout(this.idleTimer);
    if (!this.proc) return;
    this.idleTimer = setTimeout(() => { void this.stop(); }, this.idleMs);
    this.idleTimer.unref?.();
  }

  /**
   * @template T
   * @param {string} path
   * @param {any} body
   * @param {{ signal?: AbortSignal, onProgress?: (ratio: number, extra?: Record<string, any>) => void, onLine?: (line: AsrLine) => void, timeoutMs?: number }} [options]
   * @returns {Promise<T>}
   */
  async request(path, body, options = {}) {
    const { signal } = options;
    const { port, token } = await this.ensure(signal);
    const payload = JSON.stringify(body);
    // Deliberately node:http instead of fetch: undici caps headers and body waits at 300s, and
    // single-shot endpoints here (diarizing a long recording) legitimately run longer — the
    // timeout surfaced as an opaque `fetch failed` while the worker kept crunching. Loopback to
    // our own trusted worker needs no built-in timeout; cancellation still works via the signal.
    let res;
    try {
      res = await new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1', port, path, method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: `Bearer ${token}` },
          },
          resolve,
        );
        req.on('error', reject);
        // 'close' fires on completion, destroy and error alike: drop the listener there so a
        // long-lived job signal does not accumulate one abort entry per request.
        const onAbort = () => req.destroy(new Error('aborted'));
        signal?.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal?.removeEventListener('abort', onAbort));
        req.end(payload);
      });
    } catch (e) {
      const err = toSttError(e, signal?.aborted ? 'job/cancelled' : 'engine/request-failed');
      // Loopback HTTP should never fail while the worker is healthy. When it does, the worker is
      // still running a blocking native decode we can no longer reach — tear it down so a failed
      // job does not keep burning CPU until the whole file finishes.
      if (err.code !== 'job/cancelled') {
        err.details = { ...(err.details ?? {}), stderr: this.lastStderr.slice(-2000) };
        void this.stop();
      }
      throw err;
    }
    if (res.statusCode !== 200) {
      const text = await readAll(res);
      let payload;
      try { payload = JSON.parse(text); } catch { payload = undefined; }
      if (payload?.error) throw new SttError(payload.error.code ?? 'engine/failed', payload.error.message ?? 'engine error', { details: payload.error.stack });
      throw new SttError('engine/request-failed', `engine responded ${res.statusCode}: ${text.slice(0, 500)}`);
    }
    const type = String(res.headers['content-type'] ?? '');
    // Stream shape decides, not the callbacks: ndjson answers are consumed line by line even when
    // nobody listens to progress, while a plain-JSON answer parses in one shot.
    if (!type.includes('ndjson')) {
      const text = await readAll(res);
      const parsed = text ? JSON.parse(text) : {};
      if (parsed?.error) throw new SttError(parsed.error.code ?? 'engine/failed', parsed.error.message ?? 'engine error');
      return /** @type {T} */ (parsed);
    }
    const decoder = new TextDecoder();
    let buf = '';
    let done;
    let failure;
    try {
      for await (const chunk of res) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let parsed;
          try { parsed = JSON.parse(line); } catch { continue; }
          if (parsed.type === 'error') failure = new SttError(parsed.error?.code ?? 'engine/failed', parsed.error?.message ?? 'engine error');
          else if (parsed.type === 'done') done = parsed;
          else if (parsed.type === 'progress' && parsed.done != null && parsed.total > 0) options.onProgress?.(parsed.done / parsed.total, { done: parsed.done, total: parsed.total });
          else options.onLine?.(parsed);
        }
      }
    } catch (e) {
      if (signal?.aborted) throw new SttError('job/cancelled', 'cancelled');
      // Same rationale as the fetch above: the stream broke mid-run, so stop the worker's native
      // decode instead of leaving it grinding through the remaining units in the background.
      void this.stop();
      throw toSttError(e, 'engine/request-failed');
    }
    if (failure) throw failure;
    if (!done) {
      if (signal?.aborted) throw new SttError('job/cancelled', 'cancelled');
      throw new SttError('engine/request-failed', 'the engine closed the stream without a result', { details: { stderr: this.lastStderr.slice(-2000) } });
    }
    return /** @type {T} */ (done);
  }
}
