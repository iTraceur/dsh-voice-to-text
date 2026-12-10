/**
 * Model store: installs catalog entries under `<dataRoot>/models/<dir>` with size verification,
 * origin probing (huggingface.co / hf-mirror.com) and progress reporting.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertPinned, catalogEntry, MODEL_ORIGINS } from '../shared/models.js';
import { SttError } from './errors.js';
import { nodeSpawnFn, runProcess } from './process.js';

/**
 * @typedef {{ file: string, fileIndex: number, fileCount: number, bytes: number, totalBytes: number, phase: 'probe'|'download'|'extract' }} Progress
 */

/** Every on-disk name+size pair that counts as "this file is installed" (any source variant). @param {any} f */
function fileVariants(f) {
  return [
    ...(f.archive ? Object.values(f.members).map((name) => ({ name, size: f.memberSizes?.[name] })) : []),
    { name: f.name, size: f.size },
    ...(f.ms?.size && f.ms.size !== f.size ? [{ name: f.name, size: f.ms.size }] : []),
    ...(f.alt ? [{ name: f.alt.as, size: f.alt.size }] : []),
    ...(f.msAlt ? [{ name: f.msAlt.as, size: f.msAlt.size }] : []),
  ];
}

export class ModelStore {
  /**
   * @param {string} dataRoot
   * @param {{ origins?: string[], probeTimeoutMs?: number, fetch?: typeof fetch, log?: (msg: string) => void, spawn?: import('./process.js').SpawnFn }} [options]
   */
  constructor(dataRoot, options = {}) {
    this.root = join(dataRoot, 'models');
    this.origins = options.origins ?? MODEL_ORIGINS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 3000;
    this.stallMs = options.stallMs ?? 45_000;
    this.minBytesPerSecond = options.minBytesPerSecond ?? 200_000;
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? (() => {});
    this.spawn = options.spawn ?? nodeSpawnFn;
    /** @type {string|undefined} */
    this.origin = undefined;
  }

  /** @param {string} kind @param {string} id */
  dir(kind, id) {
    return join(this.root, catalogEntry(kind, id).dir);
  }

  /**
   * Whether every file of an entry exists with the expected size (any source variant counts).
   * @param {string} kind @param {string} id
   * @returns {Promise<{ installed: boolean, dir: string, missing: string[] }>}
   */
  async status(kind, id) {
    const entry = catalogEntry(kind, id);
    const dir = join(this.root, entry.dir);
    const missing = [];
    for (const f of entry.files) {
      const variants = fileVariants(f);
      let ok = false;
      for (const v of variants) {
        try {
          const s = await stat(join(dir, v.name));
          if (!v.size || s.size === v.size) { ok = true; break; }
        } catch { /* try the next variant */ }
      }
      if (!ok) missing.push(f.name);
    }
    return { installed: missing.length === 0, dir, missing };
  }

