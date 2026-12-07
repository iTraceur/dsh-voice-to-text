// Thin fetch wrappers over the Host HTTP API (document-relative, same origin as the GUI).
import { API_PREFIX, SttError } from '../shared/index.js';

export const API = API_PREFIX;

async function call(method, path, body, raw) {
  const res = await fetch(`${API}/${path}`, {
    method,
    headers: body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer) ? { 'content-type': 'application/json' } : undefined,
    body: body === undefined ? undefined : body instanceof Blob || body instanceof ArrayBuffer ? body : JSON.stringify(body),
  });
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
  rediarize: (id, params) => call('POST', `jobs/${id}/rediarize`, params ?? {}),
  transcriptJson: (id) => call('GET', `jobs/${id}/transcript.json`).then((r) => r.transcript),
  transcript: (id, format, maxChars) => call('GET', `jobs/${id}/transcript?format=${format}${maxChars ? `&maxChars=${maxChars}` : ''}`),
  upload: (file, onProgress) => new Promise((resolve, reject) => {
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
    xhr.send(file);
  }),
  models: () => call('GET', 'models').then((r) => r.models ?? []),
  downloadModel: (kind, id) => call('POST', 'models/download', { kind, id }),
  cancelDownload: (kind, id) => call('POST', 'models/cancel', { kind, id }),
  removeModel: (kind, id) => call('DELETE', 'models', { kind, id }),
  providers: () => call('GET', 'providers').then((r) => r.providers ?? []),
  /** Lists the vendor's speech models; `credentials` are typed-but-unsaved values the host uses for this call only. */
  providerModels: (id, credentials) => call('POST', `providers/${id}/models`, credentials ? { credentials } : undefined),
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
