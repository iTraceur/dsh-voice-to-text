/**
 * HTTP API under `/api/dsh-voice-to-text` (design §7). One prefix route; dispatch on the remainder of the pathname.
 * Every handler starts with the DSH trust check (`ctx.connection.requestRejection`) like the built-in routes do.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { API_PREFIX, OUTPUT_FORMATS, SECRET_SCOPES } from '../shared/constants.js';
import { extensionOf } from '../shared/format.js';
import { MODEL_CATALOG } from '../shared/models.js';
import { CONFIG_KEYS, resolveConfig } from './config.js';
import { SttError } from './errors.js';
import { playableType, queryOf, readBody, readJson, sendError, sendJson, sendText, serveFile } from './http.js';

const ACCEPTED_AUDIO = new Set(['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wma', '.amr', '.aiff', '.aif', '.mp4', '.mov', '.mkv', '.webm', '.mp2', '.m4b', '.m4v', '.wv', '.ac3', '.ts']);

/**
 * @param {any} ctx @param {import('./service.js').SttService} service
 */
export function registerRoutes(ctx, service) {
  /** Attach the direct-play audio URL (loopback server bypassing the shell forward) to job payloads.
   * @param {any} job @returns {Promise<any>} */
  const withAudioUrl = async (job) => {
    if (job && job.result) job.audioUrl = await service.audioDirectUrl(job.id);
    return job;
  };
  const guard = (/** @type {import('node:http').IncomingMessage} */ req, /** @type {import('node:http').ServerResponse} */ res) => {
    const rejection = ctx.connection?.requestRejection?.(req);
    if (rejection !== undefined) { res.statusCode = rejection; res.end(); return false; }
    return true;
  };

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: API_PREFIX,
    handler: async (req, res) => {
      if (!guard(req, res)) return;
      try { await dispatch(req, res); }
      catch (e) { if (!res.headersSent) sendError(res, e); else res.destroy(); }
    },
  }), 'stt routes');

  /** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
  async function dispatch(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rest = url.pathname.slice(API_PREFIX.length).replace(/^\/+|\/+$/g, '');
    const parts = rest ? rest.split('/') : [];
    const method = (req.method ?? 'GET').toUpperCase();
    const q = queryOf(req);

    // POST /upload?name=<file name>  — raw body streamed to disk (browsers send the File/Blob directly).
    if (parts[0] === 'upload' && method === 'PUT') {
      const name = String(q.name || 'audio');
      const ext = extensionOf(name).toLowerCase();
      if (!ACCEPTED_AUDIO.has(ext)) throw new SttError('upload/invalid-file', `unsupported file type "${ext || 'none'}"`);
      const id = randomUUID();
      const dir = join(service.dataRoot, 'uploads');
      await mkdir(dir, { recursive: true });
      const target = join(dir, `${id}${ext}`);
      await pipeToFile(req, target, Number(service.config.uploadMaxBytes));
      const info = await stat(target);
      if (info.size === 0) { await rm(target, { force: true }); throw new SttError('upload/invalid-file', 'the upload is empty'); }
      sendJson(res, 201, { uploadId: id, name, size: info.size, ext });
      return;
    }

    if (parts[0] === 'env' && method === 'GET') { sendJson(res, 200, await service.env()); return; }
    if (parts[0] === 'models' && method === 'GET') { sendJson(res, 200, { models: await service.listModels(), catalog: MODEL_CATALOG }); return; }
    if (parts[0] === 'models' && parts[1] === 'download' && method === 'POST') {
      const body = await readJson(req);
      sendJson(res, 202, await service.downloadModel(String(body.kind), String(body.id)));
      return;
    }
    if (parts[0] === 'models' && parts[1] === 'cancel' && method === 'POST') {
      const body = await readJson(req);
      await service.cancelDownload(String(body.kind), String(body.id));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (parts[0] === 'models' && method === 'DELETE') {
      const body = await readJson(req);
      await service.removeModel(String(body.kind), String(body.id));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (parts[0] === 'providers' && parts.length === 1 && method === 'GET') { sendJson(res, 200, { providers: await service.listProviders() }); return; }
    // POST carries credential values that are typed but not saved yet, so the list can be fetched before saving.
    if (parts[0] === 'providers' && parts[2] === 'models' && (method === 'GET' || method === 'POST')) {
      const body = method === 'POST' ? await readJson(req).catch(() => ({})) : {};
      sendJson(res, 200, await service.listProviderModels(parts[1], body?.credentials));
      return;
    }
    if (parts[0] === 'providers' && parts[2] === 'test' && method === 'POST') { sendJson(res, 200, await service.testProvider(parts[1])); return; }
    if (parts[0] === 'config' && method === 'GET') { sendJson(res, 200, { config: service.publicConfig() }); return; }
    if (parts[0] === 'config' && method === 'PUT') { sendJson(res, 200, await updateConfig(ctx, await readJson(req))); return; }
    if (parts[0] === 'credentials' && method === 'GET') { sendJson(res, 200, { credentials: await describeCredentials(service) }); return; }
    if (parts[0] === 'credentials' && parts[1] && (method === 'PUT' || method === 'DELETE')) {
      if (!Object.hasOwn(SECRET_SCOPES, parts[1])) throw new SttError('upload/invalid-file', `unknown credential scope: ${parts[1]}`);
      if (method === 'PUT') await service.secrets.update(parts[1], await readJson(req));
      else await service.secrets.clear(parts[1]);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (parts[0] === 'jobs') {
      if (!parts[1] && method === 'POST') {
        const body = await readJson(req);
        sendJson(res, 201, { job: await service.submit(body.source ? { ...body.source, options: body.options ?? {} } : body) });
        return;
      }
      if (!parts[1] && method === 'GET') {
        const states = q.states ? String(q.states).split(',').filter(Boolean) : undefined;
        const { jobs, total } = await service.list({ limit: Number(q.limit ?? 50), offset: Number(q.offset ?? 0), states });
        sendJson(res, 200, { jobs: await Promise.all(jobs.map(withAudioUrl)), total });
        return;
      }
      if (parts[1] && !parts[2] && method === 'GET') { sendJson(res, 200, { job: await withAudioUrl(await service.get(parts[1])) }); return; }
      if (parts[2] === 'cancel' && method === 'POST') { sendJson(res, 200, { job: await withAudioUrl(await service.cancel(parts[1])) }); return; }
      if (parts[2] === 'retry' && method === 'POST') { sendJson(res, 202, { job: await service.retry(parts[1], await readJson(req)) }); return; }
      if (parts[2] === 'speakers' && method === 'PATCH') { { const r = await service.renameSpeakers(parts[1], await readJson(req)); sendJson(res, 200, { job: await withAudioUrl(r.record), transcript: r.transcript }); } return; }
      if (parts[2] === 'segments' && method === 'PATCH') { const body = await readJson(req); const r = await service.reassignSegments(parts[1], body.changes); sendJson(res, 200, { job: await withAudioUrl(r.record), transcript: r.transcript }); return; }
      if (parts[2] === 'rediarize' && method === 'POST') { sendJson(res, 202, await service.rediarize(parts[1], await readJson(req))); return; }
      if (parts[2] === 'transcript.json' && method === 'GET') { sendJson(res, 200, { transcript: await service.transcriptJson(parts[1]) }); return; }
      if (parts[2] === 'transcript' && method === 'GET') {
        const format = String(q.format ?? 'md');
        if (!OUTPUT_FORMATS.includes(format)) throw new SttError('upload/invalid-file', `unknown format ${format}`);
        const text = await service.readTranscript(parts[1], format);
        if (q.maxChars) { const n = Number(q.maxChars); sendJson(res, 200, { text: text.slice(0, n), truncated: text.length > n, total: text.length }); }
        else sendJson(res, 200, { text, truncated: false, total: text.length });
        return;
      }
      if (parts[2] === 'download' && method === 'GET') {
        const format = String(q.format ?? 'md');
        if (!OUTPUT_FORMATS.includes(format)) throw new SttError('upload/invalid-file', `unknown format ${format}`);
        const job = await service.get(parts[1]);
        if (!job.result) throw new SttError('job/not-found', 'the job has no transcript yet');
        // 导出必须现场渲染（readTranscript）：回读缓存文件会把设置变更之前的旧时间线发给用户。
        const text = await service.readTranscript(parts[1], format);
        sendText(res, 200, text, { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${job.input.name}.${format}`)}` });
        return;
      }
      if (parts[2] === 'audio' && (method === 'GET' || method === 'HEAD')) {
        const src = await service.playbackSource(parts[1]);
        await serveFile(req, res, src.file, { contentType: playableType(src.ext) ?? 'application/octet-stream' });
        return;
      }
      if (parts[1] && !parts[2] && method === 'DELETE') { await service.remove(parts[1]); sendJson(res, 200, { ok: true }); return; }
    }
    throw new SttError('job/not-found', `no route for ${method} ${url.pathname}`);
  }
}

/** Stream a request body to a file with a size cap. @param {import('node:http').IncomingMessage} req @param {string} target @param {number} maxBytes */
function pipeToFile(req, target, maxBytes) {
  return new Promise((resolvePromise, reject) => {
    const out = createWriteStream(target, { flags: 'wx' });
    let size = 0;
    const declared = Number(req.headers['content-length']);
    const fail = (/** @type {Error} */ e) => { out.destroy(); void rm(target, { force: true }); reject(e); };
    if (Number.isFinite(declared) && declared > maxBytes) { fail(new SttError('upload/too-large', `file is ${declared} bytes; the limit is ${maxBytes}`)); req.resume(); return; }
    req.on('data', (/** @type {Buffer} */ c) => { size += c.length; if (size > maxBytes) { req.destroy(); fail(new SttError('upload/too-large', `file exceeds ${maxBytes} bytes`)); } });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', resolvePromise);
    req.pipe(out);
  });
}

