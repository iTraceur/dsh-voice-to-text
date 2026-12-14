/**
 * Alignment logic shared by the host pipeline and tests (pure functions, no I/O).
 *
 * @typedef {{ start: number, end: number }} Span
 * @typedef {{ start: number, end: number, speaker: string, speakerConfidence?: number }} Turn
 * @typedef {{ w: string, s: number, e: number }} Word
 * @typedef {{ id?: number, start: number, end: number, speaker: string, text: string, words?: Word[], ambiguous?: boolean }} Segment
 * @typedef {{ start: number, end: number, text: string, words?: Word[] }} TimedText
 */

import { overlapSeconds } from './format.js';

/** Sentence terminators used when cutting Paraformer output into sentences. */
const SENTENCE_END = /[。！？；!?;]/;
/** Softer boundaries used only to shorten an over-long sentence. */
const CLAUSE_END = /[，,、：:]/;
/** Sentence-final punctuation that closes a mergeable sentence; closing quotes may follow. Semicolons
 * deliberately do NOT close one: `A；B` reads as two clauses of one sentence and stays merged. */
const MERGE_END = /[。！？!?…]\s*[”’"'\)\]】』」]*$/;
const isPunct = (/** @type {string} */ c) => /[\p{P}\p{S}]/u.test(c);
const byStart = (/** @type {Span} */ a, /** @type {Span} */ b) => a.start - b.start || a.end - b.end;

/** Spread-able `{ speakerConfidence }` for a turn or segment: `...withConfidence(t)` keeps the
 *  key absent when no confidence is known, instead of writing an explicit `undefined`. */
export function withConfidence(/** @type {{ speakerConfidence?: number }} */ t) {
  return t.speakerConfidence !== undefined ? { speakerConfidence: t.speakerConfidence } : {};
}

/** Sort turns chronologically and drop empty ones. @param {Turn[]} turns */
export function normalizeTurns(turns) {
  return turns
    .filter((t) => Number.isFinite(t.start) && Number.isFinite(t.end) && t.end - t.start > 0.005)
    .map((t) => {
      const start = Math.max(0, t.start);
      // Re-check the span after clamping start up, so a turn that only "looked" valid off-timeline
      // (negative end) cannot survive as end < start.
      const end = Math.max(start + 0.005, t.end);
      return { start, end, speaker: String(t.speaker ?? 'spk_0'), ...withConfidence(t) };
    })
    .sort(byStart);
}

/** Map speaker ids to `spk_0..` in order of first appearance. @param {{speaker: string}[]} items */
export function renumberSpeakers(items) {
  const order = [];
  const map = new Map();
  for (const item of items) {
    if (!map.has(item.speaker)) { map.set(item.speaker, `spk_${order.length}`); order.push(item.speaker); }
  }
  return { order, map, renumber: (/** @type {string} */ s) => map.get(s) ?? s };
}

/** A neighbour turn must be at least this long (seconds) before the short-turn rule trusts its speaker. */
const TRUSTED_NEIGHBOUR_SECONDS = 3;

/**
 * Clean up raw diarization turns; adjacent same-speaker turns then merge.
 * - Turns shorter than `minTurnSeconds` (0.8 s) are too brief to be a real speaker change: they take
 *   the speaker of their longer neighbour.
 * - Turns shorter than `shortTurnSeconds` (1.5 s, e.g. greetings) take the speaker of the temporally
 *   closer neighbour, but only when that neighbour is long enough (> 3 s) to be a reliable speaker.
 * @param {Turn[]} turns
 * @param {{ minTurnSeconds?: number, shortTurnSeconds?: number }} [options]
 * @returns {Turn[]}
 */
export function smoothTurns(turns, options = {}) {
  const min = options.minTurnSeconds ?? 0.8;
  const short = options.shortTurnSeconds ?? min;
  const out = normalizeTurns(turns).map((t) => ({ ...t }));
  for (let i = 0; i < out.length; i++) {
    const t = out[i];
    const len = t.end - t.start;
    if (len >= short) continue;
    const prev = out[i - 1];
    const next = out[i + 1];
    const prevLen = prev ? prev.end - prev.start : -1;
    const nextLen = next ? next.end - next.start : -1;
    if (prevLen < 0 && nextLen < 0) continue;
    const contains = (/** @type {Turn|undefined} */ n) => Boolean(n && n.start <= t.start + 0.05 && n.end >= t.end - 0.05);
    if (len < min) {
      // Too brief to trust at all: a containing neighbour wins; otherwise the longer one does.
      const from = contains(prev) ? prev : contains(next) ? next : prevLen >= nextLen ? prev : next;
      t.speaker = /** @type {Turn} */ (from).speaker;
      // The confidence belonged to the previous label; the fold is a heuristic guess with none.
      delete t.speakerConfidence;
      continue;
    }
    // Short-turn rule: follow the temporally closer neighbour, but only trust a neighbour long
    // enough (>= 3 s) to be a reliable speaker; fall back to the closer one.
    const gap = (/** @type {Turn|undefined} */ n, /** @type {boolean} */ before) => (n ? (before ? t.start - n.end : n.start - t.end) : Infinity);
    const gp = contains(prev) ? -1 : gap(prev, true);
    const gn = contains(next) ? -1 : gap(next, false);
    const trusted = (/** @type {Turn|undefined} */ n) => Boolean(n && n.end - n.start >= TRUSTED_NEIGHBOUR_SECONDS);
    const closer = gp <= gn ? prev : next;
    const other = gp <= gn ? next : prev;
    const from = trusted(closer) ? closer : trusted(other) ? other : /** @type {Turn} */ (closer);
    t.speaker = from.speaker;
    delete t.speakerConfidence;
  }
  return mergeAdjacentTurns(out);
}

/**
 * Merge same-speaker turns that touch (gap < 0.3 s) or sit fully inside their predecessor.
 * `smoothTurns` uses this on raw clustering output; `runDiarization` runs it again after
 * `limitSpeakers`, whose fold can turn previously distinct runs into same-speaker neighbours
 * or leave short turns nested inside a longer one (shapes the aligner then has to guess at).
 * Overlapping different-speaker turns stay untouched: that disagreement is real clustering
 * signal, and alignSegmentsToTurns picks the largest overlap.
 * @param {{ start: number, end: number, speaker: string }[]} turns
 */
export function mergeAdjacentTurns(turns) {
  const merged = [];
  for (const t of [...turns].sort(byStart)) {
    const last = merged[merged.length - 1];
    if (last && last.speaker === t.speaker && (t.start - last.end < 0.3 || t.end <= last.end)) {
      last.end = Math.max(last.end, t.end);
    } else {
      merged.push({ ...t });
    }
  }
  return merged;
}

/**
 * Path B — build recognition units from VAD speech spans and diarization turns.
 *
 * 1. intersect VAD regions with turns (overlap > 0);
 * 2. pieces shorter than `minSeconds` join an adjacent same-speaker piece, else are dropped;
 * 3. adjacent same-speaker pieces with a gap ≤ `mergeGapSeconds` merge;
 * 4. merged units longer than `maxSeconds` split at their widest internal silence (recursively), else evenly;
 * 5. each unit gets a padded slice `[start - pad, end + pad]` that never crosses a different-speaker boundary.
 *
 * @param {Span[]} vadSpans speech regions from VAD (seconds)
 * @param {Turn[]} turns diarization turns (empty when diarization is disabled)
 * @param {{ maxSeconds?: number, padSeconds?: number, minSeconds?: number, mergeGapSeconds?: number, durationSeconds?: number }} [options]
 * @returns {{ start: number, end: number, sliceStart: number, sliceEnd: number, speaker: string }[]}
 */
export function buildUnits(vadSpans, turns, options = {}) {
  const maxSeconds = options.maxSeconds ?? 20;
  const pad = options.padSeconds ?? 0.2;
  const minSeconds = options.minSeconds ?? 0.3;
  const mergeGap = options.mergeGapSeconds ?? 0.5;
  const duration = options.durationSeconds ?? Number.POSITIVE_INFINITY;
  const sortedTurns = normalizeTurns(turns);

  // 1. intersect
  /** @type {{ start: number, end: number, speaker: string, speakerConfidence?: number }[]} */
  const pieces = [];
  for (const r of [...vadSpans].sort(byStart)) {
    let matched = false;
    for (const t of sortedTurns) {
      const start = Math.max(r.start, t.start);
      const end = Math.min(r.end, t.end);
      if (end - start > 0.01) { pieces.push({ start, end, speaker: t.speaker, speakerConfidence: t.speakerConfidence }); matched = true; }
    }
    if (!matched) {
      // VAD found speech no turn covers; hand it to the nearest turn's speaker so the audio is not dropped.
      const prev = sortedTurns.findLast((t) => t.start <= r.start);
      const next = sortedTurns.find((t) => t.end >= r.end);
      const turn = prev ?? next;
      pieces.push({ start: r.start, end: r.end, speaker: turn?.speaker ?? 'spk_0', speakerConfidence: turn?.speakerConfidence });
    }
  }
  pieces.sort(byStart);

  // 2 + 3. group fragments and merge adjacent same-speaker pieces
  /** @type {{ start: number, end: number, speaker: string, speakerConfidence?: number, pieces: Span[] }[]} */
  const groups = [];
  let forceNext = false;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    const last = groups[groups.length - 1];
    const short = p.end - p.start < minSeconds;
    const next = pieces[i + 1];
    const gap = last ? p.start - last.end : Number.POSITIVE_INFINITY;
    if (last && last.speaker === p.speaker && (gap <= mergeGap || short || forceNext)) {
      last.pieces.push({ start: p.start, end: p.end });
      last.end = p.end;
      // The merged unit is only as trustworthy as its weakest part: a suspect fragment must stay
      // visible as suspect after merging, not hide inside a confident neighbour.
      last.speakerConfidence = weakest(last.speakerConfidence, p.speakerConfidence);
      forceNext = false;
      continue;
    }
    // A short piece followed by a same-speaker piece joins that one on the next iteration regardless of the gap.
    forceNext = short && next !== undefined && next.speaker === p.speaker && next.start - p.end <= 1.5;
    groups.push({ start: p.start, end: p.end, speaker: p.speaker, speakerConfidence: p.speakerConfidence, pieces: [{ start: p.start, end: p.end }] });
  }
  // Drop groups that are still too short (no same-speaker neighbour to join).
  const kept = groups.filter((g) => g.pieces.reduce((sum, p) => sum + (p.end - p.start), 0) >= minSeconds || groups.length === 1);

  // 4. split over-long groups
  /** @type {{ start: number, end: number, speaker: string, speakerConfidence?: number, pieces: Span[] }[]} */
  const split = [];
  for (const g of kept) split.push(...splitGroup(g, maxSeconds, minSeconds));
  split.sort(byStart);

  // 5. padded slices bounded by neighbours
  return split.map((u, i) => {
    const prev = split[i - 1];
    const next = split[i + 1];
    const lower = prev && prev.speaker !== u.speaker ? u.start : prev ? prev.end : 0;
    const upper = next && next.speaker !== u.speaker ? u.end : next ? next.start : duration;
    return {
      start: u.start,
      end: u.end,
      sliceStart: Math.max(lower, u.start - pad),
      sliceEnd: Math.min(upper, u.end + pad),
      speaker: u.speaker,
      ...withConfidence(u),
    };
  });
}

