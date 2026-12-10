/**
 * Worker-side model cache: reference-counted claims keep in-use models resident, an LRU cap and an
 * idle sweep release the rest. Pure bookkeeping — model construction is injected by the caller and
 * native release is duck-typed, so the whole module is unit-testable without sherpa-onnx.
 *
 * Extracted from main.js (R2 H-1): the whisper auto-language path used to detach a still-claimed
 * model from this cache (`loaded.delete` under its own claim), after which neither the sweep nor
 * the LRU cap could ever free it — one native model leaked per request.
 */

const rawIdleMs = Number(process.env.DSH_STT_IDLE_UNLOAD_MS);
/** Idle entries older than this are released by the sweep (override: DSH_STT_IDLE_UNLOAD_MS). */
export const IDLE_UNLOAD_MS = Number.isFinite(rawIdleMs) && rawIdleMs > 0 ? rawIdleMs : 10 * 60_000;
/** Cache cap: loading one more model evicts the oldest unclaimed entry. */
export const MAX_LOADED = 4;

/** @type {Map<string, { model: any, lastUsed: number }>} */
const loaded = new Map();
/** In-flight claim count per cache key: a claimed entry is never released under its user. @type {Map<string, number>} */
const claims = new Map();

export function claim(/** @type {string} */ key) { claims.set(key, (claims.get(key) ?? 0) + 1); }
export function unclaim(/** @type {string} */ key) { const n = (claims.get(key) ?? 1) - 1; if (n <= 0) claims.delete(key); else claims.set(key, n); }

/**
 * Claim `keys` for one request; the returned function drops the claims. Extend the same array to
 * add keys mid-request; splice a key out (and `unclaim` it yourself) when the request switches away
 * from it — `release` only ever drops what is still in the array.
 * @param {string[]} keys @returns {() => void}
 */
export function hold(/** @type {string[]} */ keys) {
  for (const k of keys) claim(k);
  let done = false;
  return () => { if (done) return; done = true; for (const k of keys) unclaim(k); };
}

/** Best-effort native release for sherpa-onnx builds that expose one; GC finalizers otherwise. */
export function releaseModel(/** @type {any} */ model) {
  for (const method of ['release', 'free']) {
    if (typeof model?.[method] === 'function') { try { model[method](); } catch { /* best effort */ } return; }
  }
}

/**
 * Drop a cache entry immediately when no request still claims it; leave it in the cache (where the
 * sweep and the LRU cap still manage it) otherwise. Returns whether the model was released now.
 * @param {string} key
 */
export function releaseIfIdle(key) {
  if ((claims.get(key) ?? 0) !== 0) return false;
  const entry = loaded.get(key);
  if (!entry) return false;
  loaded.delete(key);
  releaseModel(entry.model);
  return true;
}

/** Fetch or build the model for `key`; evicts the oldest unclaimed entries over the cap. */
export function cached(/** @type {string} */ key, /** @type {() => any} */ build) {
  let entry = loaded.get(key);
  if (!entry) {
    entry = { model: build(), lastUsed: Date.now() };
    loaded.set(key, entry);
    while (loaded.size > MAX_LOADED) {
      // Evict the oldest entry no request is still using; claimed entries stay put.
      const victim = [...loaded.entries()]
        .filter(([k]) => k !== key && (claims.get(k) ?? 0) === 0)
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (!victim) break;
      loaded.delete(victim[0]);
      releaseModel(victim[1].model);
    }
  }
  entry.lastUsed = Date.now();
  return entry.model;
}

/** Release every entry idle for longer than IDLE_UNLOAD_MS that no request still claims. */
export function sweep(/** @type {number} */ now = Date.now()) {
  for (const [key, entry] of loaded) {
    if (now - entry.lastUsed > IDLE_UNLOAD_MS && (claims.get(key) ?? 0) === 0) {
      loaded.delete(key);
      releaseModel(entry.model);
    }
  }
}

/** Snapshot of the keys currently resident (for the worker's /ping health line). */
export function loadedKeys() { return [...loaded.keys()]; }

/** @internal Test-only: reset the singleton state between tests (the worker never calls this). */
export function _reset() { loaded.clear(); claims.clear(); }
