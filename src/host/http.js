/**
 * Small HTTP helpers on top of node:http (DSH hands routes the raw `IncomingMessage`/`ServerResponse`).
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { PLAYABLE_MIME } from '../shared/constants.js';
import { SttError } from './errors.js';

export { readBody, readJson, raceTimeout, timeoutError } from '../shared/http.js';

/** Shared response envelope: status, content type/length, `no-store`, then the caller's headers. */
function send(/** @type {import('node:http').ServerResponse} */ res, /** @type {number} */ status, /** @type {Buffer} */ data, /** @type {string} */ type, /** @type {Record<string, string>} */ headers) {
  res.statusCode = status;
  res.setHeader('content-type', type);
  res.setHeader('content-length', String(data.length));
  res.setHeader('cache-control', 'no-store');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(data);
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} body @param {Record<string,string>} [headers] */
export function sendJson(res, status, body, headers = {}) {
  send(res, status, Buffer.from(JSON.stringify(body)), 'application/json; charset=utf-8', headers);
}

/** Send a plain-text body with the same envelope discipline as `sendJson` (used for transcript downloads). */
export function sendText(res, status, text, headers = {}) {
  send(res, status, Buffer.from(text, 'utf8'), 'text/plain; charset=utf-8', headers);
}

/** Error → JSON envelope `{ error: { code, message, retryable, details? } }`. @param {import('node:http').ServerResponse} res @param {unknown} e */
export function sendError(res, e) {
  const err = e instanceof SttError ? e : new SttError('internal', e instanceof Error ? e.message : String(e));
  const status = statusFor(err.code);
  if (status >= 500) console.error('[dsh-voice-to-text]', err.code, err.message, err.details ?? '');
  sendJson(res, status, { error: { code: err.code, message: err.message, retryable: err.retryable, ...(err.details ? { details: err.details } : {}) } });
}

/** @param {string} code */
export function statusFor(code) {
  if (code === 'upload/invalid-file' || code === 'upload/too-large' || code === 'upload/too-long') return 400;
  if (code === 'provider/consent-required') return 403;
  // Malformed provider settings (a workspace id failing the whitelist, …) are the caller's
  // fixable input mistake: 400, not a transient 500.
  if (code === 'provider/invalid-input') return 400;
  if (code === 'provider/credentials-missing' || code === 'provider/auth-failed') return 401;
  if (code === 'provider/rate-limited') return 429;
  // Exhausted quota needs user action (recharge, switch to a free-tier engine): a fixable
  // state conflict, not a transient server error.
  if (code === 'provider/quota') return 409;
  if (code === 'job/not-found') return 404;
  // The job exists but cannot serve the request in its current state (already running, not
  // finished, its decoded wav was cleaned up): a conflict, not a missing resource.
  if (code === 'job/busy' || code === 'job/invalid-state' || code === 'job/wav-missing') return 409;
  if (code.startsWith('job/')) return 404;
  // Unknown model identifier or an uninstalled model — a missing resource (M3: model/not-found
  // used to fall through to 500); download failures keep the 500 fallback below.
  if (code === 'model/not-found' || (code.startsWith('model/') && code.endsWith('/missing'))) return 404;
  // A missing environment dependency (ffmpeg, …) is a user-fixable setup problem, not a
  // transient server overload: report it as 4xx so clients do not treat it as retryable-server.
  if (code.startsWith('env/')) return 409;
  return 500;
}

/** `?a=1&b=2` → `{a:'1', b:'2'}`. @param {import('node:http').IncomingMessage} req */
export function queryOf(req) {
  return Object.fromEntries(new URL(req.url ?? '/', 'http://localhost').searchParams);
}

/**
 * Serve a file with HTTP Range support (the audio player seeks). @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res @param {string} file @param {{ contentType?: string, download?: string }} [opts]
 */
export async function serveFile(req, res, file, opts = {}) {
  let info;
  try { info = await stat(file); } catch { sendError(res, new SttError('job/not-found', `file not found: ${basename(file)}`)); return; }
  if (!info.isFile()) { sendError(res, new SttError('job/not-found', 'not a file')); return; }
  const type = opts.contentType ?? 'application/octet-stream';
  const common = { 'accept-ranges': 'bytes', 'content-type': type, 'cache-control': 'no-store', ...(opts.download ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(opts.download)}` } : {}) };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : NaN;
    let end = range[2] ? Number(range[2]) : NaN;
    if (Number.isNaN(start)) { start = Math.max(0, info.size - end); end = info.size - 1; } else if (Number.isNaN(end) || end >= info.size) end = info.size - 1;
    if (start > end || start >= info.size) { res.statusCode = 416; res.setHeader('content-range', `bytes */${info.size}`); res.end(); return; }
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${info.size}`);
    res.setHeader('content-length', String(end - start + 1));
    for (const [k, v] of Object.entries(common)) res.setHeader(k, v);
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }
  res.statusCode = 200;
  res.setHeader('content-length', String(info.size));
  for (const [k, v] of Object.entries(common)) res.setHeader(k, v);
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/** MIME type for a playable audio/video extension, or undefined. @param {string} ext */
export function playableType(ext) {
  return PLAYABLE_MIME[String(ext).toLowerCase().replace(/^\./, '')];
}
