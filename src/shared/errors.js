/** Error with a stable machine-readable code (see ERROR_CODES in ./constants.js). Shared by host and client. */
export class SttError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, details?: Record<string, unknown>, cause?: unknown }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = 'SttError';
    this.code = code;
    this.retryable = extra.retryable ?? false;
    this.details = extra.details ?? {};
  }

  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details };
  }
}

/** @param {unknown} e @param {string} [fallback] @returns {e is SttError} */
export function isSttError(e, fallback) {
  return e instanceof SttError && (fallback === undefined || e.code === fallback);
}
