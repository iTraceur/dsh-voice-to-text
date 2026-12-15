// Reader: transport bar + speaker-turn transcript. Click any sentence to seek; speaker names rename in place.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { t } from './i18n.js';
import { Callout, Button, Dialog, DiarizationFields, Icon, IconButton, Kbd, Menu, Select, Spinner, clock, copyText, cx, dateLong, speakerStyle } from './components.jsx';
import { DEFAULT_DIARIZATION } from '../shared/models.js';
import { LOCAL_PROVIDERS, OUTPUT_FORMATS } from '../shared/constants.js';

/** Whisper language codes with native names; '' = let the engine detect. */
export const LANGUAGES = [
  { value: '', label: '' }, { value: 'zh', label: '中文' }, { value: 'en', label: 'English' }, { value: 'yue', label: '粤语' },
  { value: 'ja', label: '日本語' }, { value: 'ko', label: '한국어' }, { value: 'es', label: 'Español' }, { value: 'fr', label: 'Français' },
  { value: 'de', label: 'Deutsch' }, { value: 'pt', label: 'Português' }, { value: 'it', label: 'Italiano' }, { value: 'ru', label: 'Русский' },
  { value: 'ar', label: 'العربية' }, { value: 'hi', label: 'हिन्दी' }, { value: 'th', label: 'ไทย' }, { value: 'vi', label: 'Tiếng Việt' },
  { value: 'id', label: 'Indonesia' }, { value: 'tr', label: 'Türkçe' },
];
export const languageOptions = () => LANGUAGES.map((l) => ({ value: l.value, label: l.label || t('option.language.auto') }));
export function languageName(code) {
  if (!code || code === 'auto') return t('option.language.auto');
  return LANGUAGES.find((l) => l.value === code)?.label ?? code;
}

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** Scroll a container to `top`; older engines without Element.scrollTo fall back to the property. */
function scrollTop(el, top, behavior) {
  if (typeof el.scrollTo === 'function') el.scrollTo({ top, behavior }); else el.scrollTop = top;
}

function buildTurns(segments) {
  const turns = [];
  segments.forEach((seg, i) => {
    const last = turns[turns.length - 1];
    if (last && last.speaker === seg.speaker) last.items.push({ seg, i });
    else turns.push({ speaker: seg.speaker, items: [{ seg, i }] });
  });
  return turns;
}

/** Consecutive same-speaker runs → proportional colour bands for the scrubber. */
function buildRuns(segments, duration) {
  const runs = [];
  for (const seg of segments) {
    const last = runs[runs.length - 1];
    if (last && last.speaker === seg.speaker) last.end = seg.end;
    else runs.push({ speaker: seg.speaker, start: seg.start, end: seg.end });
  }
  const total = duration || segments[segments.length - 1]?.end || 0;
  return total > 0 ? runs.map((r) => ({ ...r, left: (r.start / total) * 100, width: Math.max(0.6, ((r.end - r.start) / total) * 100) })) : [];
}

function indexOfTime(segments, sec) {
  let lo = 0; let hi = segments.length - 1; let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].end > sec) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function SpeakerName({ name, onSubmit }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const ref = useRef(null);
  useEffect(() => { if (editing) { setValue(name); requestAnimationFrame(() => { ref.current?.focus(); ref.current?.select(); }); } }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => { setEditing(false); const next = value.trim(); if (next !== (name ?? '')) onSubmit(next || null); };
  if (editing) {
    return (
      <input ref={ref} className="stt-spk-input" value={value} maxLength={40} aria-label={t('job.rename')} onChange={(e) => setValue(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } if (e.key === 'Escape') { e.preventDefault(); setValue(name); setEditing(false); } }} />
    );
  }
  return (
    <button type="button" className="stt-spk" onClick={() => setEditing(true)} title={t('job.rename')}>
      <i className="stt-spk-dot" aria-hidden="true" /><span>{name}</span><Icon name="pencil" size={12} className="stt-spk-pen" />
    </button>
  );
}

/** Sentences whose speaker confidence falls below this are flagged for review in the reader. */
const LOW_CONFIDENCE = 0.6;

/** Hover chip on each sentence: a native select with two optgroups — reassign just this sentence,
 *  or this one and every sentence after it (the common "the rest is also this speaker" case). */