  /**
   * Install (if needed) and return the model directory.
   * @param {string} kind @param {string} id
   * @param {{ onProgress?: (p: Progress) => void, signal?: AbortSignal }} [options]
   */
  async ensure(kind, id, options = {}) {
    const current = await this.status(kind, id);
    if (current.installed) return current.dir;
    const entry = catalogEntry(kind, id);
    assertPinned(entry);
    const dir = join(this.root, entry.dir);
    await mkdir(join(dir, '.download'), { recursive: true });
    const totalBytes = entry.files.reduce((s, f) => s + (f.size ?? 0), 0);
    let doneBytes = 0;
    for (let i = 0; i < entry.files.length; i++) {
      options.signal?.throwIfAborted();
      const f = entry.files[i];
      const report = (phase, bytes) => options.onProgress?.({ file: f.archive ?? f.name, fileIndex: i, fileCount: entry.files.length, bytes: doneBytes + bytes, totalBytes, phase });
      if (await this.fileInstalled(dir, f)) { doneBytes += f.size ?? 0; continue; }
      // Sources in priority order; the next one is tried when a download fails or stalls.
      const sources = [];
      if (f.archive) sources.push({ kind: 'archive', url: f.archive, size: f.size, sha256: f.sha256, members: f.members });
      if (f.ms) sources.push({ kind: 'file', repo: f.ms.repo, name: f.ms.name ?? f.name, size: f.ms.size ?? f.size, sha256: f.ms.sha256 ?? f.sha256, out: f.name, ms: true });
      if (f.repo) sources.push({ kind: 'file', repo: f.repo, name: f.name, size: f.size, rev: f.rev, sha256: f.sha256, out: f.name });
      if (f.alt) sources.push({ kind: 'file', repo: f.alt.repo, name: f.alt.name, size: f.alt.size, rev: f.alt.rev, sha256: f.alt.sha256, out: f.alt.as });
      if (f.msAlt) sources.push({ kind: 'file', repo: f.msAlt.repo, name: f.msAlt.name, size: f.msAlt.size, sha256: f.msAlt.sha256, out: f.msAlt.as, ms: true });
      let lastError;
      for (let s = 0; s < sources.length; s++) {
        const src = sources[s];
        options.signal?.throwIfAborted();
        try {
          report('probe', 0);
          if (src.kind === 'archive') {
            const archive = join(dir, '.download', src.url.split('/').pop());
            await this.download(src.url, archive, src.size, src.sha256, (b) => report('download', b), options.signal, { minBytesPerSecond: s < sources.length - 1 ? this.minBytesPerSecond : undefined });
            report('extract', src.size);
            await this.extract(archive, dir);
            await rm(archive, { force: true });
          } else {
            const url = src.ms ? this.fileUrl('https://modelscope.cn', src) : await this.pickOrigin(src, options.signal);
            const target = join(dir, '.download', src.out);
            await this.download(url, target, src.size, src.sha256, (b) => report('download', b), options.signal, { minBytesPerSecond: s < sources.length - 1 ? this.minBytesPerSecond : undefined });
            await rename(target, join(dir, src.out));
          }
          lastError = undefined;
          break;
        } catch (e) {
          options.signal?.throwIfAborted();
          lastError = e;
          if (s < sources.length - 1) this.log(`model source failed (${/** @type {Error} */ (e).message}); trying the next source`);
        }
      }
      if (lastError) throw lastError;
      doneBytes += f.size ?? f.alt?.size ?? 0;
    }
    await rm(join(dir, '.download'), { recursive: true, force: true });
    const after = await this.status(kind, id);
    if (!after.installed) throw new SttError('model/download-failed', `model ${kind}/${id} still incomplete after download`, { details: { missing: after.missing } });
    this.log(`model ${kind}/${id} installed at ${dir}`);
    return dir;
  }

