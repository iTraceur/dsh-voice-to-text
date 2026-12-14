/**
 * Voiceprint-based refinement of local diarisation results.
 *
 * sherpa-onnx clusters the pyannote speaker embeddings once (agglomerative, fixed threshold); the
 * resulting labels alternate mid-thought, short back-channels get glued to the previous speaker,
 * and an over-eager clustering can split one voice across two labels. Everything here is a pure
 * post-pass over the turns: it re-scores every turn against per-speaker centroids built from the
 * same embeddings the clusterer saw, and re-assigns only when one centroid wins by more than a
 * `margin` — a small gap means the voiceprint is ambiguous and the clustering (or the short-turn
 * heuristics that ran before us) stays in charge.
 *
 * Turns shorter than `minSeconds` never anchor a centroid (their embeddings are unreliable), but
 * they can still be re-assigned to an anchored speaker whose centroid clearly matches their voice.
 */

/**
 * L2-normalize a vector. A zero vector stays zero (and never wins a score).
 * @param {number[] | Float32Array | null | undefined} v
 * @returns {number[] | undefined}
 */
function normalize(v) {
  if (!v || v.length === 0) return undefined;
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) return undefined;
  return Array.from(v, (x) => x / norm);
}

/** Cosine similarity of two L2-normalized vectors (dot product). @param {number[]} a @param {number[]} b */
function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

/** Normalized mean of already-normalized points. @param {number[][]} pts */
function meanOf(pts) {
  const acc = new Array(pts[0].length).fill(0);
  for (const p of pts) for (let d = 0; d < p.length; d++) acc[d] += p[d];
  return normalize(acc);
}

/**
 * Per-speaker centroid directions from the turns long enough to trust.
 * @param {{ start: number, end: number, speaker: string }[]} turns
 * @param {(number[] | Float32Array | null | undefined)[]} embeddings embedding per turn, parallel to `turns`
 * @param {{ minSeconds?: number }} [opts]
 * @returns {Map<string, number[]>} speaker → normalized mean embedding; speakers without any turn
 *   of at least `minSeconds` are absent
 */
export function computeCentroids(turns, embeddings, { minSeconds = 2 } = {}) {
  /** @type {Map<string, { sum: number[], count: number }>} */
  const sums = new Map();
  turns.forEach((t, i) => {
    if (t.end - t.start < minSeconds) return;
    const v = normalize(embeddings[i]);
    if (!v) return;
    const acc = sums.get(t.speaker) ?? { sum: v.map(() => 0) };
    for (let j = 0; j < v.length; j++) acc.sum[j] += v[j];
    sums.set(t.speaker, acc);
  });
  const centroids = new Map();
  for (const [speaker, acc] of sums) {
    const v = normalize(acc.sum);
    if (v) centroids.set(speaker, v);
  }
  return centroids;
}

/**
 * Re-score every turn against the centroids and re-assign where the voiceprint is decisive.
 * @param {{ start: number, end: number, speaker: string }[]} turns
 * @param {Map<string, number[]>} centroids speaker → normalized centroid
 * @param {(number[] | Float32Array | null | undefined)[]} embeddings embedding per turn, parallel to `turns`
 * @param {number} margin
 * @returns {{ speakers: string[], speakerConfidence: (number|undefined)[] }}
 */
function reassign(turns, centroids, embeddings, margin) {
  const speakers = turns.map((t) => t.speaker);
  /** @type {(number|undefined)[]} */
  const speakerConfidence = turns.map(() => undefined);
  turns.forEach((t, i) => {
    const v = normalize(embeddings[i]);
    if (!v) return;
    const assigned = centroids.get(t.speaker);
    if (!assigned) return; // no anchored evidence for the current label: keep the clustering's choice
    let best = t.speaker;
    let bestScore = cosine(v, assigned);
    let second = -Infinity;
    for (const [speaker, centroid] of centroids) {
      if (speaker === t.speaker) continue;
      const score = cosine(v, centroid);
      if (score > bestScore) { second = bestScore; best = speaker; bestScore = score; }
      else if (score > second) { second = score; }
    }
    // Decisive only when the winner leads the runner-up by more than `margin`; a small gap means
    // the voiceprint is ambiguous and the clustering's choice stays in charge. margin 0 (or the
    // gap being unbounded — a single anchored speaker) re-assigns on any strict improvement.
    if (bestScore - second >= margin) {
      speakers[i] = best;
      speakerConfidence[i] = bestScore;
    }
  });
  return { speakers, speakerConfidence };
}