function ReassignChip({ seg, speakers, speakerName, onPick, onSplitStart, canSplit }) {
  const change = (e) => {
    const v = e.target.value;
    e.target.value = ''; // reset so picking the same speaker twice still fires onChange
    if (!v) return;
    const sep = v.indexOf(':');
    const kind = v.slice(0, sep);
    const arg = v.slice(sep + 1);
    if (kind === 'split') onSplitStart(seg);
    else onPick(seg, arg, kind === 'rest');
  };
  return (
    <span className="stt-seg-spk">
      <select value="" onChange={change} aria-label={t('reader.reassign')} title={t('reader.reassign')}>
        <option value="" disabled>{speakerName(seg.speaker)}</option>
        <optgroup label={t('reader.reassignOne')}>
          {speakers.map((sp) => <option key={sp.id} value={`one:${sp.id}`}>{speakerName(sp.id)}</option>)}
        </optgroup>
        <optgroup label={t('reader.reassignRest')}>
          {speakers.map((sp) => <option key={sp.id} value={`rest:${sp.id}`}>{speakerName(sp.id)}</option>)}
        </optgroup>
        {onSplitStart && canSplit ? (
          <optgroup label={t('reader.split')}>
            <option value="split:0">{t('reader.split')}</option>
          </optgroup>
        ) : null}
      </select>
    </span>
  );
}

/** Candidate split points: sentence-final punctuation, then LOCAL MAXIMA of word gaps (a gap
 *  bigger than both neighbours — ordinary similar gaps would just walk one word per click).
 *  Returns [{at, score}] in text order; the caller sorts and picks the initial suggestion.
 *  at = index of the right half's first word. */
/** A segment carries word-level timestamps when its word list has ≥2 entries (a split needs a gap to sit in). */
const hasWordTimestamps = (/** @type {any} */ seg) => Array.isArray(seg.words) && seg.words.length >= 2;
/** Sentence-final punctuation — commas deliberately excluded (a comma break would produce clause
 *  fragments, not sentences). Distinct from align.js SENTENCE_END/MERGE_END, which decide turn
 *  merging rather than manual split points. */
const SENTENCE_FINAL = /[。！？…；]/;

function splitCandidates(words) {
  // Word timestamps are {w, s, e} (src/shared/align.js) — reading .start/.end here silently
  // zeroed every gap and emptied the candidate list (review HIGH-2).
  const gap = (/** @type {number} */ j) => (words[j + 1].s ?? 0) - (words[j].e ?? 0);
  const pts = [];
  for (let j = 0; j < words.length - 1; j++) {
    const punct = SENTENCE_FINAL.test(words[j].w ?? '');
    const g = gap(j);
    const localMax = g > 0 && (j === 0 || g >= gap(j - 1)) && (j >= words.length - 2 || g > gap(j + 1));
    if (punct || localMax) pts.push({ at: j + 1, score: (punct ? 10 : 0) + g });
  }
  // No punctuation and no positive gaps (e.g. words sharing timestamps): the midpoint keeps
  // rankedCandidates away from an empty list, mirroring charCandidates' fallback below.
  if (!pts.length) pts.push({ at: Math.floor(words.length / 2), score: 0 });
  return pts;
}

/** Text-only engines (subtitle-style cloud output, no word timestamps): offer punctuation
 *  positions, or the midpoint when the sentence has none. at = character index of the right half. */
function charCandidates(text) {
  const chars = [...(text ?? '')];
  const pts = [];
  for (let j = 0; j < chars.length - 1; j++) {
    if (/[。！？…；，]/.test(chars[j])) pts.push({ at: j + 1, score: SENTENCE_FINAL.test(chars[j]) ? 10 : 1 });
  }
  if (!pts.length) pts.push({ at: Math.floor(chars.length / 2), score: 0 });
  return pts;
}

/** Candidates kept sorted by text position so "next suggestion" always walks forward; the initial
 *  pick is the highest-scoring one (punctuation beats gaps). */
function rankedCandidates(pts) {
  const ats = [...pts].sort((a, b) => a.at - b.at).map((p) => p.at);
  const best = pts.reduce((m, p) => (p.score > m.score ? p : m), pts[0]);
  return { ats, idx: Math.max(0, ats.indexOf(best.at)) };
}

