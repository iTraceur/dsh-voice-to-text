export const set = (obj, path, value, keepEmpty = false) => {
  const keys = path.split('.'); const last = keys.pop(); let o = obj;
  for (const k of keys) { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
  // '' deletes the key: for most fields that means "back to the schema default". Fields where ''
  // is a meaningful value of its own (e.g. output.srtSpeakerPrefix = no speaker prefix) pass
  // keepEmpty to store the empty string instead.
  if (value === undefined || (value === '' && !keepEmpty)) delete o[last]; else o[last] = value;
};

/** Array compare is order-insensitive: settings arrays (e.g. filters.hallucinationPhrases) are set-valued, and the
 * UI chips preserve option order, so a reordered draft must not read as a change. Items are
 * serialized individually so nested objects sort deterministically. */
const stable = (/** @type {unknown} */ v) => (Array.isArray(v)
  ? JSON.stringify([...v].map((/** @type {unknown} */ x) => JSON.stringify(x)).sort())
  : JSON.stringify(v));

/** Nested diff between the saved config and the draft (only changed leaves are sent). */
export function diffConfig(base, draft) {
  const out = {};
  const walk = (b, d, target) => {
    // Keys present in the saved config but deleted from the draft must surface in the patch as
    // `null` (mergeConfig reads that as "remove") — otherwise clearing a field is indistinguishable
    // from "no change" and the save bar stays disabled (set() deletes cleared keys).
    for (const [k, bv] of Object.entries(b ?? {})) {
      if (!(k in (d ?? {})) && bv !== undefined) target[k] = null;
    }
    for (const [k, v] of Object.entries(d ?? {})) {
      const bv = b?.[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) { const sub = {}; walk(bv, v, sub); if (Object.keys(sub).length) target[k] = sub; }
      else if (stable(v) !== stable(bv)) target[k] = v;
    }
  };
  walk(base, draft, out);
  return out;
}