/**
 * Re-score every turn against the per-speaker centroids and re-assign where the voiceprint is
 * decisive. Two passes (EM-style): the first centroid set is polluted by whatever turns the
 * clustering mislabelled — a turn always looks close to the centroid it helped build — so the
 * pass-1 decisions rebuild the centroids, and pass 2 re-scores against the corrected centroids.
 * The returned confidence is therefore measured against the final labels: a low value marks a
 * turn that still does not sit near any speaker's voice, i.e. the interesting one to review.
 * @param {{ start: number, end: number, speaker: string }[]} turns
 * @param {(number[] | Float32Array | null | undefined)[]} embeddings embedding per turn, parallel to `turns`
 * @param {{ margin?: number, minSeconds?: number, numSpeakers?: number }} [opts]
 * @returns {{ speakers: string[], speakerConfidence: (number|undefined)[] }} parallel to `turns`;
 *   `speakerConfidence[i]` is the turn's cosine to its (possibly new) centroid, or `undefined`
 *   when the turn has no usable embedding or its speaker has no anchored centroid
 */
export function refineSpeakers(turns, embeddings, { margin = 0.1, minSeconds = 2, numSpeakers } = {}) {
  let labelled = turns;
  // Rescue path: the clustering backend occasionally collapses a whole recording into a single
  // voice (sherpa-onnx 1.13.8's numClusters mode returns one segment for the whole file). When a
  // target count asks for more voices than the clustering found, re-split the embeddings.
  const distinct = new Set(turns.map((t) => t.speaker)).size;
  if (numSpeakers && distinct < numSpeakers) {
    const split = splitClusters(embeddings, numSpeakers);
    if (split) {
      labelled = turns.map((t, i) => (split[i] === undefined ? t : { ...t, speaker: split[i] }));
    }
  }
  const first = computeCentroids(labelled, embeddings, { minSeconds });
  if (first.size === 0) {
    return { speakers: turns.map((t) => t.speaker), speakerConfidence: turns.map(() => undefined) };
  }
  const pass1 = reassign(labelled, first, embeddings, margin);
  const relabelled = labelled.map((t, i) => (pass1.speakers[i] === t.speaker ? t : { ...t, speaker: pass1.speakers[i] }));
  // Over-split rescue: the backend's fixed threshold can split one voice across two labels. Merge
  // near-identical centroids before pass 2 so the final confidence is measured against real voices.
  const speakers2 = mergeOverSplitClusters(relabelled.map((t) => t.speaker), embeddings);
  const merged = relabelled.map((t, i) => (speakers2[i] === t.speaker ? t : { ...t, speaker: speakers2[i] }));
  const second = computeCentroids(merged, embeddings, { minSeconds });
  return reassign(merged, second, embeddings, margin);
}

/** Centroid cosine above which two clusters are considered one over-split voice. */
const MERGE_COS = 0.85;

/**
 * Merge clusters whose centroids are near-identical (agglomerative, single pass per merge until
 * no pair clears `MERGE_COS`). Real voices re-split by an over-eager clusterer keep centroid
 * cosines ≈0.95+; distinct speakers sit far lower (synthetic TTS pairs ≈0.84). Labels are
 * renumbered compactly afterwards, first-seen order preserved.
 * @param {string[]} labels parallel to `embeddings`
 * @param {(number[] | Float32Array | null | undefined)[]} embeddings
 * @returns {string[]} merged labels, parallel to the input
 */