/**
 * Split one group until every part fits `maxSeconds`: at the widest internal gap whose two sides both
 * keep at least `minSeconds` of speech; a group without such a gap is split evenly.
 * @param {{ start: number, end: number, speaker: string, pieces: Span[] }} g
 * @param {number} maxSeconds
 * @param {number} minSeconds
 */
export function splitGroup(g, maxSeconds, minSeconds) {
  if (g.end - g.start <= maxSeconds + 0.01) return [g];
  const speech = (/** @type {Span[]} */ ps) => ps.reduce((sum, p) => sum + (p.end - p.start), 0);
  let best = -1;
  let bestGap = 0;
  for (let i = 1; i < g.pieces.length; i++) {
    const gap = g.pieces[i].start - g.pieces[i - 1].end;
    const left = g.pieces.slice(0, i);
    const right = g.pieces.slice(i);
    if (gap > bestGap && speech(left) >= minSeconds && speech(right) >= minSeconds) { best = i; bestGap = gap; }
  }
  if (best >= 0) {
    const left = { start: g.start, end: g.pieces[best - 1].end, speaker: g.speaker, speakerConfidence: g.speakerConfidence, pieces: g.pieces.slice(0, best) };
    const right = { start: g.pieces[best].start, end: g.end, speaker: g.speaker, speakerConfidence: g.speakerConfidence, pieces: g.pieces.slice(best) };
    return [...splitGroup(left, maxSeconds, minSeconds), ...splitGroup(right, maxSeconds, minSeconds)];
  }
  // even split by time, clipping pieces
  const n = Math.ceil((g.end - g.start) / maxSeconds);
  const step = (g.end - g.start) / n;
  const parts = [];
  for (let k = 0; k < n; k++) {
    const start = g.start + k * step;
    const end = k === n - 1 ? g.end : g.start + (k + 1) * step;
    const pieces = g.pieces
      .map((p) => ({ start: Math.max(p.start, start), end: Math.min(p.end, end) }))
      .filter((p) => p.end - p.start > 0.01);
    parts.push({ start, end, speaker: g.speaker, speakerConfidence: g.speakerConfidence, pieces });
  }
  return parts;
}