/** One speaker turn in the reading column. Memoized: playback only re-renders the turns whose
 *  active sentence changed, not the whole transcript (which can be hundreds of sentences). */
const TurnSection = React.memo(function TurnSection({ turn, activeSegId, speakerIndex, fallbackIndex, speakerName, onRename, onPick, seek, multi, speakers, split, onSplitStart }) {
  // Split state arrives as one bundle (see Transcript); destructure back to the historical names
  // so the rendering body stays untouched. Every field is absent while `split` is null.
  const { segId: splitSegId, at: splitAt, charMode: splitCharMode, onAt: onSplitAt, onNext: onSplitNext, onConfirm: onSplitConfirm, onCancel: onSplitCancel, last: lastSplit, onUndo: onSplitUndo, onDismiss: onSplitDismiss } = split ?? {};
  return (
    <section className="stt-turn" style={speakerStyle(speakerIndex.get(turn.speaker) ?? fallbackIndex)}>
      <header className="stt-turn-who">
        <SpeakerName name={speakerName(turn.speaker)} onSubmit={(n) => onRename?.(turn.speaker, n)} />
        <span className="stt-turn-start">{clock(turn.items[0].seg.start)}</span>
      </header>
      <div className="stt-turn-body">
        {turn.items.map(({ seg, i }) => {
          const splitting = splitSegId === seg.id;
          return (
            <p key={seg.id ?? i} className="stt-seg" data-active={i === activeSegId ? 'true' : undefined}
              data-lowconf={multi && seg.speakerConfidence != null && seg.speakerConfidence < LOW_CONFIDENCE ? 'true' : undefined}
              onClick={() => seek(Math.max(0, seg.start - 0.25))}>
              {multi && speakers.length > 1 && (splitSegId ?? -1) < 0 ? <ReassignChip seg={seg} speakers={speakers} speakerName={speakerName} onPick={onPick} onSplitStart={onSplitStart} canSplit={!splitting && (hasWordTimestamps(seg) || (seg.text ?? '').length >= 2)} /> : null}
              <span className="stt-seg-time">{clock(seg.start)}</span>
              <span className="stt-seg-text">
                {splitting
                  ? (splitCharMode ? [...(seg.text ?? '')] : seg.words.map((w) => w.w)).map((unit, j) => (
                    <React.Fragment key={j}>
                      {j === splitAt ? <span className="stt-split-line" aria-hidden="true" /> : null}
                      <span className="stt-split-word" onClick={(e) => { e.stopPropagation(); onSplitAt(j); }}>{unit}</span>
                    </React.Fragment>
                  ))
                  : seg.text}
              </span>
              {lastSplit != null && seg.id === lastSplit && multi ?
                <span className="stt-undo-row" onClick={(e) => e.stopPropagation()}>
                  <button type="button" className="stt-seg-undo" onClick={onSplitUndo}>{t('reader.splitUndo')}</button>
                  <button type="button" className="stt-undo-close" aria-label={t('reader.splitDismiss')} title={t('reader.splitDismiss')}
                    onClick={onSplitDismiss}><Icon name="x" size={12} /></button>
                </span> : null}
              {splitting ?
                <span className="stt-split-bar" onClick={(e) => e.stopPropagation()}>
                  <small className="stt-split-hint">{t('reader.splitHint')}</small>
                  <Button icon="refresh" onClick={onSplitNext}>{t('reader.splitNext')}</Button>
                  <Button variant="primary" onClick={onSplitConfirm}>{t('reader.splitConfirm')}</Button>
                  <Button onClick={onSplitCancel}>{t('reader.splitCancel')}</Button>
                </span> : null}
            </p>
          );
        })}
      </div>
    </section>
  );
});

/**
 * @param {{ job: any, transcript: any, onBack: () => void, onRename: (id: string, name: string|null) => Promise<void>|void,
 *   onReassign?: (changes: { id: number, speaker: string }[]) => Promise<void>|void,
 *   onRediarize: (params: any) => Promise<void>, onRetry: () => void, onRemove: () => void, notify: (text: string, kind?: string) => void, busy?: boolean }} props
 */
