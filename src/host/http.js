/**
 * Small HTTP helpers on top of node:http (DSH hands routes the raw `IncomingMessage`/`ServerResponse`).
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { PLAYABLE_MIME } from '../shared/constants.js';
import { SttError } from './errors.js';

const MAX_JSON_BYTES = 1024 * 1024;

/** Read a request body fully, enforcing a byte limit. @param {import('node:http').IncomingMessage} req @param {number} [limit] @returns {Promise<Buffer>} */
export function readBody(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) { reject(new SttError('upload/too-large', `request body exceeds ${limit} bytes`)); req.resume(); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (/** @type {Buffer} */ c) => {
      size += c.length;
      if (size > limit) { reject(new SttError('upload/too-large', `request body exceeds ${limit} bytes`)); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** @param {import('node:http').IncomingMessage} req @returns {Promise<any>} */
export async function readJson(req) {
  const buf = await readBody(req);
  if (buf.length === 0) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new SttError('upload/invalid-file', 'request body is not valid JSON'); }
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} body @param {Record<string,string>} [headers] */
export function sendJson(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', String(data.length));
  res.setHeader('cache-control', 'no-store');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(data);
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
  if (code === 'provider/credentials-missing' || code === 'provider/auth-failed') return 401;
  if (code === 'provider/rate-limited') return 429;
  if (code.startsWith('job/') && code !== 'job/interrupted' && code !== 'job/cancelled') return 404;
  if (code.startsWith('model/') && code.endsWith('/missing')) return 404;
  if (code.startsWith('env/')) return 503;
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