/** The weaker of two optional confidences; `undefined` means unknown, not zero. @param {number|undefined} a @param {number|undefined} b */
function weakest(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/**
 * Path A2 — assign each timed sentence the turn with the largest overlap (nearest by midpoint when nothing
 * overlaps) and flag sentences that straddle two speakers.
 * @param {(TimedText & { speaker?: string, ambiguous?: boolean })[]} segments
 * @param {Turn[]} turns
 * @returns {Segment[]}
 */
export function alignSegmentsToTurns(segments, turns) {
  const sorted = normalizeTurns(turns);
  if (sorted.length === 0) return segments.map((s) => ({ ...s, speaker: s.speaker ?? 'spk_0', ambiguous: false }));
  return segments.map((s) => {
    const overlaps = sorted.map((t) => ({ t, o: overlapSeconds(s, t) }));
    const positive = overlaps.filter((x) => x.o > 0).sort((a, b) => b.o - a.o);
    if (positive.length === 0) {
      const mid = (s.start + s.end) / 2;
      const nearest = sorted.reduce((best, t) => {
        const d = Math.min(Math.abs(mid - t.start), Math.abs(mid - t.end), mid > t.start && mid < t.end ? 0 : Number.POSITIVE_INFINITY);
        return !best || d < best.d ? { t, d } : best;
      }, /** @type {{t: Turn, d: number}|undefined} */ undefined);
      const hit = (nearest ?? sorted[0]).t;
      return { ...s, speaker: hit.speaker, ...withConfidence(hit), ambiguous: false };
    }
    const top = positive[0];
    const second = positive[1];
    const total = positive.reduce((sum, x) => sum + x.o, 0);
    const ratio = second ? second.o / (total || 1) : 0;
    return { ...s, speaker: top.t.speaker, ...withConfidence(top.t), ambiguous: ratio >= 0.4 };
  });
}

/**
 * Merge Paraformer token/timestamp arrays into words: BPE continuation pieces (`@@`) join the previous
 * word; a word ends where the next one starts (last word: + 0.3 s).
 * @param {string[]} tokens
 * @param {number[]} timestamps start time per token (seconds)
 * @returns {Word[]}
 */
export function wordsFromTokens(tokens, timestamps) {
  /** @type {Word[]} */
  const words = [];
  /** @type {{ w: string, s: number } | undefined} */
  let pending;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i] ?? '';
    const s = timestamps[i] ?? words[words.length - 1]?.e ?? pending?.s ?? 0;
    const cont = raw.endsWith('@@');
    const text = cont ? raw.slice(0, -2) : raw;
    if (pending) pending.w += text;
    else pending = { w: text, s };
    if (!cont) { words.push(pending); pending = undefined; }
  }
  if (pending) words.push(pending);
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    words[i].e = next ? Math.max(words[i].s, next.s) : words[i].s + 0.3;
  }
  return words.filter((w) => w.w.length > 0);
}

