// Lists the transcription models a cloud provider currently offers, so the settings UI can offer live choices
// instead of a preset list that goes stale. Providers without a listing endpoint answer from presets only.
import { request as httpsRequest } from 'node:https';
import { SttError } from '../shared/errors.js';
import { PROVIDER_MODEL_PRESETS, dedupeByValue, normalizeModelPreset, providerModelListSupported } from '../shared/models.js';
import { stripTrailingSlash } from '../shared/format.js';
import { raceTimeout } from '../shared/http.js';
import { httpFailure } from './errors.js';
import { dashscopeBase } from './providers/cloud.js';

/**
 * Plain node:https GET returning the `{ ok, status, text() }` slice of the fetch Response shape.
 * Deliberately not the harness fetch bridge: bridge behaviour for uncommon vendor subdomains is
 * opaque (it can hang past any sane deadline), while a model listing is a small one-shot JSON GET
 * that must fail fast and visibly. Injectable `fetchImpl` (tests) keeps full Response semantics.
 * @param {string} url
 * @param {{ headers?: Record<string, string>, timeoutMs?: number, signal?: AbortSignal }} [opts]
 */
async function directFetch(url, opts = {}) {
  const headers = opts.headers ?? {};
  const timeoutMs = opts.timeoutMs ?? LIST_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const ok = Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300);
        resolve({ ok, status: res.statusCode ?? 0, text: async () => text });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new SttError('provider/request-failed', `no response within ${timeoutMs / 1000}s`, { retryable: true })));
    req.on('error', (e) => reject(e instanceof SttError ? e : new SttError('provider/request-failed', `Could not reach ${url}: ${e?.message ?? e}`, { retryable: true })));
    if (opts.signal) {
      if (opts.signal.aborted) { req.destroy(); reject(opts.signal.reason ?? new SttError('provider/request-failed', 'aborted')); return; }
      opts.signal.addEventListener('abort', () => req.destroy(), { once: true });
    }
    req.end();
  });
}

/** Base URL used when the saved config has none. */
const DEFAULT_BASE_URL = {
  openai: 'https://api.openai.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com/api/v1',
};

/** Hard deadline for one model-listing HTTP round trip (the race guard covers injected fetches that ignore it). */
const LIST_TIMEOUT_MS = 8000;

// Channel filters per provider. dashscope: the plugin runs recording-file transcription over REST,
// so realtime websocket models and realtime-understanding flashes (asr-flash without -filetrans)
// must not be offered; sensevoice-v1 only speaks the local protocol. Everything else goes through.
// One drop predicate serves both listings (OpenAI-compatible and MaaS) so they cannot drift.
const DASHSCOPE_DROP = (/** @type {string} */ x) => /realtime/i.test(x) || /sensevoice/i.test(x) || /asr-flash(?!-filetrans)/.test(x);
const LIST_KEEP = {
  openai: (x) => /asr|transcri|whisper|speech/i.test(x),
  dashscope: (x) => /asr|paraformer|fun-asr/i.test(x) && !DASHSCOPE_DROP(x),
};

/**
 * @param {{ id: string, cfg?: Record<string, any>, secrets: { get(id: string, field: string): Promise<string | undefined> },
 *   credentials?: Record<string, string>, fetchImpl?: typeof fetch, signal?: AbortSignal }} args
 *   `credentials` are values typed in the settings form but not saved yet; they take precedence for this call only.
 * @returns {Promise<{ supported: boolean, models: string[], source: 'preset' | 'remote', fetched?: number, total?: number }>}
 */
