import { SttError } from '../shared/errors.js';

export { SttError, isSttError } from '../shared/errors.js';

/** Map any thrown value to a SttError with a known code. @param {unknown} e @param {string} fallbackCode */
export function toSttError(e, fallbackCode) {
  if (e instanceof SttError) return e;
  const err = /** @type {any} */ (e);
  const message = typeof err?.message === 'string' && err.message ? err.message : String(e);
  const cancelled = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.code === 'job/cancelled';
  const code = cancelled ? 'job/cancelled' : err?.code === 'ENOENT' ? 'env/ffmpeg-missing' : fallbackCode;
  const retryable = ['ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err?.code) || err?.name === 'TimeoutError';
  return new SttError(code, message, { cause: e, retryable, details: typeof err?.code === 'string' && err.code !== code ? { errno: err.code } : {} });
}