/**
 * One timestamp per token, spread evenly across `[start, end]` by cumulative character count.
 * Used when a recognizer build returns no timestamps (some sherpa-onnx releases emit an empty
 * array for paraformer): without it every word would collapse onto the slice start and sentence
 * seek times would be off by the whole slice length. Chinese speech is roughly evenly paced, so
 * the estimate stays within a couple of seconds on typical ≤20s slices.
 * @param {string[]} tokens
 * @param {number} start seconds, relative to the slice (add the slice offset at the call site)
 * @param {number} end seconds, relative to the slice
 * @returns {number[]}
 */
export function syntheticTimestamps(tokens, start, end) {
  const span = Math.max(0, end - start);
  const total = tokens.reduce((sum, w) => sum + w.replace(/@@$/, '').length, 0) || 1;
  let chars = 0;
  return tokens.map((w) => {
    const t = start + (span * chars) / total;
    chars += w.replace(/@@$/, '').length;
    return t;
  });
}

/**
 * Split unpunctuated words into groups of at most `maxSeconds`. When a group runs long the cut is
 * placed at the widest word gap in its second half, so the punctuation model sees whole phrases.
 * @param {Word[]} words
 * @param {{ maxSeconds?: number }} [options]
 * @returns {Word[][]}
 */
export function groupWords(words, options = {}) {
  const maxSeconds = options.maxSeconds ?? 15;
  /** @type {Word[][]} */
  const out = [];
  /** @type {Word[]} */
  let group = [];
  for (const w of words) {
    if (group.length > 0 && w.e - group[0].s > maxSeconds) {
      let cut = group.length;
      let bestGap = -1;
      for (let j = Math.max(1, Math.floor(group.length / 2)); j < group.length; j++) {
        const gap = group[j].s - group[j - 1].e;
        if (gap > bestGap) { bestGap = gap; cut = j; }
      }
      out.push(group.slice(0, cut));
      group = group.slice(cut);
    }
    group.push(w);
  }
  if (group.length > 0) out.push(group);
  return out;
}

/**
 * Walk the punctuated text against the words, cut sentences at terminators, then shorten any sentence
 * longer than `maxSeconds` at clause punctuation or at the widest word gap.
 * @param {Word[]} words
 * @param {string} punctuated
 * @param {{ maxSeconds?: number }} [options]
 * @returns {TimedText[]}
 */