/** Persist config changes through the DSH config editor (a normal field change restarts the plugin). @param {any} ctx @param {any} patch */
async function updateConfig(ctx, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new SttError('upload/invalid-file', 'config body must be an object');
  for (const key of Object.keys(patch)) if (!CONFIG_KEYS.has(key)) throw new SttError('upload/invalid-file', `unknown config key: ${key}`);
  for (const key of ['dataRoot']) if (key in patch && typeof patch[key] !== 'string') throw new SttError('upload/invalid-file', `${key} must be a string`);
  const editor = ctx.get('configEditor');
  if (!editor) throw new SttError('internal', 'configEditor service unavailable');
  const entry = ctx.fiber?.entry ?? editor.entries?.().find((/** @type {any} */ r) => r.options?.id === 'stt-transcriber');
  if (!entry) throw new SttError('internal', 'plugin config entry not found');
  const next = await editor.edit(entry, (/** @type {any} */ current, /** @type {any} */ inherited) => {
    const merged = mergeConfig(current ?? {}, inherited ?? {}, patch);
    // Reject a patch the schema would not accept, so a restart cannot fail on stored junk.
    try { resolveConfig(merged); } catch (/** @type {any} */ e) { throw new SttError('upload/invalid-file', `config rejected by schema: ${e?.message ?? e}`); }
    return merged;
  });
  return { ok: true, config: next, restarting: true };
}

/** Deep-merge the patch into the stored config (sections such as `diarization` are edited field by field).
 * `null` leaves mean "remove this key" (diffConfig reports draft deletions that way) so the field
 * falls back to its schema default instead of storing a null the schema would reject. Exported for tests. */
export function mergeConfig(current, inherited, patch) {
  const out = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const base = { ...(inherited[k] ?? {}), ...(current[k] ?? {}) };
      out[k] = mergeConfig(base, {}, v);
    } else if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Credential state per scope: which fields are set (never the values). @param {import('./service.js').SttService} service */
async function describeCredentials(service) {
  const out = {};
  for (const [scope, def] of Object.entries(SECRET_SCOPES)) {
    const fields = await service.secrets.fields(scope);
    const secretFields = def.fields.filter((f) => f.secret);
    out[scope] = { label: def.label, configured: secretFields.length > 0 && secretFields.every((f) => fields.includes(f.name)), fields: def.fields.map((f) => ({ name: f.name, label: f.label, secret: f.secret, configured: fields.includes(f.name) })) };
  }
  return out;
}
