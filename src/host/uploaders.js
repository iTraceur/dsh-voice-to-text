/**
 * Cloud file uploaders (design §5.6). Three strategies, chosen by the provider's `input` capability and
 * the job's source:
 *   direct   — the job source is a public URL: pass it through unchanged;
 *   dashscope — Aliyun temporary OSS policy (only meaningful for the DashScope provider);
 *   s3       — user-owned S3-compatible bucket (SigV4, no SDK): AWS S3 / R2 / OSS / COS / MinIO.
 *
 * Every uploader returns `{ url, cleanup(): Promise<void> }`.
 */
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { SttError } from './errors.js';
import { dashscopeBase } from './providers/cloud.js';

/** @typedef {{ url: string, cleanup: () => Promise<void>, key?: string }} Upload */

/** Rethrow aborts (fetch rejects with an AbortError when `signal` fires) as a user-cancel error. */
function throwIfCancelled(/** @type {AbortSignal|undefined} */ signal) {
  if (signal?.aborted) throw new SttError('job/cancelled', 'cancelled by user');
}

const sha256Hex = (/** @type {string|Buffer} */ data) => createHash('sha256').update(data).digest('hex');
const hmac = (/** @type {Buffer|string} */ key, /** @type {string} */ data) => createHmac('sha256', key).update(data).digest();
const toHex = (/** @type {Buffer} */ b) => b.toString('hex');

/** RFC 3986 uri-encoding of a path segment; keeps `/` when `keepSlash`. */
export function uriEncode(/** @type {string} */ s, keepSlash = false) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%2F/g, keepSlash ? '/' : '%2F');
}

/** SigV4 signing key for `service` in `region` on `date` (YYYYMMDD). */
export function signingKey(secret, date, region, service) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
}

/** @param {{ jobId?: string }} [_unused] */
export const _internals = { sha256Hex, toHex };

/**
 * Sign a request. `headers` are extra headers to sign besides `host` and the `x-amz-*` ones added here.
 * @param {{ method: string, endpoint: string, bucket: string, key: string, region: string, service?: string,
 *           secretAccessKey: string, accessKeyId: string, sessionToken?: string, forcePathStyle?: boolean,
 *           headers?: Record<string, string>, query?: Record<string, string>, now?: Date }} r
 */
export function signS3(r) {
  const service = r.service ?? 's3';
  const now = r.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const endpoint = new URL(r.endpoint);
  const virtualHost = !r.forcePathStyle && !/\d+\.\d+\.\d+\.\d+$/.test(endpoint.hostname) && !/^(localhost|127\.0\.0\.1)$/.test(endpoint.hostname);
  const host = virtualHost ? `${r.bucket}.${endpoint.host}` : endpoint.host;
  const path = `${endpoint.pathname.replace(/\/$/, '')}${virtualHost ? '' : `/${uriEncode(r.bucket)}`}/${uriEncode(r.key, true)}`;
  const headers = { host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amzDate, ...(r.sessionToken ? { 'x-amz-security-token': r.sessionToken } : {}), ...(r.headers ?? {}) };
  const signed = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const canonicalHeaders = signed.map((k) => `${k}:${String(headers[k]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const scope = `${date}/${r.region}/${service}/aws4_request`;
  const query = { ...(r.query ?? {}) };
  if (r.query?.presign) {
    delete query.presign;
    Object.assign(query, { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${r.accessKeyId}/${scope}`, 'X-Amz-Date': amzDate, 'X-Amz-Expires': String(r.query.presign), 'X-Amz-SignedHeaders': 'host' });
  }
  const qs = Object.keys(query).sort().map((k) => `${uriEncode(k)}=${uriEncode(String(query[k]))}`).join('&');
  const canonical = [r.method, path, qs, canonicalHeaders, signed.join(';'), headers['x-amz-content-sha256']].join('\n');
  const signature = toHex(hmac(signingKey(r.secretAccessKey, date, r.region, service), createStringToSign(amzDate, scope, canonical)));
  const url = new URL(`${endpoint.protocol}//${host}${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  if (r.query?.presign) url.searchParams.set('X-Amz-Signature', signature);
  const out = { url: url.toString(), headers: { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${r.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` } };
  delete out.headers.host;
  return out;
}

function createStringToSign(amzDate, scope, canonical) {
  return ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
}

/**
 * @typedef {{ endpoint: string, region: string, bucket: string, forcePathStyle: boolean, publicBaseUrl?: string,
 *            presignTtlHours: number, deleteAfter: boolean }} StorageConfig
 */

/**
 * S3-compatible uploader. @param {StorageConfig} cfg @param {{ accessKeyId: string, secretAccessKey: string, sessionToken?: string }} cred
 * @param {(bytes: number) => void} [onProgress]
 */