export function sentencesFromWords(words, punctuated, options = {}) {
  const maxSeconds = options.maxSeconds ?? 15;
  /** @type {Word[]} */
  let current = [];
  let text = '';
  /** @type {TimedText[]} */
  const out = [];
  const flush = () => {
    if (current.length > 0 && text.trim() !== '') {
      out.push({ start: current[0].s, end: current[current.length - 1].e, text: text.trim(), words: current });
    }
    current = [];
    text = '';
  };
  let k = 0;
  let offset = 0;
  for (const c of punctuated) {
    if (/\s/.test(c)) continue;
    const word = words[k];
    if (word && c === word.w[offset]) {
      offset++;
      if (offset >= word.w.length) { current.push(word); k++; offset = 0; }
      text += c;
      // Models with native punctuation (SenseVoice) emit sentence-end marks as ordinary
      // tokens; they land in this branch, so the flush must happen here too — otherwise a
      // whole unit sticks together as one sentence and sentence-level speaker re-judging
      // can never separate a turn boundary inside it.
      if (SENTENCE_END.test(c)) flush();
      continue;
    }
    if (isPunct(c)) {
      text += c;
      if (SENTENCE_END.test(c)) flush();
      continue;
    }
    // A character the model rewrote (digits, variants): tolerate it inside a word; for a
    // single-character word it still consumes that word so the alignment cannot derail.
    if (word && (offset > 0 || word.w.length === 1)) {
      offset++;
      if (offset >= word.w.length) { current.push(word); k++; offset = 0; }
      text += c;
    }
  }
  flush();
  if (k === words.length) return out.flatMap((sentence) => shortenSentence(sentence, maxSeconds));
  // Alignment desynced (a multi-character word start was rewritten, or the model output was cut
  // short): prefer losing punctuation over losing text — fall back to the raw words, chunked by
  // `maxSeconds`, timed by the words themselves.
  /** @type {Word[][]} */
  const chunks = [];
  let from = 0;
  for (let i = 1; i <= words.length; i++) {
    if (i === words.length || words[i].s - words[from].s > maxSeconds) {
      chunks.push(words.slice(from, i));
      from = i;
    }
  }
  return chunks.map((ws) => ({ start: ws[0].s, end: ws[ws.length - 1].e, text: ws.map((w) => w.w).join(''), words: ws }));
}

/**
 * @param {TimedText} sentence
 * @param {number} maxSeconds
 * @returns {TimedText[]}
 */
export function shortenSentence(sentence, maxSeconds) {
  if (sentence.end - sentence.start <= maxSeconds) return [sentence];
  // split at clause punctuation into pieces, timing by character proportion
  const chars = [...sentence.text];
  const cuts = [];
  for (let i = 0; i < chars.length; i++) if (CLAUSE_END.test(chars[i]) && i > 0 && i < chars.length - 1) cuts.push(i + 1);
  if (cuts.length === 0) {
    const n = Math.ceil((sentence.end - sentence.start) / maxSeconds);
    const per = Math.ceil(chars.length / n);
    for (let i = per; i < chars.length; i += per) cuts.push(i);
  }
  const pieces = [];
  let from = 0;
  const total = chars.length || 1;
  for (const cut of [...cuts, chars.length]) {
    const piece = chars.slice(from, cut).join('');
    if (piece.trim()) {
      const s = sentence.start + (sentence.end - sentence.start) * (from / total);
      const e = sentence.start + (sentence.end - sentence.start) * (cut / total);
      // Keep word timings that fall inside the piece so cue splitting stays word-accurate.
      const words = sentence.words?.filter((w) => w.s >= s - 1e-6 && w.s < e);
      pieces.push({ start: s, end: e, text: piece.trim(), ...(words && words.length > 0 ? { words } : {}) });
    }
    from = cut;
  }
  return pieces.length > 0 ? pieces : [sentence];
}

/**
 * Per-character time range of `text`, resolved from word timings. Characters that carry no time of
 * their own (punctuation, spaces, characters the recogniser rewrote) inherit the neighbouring
 * character; without words the whole span is divided proportionally.
 * @param {string} text
 * @param {Word[]|undefined} words
 * @param {number} start fallback span start (seconds)
 * @param {number} end fallback span end (seconds)
 * @returns {{ starts: number[], ends: number[] }} arrays indexed by code point position of `text`
 */
