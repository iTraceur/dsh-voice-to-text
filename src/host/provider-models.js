// Lists the transcription models a cloud provider currently offers, so the settings UI can offer live choices
// instead of a preset list that goes stale. Providers without a listing endpoint answer from presets only.
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { SttError } from '../shared/errors.js';
import { PROVIDER_DEFAULT_BASE_URLS } from '../shared/constants.js';
import { stripTrailingSlash } from '../shared/format.js';
import { raceTimeout, timeoutError } from '../shared/http.js';
import { DASHSCOPE_DROP, PROVIDER_MODEL_LIST_FILTERS, PROVIDER_MODEL_PRESETS, dedupeByValue, normalizeModelPreset, providerModelListSupported } from '../shared/models.js';
import { httpFailure } from './errors.js';
import { dashscopeBase } from './providers/cloud.js';

/**
 * Plain node http(s) GET returning the `{ ok, status, text() }` slice of the fetch Response shape.
 * The transport follows the URL protocol, so self-hosted OpenAI-compatible endpoints (LAN
 * llama.cpp servers etc.) on plain http keep working; vendor hosts stay on https.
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
    const request = new URL(url).protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(url, { method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const ok = Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300);
        resolve({ ok, status: res.statusCode ?? 0, text: async () => text });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(timeoutError(timeoutMs)));
    req.on('error', (e) => reject(e instanceof SttError ? e : new SttError('provider/request-failed', `Could not reach ${url}: ${e?.message ?? e}`, { retryable: true })));
    if (opts.signal) {
      if (opts.signal.aborted) { req.destroy(); reject(opts.signal.reason ?? new SttError('provider/request-failed', 'aborted')); return; }
      opts.signal.addEventListener('abort', () => req.destroy(), { once: true });
    }
    req.end();
  });
}

/** Hard deadline for one model-listing HTTP round trip (the race guard covers injected fetches that ignore it). */
const LIST_TIMEOUT_MS = 8000;

/** Hard cap on MaaS listing pages: a vendor total anomaly must never spin the paginator forever. */
const MAX_LIST_PAGES = 20;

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
  const base = stripTrailingSlash(String(cfg.baseUrl ?? PROVIDER_DEFAULT_BASE_URLS[id] ?? ''));
  // Same realm caveat as service.testProvider: never hand an AbortSignal to the bridge fetch.
  // directFetch enforces its own socket-level deadline; only injected fetches (tests, bridges)
  // need the promise-level race on top. The Authorization header is attached in one place ahead
  // of the branch, so the production (directFetch) path and injected test fetches cannot drift
  // apart — a divergence here previously shipped listings without the API key (always 401).
  const headers = { authorization: `Bearer ${apiKey}` };
  const baseFetch = (/** @type {string} */ url) => fetchImpl(url, { headers });
  const timedFetch = fetchImpl === directFetch
    ? baseFetch
    : (/** @type {string} */ url) => raceTimeout(baseFetch(url), LIST_TIMEOUT_MS, () => timeoutError(LIST_TIMEOUT_MS));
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
  // Workspace ids are console-issued slugs (letters/digits/hyphen). Whitelist them before they
  // reach the URL: a crafted value containing `/`, `.` or `@` could otherwise rewrite the host
  // of a request that carries the API key (SSRF → credential theft).
  if (workspace && !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/.test(workspace)) {
    throw new SttError('provider/invalid-input', `Invalid DashScope workspace id "${workspace}" (expected letters, digits, hyphens)`);
  }
  if (id === 'dashscope' && workspace) {
    const maasUrl = `https://${workspace}.cn-beijing.maas.aliyuncs.com/api/v1/models`;
    const models = [];
    let total = 0;
    let pageNo = 1;
    for (; pageNo <= MAX_LIST_PAGES; pageNo += 1) {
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
      // A non-numeric total would turn the page-bound check into NaN (always false) and the
      // paginator would only stop on an empty page — treat any such anomaly as the last page.
      if (!rows.length || !Number.isFinite(total) || pageNo * 100 >= total) break;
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
  const hits = ids.filter(PROVIDER_MODEL_LIST_FILTERS[id]).map((x) => ({ value: x, label: x }));
  // presets win dedup so their labels survive even when the vendor lists the same id
  const models = dedupeByValue(hits, presets);
  return { supported: true, models, source: 'remote', fetched: hits.length, total: ids.length };
}

function joinUrl(base, path) {
  return /\/$/.test(base) ? base + path.slice(1) : base + path;
}