export function mergeOverSplitClusters(labels, embeddings) {
  const pts = embeddings.map(normalize);
  const members = new Map(); // label → normalized points
  labels.forEach((label, i) => {
    if (!pts[i]) return;
    const acc = members.get(label) ?? [];
    acc.push(pts[i]);
    members.set(label, acc);
  });
  if (members.size < 2) return labels;
  const map = new Map([...members.keys()].map((label) => [label, label]));
  const rootOf = (/** @type {string} */ label) => {
    while (map.get(label) !== label) label = map.get(label);
    return label;
  };
  for (;;) {
    let bestPair = null;
    let bestScore = -1;
    const roots = [...new Set([...members.keys()].map(rootOf))];
    // Centroids once per round: recomputing them per pair is O(pairs × points × dim).
    const cents = new Map(roots.map((r) => [r, meanOf(members.get(r))]));
    for (let a = 0; a < roots.length; a++) {
      for (let b = a + 1; b < roots.length; b++) {
        const ca = cents.get(roots[a]);
        const cb = cents.get(roots[b]);
        if (!ca || !cb) continue;
        const score = cosine(ca, cb);
        if (score > bestScore) { bestScore = score; bestPair = [roots[a], roots[b]]; }
      }
    }
    if (!bestPair || bestScore < MERGE_COS) break;
    const [keep, drop] = bestPair;
    const kept = members.get(keep);
    for (const p of members.get(drop)) kept.push(p);
    members.delete(drop);
    map.set(drop, keep);
  }
  const renumber = new Map();
  return labels.map((label) => {
    // A label with no usable embedding has no root in `map`: keep it verbatim so distinct
    // speakers never collapse into one shared spk_N through rootOf(undefined).
    if (!map.has(label)) return label;
    const root = rootOf(label);
    if (!renumber.has(root)) renumber.set(root, `spk_${renumber.size}`);
    return renumber.get(root);
  });
}

/**
 * Split parallel embeddings into `k` acoustic clusters; `undefined` at index i means "keep the
 * existing label" (no usable embedding). Farthest-point seeding + a few Lloyd iterations, no deps.
 * @param {(number[] | Float32Array | null | undefined)[]} embeddings
 * @param {number} k
 * @returns {(string | undefined)[] | null} fresh `spk_N` labels parallel to `embeddings`, or null
 *   when there are not enough usable vectors
 */
function splitClusters(embeddings, k) {
  const pts = embeddings.map(normalize);
  const idx = [];
  pts.forEach((p, i) => { if (p) idx.push(i); });
  const usable = idx.map((i) => pts[i]);
  if (usable.length < k) return null;
  const seeds = [usable[0]];
  while (seeds.length < k) {
    let farIdx = 0;
    let far = -1;
    usable.forEach((p, i) => {
      const d = Math.min(...seeds.map((s) => 1 - cosine(p, s)));
      if (d > far) { far = d; farIdx = i; }
    });
    seeds.push(usable[farIdx]);
  }
  let prev = seeds;
  let assign = usable.map((p) => nearestSeed(p, prev));
  for (let iter = 0; iter < 8; iter++) {
    const cents = [];
    for (let c = 0; c < k; c++) {
      const members = usable.filter((_, i) => assign[i] === c);
      // A cluster that lost every member keeps its previous centroid: identical embeddings
      // collapse every farthest-point seed onto the same point, leaving the other clusters
      // empty — averaging them would throw.
      cents.push(members.length ? meanOf(members) : prev[c]);
    }
    prev = cents;
    const next = usable.map((p) => nearestSeed(p, cents));
    if (next.every((v, i) => v === assign[i])) break;
    assign = next;
  }
  const labels = new Array(assign.length);
  const labelOf = new Map();
  assign.forEach((c, u) => {
    if (!labelOf.has(c)) labelOf.set(c, `spk_${labelOf.size}`);
    labels[u] = labelOf.get(c);
  });
  const out = new Array(embeddings.length);
  idx.forEach((orig, u) => { out[orig] = labels[u]; });
  return out;
}

/** Index of the seed most similar to `p`. @param {number[]} p @param {(number[]|undefined)[]} seeds */
function nearestSeed(p, seeds) {
  let best = 0;
  let bestScore = -2;
  seeds.forEach((s, si) => {
    if (!s) return;
    const score = cosine(p, s);
    if (score > bestScore) { bestScore = score; best = si; }
  });
  return best;
}