export function charTimeMap(text, words, start, end) {
  const chars = [...text];
  const n = chars.length;
  const starts = new Array(n);
  const ends = new Array(n);
  if (!words || words.length === 0) {
    for (let i = 0; i < n; i++) {
      starts[i] = start + ((end - start) * i) / n;
      ends[i] = start + ((end - start) * (i + 1)) / n;
    }
    return { starts, ends };
  }
  const glyphs = words.map((w) => [...w.w]);
  let k = 0;
  let offset = 0;
  let lastEnd = start;
  for (let i = 0; i < n; i++) {
    const c = chars[i];
    const w = words[k];
    const g = glyphs[k];
    if (w && g && c === g[offset]) {
      starts[i] = w.s;
      ends[i] = w.e;
      offset++;
      if (offset >= g.length) { k++; offset = 0; }
    } else if (w && g && offset > 0 && !isPunct(c) && !/\s/.test(c)) {
      // A character the model rewrote (digits, variants) inside a word.
      starts[i] = w.s;
      ends[i] = w.e;
      offset++;
      if (offset >= g.length) { k++; offset = 0; }
    } else {
      starts[i] = lastEnd;
      ends[i] = lastEnd;
      continue;
    }
    lastEnd = ends[i];
  }
  return { starts, ends };
}

/**
 * Path B long-form chunks for engines that take longer input (Paraformer): merge VAD speech spans up to
 * `maxSeconds`, preferring not to cross turn boundaries; a single span longer than the limit is cut evenly.
 * @param {Span[]} vadSpans
 * @param {Turn[]} turns
 * @param {{ maxSeconds?: number, mergeGapSeconds?: number }} [options]
 * @returns {Span[]}
 */
export function buildChunks(vadSpans, turns, options = {}) {
  const maxSeconds = options.maxSeconds ?? 30;
  const maxGap = (options.mergeGapSeconds ?? 1) * 4;
  const sortedTurns = normalizeTurns(turns);
  const spans = [...vadSpans].sort(byStart);
  /** @type {Span[]} */
  const chunks = [];
  // A diarization boundary counts only when it sits well inside the span: VAD and diarization edges
  // differ by a few tens of milliseconds, and those must not keep neighbouring spans apart.
  const tol = 0.25;
  /** @param {Span} span */
  const crossesBoundary = (span) => sortedTurns.some((t) =>
    (t.start > span.start + tol && t.start < span.end - tol) || (t.end > span.start + tol && t.end < span.end - tol));
  let current = /** @type {Span|undefined} */ undefined;
  const push = () => { if (current) chunks.push(current); current = undefined; };
  for (const span of spans) {
    let start = span.start;
    let end = span.end;
    // A single span longer than the limit: cut it evenly into standalone chunks.
    while (end - start > maxSeconds + 0.01) {
      push();
      chunks.push({ start, end: start + maxSeconds });
      start += maxSeconds;
    }
    const piece = { start, end };
    if (!current) { current = { ...piece }; continue; }
    const merged = { start: current.start, end: piece.end };
    const tooLong = merged.end - merged.start > maxSeconds + 0.01;
    const longPause = piece.start - current.end > maxGap;
    if (tooLong || longPause || (crossesBoundary(merged) && !crossesBoundary(current))) {
      push();
      current = { ...piece };
    } else {
      current.end = piece.end;
    }
  }
  push();
  return chunks;
}

/**
 * Drop hallucination phrases, punctuation-only text and runs of repeated identical lines.
 * @param {Segment[]} segments
 * @param {{ phrases?: string[], repeatLimit?: number }} [options]
 * @returns {Segment[]}
 */
export function filterHallucinations(segments, options = {}) {
  const phrases = (options.phrases ?? []).map((p) => p.trim().replace(/[\s\p{P}\p{S}]/gu, '')).filter(Boolean);
  const repeatLimit = Math.max(2, options.repeatLimit ?? 4);
  /** @type {Segment[]} */
  const out = [];
  let run = 0;
  let runStart = 0;
  let lastKey = '';
  for (const seg of segments) {
    const compact = seg.text.replace(/[\s\p{P}\p{S}]/gu, '');
    if (compact === '') { run = 0; lastKey = ''; continue; }
    if (phrases.includes(compact)) { run = 0; lastKey = ''; continue; }
    const key = `${seg.speaker}|${compact}`;
    if (key === lastKey) run++; else { run = 1; lastKey = key; runStart = out.length; }
    if (run >= repeatLimit) { out.length = runStart; continue; } // a run this long is a loop: drop all of it
    out.push({ ...seg, text: seg.text.trim() });
  }
  return out;
}

/** Make segments monotonic: sorted by start first, then an overlap > 0.1 s is resolved at the midpoint. @param {Segment[]} segments */
export function smoothTimestamps(segments) {
  // Callers merge per-unit outputs; sort so overlap resolution sees a chronological sequence.
  const out = segments.map((s) => ({ ...s })).sort(byStart);
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1];
    const cur = out[i];
    if (cur.start < prev.end - 0.1) {
      const mid = (prev.end + cur.start) / 2;
      prev.end = mid;
      cur.start = mid;
    }
    if (cur.end < cur.start) cur.end = cur.start;
  }
  return out;
}

/** Remove empty-text segments. @param {Segment[]} segments */
export function dropEmpty(segments) {
  return segments.filter((s) => s.text.replace(/[\s\p{P}\p{S}]/gu, '').length > 0);
}

