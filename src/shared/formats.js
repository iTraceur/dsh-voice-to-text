/**
 * Transcript export renderers: Markdown, SRT, TXT and JSON.
 *
 * @typedef {import('./transcript.js').Transcript} Transcript
 * @typedef {import('./align.js').Segment} Segment
 * @typedef {import('./align.js').Word} Word
 */

import { charTimeMap } from './align.js';
import { normalizeProvider } from './constants.js';
import { displayWidth, formatClock, formatSrtTime } from './format.js';
import { speakerDisplayName } from './transcript.js';

/**
 * @typedef {{
 *   timestamps?: 'segment' | 'none', paragraphPauseSeconds?: number,
 *   engineLabel?: string, diarizationLabel?: string, generatedAt?: string, heading?: string,
 * }} MarkdownOptions
 */

/** @param {Transcript} t @param {MarkdownOptions} [options] */
export function renderMarkdown(t, options = {}) {
  const timestamps = options.timestamps ?? 'segment';
  const pause = options.paragraphPauseSeconds ?? 30;
  const lines = [];
  lines.push(`# 逐字稿：${t.input.name}`, '');
  lines.push(`- 时长：${formatClock(t.input.durationSeconds)}`);
  // Legacy transcripts may carry the pre-rename provider id "local" — show the current one.
  lines.push(`- 引擎：${options.engineLabel ?? `${normalizeProvider(t.engine.provider)}（${t.engine.model}）`}`);
  if (t.engine.diarization) lines.push(`- 说话人分离：${options.diarizationLabel ?? t.engine.diarization}`);
  if (t.speakers.length > 1) {
    lines.push(`- 说话人：${t.speakers.map((s) => (s.name ? `${s.label}（${s.name}）` : s.label)).join('、')}`);
  }
  lines.push(`- 生成时间：${options.generatedAt ?? t.generatedAt}`, '', '---', '');
  let blockSpeaker = '';
  let blockStart = 0;
  for (const seg of t.segments) {
    const name = speakerDisplayName(t, seg.speaker);
    const continueBlock = seg.speaker === blockSpeaker && seg.start - blockStart < pause;
    if (!continueBlock) {
      if (lines[lines.length - 1] !== '') lines.push('');
      lines.push(timestamps === 'segment' ? `**${name}** \`${formatClock(seg.start)}\`` : `**${name}**`);
    }
    // 设置文案承诺「每一句的开始时间」作用于 Markdown：块内每句行首带 [HH:MM:SS]，与 TXT 一致。
    lines.push(timestamps === 'segment' ? `[${formatClock(seg.start)}] ${seg.text}` : seg.text);
    blockSpeaker = seg.speaker;
    blockStart = seg.end;
  }
  lines.push('');
  return lines.join('\n');
}

/** @param {Transcript} t @param {{ timestamps?: 'segment' | 'none' }} [options] */
export function renderTxt(t, options = {}) {
  const timestamps = options.timestamps ?? 'segment';
  return t.segments.map((seg) => `${timestamps === 'none' ? '' : `[${formatClock(seg.start)}] `}${speakerDisplayName(t, seg.speaker)}: ${seg.text}`).join('\n') + '\n';
}

/** @param {Transcript} t */
export function renderJson(t) {
  return `${JSON.stringify(t, null, 2)}\n`;
}

/**
 * @typedef {{ speakerPrefix?: string, maxSeconds?: number, maxLineChars?: number }} SrtOptions
 */

/**
 * Subtitle cues: ≤ 2 lines of ≤ `maxLineChars` CJK glyphs (Latin glyphs count half) and ≤ `maxSeconds`
 * each; long segments are cut at punctuation and timed by character proportion (or word timestamps).
 * @param {Transcript} t @param {SrtOptions} [options]
 */
export function renderSrt(t, options = {}) {
  const prefix = options.speakerPrefix ?? 'name: ';
  const maxSeconds = options.maxSeconds ?? 7;
  const maxLineChars = options.maxLineChars ?? 16;
  const cues = [];
  for (const seg of t.segments) {
    const name = speakerDisplayName(t, seg.speaker);
    // Replace each template exactly once: substituting `name` first would corrupt an `[name]`
    // placeholder and double the speaker name.
    const label = prefix === '' ? '' : prefix.includes('[name]') ? prefix.replaceAll('[name]', `[${name}]`) : prefix.replaceAll('name', name);
    for (const cue of splitCues(seg, { maxSeconds, maxLineChars })) {
      cues.push({ ...cue, text: `${label}${cue.text}` });
    }
  }
  return cues.map((cue, i) => `${i + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${wrapTwoLines(cue.text, maxLineChars)}\n`).join('\n');
}

/**
 * @param {Segment} seg
 * @param {{ maxSeconds: number, maxLineChars: number }} limits
 * @returns {{ start: number, end: number, text: string }[]}
 */
