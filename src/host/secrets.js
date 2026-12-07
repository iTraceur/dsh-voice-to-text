/**
 * Plugin-owned secrets, stored as grant records of the DSH credential seam (`stt-transcriber/<id>`):
 *   openai     { apiKey }                 dashscope  { apiKey }
 *   volcengine { apiKey, appId? }         xfyun      { appId, secretKey }
 *   storage    { accessKeyId, secretAccessKey, sessionToken? }
 * Records are re-read on every operation (the seam's rule), so a changed key reaches the next job without a restart.
 */
import { PLUGIN_ID } from '../shared/constants.js';
import { SttError } from './errors.js';

/** @typedef {{ get(id: string, field: string): Promise<string|undefined>, fields(id: string): Promise<string[]>, update(id: string, patch: Record<string, string|undefined>): Promise<void>, clear(id: string): Promise<void> }} Secrets */

/** @param {any} credentials @returns {Secrets} */
export function createSecrets(credentials) {
  const key = (/** @type {string} */ id) => `${PLUGIN_ID}/${id}`;
  const payloadOf = (/** @type {any} */ rec) => (rec && rec.kind === 'grant' && rec.payload && typeof rec.payload === 'object' ? rec.payload : {});
  const clean = (/** @type {any} */ v) => (v === undefined || v === null ? '' : String(v).trim());

  return {
    async get(id, field) {
      if (!credentials) return undefined;
      const value = payloadOf(await credentials.readRecord(key(id)))[field];
      return clean(value) || undefined;
    },
    async fields(id) {
      if (!credentials) return [];
      const payload = payloadOf(await credentials.readRecord(key(id)));
      return Object.keys(payload).filter((f) => clean(payload[f]) !== '');
    },
    async update(id, patch) {
      if (!credentials) throw new SttError('internal', '凭据服务不可用');
      const next = { ...payloadOf(await credentials.readRecord(key(id))) };
      for (const [field, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        if (clean(value) === '') delete next[field];
        else next[field] = clean(value);
      }
      if (Object.keys(next).length === 0) { await credentials.deleteRecord(key(id)); return; }
      await credentials.modifyRecord(key(id), async () => ({ kind: 'grant', payload: next }));
    },
    async clear(id) {
      await credentials?.deleteRecord(key(id));
    },
  };
}