const joinSentenceText = (/** @type {string} */ a, /** @type {string} */ b) => {
  const x = a.trimEnd();
  const y = b.trimStart();
  return /[A-Za-z0-9]$/.test(x) && /^[A-Za-z0-9]/.test(y) ? `${x} ${y}` : x + y;
};

/** Merge kernel shared by `mergeAdjacentSentences` and `groupSpeakerTurns`: fuse adjacent same-speaker,
 *  unambiguous segments whose gap fits `gapSeconds`; text is joined, word lists concatenate, the
 *  weakest confidence wins. The callers differ only in how an over-long union is handled (`resplit`:
 *  re-split at clause punctuation vs. refusing to join past `maxSeconds`) and in whether a finished
 *  sentence blocks the join (`stopAtSentenceEnd`). */
function mergeAdjacent(/** @type {Segment[]} */ segments, /** @type {{ gapSeconds: number, maxSeconds: number, stopAtSentenceEnd: boolean, resplit: boolean }} */ o) {
  /** @type {Segment[]} */
  const out = [];
  for (const seg of segments) {
    const last = out[out.length - 1];
    const joinable = Boolean(
      last
      && last.speaker === seg.speaker
      && !last.ambiguous && !seg.ambiguous
      && seg.start - last.end <= o.gapSeconds
      && (!o.stopAtSentenceEnd || !MERGE_END.test(last.text.trim()))
      && (o.resplit || seg.end - last.start <= o.maxSeconds)
    );
    if (!joinable) { out.push({ ...seg }); continue; }
    const text = joinSentenceText(last.text, seg.text);
    const words = last.words || seg.words ? [...(last.words ?? []), ...(seg.words ?? [])] : undefined;
    const confidence = weakest(last.speakerConfidence, seg.speakerConfidence);
    const merged = { ...last, text, end: Math.max(last.end, seg.end), ...(confidence !== undefined ? { speakerConfidence: confidence } : {}), ...(words && words.length > 0 ? { words } : {}) };
    const pieces = o.resplit && merged.end - merged.start > o.maxSeconds
      ? shortenSentence(/** @type {any} */ (merged), o.maxSeconds).map((p) => ({ ...p, speaker: merged.speaker }))
      : [merged];
    out.splice(out.length - 1, 1, ...pieces);
  }
  return out;
}

/**
 * Merge adjacent same-speaker segments that read as one broken sentence: the time gap between them is
 * small, the earlier segment does not end with sentence-final punctuation, and neither straddles
 * speakers (ambiguous). VAD-driven cutting splits on any pause above the silence threshold, so a
 * natural mid-sentence pause shreds one sentence into fragments; this restores sentence integrity
 * after recognition (subtitle-style "sentence completeness first"). Merged sentences longer than
 * `maxSeconds` are re-split at clause punctuation via `shortenSentence` so cues stay readable.
 * @param {Segment[]} segments chronological segments (run after `dropEmpty`)
 * @param {{ gapSeconds?: number, maxSeconds?: number }} [options]
 * @returns {Segment[]}
 */
export function mergeAdjacentSentences(segments, options = {}) {
  return mergeAdjacent(segments, { gapSeconds: 0.8, maxSeconds: 7, stopAtSentenceEnd: true, resplit: true, ...options });
}

/**
 * Merge adjacent same-speaker segments into readable turn blocks. Caption-style engines (cloud
 * ResultDetail) emit one comma fragment per cue with zero gaps, so sentence-integrity merging
 * can never help (every cue already ends in punctuation and re-splitting undoes the merge).
 * Run this AFTER speaker re-judgement so blocks follow the corrected labels. Segments flagged
 * `ambiguous` (unsure timestamps) never fuse on either side — and the flag survives on the
 * block it belongs to. A join is refused once the block would span more than `maxSeconds`.
 * @param {Segment[]} segments chronological segments
 * @param {{ maxSeconds?: number, gapSeconds?: number }} [options]
 * @returns {Segment[]} turn blocks
 */
export function groupSpeakerTurns(segments, options = {}) {
  return mergeAdjacent(segments, { gapSeconds: 2, maxSeconds: 12, stopAtSentenceEnd: false, resplit: false, ...options });
}

/**
 * Split sentences that contain an internal silence of at least `gapSeconds`. A long pause inside a
 * punctuated sentence almost always marks a speaker handoff the ASR punctuation glued together
 * (the next voice's first words ride along in the previous speaker's sentence). Only sentences
 * with word timestamps can be checked; the tail keeps at least `minTailWords` words so a lone
 * filler never becomes a one-word sentence. Split parts stay adjacent, so `mergeAdjacentSentences`
 * (running after this) will not glue them back across a gap larger than its own threshold.
 * @param {{ start: number, end: number, speaker: string, text: string, words?: { s: number, e: number, w: string }[], [k: string]: unknown }[]} segments
 * @param {{ gapSeconds?: number, minTailWords?: number }} [options]
 * @returns {typeof segments} new array, original order preserved
 */