export function splitCues(seg, limits) {
  const { maxSeconds, maxLineChars } = limits;
  const budget = maxLineChars * 2;
  const text = seg.text.trim();
  const duration = seg.end - seg.start;
  if (text === '') return [];
  if (displayWidth(text) <= budget && duration <= maxSeconds + 0.01) return [{ start: seg.start, end: seg.end, text }];
  const clauses = splitClauses(text);
  const timed = clauses.map((c) => ({ ...c, ...clauseTime(seg, c.from, c.to) }));
  const chars = [...seg.text];
  /** @type {{ start: number, end: number, text: string }[]} */
  const cues = [];
  let current = /** @type {{ start: number, end: number, text: string }|undefined} */ undefined;
  for (const c of timed) {
    if (displayWidth(c.text) > budget) {
      if (current) { cues.push(current); current = undefined; }
      cues.push(...hardSplit(c, maxLineChars, maxSeconds));
      continue;
    }
    if (!current) { current = { ...c }; continue; }
    // Clause texts are trimmed: re-insert the space the source had at the junction (e.g. "Hello," + "world").
    const sep = /\s/.test(chars[c.from] ?? '') ? ' ' : '';
    const merged = { start: current.start, end: c.end, text: `${current.text}${sep}${c.text}` };
    if (displayWidth(merged.text) <= budget && merged.end - merged.start <= maxSeconds + 0.01) current = merged;
    else { cues.push(current); current = { ...c }; }
  }
  if (current) cues.push(current);
  return cues;
}

/** Split at punctuation, keeping the mark with the clause before it; records char ranges. */
function splitClauses(text) {
  /** @type {{ text: string, from: number, to: number }[]} */
  const out = [];
  const chars = [...text];
  let buf = '';
  let from = 0;
  for (let i = 0; i < chars.length; i++) {
    buf += chars[i];
    if (/[，。！？；：、,.!?;:]/.test(chars[i]) && i < chars.length - 1) {
      if (buf.trim()) out.push({ text: buf.trim(), from, to: i + 1 });
      buf = '';
      from = i + 1;
    }
  }
  if (buf.trim()) out.push({ text: buf.trim(), from, to: chars.length });
  return out.length > 0 ? out : [{ text, from: 0, to: chars.length }];
}

/** Time range of a char range: word timings when present (punctuation inherits its neighbours), else proportional. */
function clauseTime(seg, from, to) {
  const map = charTimeMap(seg.text, seg.words, seg.start, seg.end);
  let start = Infinity;
  let end = -Infinity;
  for (let i = Math.max(0, from); i < Math.min(to, map.starts.length); i++) {
    start = Math.min(start, map.starts[i]);
    end = Math.max(end, map.ends[i]);
  }
  if (!Number.isFinite(start)) {
    const total = [...seg.text].length || 1;
    start = seg.start + ((seg.end - seg.start) * from) / total;
    end = seg.start + ((seg.end - seg.start) * to) / total;
  }
  // Never let a cue reach outside its segment.
  start = Math.min(Math.max(start, seg.start), seg.end);
  end = Math.min(Math.max(end, start), seg.end);
  return { start, end };
}

/** Evenly split an over-wide clause by display width, timing proportionally. */
function hardSplit(/** @type {{ start: number, end: number, text: string }} */ c, maxLineChars, maxSeconds) {
  const chars = [...c.text];
  const n = Math.max(1, Math.ceil(displayWidth(c.text) / (maxLineChars * 2)), Math.ceil((c.end - c.start) / maxSeconds));
  const per = Math.ceil(chars.length / n);
  /** @type {{ start: number, end: number, text: string }[]} */
  const out = [];
  for (let i = 0; i < chars.length; i += per) {
    const piece = chars.slice(i, i + per).join('');
    if (!piece.trim()) continue;
    const s = c.start + (c.end - c.start) * (i / chars.length);
    const e = c.start + (c.end - c.start) * (Math.min(chars.length, i + per) / chars.length);
    out.push({ start: s, end: e, text: piece.trim() });
  }
  return out;
}

/** Break text into ≤ 2 balanced lines (at a space for Latin scripts, anywhere for CJK). @param {string} text @param {number} maxLineChars */
export function wrapTwoLines(text, maxLineChars) {
  if (displayWidth(text) <= maxLineChars) return text;
  const chars = [...text];
  // Best split index: closest to the width midpoint, preferring a space.
  let best = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i < chars.length; i++) {
    const left = displayWidth(chars.slice(0, i).join(''));
    const right = displayWidth(chars.slice(i).join(''));
    if (left > maxLineChars || right > maxLineChars) continue;
    const score = Math.abs(left - right) + (chars[i] === ' ' ? -2 : 0);
    if (score < bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) return text;
  return `${chars.slice(0, best).join('').trimEnd()}\n${chars.slice(best).join('').trimStart()}`;
}

/** @param {string} format @param {Transcript} t @param {Record<string, any>} [options] */
export function render(format, t, options = {}) {
  switch (format) {
    case 'md': return renderMarkdown(t, options);
    case 'srt': return renderSrt(t, options);
    case 'txt': return renderTxt(t, options);
    case 'json': return renderJson(t);
    default: throw new Error(`unknown transcript format: ${format}`);
  }
}