export function createS3Uploader(cfg, cred, fetchImpl = fetch) {
  const endpoint = cfg.endpoint.replace(/\/$/, '');
  const region = cfg.region || 'us-east-1';
  /** @param {string} jobId @param {string} fileName */
  const keyFor = (jobId, fileName) => `dsh-voice-to-text/${jobId}/${fileName.replace(/[^\w.\-]+/g, '_').slice(-120)}`;

  return {
    id: 's3',
    /** @param {string} file @param {string} jobId @param {string} fileName @param {(bytes: number) => void} [onProgress] @param {AbortSignal} [signal] */
    async upload(file, jobId, fileName, onProgress, signal) {
      const key = keyFor(jobId, fileName);
      const s = await stat(file);
      const { url, headers } = signS3({ method: 'PUT', endpoint, bucket: cfg.bucket, key, region, ...cred, forcePathStyle: cfg.forcePathStyle, headers: { 'content-type': 'application/octet-stream' } });
      let sent = 0;
      const counter = new Transform({ transform(/** @type {Buffer} */ chunk, _enc, cb) { sent += chunk.length; onProgress?.(sent); cb(null, chunk); } });
      const res = await fetchImpl(url, { method: 'PUT', headers: { ...headers, 'content-length': String(s.size) }, body: createReadStream(file).pipe(counter), duplex: 'half', signal }).catch((e) => { throwIfCancelled(signal); throw new SttError('upload/failed', `object storage upload failed: ${e.message}`, { cause: e, retryable: true }); });
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 500);
        throw new SttError('upload/failed', `object storage answered ${res.status} for PUT ${key}: ${body}`, { details: { status: res.status }, retryable: res.status >= 500 || res.status === 429 });
      }
      await res.body?.cancel();
      const publicUrl = publicUrlFor(cfg, key);
      const url2 = publicUrl ?? signS3({ method: 'GET', endpoint, bucket: cfg.bucket, key, region, ...cred, forcePathStyle: cfg.forcePathStyle, query: { presign: String(Math.max(1, cfg.presignTtlHours) * 3600) } }).url;
      return {
        url: url2, key,
        async cleanup() {
          if (!cfg.deleteAfter) return;
          const del = signS3({ method: 'DELETE', endpoint, bucket: cfg.bucket, key, region, ...cred, forcePathStyle: cfg.forcePathStyle });
          await fetchImpl(del.url, { method: 'DELETE', headers: del.headers }).then((r) => r.body?.cancel()).catch(() => {});
        },
      };
    },
  };
}

function publicUrlFor(cfg, key) {
  if (!cfg.publicBaseUrl) return undefined;
  const base = cfg.publicBaseUrl.replace(/\/$/, '');
  return `${base}/${key}`;
}

/**
 * Aliyun DashScope temporary OSS upload: get a policy, POST the file, reference it as `oss://…`.
 * Officially "not for production" and rate limited to 100 QPS, which is fine for a desktop tool.
 * @param {string} apiKey @param {string} baseUrl @param {string} model @param {typeof fetch} [fetchImpl]
 */
export function createDashscopeOssUploader(apiKey, baseUrl, model, fetchImpl = fetch) {
  return {
    id: 'dashscope-oss',
    async upload(/** @type {string} */ file, /** @type {string} */ _jobId, /** @type {string} */ fileName, /** @type {(bytes: number) => void} */ _onProgress, /** @type {AbortSignal} */ signal) {
      const base = dashscopeBase(baseUrl);
      const policyRes = await fetchImpl(`${base}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(model)}`, { headers: { Authorization: `Bearer ${apiKey}` }, signal }).catch((e) => { throwIfCancelled(signal); throw e; });
      const policyJson = await policyRes.json().catch(() => ({}));
      if (!policyRes.ok || !policyJson?.data?.policy) {
        throw new SttError('upload/failed', `DashScope upload policy request failed (${policyRes.status}): ${JSON.stringify(policyJson).slice(0, 300)}`, { retryable: policyRes.status >= 500 });
      }
      const p = policyJson.data;
      const form = new FormData();
      const key = `${p.upload_dir}/${fileName}`;
      form.set('OSSAccessKeyId', p.oss_access_key_id);
      form.set('Signature', p.signature);
      form.set('policy', p.policy);
      form.set('key', key);
      form.set('x-oss-object-acl', 'private');
      form.set('x-oss-forbid-overwrite', 'true');
      // File-backed Blob streams straight off disk; its known size lets undici set an exact content-length.
      form.set('file', await openAsBlob(file, { type: 'application/octet-stream' }), fileName);
      const up = await fetchImpl(p.upload_host, { method: 'POST', body: form, signal }).catch((e) => { throwIfCancelled(signal); throw e; });
      if (!up.ok) throw new SttError('upload/failed', `DashScope OSS upload failed (${up.status}): ${(await up.text().catch(() => '')).slice(0, 300)}`, { retryable: up.status >= 500 });
      await up.body?.cancel();
      return { url: `oss://${key}`, async cleanup() { /* objects expire with the policy */ } };
    },
  };
}