export function splitSentencesAtGaps(segments, options = {}) {
  const gapSeconds = options.gapSeconds ?? 1.0;
  const minTailWords = options.minTailWords ?? 2;
  /** @param {{ w: string }[]} ws */
  const wordsText = (ws) => ws.map((w) => w.w).reduce((acc, t) => joinSentenceText(acc, t), '');
  /** @type {typeof segments} */
  const out = [];
  for (const seg of segments) {
    const queue = [seg];
    while (queue.length > 0) {
      const cur = /** @type {typeof seg} */ (queue.shift());
      const words = cur.words ?? [];
      let splitAt = -1;
      for (let i = 0; i + minTailWords < words.length; i++) {
        if (words[i + 1].s - words[i].e >= gapSeconds) { splitAt = i; break; }
      }
      if (splitAt < 0) { out.push(cur); continue; }
      const head = words.slice(0, splitAt + 1);
      const tail = words.slice(splitAt + 1);
      // Cut the ORIGINAL text at the code point where the tail's first word begins, so punctuation
      // survives the split — bare-word engines (Paraformer) carry it only in `text`, and rebuilding
      // from the words would drop it (and re-glue the halves downstream). Desynced text/words fall
      // back to the punctuation-less rebuild.
      const chars = [...cur.text];
      const charTimes = charTimeMap(cur.text, words, cur.start, cur.end);
      let cutPos = chars.findIndex((_, i) => charTimes.starts[i] >= tail[0].s - 1e-6);
      if (cutPos <= 0 || cutPos >= chars.length) cutPos = -1;
      // unshift(head, tail): the head part must leave the work queue first so output order matches.
      queue.unshift({
        ...cur,
        start: cur.start,
        end: head[head.length - 1].e,
        text: cutPos < 0 ? wordsText(head) : chars.slice(0, cutPos).join(''),
        words: head,
      }, {
        ...cur,
        start: tail[0].s,
        end: cur.end,
        text: cutPos < 0 ? wordsText(tail) : chars.slice(cutPos).join(''),
        words: tail,
      });
    }
  }
  return out;
}

/**
 * Drop SenseVoice rich-tag tokens (`<|zh|>`, `<|NEUTRAL|>`, `<|Speech|>`, `<|withitn|>`, …) from a
 * decoder token stream, keeping real content tokens untouched. SenseVoice wraps every slice's output
 * in these tags; the plain CTC word pipeline must not see them as words.
 * @param {string[]} tokens
 * @returns {string[]}
 */
export function stripRichTagTokens(tokens) {
  return tokens.filter((t) => !/^<\|[^|]*\|>$/.test(t));
}

/**
 * Guess the language of a transcript snippet from its script, for pinning Whisper's language across
 * units. Whisper decides the language per slice when it is left on "auto", and short slices of one
 * recording are regularly misread as Chinese or English. Only confident guesses are returned: Han
 * characters without kana → `zh`, kana → `ja`, hangul → `ko`, and Latin text with English function
 * words → `en`. Other Latin languages stay undefined so they keep per-unit auto detection. The
 * function returns undefined for fewer than 8 letters.
 * @param {string} text
 * @returns {'zh' | 'ja' | 'ko' | 'en' | undefined}
 */
export function guessLanguage(text) {
  const counts = { han: 0, kana: 0, hangul: 0, latin: 0, cyrillic: 0 };
  for (const ch of text) {
    if (/\p{Script=Han}/u.test(ch)) counts.han += 1;
    else if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch)) counts.kana += 1;
    else if (/\p{Script=Hangul}/u.test(ch)) counts.hangul += 1;
    else if (/\p{Script=Latin}/u.test(ch)) counts.latin += 1;
    else if (/\p{Script=Cyrillic}/u.test(ch)) counts.cyrillic += 1;
  }
  const total = counts.han + counts.kana + counts.hangul + counts.latin + counts.cyrillic;
  if (total < 8) return undefined;
  // Kana, hangul and Han characters never occur in Latin-language output, so a handful is decisive —
  // including the mixed Chinese/English lines Whisper produces when a unit is misread.
  if (counts.kana > 0) return 'ja';
  if (counts.hangul > 0) return 'ko';
  if (counts.han >= 2) return 'zh';
  if (counts.latin > total * 0.8) {
    const english = text.toLowerCase().match(/\b(the|and|you|that|this|with|have|is|are|was|for|to|of|in|it|we|they|will|not|on|be)\b/g);
    if (english && english.length >= 2) return 'en';
  }
  return undefined;
}