export async function listProviderModels({ id, cfg = {}, secrets, credentials, fetchImpl = directFetch, signal }) {
  // Presets are {value,label} objects (labels feed the grey explanation line in the picker);
  // raw listing hits become {value,label:value} so they render as bare ids without a description.
  const presets = (PROVIDER_MODEL_PRESETS[id] ?? []).map(normalizeModelPreset);
  if (!providerModelListSupported(id)) return { supported: false, models: presets, source: 'preset' };

  const typed = (/** @type {string} */ field) => { const v = credentials?.[field]; return typeof v === 'string' && v.trim() ? v.trim() : undefined; };
  const apiKey = typed('apiKey') ?? await secrets.get(id, 'apiKey');
  if (!apiKey) {
    throw new SttError('provider/credentials-missing', `No API key configured for ${id}`);
  }
  const base = stripTrailingSlash(String(cfg.baseUrl ?? DEFAULT_BASE_URL[id] ?? ''));
  // Same realm caveat as service.testProvider: never hand an AbortSignal to the bridge fetch.
  // directFetch enforces its own socket-level deadline; only injected fetches (tests, bridges)
  // need the promise-level race on top.
  const timedFetch = fetchImpl === directFetch
    ? fetchImpl
    : (/** @type {string} */ url) => raceTimeout(fetchImpl(url, { headers: { authorization: `Bearer ${apiKey}` } }), LIST_TIMEOUT_MS, () => new SttError('provider/request-failed', `no response within ${LIST_TIMEOUT_MS / 1000}s`, { retryable: true }));
  const fetchJson = async (/** @type {string} */ url) => {
    let res;
    try {
      res = /** @type {any} */ (await timedFetch(url));
    } catch (/** @type {any} */ e) {
      if (e instanceof SttError) throw e;
      if (e?.name === 'AbortError' && signal?.aborted) throw e;
      throw new SttError('provider/request-failed', `Could not reach ${url}: ${e?.message ?? e}`, { retryable: true });
    }
    if (!res.ok) {
      throw httpFailure(res.status, `Model list request failed (${res.status})`, await res.text().catch(() => '').then((x) => x.slice(0, 400)));
    }
    // Parse via text(): directFetch carries only the { ok, status, text } slice of the Response
    // shape, so the fetch behind a listing must never be required to expose json().
    const text = await res.text();
    try { return JSON.parse(text); } catch { return {}; }
  };

  // DashScope MaaS listing: server-side `capabilities=ASR` filter, paginated, and each entry
  // carries the official Chinese display name. Needs the workspace subdomain (console → API Key
  // management); without it we fall back to the OpenAI-compatible listing, which does not expose
  // transcription models at all.
  // Typed-but-unsaved workspace counts too, so the listing can be tried before ⌘S.
  const workspace = typed('workspaceId') ?? String(cfg.workspaceId ?? '').trim();
  if (id === 'dashscope' && workspace) {
    const maasUrl = `https://${workspace}.cn-beijing.maas.aliyuncs.com/api/v1/models`;
    const models = [];
    let total = 0;
    let pageNo = 1;
    for (;;) {
      const body = /** @type {any} */ (await fetchJson(`${maasUrl}?capabilities=ASR&page_no=${pageNo}&page_size=100`));
      if (body?.success === false || body?.code) {
        throw new SttError('provider/request-failed', `Model list request failed (${body?.code ?? 'unknown'}: ${body?.message ?? 'no message'})`);
      }
      const rows = Array.isArray(body?.output?.models) ? body.output.models : [];
      for (const m of rows) {
        const value = String(m?.model ?? '').trim();
        if (!value || DASHSCOPE_DROP(value)) continue; // realtime/sensevoice/asr-flash walk channels the plugin cannot drive
        const label = String(m?.name ?? '').trim();
        models.push({ value, label: label && label !== value ? label : value });
      }
      total = Number(body?.output?.total ?? 0);
      if (!rows.length || pageNo * 100 >= total) break;
      pageNo += 1;
    }
    const merged = dedupeByValue(models, presets);
    return { supported: true, models: merged, source: 'remote', fetched: models.length, total };
  }

  // DashScope is configured with its native base (`…/api/v1`); the OpenAI-compatible listing lives next to it.
  const url = id === 'dashscope'
    ? `${dashscopeBase(base)}/compatible-mode/v1/models`
    : joinUrl(base, '/models');

  const body = await fetchJson(url);
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const ids = rows.map((/** @type {any} */ row) => (typeof row === 'string' ? row : String(row?.id ?? row?.name ?? ''))).filter(Boolean);
  const hits = ids.filter(LIST_KEEP[id]).map((x) => ({ value: x, label: x }));
  // presets win dedup so their labels survive even when the vendor lists the same id
  const models = dedupeByValue(hits, presets);
  return { supported: true, models, source: 'remote', fetched: hits.length, total: ids.length };
}

function joinUrl(base, path) {
  return /\/$/.test(base) ? base + path.slice(1) : base + path;
}
