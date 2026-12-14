// Thin fetch wrappers over the Host HTTP API (document-relative, same origin as the GUI).
import { API_PREFIX, SttError } from '../shared/index.js';

export const API = API_PREFIX;

// Blanket guard for ordinary request/response calls. LONG-RUNNING POSTS (rediarize) must opt out
// via { timeoutMs: 0 } — pinned by test/api-timeout.test.js. History: the 300s undici cap at the
// engine layer once killed long diarize requests ("fetch failed" while the job kept going, fixed
// by engine.request switching to node:http); this client guard then reintroduced the same bug at
// a new layer ("request timed out"). If you touch timeouts, run that test.
const FETCH_TIMEOUT_MS = 30_000;

/** @param {{ timeoutMs?: number }} [opts] timeoutMs: 0 disables the guard (long-running requests like rediarize). */
async function call(method, path, body, raw, opts = {}) {
  let res;
  try {
    res = await fetch(`${API}/${path}`, {
      method,
      headers: body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer) ? { 'content-type': 'application/json' } : undefined,
      body: body === undefined ? undefined : body instanceof Blob || body instanceof ArrayBuffer ? body : JSON.stringify(body),
      signal: opts.timeoutMs === 0 ? undefined : AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    // Network/timeout failures must surface as SttError so callers can branch on a stable code.
    const timeout = e?.name === 'TimeoutError';
    throw new SttError(timeout ? 'network/timeout' : 'network/unreachable', timeout ? 'request timed out' : String(e?.message ?? e));
  }
  if (res.status === 204) return undefined;
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    let err;
    try { err = (await res.json()).error; } catch { /* not json */ }
    throw new SttError(err?.code ?? 'internal', err?.message ?? `HTTP ${res.status}`, { details: err?.details });
  }
  if (raw || !type.includes('json')) return res;
  return res.json();
}

// Prefer the job's direct loopback URL: the app shell's request forward strips `content-length`,
// which breaks `<audio>` seeking on long recordings. Falls back to the forwarded API path.
function audioUrl(job) { return (job && job.audioUrl) || `${API}/jobs/${(job && job.id) || job}/audio`; }
function downloadUrl(id, format) { return `${API}/jobs/${id}/download?format=${format}`; }

export const api = {
  env: () => call('GET', 'env'),
  jobs: (params = {}) => call('GET', `jobs?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== ''))}`),
  job: (id) => call('GET', `jobs/${id}`),
  submit: (source, options) => call('POST', 'jobs', { source, options }),
  cancel: (id) => call('POST', `jobs/${id}/cancel`),
  retry: (id, patch) => call('POST', `jobs/${id}/retry`, patch ?? {}),
  remove: (id) => call('DELETE', `jobs/${id}`),
  renameSpeakers: (id, names) => call('PATCH', `jobs/${id}/speakers`, names),
  /** Per-segment speaker correction: `changes` = `[{ id, speaker }]` (segment ids are 0-based). */
  setSegmentSpeakers: (id, changes) => call('PATCH', `jobs/${id}/segments`, { changes }),
  // Runs for minutes on long recordings; cancellation goes through the job's own cancel endpoint,
  // so a fixed client timeout here would only show a bogus "timed out" while the job kept going.
  rediarize: (id, params) => call('POST', `jobs/${id}/rediarize`, params ?? {}, undefined, { timeoutMs: 0 }),
  transcriptJson: (id) => call('GET', `jobs/${id}/transcript.json`).then((r) => r.transcript),
  transcript: (id, format, maxChars) => call('GET', `jobs/${id}/transcript?format=${format}${maxChars ? `&maxChars=${maxChars}` : ''}`),
  upload: (file, onProgress, options = {}) => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API}/upload?name=${encodeURIComponent(file.name)}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new SttError(data.error?.code ?? 'internal', data.error?.message ?? `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new SttError('internal', 'upload failed (network error)'));
    if (options.signal) {
      if (options.signal.aborted) { reject(new SttError('upload/cancelled', 'upload cancelled')); return; }
      const onAbort = () => {
        xhr.abort();
        reject(new SttError('upload/cancelled', 'upload cancelled'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      const done = () => options.signal.removeEventListener('abort', onAbort);
      const originalOnload = xhr.onload;
      xhr.onload = (e) => { done(); originalOnload?.call(xhr, e); };
      const originalOnerror = xhr.onerror;
      xhr.onerror = () => { done(); originalOnerror?.(); };
    }
    xhr.send(file);
  }),
  models: () => call('GET', 'models').then((r) => r.models ?? []),
  downloadModel: (kind, id) => call('POST', 'models/download', { kind, id }),
  cancelDownload: (kind, id) => call('POST', 'models/cancel', { kind, id }),
  removeModel: (kind, id) => call('DELETE', 'models', { kind, id }),
  providers: () => call('GET', 'providers').then((r) => r.providers ?? []),
  /** Lists the vendor's speech models; `credentials` are typed-but-unsaved values the host uses for this call only. */
  providerModels: (id, credentials) => call('POST', `providers/${id}/models`, credentials ? { credentials } : undefined, undefined, { timeoutMs: 10000 }),
  testProvider: (id) => call('POST', `providers/${id}/test`),
  config: () => call('GET', 'config').then((r) => r.config ?? r),
  saveConfig: (patch) => call('PUT', 'config', patch),
  credentials: () => call('GET', 'credentials').then((r) => r.credentials ?? {}),
  saveCredentials: (scope, fields) => call('PUT', `credentials/${scope}`, fields),
  clearCredentials: (scope) => call('DELETE', `credentials/${scope}`),
  audioUrl,
  downloadUrl,
};

export { audioUrl, downloadUrl };