/** Keep the `n` speakers with the most speech time; reassign the others to the temporally nearest kept speaker. */
export function limitSpeakers(/** @type {{start:number,end:number,speaker:string}[]} */ turns, /** @type {number} */ n) {
  const totals = new Map();
  for (const t of turns) totals.set(t.speaker, (totals.get(t.speaker) ?? 0) + (t.end - t.start));
  const kept = new Set([...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([s]) => s));
  if (kept.size === 0) return turns;
  const centroids = new Map();
  for (const [s, total] of totals) if (kept.has(s)) centroids.set(s, { sum: 0, total });
  for (const t of turns) {
    const c = centroids.get(t.speaker);
    if (c) c.sum += ((t.start + t.end) / 2) * (t.end - t.start);
  }
  const center = (/** @type {string} */ s) => { const c = centroids.get(s); return c && c.total ? c.sum / c.total : 0; };
  return turns.map((t) => (kept.has(t.speaker) ? t : { ...t, speaker: nearestTurn(t, kept, center) }));
}

function nearestTurn(/** @type {{start:number,end:number}} */ t, /** @type {Set<string>} */ kept, /** @type {(s: string) => number} */ center) {
  const mid = (t.start + t.end) / 2;
  let best = 'spk_0';
  let bestDist = Infinity;
  for (const s of kept) {
    const d = Math.abs(center(s) - mid);
    if (d < bestDist) { bestDist = d; best = s; }
  }
  return best;
}

/**
 * Sentence-level voiceprint re-judgement. Turn windows straddle real speaker turns, so labels
 * derived from turn-level clusters mis-assign whole sentences near boundaries. Re-score each
 * sentence's own embedding against per-speaker centroids (refineSpeakers), optionally split
 * collapsed clusters (numSpeakers) and cap the count (maxSpeakers).
 * @param {{ start: number, end: number, speaker: string }[]} segments sentences, parallel to `embeddings`
 * @param {(number[] | Float32Array | null | undefined)[]} embeddings per sentence, parallel to `segments`
 * @param {{ margin?: number, numSpeakers?: number, maxSpeakers?: number, minSeconds?: number }} [opts]
 * @returns {typeof segments} new array; short sentences (below `minSeconds`) pass through untouched.
 *   With fewer than two usable segments the input array is returned as-is (callers treat it
 *   immutably, so sharing the reference is safe)
 */
/** Sentences shorter than this carry too little audio for a reliable embedding — re-judging them is
 *  noise. Shared with the pipeline's recut viability check, which must use the same threshold. */
export const REJUDGE_MIN_SECONDS = 0.3;

export function rejudgeSegmentsByEmbedding(segments, embeddings, { margin, numSpeakers, maxSpeakers, minSeconds = REJUDGE_MIN_SECONDS } = {}) {
  const idx = [];
  const pts = [];
  segments.forEach((s, i) => {
    if (s.end - s.start >= minSeconds) { idx.push(i); pts.push(embeddings[i]); }
  });
  if (idx.length < 2) return segments;
  const turnsShape = idx.map((i) => ({ start: segments[i].start, end: segments[i].end, speaker: segments[i].speaker }));
  const refined = refineSpeakers(turnsShape, pts, { margin, numSpeakers });
  let speakers = refined.speakers;
  let confidence = refined.speakerConfidence;
  // Cap the count even when `numSpeakers` is set: splitClusters only rescues under-counting, the
  // cap is what enforces a requested count against vendors that return more voices than asked.
  if (maxSpeakers && new Set(speakers).size > maxSpeakers) {
    const capped = limitSpeakers(turnsShape.map((t, i) => ({ ...t, speaker: speakers[i] })), maxSpeakers).map((t) => t.speaker);
    // limitSpeakers re-assigns by speech-time proximity, not by voiceprint: a confidence measured
    // against the pre-cap label no longer describes the new speaker, so it is dropped rather
    // than presented as fresh evidence.
    confidence = confidence.map((c, i) => (capped[i] === speakers[i] ? c : undefined));
    speakers = capped;
  }
  const out = segments.map((s) => ({ ...s }));
  idx.forEach((orig, u) => {
    out[orig] = { ...out[orig], speaker: speakers[u], ...(confidence[u] !== undefined ? { speakerConfidence: confidence[u] } : {}) };
  });
  return out;
}
