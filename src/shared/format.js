/** Time and text helpers shared by host, worker and tests. */

/**
 * @param {number} seconds
 * @param {boolean} [ms] include milliseconds
 * @returns {string} `HH:MM:SS` (or `HH:MM:SS.mmm`)
 */
export function formatClock(seconds, ms = false) {
  const total = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  // Round once in milliseconds first, so 1.9995 s shows as 2.000 instead of losing the carry.
  const totalMs = Math.round(total * 1000);
  const whole = Math.floor(totalMs / 1000);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const base = `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  if (!ms) return base;
  return `${base}.${String(totalMs % 1000).padStart(3, '0')}`;
}

/** @param {number} seconds */
export function formatSrtTime(seconds) {
  const total = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const ms = total % 1000;
  const s = Math.floor(total / 1000) % 60;
  const m = Math.floor(total / 60000) % 60;
  const h = Math.floor(total / 3600000);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms).padStart(3, '0')}`;
}

/** @param {number} seconds */
export function formatShortClock(seconds) {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/**
 * @param {number} bytes
 * @param {number} [decimals]
 */
export function formatBytes(bytes, decimals = 1) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${i === 0 ? value : value.toFixed(decimals)} ${units[i]}`;
}

/** @param {string} name */
export function extensionOf(name) {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** Strip path separators and trim to a safe file-name length. @param {string} name */
export function sanitizeFileName(name) {
  const base = name.split(/[\\/]/).pop() ?? 'audio';
  const cleaned = base.replace(/[\0<>:"|?*\u0001-\u001f]/g, '').replace(/\.\.+/g, '.').trim();
  const trimmed = cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
  return trimmed === '' || trimmed === '.' || trimmed === '..' ? 'audio' : trimmed;
}

/** Remove extension. @param {string} name */
export function baseNameOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** Counts CJK chars as 1 and other chars as 0.5 (a CJK glyph ≈ two Latin glyphs). @param {string} text */
export function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 1 : 0.5;
  return width;
}

/** @param {number} n */
export function pad2(n) { return String(n).padStart(2, '0'); }

/** @template T @param {T} v @param {T} lo @param {T} hi @returns {T} */
export function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

/** Overlap in seconds of two spans. @param {{start:number,end:number}} a @param {{start:number,end:number}} b */
export function overlapSeconds(a, b) {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/** Strip any trailing slashes from a base URL. @param {string} url */
export function stripTrailingSlash(url) { return url.replace(/\/+$/, ''); }