export function Transcript({ job, transcript, onBack, onRename, onReassign, onRediarize, onRetry, onRemove, notify, busy = false, diarDefault, onCancelJob }) {
  const segments = transcript?.segments ?? [];
  const speakers = transcript?.speakers ?? [];
  const duration = transcript?.input?.durationSeconds ?? job.result?.durationSeconds ?? 0;
  const multi = speakers.length > 1 || new Set(segments.map((s) => s.speaker)).size > 1;

  const rootRef = useRef(null);
  const audioRef = useRef(null);
  const scrollRef = useRef(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [rate, setRate] = useState(1);
  const [follow, setFollow] = useState(true);
  const [active, setActive] = useState(-1);
  const [audioDur, setAudioDur] = useState(0);
  const [hoverT, setHoverT] = useState(null);
  const [rd, setRd] = useState(null);
  // Transcript metadata normally carries the duration; if it is missing (0), fall back to what the
  // audio element reports — without it the scrub range has max=0 and every click seeks to 0,
  // i.e. playback restarts from the beginning instead of seeking.
  const scrubMax = duration || audioDur || 0;

  const speakerIndex = useMemo(() => { const m = new Map(); for (const s of segments) if (s.speaker != null && !m.has(s.speaker)) m.set(s.speaker, m.size); return m; }, [segments]);
  const speakerName = useCallback((id) => {
    const i = speakers.findIndex((x) => x.id === id);
    const sp = speakers[i];
    return sp?.name || sp?.label || t('reader.speaker', { n: i >= 0 ? i + 1 : 1 });
  }, [speakers]);
  const turns = useMemo(() => buildTurns(segments), [segments]);
  const runs = useMemo(() => buildRuns(segments, scrubMax), [segments, scrubMax]);

  useEffect(() => { if (audioRef.current) audioRef.current.playbackRate = rate; }, [rate]);

  // follow playback: keep the active sentence centred in the reading column. Measure with
  // bounding rects instead of offsetTop: .stt-seg is position:relative inside .stt-turn, so
  // offsetParent can be an outer element and offsetTop would measure against the wrong box,
  // scrolling the sentence out of view under the sticky turn label / transport bar.
  useEffect(() => {
    if (active < 0 || !follow) return;
    const box = scrollRef.current; const el = box?.querySelector('[data-active="true"]');
    if (!box || !el) return;
    const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2 + el.offsetHeight / 2 + box.scrollTop;
    scrollTop(box, Math.max(0, top), prefersReducedMotion() ? 'auto' : 'smooth');
  }, [active, follow]);

  const seek = useCallback((sec) => {
    const a = audioRef.current; if (!a) return;
    const own = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : Infinity;
    const max = Math.min(scrubMax || Infinity, own);
    const t = Math.max(0, Math.min(max, sec));
    a.currentTime = t;
    setTime(t); // update the UI immediately instead of waiting for the next timeupdate
  }, [scrubMax]);

  // Pointer position on the scrub → the time a click there would seek to (tooltip only; the
  // native range keeps handling the actual interaction).
  const scrubHover = useCallback((e) => {
    const max = scrubMax; if (!(max > 0)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (rect.right - rect.left > 0 ? (e.clientX - rect.left) / (rect.right - rect.left) : 0)));
    setHoverT(ratio * max);
  }, [scrubMax]);

  const toggle = useCallback(() => {
    const a = audioRef.current; if (!a) return;
    if (a.paused) a.play().catch(() => setPlaying(false)); else a.pause();
  }, []);

  const jump = useCallback((dir) => {
    if (!segments.length) return;
    const cur = segments[active];
    if (dir < 0 && cur && time - cur.start > 1.5) { seek(cur.start + 0.02); return; }
    const target = segments[active + dir] ?? segments[dir > 0 ? 0 : segments.length - 1];
    if (target) seek(target.start + 0.02);
  }, [segments, active, time, seek]);

  // Space/arrow shortcuts must work wherever focus ended up (a click can leave it on <body>,
  // outside this subtree — a div-level onKeyDown never sees those events). Document-level listener;
  // the body checks keep text fields and menus authoritative for their own keys.
  const handlers = useRef({ toggle, jump }); handlers.current = { toggle, jump };
  useEffect(() => {
    const onKey = (e) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      // A modal dialog owns the keyboard while it is open (WAI-ARIA APG): every shortcut below —
      // Space and the arrow keys alike — yields until it closes. Same check as the Settings Escape guard.
      if (document.querySelector('.stt-scrim')) return;
      const el = e.target;
      if (!rootRef.current) return; // reader unmounted (component gone) — the listener goes with it
      // NOTE: no `contains(el)` check here — after a slider click focus usually lands on <body>,
      // which is NOT inside the reader; requiring containment reintroduced the dead shortcuts.
      if (el instanceof HTMLInputElement && el.type === 'range') {
        // A seek slider keeps focus after a drag. Hand the native keys back (arrows/Home/End/
        // PageUp/PageDown fine-step the slider — blur() here stole them from keyboard users,
        // review HIGH-3) and keep only Space as the global play/pause toggle.
        if (e.code === 'Space') { e.preventDefault(); handlers.current.toggle(); }
        return;
      }
      if (el instanceof HTMLElement && (el.isContentEditable || /^(TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (el instanceof HTMLInputElement && el.type !== 'range') return;
      const { toggle: tog, jump: jmp } = handlers.current;
      if (e.code === 'Space') {
        if (el instanceof HTMLElement && el.closest('button, a, [role="button"], [role="menuitem"], [role="radio"], [role="checkbox"], [role="switch"]')) return;
        e.preventDefault(); tog();
      } else if (e.key === 'ArrowLeft') { e.preventDefault(); jmp(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); jmp(1); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // onRename arrives fresh from the parent each render; route it through a ref so the memoized
  // TurnSection sees one stable identity and memoization actually pays off.
  const renameRef = useRef(onRename); renameRef.current = onRename;
  const rename = useCallback((id, name) => renameRef.current?.(id, name), []);
  // Same ref trick for per-sentence reassignment: expand "from here on" picks here, where the
  // whole segment list lives, into one flat change batch for the API.
  const reassignRef = useRef(onReassign); reassignRef.current = onReassign;
  const reassignPick = useCallback((seg, speaker, rest) => {
    const idx = segments.findIndex((s) => s.id === seg.id);
    if (idx < 0) return;
    const scope = rest ? segments.slice(idx) : [seg];
    const changes = scope.filter((s) => s.speaker !== speaker).map((s) => ({ id: s.id, speaker }));
    // Rest-of-turn picks rewrite many sentences at once with no undo — confirm before a large
    // batch; single-segment picks stay one-click. (review L7)
    if (rest && changes.length > 3 && !window.confirm(t('reader.reassignConfirm', { n: changes.length }))) return;
    // Same contract as splitConfirm: the App-level handler toasts failures; swallow the rejection
    // so a failed "from here on" pick never becomes an unhandled rejection.
    if (changes.length) Promise.resolve(reassignRef.current?.(changes)).catch(() => {});
  }, [segments]);
  const lowConfCount = useMemo(() => (multi ? segments.reduce((n, s) => n + (s.speakerConfidence != null && s.speakerConfidence < LOW_CONFIDENCE ? 1 : 0), 0) : 0), [segments, multi]);

  // Sentence split (fix "one segment contains two speakers"): preview a split line at candidate
  // word gaps, cycle candidates, confirm posts {id, splitAt} through the same PATCH channel.
  // Numbers only in TurnSection props so memoization skips every non-splitting row.
  const [splitSegId, setSplitSegId] = useState(-1);
  const [splitCand, setSplitCand] = useState({ ats: [], idx: 0, charMode: false });
  const [lastSplit, setLastSplit] = useState(null); // id of the right half of the last confirmed split
  const startSplit = useCallback((seg) => {
    const charMode = !hasWordTimestamps(seg);
    const raw = charMode ? charCandidates(seg.text) : splitCandidates(seg.words);
    const { ats, idx } = rankedCandidates(raw);
    setSplitCand({ ats, idx, charMode });
    setSplitSegId(seg.id);
  }, []);
  // click-to-place: jump the preview line to the clicked word/character; the suggestion list
  // stays position-sorted, so "换一处推荐" keeps walking forward from wherever the user placed it.
  const pickSplitAt = useCallback((at) => setSplitCand((c) => {
    const ats = c.ats.includes(at) ? c.ats : [...c.ats, at].sort((a, b) => a - b);
    return { ...c, ats, idx: ats.indexOf(at) };
  }), []);
  const splitNext = useCallback(() => setSplitCand((c) => ({ ...c, idx: (c.idx + 1) % Math.max(1, c.ats.length) })), []);
  const splitCancel = useCallback(() => setSplitSegId(-1), []);
  const splitConfirm = useCallback(() => {
    // No side effects inside state updaters: read the current values from the closure, fire the
    // request, and arm "merge back" ONLY on success — a failed split must not leave an undo
    // button behind (its mergeIds would target two unrelated adjacent segments).
    if (splitSegId < 0 || !splitCand.ats.length) { setSplitSegId(-1); return; }
    const at = splitCand.ats[splitCand.idx];
    Promise.resolve(reassignRef.current?.([splitCand.charMode ? { id: splitSegId, splitChar: at } : { id: splitSegId, splitAt: at }]))
      .then(() => {
        // refreshTranscript renumbers ids to array indexes, so the new right half is segId+1.
        setLastSplit(splitSegId + 1);
      })
      .catch(() => {}); // toast already shown by the App-level handler
    setSplitSegId(-1);
  }, [splitSegId, splitCand]);
  const splitUndo = useCallback(() => {
    // Read `lastSplit` from the closure: side effects do not belong in a state updater (updaters
    // must stay pure — StrictMode replays them and would fire the merge request twice).
    if (lastSplit != null) Promise.resolve(reassignRef.current?.([{ mergeIds: [lastSplit - 1, lastSplit] }])).catch(() => {}); // toast already shown by the App-level handler
    setLastSplit(null);
  }, [lastSplit]);
  const splitDismiss = useCallback(() => setLastSplit(null), []);
  // All split state travels to TurnSection as one bundle (memo shallow-compares props): rows the
  // split does not touch receive a stable `null` instead of ten changing props.
  const split = useMemo(() => (splitSegId < 0 && lastSplit == null ? null : {
    segId: splitSegId, at: splitSegId >= 0 ? splitCand.ats[splitCand.idx] : -1, charMode: splitCand.charMode,
    onAt: pickSplitAt, onNext: splitNext, onConfirm: splitConfirm, onCancel: splitCancel, onDismiss: splitDismiss,
    last: lastSplit, onUndo: splitUndo,
  }), [splitSegId, splitCand, lastSplit, pickSplitAt, splitNext, splitConfirm, splitCancel, splitDismiss, splitUndo]);
  // Only the turn holding the splitting row (or the undo row) carries the bundle.
  const splitFor = (turn) => (split && turn.items.some(({ i }) => segments[i] && (segments[i].id === split.segId || segments[i].id === split.last)) ? split : null);

  // timeupdate fires ~4×/s; quantize the clock position to 0.5 s and skip redundant state writes
  // so long playback cannot drive hundreds of no-op re-renders.
  const onTime = () => {
    const a = audioRef.current; if (!a) return;
    const q = Math.round(a.currentTime * 2) / 2;
    setTime((prev) => (Math.round(prev * 2) / 2 === q ? prev : q));
    setActive((prev) => {
      const next = indexOfTime(segments, a.currentTime);
      return next === prev ? prev : next;
    });
  };

  const name = job.input?.name || job.id;
  const engineLabel = t(`engine.${job.provider}`);
  const model = job.result?.model ?? job.model ?? '';
  const base = name.replace(/\.[^.]+$/, '');

  const copyAll = async () => {
    const text = multi ? segments.map((s) => `${speakerName(s.speaker)}：${s.text}`).join('\n') : segments.map((s) => s.text).join('\n');
    try { await copyText(text); notify?.(t('job.copiedText'), 'ok'); } catch { notify?.(t('common.copyFailed'), 'error'); }
  };

  const exportItems = [
    // B1: all four formats render on demand — no completion-time snapshot list.
    ...OUTPUT_FORMATS.map((f) => ({ label: t(`format.${f}.label`), meta: `.${f}`, icon: 'file-text', href: api.downloadUrl(job.id, f), download: `${base}.${f}` })),
    '-',
    { label: t('job.copyText'), icon: 'copy', onSelect: copyAll },
  ];
  const moreItems = [
    { label: t('job.retry'), icon: 'refresh', onSelect: () => onRetry?.() },
    { label: t('job.delete'), icon: 'trash', danger: true, onSelect: () => onRemove?.() },
  ];

  const submitRd = async () => {
    try { await onRediarize({ threshold: rd.threshold, numSpeakers: rd.maxSpeakers, embedding: rd.embeddingModel, shortTurnSeconds: rd.shortTurnSeconds }); setRd(null); }
    catch { /* the caller reports the error */ }
  };

  return (
    <div className="stt-reader" ref={rootRef} tabIndex={-1}>
      <audio ref={audioRef} className="stt-audio" src={api.audioUrl(job)} preload="metadata"
        onLoadedMetadata={() => { setReady(true); setFailed(false); if (audioRef.current && Number.isFinite(audioRef.current.duration)) setAudioDur(audioRef.current.duration); if (audioRef.current) audioRef.current.playbackRate = rate; }}
        onTimeUpdate={onTime} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onError={() => { setFailed(true); setReady(false); }} />

      <header className="stt-reader-head">
        <IconButton icon="arrow-left" label={t('common.back')} onClick={onBack} className="stt-back" />
        <div className="stt-reader-heading">
          <div className="stt-kicker">{t('reader.kicker')} · {engineLabel}</div>
          <h1 className="stt-display is-sm" title={name}>{name}</h1>
          <div className="stt-meta">
            <span><Icon name="clock" size={13} />{clock(scrubMax)}</span>
            {multi && <span><Icon name="users" size={13} />{t('job.speakers', { n: speakers.length })}</span>}
            {model ? <span>{model}</span> : null}
            <span>{languageName(transcript?.engine?.language)}</span>
            <span>{dateLong(job.createdAt)}</span>
          </div>
        </div>
        <div className="stt-reader-actions">
          {/* Re-split is local-only by design: host rediarize re-aligns against the stored unit
              alignment, which only local diarisation persists — cloud jobs get no button. */}
          {multi && LOCAL_PROVIDERS.includes(job.provider) && (
            <Button icon="users" disabled={busy} onClick={() => setRd({ threshold: transcript?.diarization?.threshold ?? DEFAULT_DIARIZATION.threshold, embeddingModel: 'auto', shortTurnSeconds: diarDefault?.shortTurnSeconds ?? DEFAULT_DIARIZATION.shortTurnSeconds })}>
              {busy ? <Spinner /> : null}{t('job.rediarize')}
            </Button>
          )}
          <Menu trigger={<Button icon="download">{t('job.export')}<Icon name="chevron-down" size={14} /></Button>} header={t('job.exportTo')} items={exportItems} />
          <Menu trigger={<IconButton icon="more" label={t('common.more')} />} items={moreItems} />
        </div>
      </header>
      {job?.lastDiarizeError ? (
        <Callout kind="error" icon="alert">{t('rediarize.failed')}: {job.lastDiarizeError.message}</Callout>
      ) : null}

      <div className="stt-transport">
        <div className="stt-transport-side">
          <button type="button" className="stt-skip" onClick={() => seek(time - 5)} disabled={!ready} aria-label={t('player.back5')}>−5</button>
          <button type="button" className="stt-play" onClick={toggle} disabled={!ready} aria-label={playing ? t('player.pause') : t('player.play')}>
            <Icon name={playing ? 'pause' : 'play'} size={20} />
          </button>
          <button type="button" className="stt-skip" onClick={() => seek(time + 5)} disabled={!ready} aria-label={t('player.forward5')}>+5</button>
        </div>
        <div className="stt-transport-main">
          <div className="stt-timecode"><b>{clock(time)}</b><span className="stt-timecode-sep">/</span><span>{clock(scrubMax)}</span></div>
          {failed ? (
            <div className="stt-scrub is-failed"><Icon name="alert" size={14} />{t('player.unavailable')}</div>
          ) : (
            <div className="stt-scrub">
              <div className="stt-bands" aria-hidden="true">
                {runs.map((r, i) => (
                  <i key={i} className={cx('stt-band', multi && 'is-speaker')} style={{ left: `${r.left}%`, width: `${r.width}%`, ...speakerStyle(speakerIndex.get(r.speaker) ?? 0) }}
                    title={multi ? `${speakerName(r.speaker)} · ${clock(r.start)}–${clock(r.end)}` : `${clock(r.start)}–${clock(r.end)}`} />
                ))}
              </div>
              <input type="range" className="stt-range is-scrub" min={0} max={scrubMax || 0} step={0.05} value={Math.min(time, scrubMax || 0)} disabled={!ready}
                aria-label={t('player.seek')} onChange={(e) => seek(Number(e.target.value))}
                onPointerMove={scrubHover} onPointerLeave={() => setHoverT(null)}
                onPointerUp={(e) => e.currentTarget.blur()} />
              {scrubMax > 0 && hoverT != null && (
                <div className="stt-scrub-tip" style={{ '--tip-x': `${(hoverT / scrubMax) * 100}%` }} aria-hidden="true">{clock(hoverT)}</div>
              )}
            </div>
          )}
        </div>
        <div className="stt-transport-side is-end">
          <Select className="stt-rate" ariaLabel={t('player.rate')} value={String(rate)} onChange={(v) => setRate(Number(v))} options={RATES.map((v) => ({ value: String(v), label: `${v}×` }))} />
          <IconButton icon="crosshair" label={t('player.follow')} active={follow} onClick={() => setFollow((f) => !f)} />
        </div>
      </div>

      {multi && (
        <div className="stt-legend">
          {speakers.map((sp, i) => (
            <button key={sp.id} type="button" className="stt-legend-chip" style={speakerStyle(speakerIndex.get(sp.id) ?? i)} onClick={() => seek(Math.max(0, (segments.find((s) => s.speaker === sp.id)?.start ?? 0) - 0.25))}>
              <i className="stt-spk-dot" aria-hidden="true" /><span>{speakerName(sp.id)}</span><small>{clock(sp.seconds)}</small>
            </button>
          ))}
        </div>
      )}

      {multi && lowConfCount > 0 && (
        <div className="stt-lowconf"><Icon name="alert" size={14} />{t('reader.lowconf', { n: lowConfCount })}</div>
      )}

      <div className={cx('stt-transcript', !multi && 'is-solo')} ref={scrollRef}>
        <article className="stt-turns">
          {turns.map((turn, ti) => (
            <TurnSection key={`${turn.speaker}-${ti}`} turn={turn}
              activeSegId={turn.items.some(({ i }) => i === active) ? active : -1}
              speakerIndex={speakerIndex} fallbackIndex={ti} speakerName={speakerName} onRename={rename}
              onPick={reassignPick} seek={seek} multi={multi} speakers={speakers}
              split={splitFor(turn)} onSplitStart={startSplit} />
          ))}
        </article>
      </div>

      <footer className="stt-reader-foot">
        <span><Kbd>Space</Kbd>{t('player.tipSpace')}</span>
        <span><Kbd>←</Kbd><Kbd>→</Kbd>{t('player.tipArrows')}</span>
        <span><Kbd>⏎</Kbd>{t('player.tipClick')}</span>
      </footer>

      {rd && (
        <Dialog title={t('rediarize.title')} onClose={() => { if (!busy) setRd(null); }} width={480}
          foot={<>
            <Button onClick={() => { if (busy) onCancelJob?.(job.id); else setRd(null); }}>{t('common.cancel')}</Button>
            <Button variant="primary" icon="users" disabled={busy} onClick={submitRd}>{busy ? <Spinner /> : null}{busy ? t('rediarize.running') : t('rediarize.start')}</Button>
          </>}>
          <p className="stt-dialog-desc">{t('rediarize.desc')}</p>
          {/* Same fields as Settings › Speaker diarization (shared DiarizationFields), so the two surfaces never diverge again. */}
          <div className="stt-st-grid is-2col">
            <DiarizationFields values={rd} onChange={(key, value) => setRd({ ...rd, [key]: value })}
              countHelp={t('rediarize.countHelp')} countPlaceholder={t('option.speakers.auto')} />
          </div>
        </Dialog>
      )}
    </div>
  );
}
