import { SttError } from '../shared/errors.js';

export { SttError, isSttError } from '../shared/errors.js';

/** Build the SttError for a non-2xx HTTP response — one place owns the status→code mapping. */
export function httpFailure(/** @type {number} */ status, /** @type {string} */ message, /** @type {Record<string, unknown> | string} */ details) {
  const code = status === 401 || status === 403 ? 'provider/auth-failed'
    : status === 413 ? 'upload/too-large'
    : status === 429 ? 'provider/rate-limited'
    : 'provider/request-failed';
  return new SttError(code, message, { retryable: status >= 500 || status === 429, details });
}

/** Map any thrown value to a SttError with a known code. @param {unknown} e @param {string} fallbackCode */
export function toSttError(e, fallbackCode) {
  if (e instanceof SttError) return e;
  const err = /** @type {any} */ (e);
  const message = typeof err?.message === 'string' && err.message ? err.message : String(e);
  const cancelled = err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.code === 'job/cancelled';
  const code = cancelled ? 'job/cancelled' : err?.code === 'ENOENT' ? 'env/ffmpeg-missing' : fallbackCode;
  const retryable = ['ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err?.code) || err?.name === 'TimeoutError';
  // undici's `fetch failed` is a bare TypeError: the real reason (ECONNRESET, ECONNREFUSED, …)
  // only lives on `e.cause`. Keep it, or the UI shows an empty details box and the failure is
  // impossible to diagnose after the fact.
  const cause = err?.cause;
  const causeText = cause ? `${cause.code ?? cause.name ?? 'Error'}: ${cause?.message ?? cause}` : undefined;
  const details = typeof err?.code === 'string' && err.code !== code
    ? { errno: err.code, ...(causeText ? { cause: causeText } : {}) }
    : causeText ? { cause: causeText } : {};
  return new SttError(code, message, { cause: e, retryable, details });
}

/** True when `err` is the cancellation error or `signal` has already aborted. Callers rethrow
 *  cancellation instead of swallowing or remapping it, so run() can land the cancelled state.
 *  @param {any} err @param {AbortSignal} [signal] */
export function isCancellation(err, signal) {
  return err?.code === 'job/cancelled' || Boolean(signal?.aborted);
}
