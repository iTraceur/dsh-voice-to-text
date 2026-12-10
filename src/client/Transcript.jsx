// Reader: transport bar + speaker-turn transcript. Click any sentence to seek; speaker names rename in place.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { t } from './i18n.js';
import { Callout, Button, Dialog, DiarizationFields, Icon, IconButton, Kbd, Menu, Select, Spinner, clock, copyText, cx, dateLong, speakerStyle } from './components.jsx';
import { DEFAULT_DIARIZATION } from '../shared/models.js';
import { LOCAL_PROVIDERS } from '../shared/constants.js';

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

/** One speaker turn in the reading column. Memoized: playback only re-renders the turns whose
 *  active sentence changed, not the whole transcript (which can be hundreds of sentences). */
const TurnSection = React.memo(function TurnSection({ turn, activeSegId, speakerIndex, fallbackIndex, speakerName, onRename, seek }) {
  return (
    <section className="stt-turn" style={speakerStyle(speakerIndex.get(turn.speaker) ?? fallbackIndex)}>
      <header className="stt-turn-who">
        <SpeakerName name={speakerName(turn.speaker)} onSubmit={(n) => onRename?.(turn.speaker, n)} />
        <span className="stt-turn-start">{clock(turn.items[0].seg.start)}</span>
      </header>
      <div className="stt-turn-body">
        {turn.items.map(({ seg, i }) => (
          <p key={seg.id ?? i} className="stt-seg" data-active={i === activeSegId ? 'true' : undefined} onClick={() => seek(Math.max(0, seg.start - 0.25))}>
            <span className="stt-seg-time">{clock(seg.start)}</span>
            <span className="stt-seg-text">{seg.text}</span>
          </p>
        ))}
      </div>
    </section>
  );
});

/**
 * @param {{ job: any, transcript: any, onBack: () => void, onRename: (id: string, name: string|null) => Promise<void>|void,
 *   onRediarize: (params: any) => Promise<void>, onRetry: () => void, onRemove: () => void, notify: (text: string, kind?: string) => void, busy?: boolean }} props
 */
export function Transcript({ job, transcript, onBack, onRename, onRediarize, onRetry, onRemove, notify, busy = false, diarDefault, onCancelJob }) {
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

  const onKey = (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.target;
    if (el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    if (e.code === 'Space') {
      if (el instanceof HTMLElement && el.closest('button, a, [role="button"], [role="menuitem"], [role="radio"], [role="checkbox"], [role="switch"]')) return;
      e.preventDefault(); toggle();
    } else if (e.key === 'ArrowLeft') { e.preventDefault(); jump(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); jump(1); }
  };

  // onRename arrives fresh from the parent each render; route it through a ref so the memoized
  // TurnSection sees one stable identity and memoization actually pays off.
  const renameRef = useRef(onRename); renameRef.current = onRename;
  const rename = useCallback((id, name) => renameRef.current?.(id, name), []);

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
  const outputs = job.result?.outputs ?? [];
  const base = name.replace(/\.[^.]+$/, '');

  const copyAll = async () => {
    const text = multi ? segments.map((s) => `${speakerName(s.speaker)}：${s.text}`).join('\n') : segments.map((s) => s.text).join('\n');
    try { await copyText(text); notify?.(t('job.copiedText'), 'ok'); } catch { notify?.(t('common.copyFailed'), 'error'); }
  };
  const copyDir = async () => {
    try { await copyText(job.result?.outputDir ?? ''); notify?.(t('job.copiedDir'), 'ok'); } catch { notify?.(t('common.copyFailed'), 'error'); }
  };

  const exportItems = [
    ...outputs.map((o) => ({ label: t(`format.${o.format}.label`), meta: `.${o.format}`, icon: 'file-text', href: api.downloadUrl(job.id, o.format), download: `${base}.${o.format}` })),
    ...(outputs.length ? ['-'] : []),
    { label: t('job.copyText'), icon: 'copy', onSelect: copyAll },
    { label: t('job.copyDir'), icon: 'folder', onSelect: copyDir },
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
    <div className="stt-reader" ref={rootRef} tabIndex={-1} onKeyDown={onKey}>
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
                onPointerMove={scrubHover} onPointerLeave={() => setHoverT(null)} />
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

      <div className={cx('stt-transcript', !multi && 'is-solo')} ref={scrollRef}>
        <article className="stt-turns">
          {turns.map((turn, ti) => (
            <TurnSection key={`${turn.speaker}-${ti}`} turn={turn}
              activeSegId={turn.items.some(({ i }) => i === active) ? active : -1}
              speakerIndex={speakerIndex} fallbackIndex={ti} speakerName={speakerName} onRename={rename} seek={seek} />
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
