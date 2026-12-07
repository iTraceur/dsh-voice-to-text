// Lists the transcription models a cloud provider currently offers, so the settings UI can offer live choices
// instead of a preset list that goes stale. Providers without a listing endpoint answer from presets only.
import { SttError } from '../shared/errors.js';
import { PROVIDER_MODEL_PRESETS, providerModelListSupported } from '../shared/models.js';

/** Base URL used when the saved config has none. */
const DEFAULT_BASE_URL = {
  openai: 'https://api.openai.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com/api/v1',
};

const LIST_PATTERN = {
  openai: /asr|transcri|whisper|speech/i,
  dashscope: /asr|paraformer|sensevoice|fun-asr|qwen.*audio/i,
};

/**
 * @param {{ id: string, cfg?: Record<string, any>, secrets: { get(id: string, field: string): Promise<string | undefined> },
 *   credentials?: Record<string, string>, fetchImpl?: typeof fetch, signal?: AbortSignal }} args
 *   `credentials` are values typed in the settings form but not saved yet; they take precedence for this call only.
 * @returns {Promise<{ supported: boolean, models: string[], source: 'preset' | 'remote', fetched?: number, total?: number }>}
 */
export async function listProviderModels({ id, cfg = {}, secrets, credentials, fetchImpl = fetch, signal }) {
  const presets = [...(PROVIDER_MODEL_PRESETS[id] ?? [])];
  if (!providerModelListSupported(id)) return { supported: false, models: presets, source: 'preset' };

  const typed = (/** @type {string} */ field) => { const v = credentials?.[field]; return typeof v === 'string' && v.trim() ? v.trim() : undefined; };
  const apiKey = typed('apiKey') ?? await secrets.get(id, 'apiKey');
  if (!apiKey) {
    throw new SttError('provider/credentials-missing', `No API key configured for ${id}`);
  }
  const base = String(cfg.baseUrl ?? DEFAULT_BASE_URL[id] ?? '').replace(/\/+$/, '');
  // DashScope is configured with its native base (`…/api/v1`); the OpenAI-compatible listing lives next to it.
  const url = id === 'dashscope'
    ? `${base.replace(/\/api\/v1$/, '')}/compatible-mode/v1/models`
    : joinUrl(base, '/models');

  let res;
  try {
    // Same realm caveat as service.testProvider: never hand an AbortSignal to the bridge fetch.
    let timer;
    const raced = await Promise.race([
      fetchImpl(url, { headers: { authorization: `Bearer ${apiKey}` } }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new SttError('provider/request-failed', `no response within 15s`, { retryable: true })), 15000); }),
    ]);
    clearTimeout(timer);
    res = /** @type {any} */ (raced);
  } catch (/** @type {any} */ e) {
    if (e instanceof SttError) throw e;
    if (e?.name === 'AbortError' && signal?.aborted) throw e;
    throw new SttError('provider/request-failed', `Could not reach ${url}: ${e?.message ?? e}`, { retryable: true });
  }
  if (!res.ok) {
    const code = res.status === 401 || res.status === 403 ? 'provider/auth-failed' : res.status === 429 ? 'provider/rate-limited' : 'provider/request-failed';
    throw new SttError(code, `Model list request failed (${res.status})`, { details: await res.text().catch(() => '').then((x) => x.slice(0, 400)), retryable: res.status >= 500 || res.status === 429 });
  }
  const body = await res.json().catch(() => ({}));
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const ids = rows.map((/** @type {any} */ row) => (typeof row === 'string' ? row : String(row?.id ?? row?.name ?? ''))).filter(Boolean);
  const pattern = LIST_PATTERN[id];
  const hits = ids.filter((x) => pattern.test(x));
  return { supported: true, models: [...new Set([...hits, ...presets])], source: 'remote', fetched: hits.length, total: ids.length };
}

function joinUrl(base, path) {
  return /\/$/.test(base) ? base + path.slice(1) : base + path;
}