  /**
   * @param {string} url @param {string} target @param {number|undefined} size @param {string|undefined} sha256
   * @param {(bytes:number)=>void} onBytes @param {AbortSignal|undefined} signal
   * @param {{ minBytesPerSecond?: number }} [options] when set and a fallback source exists, give up on a source slower than this after 30 s
   */
  async download(url, target, size, sha256, onBytes, signal, options = {}) {
    const tmp = `${target}.part`;
    const started = Date.now();
    let bytesSoFar = 0;
    // Abort when no bytes arrive for a while (a stalled mirror), so a fallback source can take over.
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let lastChunk = Date.now();
    const watchdog = setInterval(() => {
      const elapsed = (Date.now() - started) / 1000;
      if (Date.now() - lastChunk > this.stallMs) ctrl.abort(new SttError('model/download-failed', `download stalled (no data for ${Math.round(this.stallMs / 1000)} s): ${url}`, { retryable: true }));
      else if (options.minBytesPerSecond && elapsed > 30 && bytesSoFar / elapsed < options.minBytesPerSecond) ctrl.abort(new SttError('model/download-failed', `download too slow (${Math.round(bytesSoFar / elapsed / 1000)} KB/s): ${url}`, { retryable: true }));
    }, 5000);
    const dlSignal = ctrl.signal;
    try {
    const res = await this.request(url, dlSignal, { headers: size ? { Range: 'bytes=0-' } : {} });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new SttError('model/download-failed', `download failed (${res.status}) for ${url}`, { retryable: res.status >= 500 || res.status === 429 });
    }
    const total = Number(res.headers.get('content-range')?.split('/')[1]) || Number(res.headers.get('content-length')) || size || 0;
    const hash = sha256 ? createHash('sha256') : undefined;
    let bytes = 0;
    // Count bytes and feed the hash in a Transform so nothing is consumed before piping.
    const counter = new Transform({
      transform(/** @type {Buffer} */ chunk, _enc, cb) { lastChunk = Date.now(); bytes += chunk.length; bytesSoFar = bytes; hash?.update(chunk); onBytes(bytes); cb(null, chunk); },
    });
    await pipeline(Readable.fromWeb(/** @type {import('stream/web').ReadableStream} */ (res.body)), counter, createWriteStream(tmp), { signal: dlSignal });
    if (size && bytes !== size && bytes !== total) {
      await rm(tmp, { force: true });
      throw new SttError('model/download-failed', `size mismatch for ${url}: got ${bytes}, expected ${size}`, { retryable: true });
    }
    if (hash && sha256 && hash.digest('hex') !== sha256) {
      await rm(tmp, { force: true });
      throw new SttError('model/checksum-mismatch', `sha256 mismatch for ${url}`);
    }
    await rename(tmp, target);
    } finally {
      clearInterval(watchdog);
      signal?.removeEventListener('abort', onAbort);
      // An aborted or failed stream leaves the partial file behind; on success it was already
      // renamed away and this is a no-op.
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** @param {string} dir @param {any} f */
  async fileInstalled(dir, f) {
    const variants = [...(f.archive ? Object.values(f.members).map((name) => ({ name, size: f.memberSizes?.[name] })) : []), { name: f.name, size: f.size }, ...(f.ms?.size && f.ms.size !== f.size ? [{ name: f.name, size: f.ms.size }] : []), ...(f.alt ? [{ name: f.alt.as, size: f.alt.size }] : []), ...(f.msAlt ? [{ name: f.msAlt.as, size: f.msAlt.size }] : [])];
    for (const v of variants) {
      try {
        const s = await stat(join(dir, v.name));
        if (!v.size || s.size === v.size) return true;
      } catch { /* next */ }
    }
    return false;
  }

  /** @param {string} url @param {AbortSignal|undefined} signal @param {Record<string,string>} [headers] */
  async request(url, signal, headers = {}) {
    if (!url.startsWith('https://')) throw new SttError('model/download-failed', `refusing non-https model source: ${url}`);
    try {
      return await this.fetch(url, { signal, headers, redirect: 'follow' });
    } catch (e) {
      throw new SttError('model/download-failed', `network error downloading ${url}: ${/** @type {Error} */ (e).message}`, { cause: e, retryable: true });
    }
  }

  /** Pick the first origin that answers a 1-byte range request; cache it. @param {{repo:string,name:string,rev?:string}} f @param {AbortSignal|undefined} signal */
  async pickOrigin(f, signal) {
    if (!this.origin) {
      this.origin = await this.probe(signal, f);
    }
    const url = this.fileUrl(this.origin, f);
    // Validate the cached origin with a cheap range request; re-probe on failure.
    try {
      const res = await this.request(url, signal, { headers: { Range: 'bytes=0-0' } });
      await res.body?.cancel();
      if (res.ok) return url;
      if (res.status === 404) throw new SttError('model/download-failed', `model file not found: ${url}`);
    } catch (e) {
      if (e instanceof SttError && e.code !== 'model/download-failed') throw e;
      this.origin = undefined;
    }
    this.origin = await this.probe(signal, f);
    return this.fileUrl(this.origin, f);
  }

  async probe(signal, f) {
    const attempts = this.origins.map((origin) => this.probeOne(origin, f, signal));
    let first;
    try {
      first = await Promise.any(attempts);
    } catch (/** @type {any} */ e) {
      // Promise.any rejects with an opaque AggregateError ("All promises were rejected") —
      // surface the actual origin list instead.
      throw new SttError('model/download-failed', `无法连接任何模型下载源（${this.origins.join('、')}），请检查网络后重试`, { retryable: true, details: e?.errors?.map((/** @type {any} */ x) => x?.message).filter(Boolean).slice(0, 4).join('; ') });
    }
    this.log(`model origin: ${first}`);
    return first;
  }

  async probeOne(origin, f, outerSignal) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.probeTimeoutMs);
    const onOuter = () => ctrl.abort();
    outerSignal?.addEventListener('abort', onOuter, { once: true });
    try {
      const res = await this.fetch(this.fileUrl(origin, f), { signal: ctrl.signal, headers: { Range: 'bytes=0-0' } });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`${origin} answered ${res.status}`);
      return origin;
    } finally {
      clearTimeout(timer);
      outerSignal?.removeEventListener('abort', onOuter);
    }
  }

  /** @param {string} origin @param {{repo:string,name:string,rev?:string}} f */
  fileUrl(origin, f) {
    if (origin === 'https://modelscope.cn') return `${origin}/models/${f.repo}/resolve/master/${f.msName ?? f.name}`;
    return `${origin}/${f.repo}/resolve/${f.rev ?? 'main'}/${f.name}`;
  }

  /** Extract a .tar.bz2 with the system `tar`, dropping the single top-level directory. @param {string} archive @param {string} dir */
  async extract(archive, dir) {
    let r;
    try {
      r = await runProcess(this.spawn, ['tar', '-xjf', archive, '-C', dir, '--strip-components=1']);
    } catch (e) {
      throw new SttError('env/tar-missing', `tar is required to extract ${archive}: ${/** @type {Error} */ (e).message}`, { cause: e });
    }
    if (r.code !== 0) throw new SttError('model/download-failed', `tar exited with ${r.code}: ${r.stderr.trim()}`, { retryable: false });
  }
}
