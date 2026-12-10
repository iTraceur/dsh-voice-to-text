/**
 * Request-body helpers on top of node:http, shared by the Host routes and the local-engine worker.
 */
import { MAX_JSON_BODY_BYTES } from './constants.js';
import { SttError } from './errors.js';

/** Read a request body fully, enforcing a byte limit. @param {import('node:http').IncomingMessage} req @param {number} [limit] @returns {Promise<Buffer>} */
export function readBody(req, limit = MAX_JSON_BODY_BYTES) {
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
