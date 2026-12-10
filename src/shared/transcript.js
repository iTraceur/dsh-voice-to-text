/**
 * Canonical transcript model (`transcript.json`).
 *
 * @typedef {{ start: number, end: number, speaker: string, text: string, words?: import('./align.js').Word[], ambiguous?: boolean, id?: number }} Segment
 * @typedef {{ id: string, name: string, label: string, segments: number, seconds: number }} Speaker
 * @typedef {{ turns: { start: number, end: number, speaker: string }[], method: string, params: Record<string, unknown> }} Diarization
 * @typedef {{
 *   version: 1, jobId: string, createdAt: string, generatedAt: string,
 *   input: { name: string, durationSeconds: number, container: string, audioCodec: string },
 *   engine: { provider: string, model: string, language: string, diarization: string, path: string },
 *   speakers: Speaker[], segments: Segment[], diarization: Diarization | null,
 * }} Transcript
 */

import { renumberSpeakers } from './align.js';

/** Default display label for a speaker id (`spk_0` → `说话人 1`). @param {string} id */
export function defaultSpeakerLabel(id) {
  const n = Number(id.replace(/^spk_/, ''));
  return Number.isInteger(n) ? `说话人 ${n + 1}` : id;
}

/**
 * Build the canonical transcript from raw segments: renumber speakers by first appearance and
 * compute per-speaker statistics.
 * @param {{
 *   jobId: string, createdAt: string,
 *   input: { name: string, durationSeconds: number, container?: string, audioCodec?: string },
 *   engine: { provider: string, model: string, language: string, diarization: string, path: string },
 *   segments: Segment[], diarization?: Diarization | null, speakerNames?: Record<string, string>,
 * }} params
 * @returns {Transcript}
 */
export function buildTranscript(params) {
  const { order, renumber } = renumberSpeakers(params.segments);
  const segments = params.segments.map((s, i) => ({ ...s, id: i, speaker: renumber(s.speaker) }));
  const names = params.speakerNames ?? {};
  const speakers = order.map((raw) => {
    const id = renumber(raw);
    const mine = segments.filter((s) => s.speaker === id);
    return {
      id,
      name: names[id] ?? '',
      label: defaultSpeakerLabel(id),
      segments: mine.length,
      seconds: round1(mine.reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0)),
    };
  });
  return {
    version: 1,
    jobId: params.jobId,
    createdAt: params.createdAt,
    generatedAt: new Date().toISOString(),
    input: {
      name: params.input.name,
      durationSeconds: params.input.durationSeconds,
      container: params.input.container ?? '',
      audioCodec: params.input.audioCodec ?? '',
    },
    engine: { ...params.engine },
    speakers,
    segments,
    diarization: params.diarization ?? null,
  };
}

/** Apply user renames (`{ spk_0: '张三' }`) to a transcript and recompute nothing else. @param {Transcript} t @param {Record<string,string>} renames */
export function applySpeakerRenames(t, renames) {
  // Immutable: returns a new transcript; the input is left untouched.
  return {
    ...t,
    speakers: t.speakers.map((s) => (renames && typeof renames[s.id] === 'string' ? { ...s, name: renames[s.id].trim() } : s)),
  };
}

/** Display name for a speaker: the user's rename, else the default label. @param {Transcript} t @param {string} id */
export function speakerDisplayName(t, id) {
  const s = t.speakers.find((x) => x.id === id);
  return (s && s.name) || defaultSpeakerLabel(id);
}

/** Rebuild speaker statistics and ids after segments changed (rediarize). @param {Transcript} t */
export function refreshTranscript(t) {
  const rebuilt = buildTranscript({
    jobId: t.jobId, createdAt: t.createdAt, input: t.input, engine: t.engine,
    segments: t.segments, diarization: t.diarization,
    speakerNames: Object.fromEntries(t.speakers.map((s) => [s.id, s.name])),
  });
  rebuilt.generatedAt = t.generatedAt;
  return rebuilt;
}

/** @param {number} n */
function round1(n) { return Math.round(n * 10) / 10; }