/** @typedef {{ kind: 'direct' } | { kind: 'dashscope' | 's3', uploader: { upload(file: string, jobId: string, fileName: string, onProgress?: (bytes: number) => void, signal?: AbortSignal): Promise<Upload> } } | { kind: 'none' }} RelayChoice */

/**
 * Relay candidates for a job, in priority order.
 *
 *  1. A public source URL is handed to the vendor as-is (no upload at all).
 *  2. Own object storage, when enabled and fully configured: the file goes to the user's bucket and the
 *     vendor receives a pre-signed link that is deleted with the job.
 *  3. DashScope's built-in temporary OSS, as a fallback for Alibaba only (objects expire with the policy).
 *  4. Vendors that take direct uploads need no relay; URL-only vendors without any relay answer `none`.
 *
 * @param {{ sourceUrl?: string, provider: { input: 'url' | 'direct' | 'url-or-direct', id: string }, cfg: any, secrets: { get(id: string, field: string): Promise<string|undefined> }, fetchImpl?: typeof fetch }} a
 * @returns {Promise<RelayChoice[]>}
 */
export async function chooseUploaders(a) {
  const wantsUrl = a.provider.input.includes('url');
  if (a.sourceUrl && wantsUrl) return [{ kind: 'direct' }];
  if (!wantsUrl) return [{ kind: 'direct' }];
  /** @type {RelayChoice[]} */
  const out = [];
  const cred = (/** @type {string} */ name) => a.secrets.get('storage', name);
  if (a.cfg.storage.enabled) {
    const accessKeyId = await cred('accessKeyId');
    const secretAccessKey = await cred('secretAccessKey');
    if (accessKeyId && secretAccessKey && a.cfg.storage.endpoint && a.cfg.storage.bucket) {
      const s3cfg = { ...a.cfg.storage, endpoint: resolveStorageEndpoint(a.cfg.storage) };
      // Configurations saved while the presets still defaulted to path style would keep sending
      // path-style URLs to public OSS/COS endpoints, which hard-reject them — correct those here.
      if (/(^|\.)aliyuncs\.com$|(^|\.)myqcloud\.com$/.test(new URL(s3cfg.endpoint).hostname)) s3cfg.forcePathStyle = false;
      out.push({ kind: 's3', uploader: createS3Uploader(s3cfg, { accessKeyId, secretAccessKey, sessionToken: await cred('sessionToken') }, a.fetchImpl) });
    }
  }
  if (a.provider.id === 'dashscope' && a.cfg.providers.dashscope.temporaryOss) {
    const apiKey = await a.secrets.get('dashscope', 'apiKey');
    if (apiKey) {
      out.push({ kind: 'dashscope', uploader: createDashscopeOssUploader(apiKey, a.cfg.providers.dashscope.baseUrl, a.cfg.providers.dashscope.model, a.fetchImpl) });
    }
  }
  if (out.length > 0) return out;
  return [{ kind: 'none' }];
}

/** First relay candidate (kept for callers that only need the preferred one). @param {Parameters<typeof chooseUploaders>[0]} a */
export async function chooseUploader(a) { return (await chooseUploaders(a))[0]; }

/** Preset templates for the settings UI. `{region}` is substituted; other placeholders stay for the user. */
export const STORAGE_PRESETS = {
  custom: { label: 'Custom (S3 compatible)', endpoint: '', region: 'us-east-1', forcePathStyle: true },
  aws: { label: 'AWS S3', endpoint: 'https://s3.{region}.amazonaws.com', region: 'us-east-1', forcePathStyle: false },
  r2: { label: 'Cloudflare R2', endpoint: 'https://<account-id>.r2.cloudflarestorage.com', region: 'auto', forcePathStyle: true },
  // Aliyun OSS and Tencent COS public endpoints reject path-style URLs outright (OSS: 403
  // SecondLevelDomainForbidden, "Please use virtual hosted style to access").
  aliyun: { label: 'Aliyun OSS', endpoint: 'https://oss-{region}.aliyuncs.com', region: 'oss-cn-hangzhou', forcePathStyle: false },
  tencent: { label: 'Tencent COS', endpoint: 'https://cos.{region}.myqcloud.com', region: 'ap-guangzhou', forcePathStyle: false },
  minio: { label: 'MinIO / self-hosted', endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', forcePathStyle: true },
};

/** @param {{ endpoint: string, region?: string, forcePathStyle?: boolean }} s */
export function resolveStorageEndpoint(s) {
  return s.endpoint.replace(/\{region\}/g, s.region ?? 'us-east-1');
}
