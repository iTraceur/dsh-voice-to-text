// Shared primitives for the dsh-voice-to-text panel.
// Visual language: ink-on-paper editorial workspace — host theme tokens for colour, a serif display face for
// headings, monospace for timecodes, motion driven by the token curves/timings declared in styles.css.
import React, { Component, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n.js';
import { DEFAULT_DIARIZATION, DIARIZATION_RANGES, EMBEDDING_OPTIONS, dedupeByValue, normalizeModelPreset } from '../shared/models.js';

export function cx(...parts) { return parts.filter(Boolean).join(' '); }

/* ───────────────────── icons (24-grid, 1.75 stroke, round caps) ───────────────────── */
const ICONS = {
  mic: <><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><path d="M12 19v3" /></>,
  wave: <><path d="M3 12h2" /><path d="M7 8v8" /><path d="M11 5v14" /><path d="M15 8v8" /><path d="M19 10v4" /></>,
  plus: <><path d="M5 12h14" /><path d="M12 5v14" /></>,
  play: <path d="M8 5v14l11-7z" fill="currentColor" stroke="none" />,
  pause: <><rect x="6" y="4" width="4.4" height="16" rx="1.2" fill="currentColor" stroke="none" /><rect x="13.6" y="4" width="4.4" height="16" rx="1.2" fill="currentColor" stroke="none" /></>,
  settings: <><path d="M3 6h9" /><path d="M16 6h5" /><circle cx="14" cy="6" r="2" /><path d="M3 12h3" /><path d="M10 12h11" /><circle cx="8" cy="12" r="2" /><path d="M3 18h11" /><path d="M18 18h3" /><circle cx="16" cy="18" r="2" /></>,
  'file-audio': <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 15.5c1.3-2 2.7-2 4 0s2.7 2 4 0" /></>,
  'file-text': <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M16 13H8" /><path d="M16 17H8" /><path d="M10 9H8" /></>,
  inbox: <><polyline points="22 12 16 12 14 15 10 15 8 12 2 12" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /></>,
  download: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="7 10 12 15 17 10" /><path d="M12 15V3" /></>,
  upload: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><path d="M12 3v12" /></>,
  trash: <><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>,
  refresh: <><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path d="M8 16H3v5" /></>,
  x: <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>,
  check: <path d="M20 6 9 17l-5-5" />,
  minus: <path d="M5 12h14" />,
  'chevron-left': <path d="m15 18-6-6 6-6" />,
  'chevron-right': <path d="m9 18 6-6-6-6" />,
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  'arrow-left': <><path d="m12 19-7-7 7-7" /><path d="M19 12H5" /></>,
  'arrow-right': <><path d="M5 12h14" /><path d="m12 5 7 7-7 7" /></>,
  more: <><circle cx="5" cy="12" r="1.3" fill="currentColor" /><circle cx="12" cy="12" r="1.3" fill="currentColor" /><circle cx="19" cy="12" r="1.3" fill="currentColor" /></>,
  cloud: <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />,
  cpu: <><rect x="5" y="5" width="14" height="14" rx="2" /><rect x="9" y="9" width="6" height="6" rx="1" /><path d="M9 2v3" /><path d="M15 2v3" /><path d="M9 19v3" /><path d="M15 19v3" /><path d="M2 9h3" /><path d="M2 15h3" /><path d="M19 9h3" /><path d="M19 15h3" /></>,
  users: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></>,
  crosshair: <><circle cx="12" cy="12" r="8" /><path d="M12 2v4" /><path d="M12 18v4" /><path d="M2 12h4" /><path d="M18 12h4" /></>,
  alert: <><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></>,
  folder: <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />,
  copy: <><rect width="13" height="13" x="9" y="9" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
  pencil: <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />,
  globe: <><circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" /></>,
  'hard-drive': <><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" /><path d="M2 17h20" /><path d="M6 14h.01" /><path d="M10 14h.01" /></>,
  wrench: <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />,
  key: <><path d="m21 2-9.6 9.6" /><circle cx="7.5" cy="15.5" r="5.5" /><path d="m15.5 7.5 3 3L22 7l-3-3" /></>,
  database: <><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path d="M3 12a9 3 0 0 0 18 0" /></>,
  clock: <><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></>,
  eye: <><path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0" /><circle cx="12" cy="12" r="3" /></>,
  'eye-off': <><path d="M10.73 5.08a10.74 10.74 0 0 1 11.2 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49" /><path d="M14.08 14.15a3 3 0 0 1-4.24-4.24" /><path d="M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14" /><path d="m2 2 20 20" /></>,
  link: <><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></>,
  terminal: <><polyline points="4 17 10 11 4 5" /><path d="M12 19h8" /></>,
  layers: <><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" /><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" /><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" /></>,
};

export function Icon({ name, size = 16, strokeWidth = 1.75, className }) {
  const body = ICONS[name];
  if (!body) return null;
  return (
    <svg className={cx('stt-icon', className)} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{body}</svg>
  );
}

/* ───────────────────── formatting helpers ───────────────────── */
export const pad2 = (n) => String(n).padStart(2, '0');

/** 65 → "01:05", 3725 → "01:02:05" */
export function clock(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '--:--';
  const s = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60);
  return h ? `${pad2(h)}:${pad2(m)}:${pad2(s % 60)}` : `${pad2(m)}:${pad2(s % 60)}`;
}
/** "mm:ss" (or "h:mm:ss" beyond an hour) — used in dense meta lines. */
export const shortClock = clock;
export const stamp = (ms) => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
export function dayLabel(ms, now = Date.now()) {
  const d = new Date(ms); const n = new Date(now);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(n) - day(d)) / 86400000);
  if (diff <= 0) return t('date.today');
  if (diff === 1) return t('date.yesterday');
  if (diff < 7) return t(`date.weekday.${d.getDay()}`);
  return t('date.md', { m: d.getMonth() + 1, d: d.getDate() });
}
export function dateLong(ms) {
  const d = new Date(ms);
  return t('date.long', { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() });
}
export function bytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v; let i = -1;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return `${x >= 100 ? x.toFixed(0) : x.toFixed(1)} ${units[i]}`;
}

/** Clipboard write with a hidden-textarea fallback for contexts without the async clipboard permission. */
export async function copyText(text) {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return; }
  } catch { /* fall through to the legacy path */ }
  const ta = document.createElement('textarea');
  ta.value = value; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  const ok = document.execCommand?.('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('copy failed');
}

/* ───────────────────── speaker colour ───────────────────── */
const SPEAKER_HUES = [221, 18, 148, 258, 38, 186, 330, 92];
/** Inline custom properties; lightness/saturation live in CSS so dark mode stays readable. */
export function speakerStyle(index) {
  const hue = SPEAKER_HUES[((index % SPEAKER_HUES.length) + SPEAKER_HUES.length) % SPEAKER_HUES.length];
  // --spk-soft must be declared where --spk-h is known: a var() chain declared on .stt-root cannot see it.
  // --spk / --spk-soft must be declared next to --spk-h: a var() chain declared on an ancestor cannot see it.
  return { '--spk-h': String(hue), '--spk': `hsl(${hue} var(--spk-s) var(--spk-l))`, '--spk-soft': `hsl(${hue} var(--spk-s) var(--spk-l) / 0.13)` };
}

/** Short engine label for dense rows: "Whisper small", "Paraformer 中文", "阿里云 Paraformer"… */
export function engineLabel(job, t) {
  const name = t(`engine.${job.provider}`);
  if (job.provider === 'whisper' && job.model) return String(job.model).replace(/^whisper-/, 'Whisper ').replace(/-int8$/, '');
  return name;
}

/* ───────────────────── host services (optional) ───────────────────── */
let directoryPicker = null;
/** Bound by the entry module when the host exposes `uiWorkspace.pickDirectory()`. */
export function bindDirectoryPicker(fn) { directoryPicker = typeof fn === 'function' ? fn : null; }
export const hasDirectoryPicker = () => typeof directoryPicker === 'function';
/** @returns {Promise<string | null>} chosen directory, or null when dismissed / unavailable */
export function pickDirectory() { return directoryPicker ? directoryPicker() : Promise.resolve(null); }

/** Path input that adapts to the available width, with a native folder picker when the host offers one.
 *  `fileName` turns the chosen folder into a file path (for binaries such as ffmpeg, where only a folder can be picked). */
export function PathField({ value, onChange, placeholder, fileName, ariaLabel, disabled }) {
  const [busy, setBusy] = useState(false);
  const choose = async () => {
    setBusy(true);
    try {
      const dir = await pickDirectory();
      if (typeof dir === 'string' && dir) onChange(fileName ? `${dir.replace(/\/+$/, '')}/${fileName}` : dir);
    } catch { /* the picker reports its own failure */ } finally { setBusy(false); }
  };
  return (
    <div className="stt-pathfield">
      <input className="stt-input is-mono" type="text" spellCheck={false} aria-label={ariaLabel} placeholder={placeholder} value={value ?? ''} disabled={disabled}
        onChange={(e) => onChange(e.target.value.trim() || undefined)} />
      {hasDirectoryPicker() ? (
        <Button className="stt-pathfield-btn" icon="folder" onClick={choose} disabled={busy || disabled}>{busy ? <Spinner size={13} /> : null}{t('common.browse')}</Button>
      ) : null}
    </div>
  );
}

/** Editable model id with a dropdown of preset / live-listed ids and an optional refresh from the provider. */
export function ModelField({ value, onChange, options = [], onRefresh, refreshing = false, refreshable = false, note, ariaLabel }) {
  const current = value ?? '';
  // options entries are plain model ids or {value,label} presets; dedupe by value (first wins).
  const presets = options.map(normalizeModelPreset);
  // Keep the preset/live order; only a `current` id that is NOT in the list gets appended at the
  // end (so a hand-typed id stays selectable). The current entry inherits its preset label —
  // dedupe keeps the FIRST entry, so the labelled preset must come before any appended raw id.
  const list = dedupeByValue(presets, current && !presets.some((m) => m.value === current) ? [{ value: current, label: current }] : []);
  const items = [];
  // the vendor list is fetched from inside the menu, so the field itself stays a plain input with one affordance
  if (refreshable) items.push({ label: refreshing ? t('settings.model.refreshing') : t('settings.model.refresh'), icon: 'refresh', danger: false, onSelect: refreshing ? undefined : onRefresh });
  if (refreshable && list.length) items.push('-');
  for (const m of list) items.push({ label: m.value, desc: m.label !== m.value ? m.label : undefined, icon: m.value === current ? 'check' : undefined, meta: m.value === current ? t('settings.model.current') : undefined, onSelect: () => onChange(m.value) });
  return (
    <div className={cx('stt-modelfield', refreshing && 'is-refreshing')}>
      <input className="stt-input is-mono" type="text" spellCheck="false" aria-label={ariaLabel} placeholder="model-id" value={current}
        onChange={(e) => onChange(e.target.value.trim() || undefined)} />
      {/* Menu button sits on the SAME row as the input: the full-width name span placed between
          them used to wrap the picker onto its own line, detaching it from the model field. */}
      <Menu align="start" header={note} trigger={<IconButton className="stt-modelfield-btn" icon={refreshing ? 'refresh' : 'chevron-down'} label={t('settings.model.pick')} disabled={!items.length} data-refreshing={refreshing ? 'true' : undefined} />}
        items={items} />
    </div>
  );
}

/** Password input with a reveal toggle; never shows a stored value, only what the user is typing. */
export function SecretField({ value, onChange, placeholder, configured, label }) {
  const [show, setShow] = useState(false);
  return (
    <label className="stt-field stt-secret">
      <span className="stt-field-label"><span>{label}</span>{configured ? <Pill kind="ok">{t('settings.credential.configured')}</Pill> : null}</span>
      <span className="stt-secret-wrap">
        <input className="stt-input is-mono" type={show ? 'text' : 'password'} autoComplete="off" spellCheck={false} aria-label={label}
          placeholder={configured ? t('settings.credential.keep') : placeholder} value={value ?? ''} onChange={(e) => onChange(e.target.value)} />
        <button type="button" className="stt-icon-btn stt-secret-toggle" aria-pressed={show ? 'true' : 'false'} aria-label={show ? t('settings.secret.hide') : t('settings.secret.show')}
          onClick={(e) => { e.preventDefault(); setShow((x) => !x); }}><Icon name={show ? 'eye-off' : 'eye'} size={14} /></button>
      </span>
    </label>
  );
}

/** Full-width switch row: label and explanation on the left, the switch on the right. */
export function SwitchRow({ label, help, on, onChange, disabled, children }) {
  return (
    <div className="stt-switch-row">
      <div className="stt-switch-copy">
        <span className="stt-switch-label">{label}</span>
        {help ? <span className="stt-switch-help">{help}</span> : null}
        {children}
      </div>
      <Toggle on={on} onChange={onChange} label={label} disabled={disabled} />
    </div>
  );
}

/* ───────────────────── controls ───────────────────── */
/** Transparent row cover carrying open/select semantics so real action buttons stay siblings,
 *  never nested controls. Enter/Space activate it like a click; `aria` spreads extra attributes
 *  (aria-current for the task list, aria-checked for model radio rows). */
export function HitOverlay({ role = 'button', label, aria, onActivate }) {
  return (
    <div className="stt-hit" role={role} tabIndex={0} aria-label={label} {...aria}
      onClick={onActivate} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onActivate(); } }} />
  );
}

export function Button({ variant = 'default', size = 'md', icon, children, className, ...rest }) {
  return (
    <button type="button" className={cx('stt-btn', variant !== 'default' && `is-${variant}`, size !== 'md' && `is-${size}`, className)} {...rest}>
      {icon ? <Icon name={icon} size={size === 'sm' ? 14 : 16} /> : null}
      {children != null && children !== false ? <span>{children}</span> : null}
    </button>
  );
}

export function IconButton({ icon, label, size = 16, className, active, ...rest }) {
  return (
    <button type="button" className={cx('stt-icon-btn', className)} aria-label={label} title={label} data-active={active ? 'true' : undefined} {...rest}>
      <Icon name={icon} size={size} />
    </button>
  );
}

export function Toggle({ on, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={on ? 'true' : 'false'} aria-label={label} className="stt-toggle" disabled={disabled} onClick={() => onChange?.(!on)}>
      <span className="stt-toggle-thumb" />
    </button>
  );
}

export function Select({ value, onChange, options, className, ariaLabel, disabled }) {
  return (
    <span className={cx('stt-select-wrap', className)}>
      <select className="stt-select" aria-label={ariaLabel} value={value ?? ''} disabled={disabled} onChange={(e) => onChange?.(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
      </select>
      <Icon name="chevron-down" size={14} className="stt-select-chevron" />
    </span>
  );
}

export function NumberInput({ value, onChange, min, max, step, placeholder, className, ariaLabel }) {
  return (
    <input type="number" inputMode={step && step < 1 ? 'decimal' : 'numeric'} className={cx('stt-input', 'is-num', className)} value={value ?? ''} min={min} max={max} step={step} placeholder={placeholder} aria-label={ariaLabel}
      onChange={(e) => onChange?.(e.target.value === '' ? undefined : Number(e.target.value))} />
  );
}

/** Roving-focus keyboard model for a `role=` group: arrows (vertical adds Up/Down) move focus
 *  with wrap-around, Home/End (tablists only) jump to the ends, `followFocus` activates the
 *  entry on focus. Movement only fires when focus already sits on one of the entries; other
 *  keys and outside focus pass through untouched. */
export function onRoleArrowNav(e, { role, vertical = false, followFocus = false, homeEnd = false }) {
  const keys = vertical ? ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'] : ['ArrowLeft', 'ArrowRight'];
  if (homeEnd) keys.push('Home', 'End');
  if (!keys.includes(e.key)) return;
  const items = [...e.currentTarget.querySelectorAll(`[role="${role}"]`)];
  const i = items.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
  const next = delta ? items[(i + delta + items.length) % items.length] : e.key === 'Home' ? items[0] : items[items.length - 1];
  next?.focus();
  if (followFocus) next?.click(); // ARIA tabs pattern: focus follows selection
}

/** Keyboard model for role="tablist" bars: arrows move focus (and activate), Home/End jump. */
export function onTablistKeyDown(e) {
  onRoleArrowNav(e, { role: 'tab', followFocus: true, homeEnd: true });
}

/** Single- or multi-select chip row. `value` is a scalar (single) or an array (multiple). */
export function Chips({ options, value, onChange, multiple = false, ariaLabel, size = 'md' }) {
  const has = (v) => (multiple ? (value ?? []).includes(v) : value === v);
  return (
    <div className={cx('stt-chips', size !== 'md' && `is-${size}`)} role={multiple ? 'group' : 'radiogroup'} aria-label={ariaLabel}>
      {options.map((o) => (
        <button key={o.value} type="button" role={multiple ? 'checkbox' : 'radio'} aria-checked={has(o.value) ? 'true' : 'false'} disabled={o.disabled} title={o.title}
          className="stt-chip" onClick={() => (multiple ? onChange((has(o.value) ? value.filter((x) => x !== o.value) : [...(value ?? []), o.value])) : onChange(o.value))}>
          {o.icon ? <Icon name={o.icon} size={14} /> : null}{o.label}
        </button>
      ))}
    </div>
  );
}

/** Labelled field. `as="div"` when the control area contains buttons (a <label> would forward clicks to them). */
export function Field({ label, help, children, wide, as: Tag = 'label', className }) {
  return (
    <Tag className={cx('stt-field', wide && 'is-wide', className)}>
      {label ? <span className="stt-field-label">{label}</span> : null}
      <span className="stt-field-control">{children}</span>
      {help ? <span className="stt-field-help">{help}</span> : null}
    </Tag>
  );
}

export function Kbd({ children }) { return <kbd className="stt-kbd">{children}</kbd>; }

export function Pill({ kind = 'neutral', dot = false, children, className, ...rest }) {
  return <span className={cx('stt-pill', `is-${kind}`, className)} {...rest}>{dot ? <i className="stt-pill-dot" /> : null}{children}</span>;
}

export function Meter({ value = 0, tone = 'ink', className }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  return <div className={cx('stt-meter', className)} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={v} data-tone={tone}><i style={{ width: `${v}%` }} /></div>;
}

export function Spinner({ size = 14, className }) { return <span className={cx('stt-spinner', className)} style={{ width: size, height: size }} aria-hidden="true" />; }

export function Callout({ kind = 'info', icon, children }) {
  return <div className={cx('stt-callout', `is-${kind}`)}>{icon ? <Icon name={icon} size={16} /> : null}<div>{children}</div></div>;
}

/** Section label in the settings panes and option trays. */
export function SectionLabel({ children, aside }) {
  return <div className="stt-sec-label"><span>{children}</span>{aside ? <span className="stt-sec-aside">{aside}</span> : null}</div>;
}

/* ───────────────────── overlay primitives ───────────────────── */
export function useDismiss(open, onDismiss) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) onDismiss(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onDismiss(); } };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open, onDismiss]);
  return ref;
}

/** Anchored dropdown. `items`: {label, icon?, href?, download?, danger?, onSelect?} | '-' (separator) */
export function Menu({ trigger, items, align = 'end', header }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const flipRef = useRef(null);
  // A left-aligned menu next to a right-edge trigger (model pickers) pokes past the scroll
  // container and stretches it horizontally. Measure once on open; hang off the right edge
  // of the trigger when the natural position would overflow the viewport.
  useLayoutEffect(() => {
    if (!open || !flipRef.current) return;
    const m = flipRef.current;
    m.style.left = '0';
    m.style.right = 'auto';
    if (m.getBoundingClientRect().right > window.innerWidth - 8) {
      m.style.left = 'auto';
      m.style.right = '0';
    }
  }, [open]);
  const anchor = React.cloneElement(trigger, { onClick: (e) => { e.stopPropagation(); setOpen((o) => !o); }, 'aria-haspopup': 'menu', 'aria-expanded': open });
  const onMenuKeyDown = (e) => {
    const all = [...e.currentTarget.querySelectorAll('[role="menuitem"]')];
    const i = all.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = i < 0 ? 0 : (i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
      all[next]?.focus();
    } else if (e.key === 'Home') { e.preventDefault(); all[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); all[all.length - 1]?.focus(); }
    else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); ref.current?.querySelector('[aria-haspopup="menu"]')?.focus(); }
  };
  return (
    <div className="stt-menu-wrap" ref={ref}>
      {anchor}
      {open ? (
        <div className="stt-menu" role="menu" data-align={align} onKeyDown={onMenuKeyDown} ref={flipRef}>
          {header ? <div className="stt-menu-head">{header}</div> : null}
          {items.map((it, i) => {
            if (it === '-') return <div key={`sep-${i}`} className="stt-menu-sep" />;
            const inner = <>{it.icon ? <Icon name={it.icon} size={15} /> : null}<span>{it.label}</span>{it.meta ? <small className="stt-menu-item-meta">{it.meta}</small> : null}{it.desc ? <small className="stt-menu-item-desc">{it.desc}</small> : null}</>;
            if (it.href) return <a key={i} role="menuitem" className="stt-menu-item" href={it.href} download={it.download} onClick={() => setOpen(false)}>{inner}</a>;
            return <button key={i} type="button" role="menuitem" className="stt-menu-item" data-danger={it.danger ? 'true' : undefined} onClick={() => { setOpen(false); it.onSelect?.(); }}>{inner}</button>;
          })}
        </div>
      ) : null}
    </div>
  );
}

export function Dialog({ title, onClose, children, foot, width }) {
  const boxRef = useRef(null);
  // Callers pass fresh inline lambdas every render; keeping the latest one in a ref lets this
  // effect run exactly once so focus is never yanked mid-interaction.
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement;
    const box = boxRef.current;
    box?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); onCloseRef.current(); return; }
      // Focus trap: Tab cycles within the dialog instead of escaping into the panel behind it.
      if (e.key !== 'Tab') return;
      const focusables = box?.querySelectorAll('button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])');
      if (!focusables || focusables.length === 0) { if (box) { e.preventDefault(); box.focus(); } return; }
      const pos = [...focusables].indexOf(document.activeElement);
      if (e.shiftKey && pos <= 0) { e.preventDefault(); focusables[focusables.length - 1].focus(); }
      else if (!e.shiftKey && (pos === -1 || pos === focusables.length - 1)) { e.preventDefault(); focusables[0].focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      // Hand focus back to the control that opened the dialog, if it still exists.
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <div className="stt-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) onCloseRef.current(); }}>
      <div ref={boxRef} className="stt-dialog" role="dialog" aria-modal="true" tabIndex={-1} aria-label={typeof title === 'string' ? title : undefined} style={width ? { maxWidth: width } : undefined}>
        <div className="stt-dialog-head">
          <div>
            {title ? <h3>{title}</h3> : null}
          </div>
          <IconButton icon="x" label={t('common.close')} onClick={() => onCloseRef.current()} />
        </div>
        <div className="stt-dialog-body">{children}</div>
        {foot ? <div className="stt-dialog-foot">{foot}</div> : null}
      </div>
    </div>
  );
}

/* ───────────────────── feedback ───────────────────── */
export function Toast({ toast }) {
  if (!toast) return null;
  return <div className={cx('stt-toast', toast.kind === 'error' && 'is-error', toast.kind === 'ok' && 'is-ok')} role="status" aria-live="polite">{toast.icon ? <Icon name={toast.icon} size={15} /> : null}<span>{toast.text}</span></div>;
}

/** Keeps a render fault local: a readable card instead of a blank panel. */
export class ErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error('[dsh-voice-to-text] panel crashed:', error, info); }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="stt-root">
        <div className="stt-crash">
          <div className="stt-kicker is-bad">{t('crash.title')}</div>
          <h1 className="stt-display is-sm">{String(error?.message ?? error)}</h1>
          <pre className="stt-crash-stack">{String(error?.stack ?? '').split('\n').slice(0, 8).join('\n')}</pre>
          <Button variant="primary" icon="refresh" onClick={() => this.setState({ error: null })}>{t('crash.retry')}</Button>
        </div>
      </div>
    );
  }
}

/* Speaker-diarization parameter fields — the single source shared by Settings › Speaker diarization and the
   reader's re-diarize dialog, so labels, ranges and defaults can never drift apart again.
   `values` uses the config-schema key names; `onChange(key, value)` receives one changed key at a time. */
export function DiarizationFields({ values, onChange, countHelp, countPlaceholder }) {
  const threshold = values.threshold ?? DEFAULT_DIARIZATION.threshold;
  return (
    <>
      <Field label={t('settings.field.diarization.threshold')} help={t('settings.help.threshold')}>
        <span className="stt-range-row">
          <input type="range" className="stt-range" min={DIARIZATION_RANGES.threshold.min} max={DIARIZATION_RANGES.threshold.max} step={DIARIZATION_RANGES.threshold.step} value={threshold}
            onChange={(e) => onChange('threshold', Number(e.target.value))} aria-label={t('settings.field.diarization.threshold')} />
          <output className="stt-range-value">{threshold.toFixed(2)}</output>
        </span>
      </Field>
      <Field label={t('settings.field.diarization.maxSpeakers')} help={countHelp}>
        <NumberInput value={values.maxSpeakers} onChange={(v) => onChange('maxSpeakers', v)} min={DIARIZATION_RANGES.maxSpeakers.min} max={DIARIZATION_RANGES.maxSpeakers.max} placeholder={countPlaceholder} ariaLabel={t('settings.field.diarization.maxSpeakers')} />
      </Field>
      <Field label={t('settings.field.diarization.embeddingModel')} help={t('settings.help.embeddingModel')}>
        <Select value={values.embeddingModel ?? 'auto'} onChange={(v) => onChange('embeddingModel', v)} options={EMBEDDING_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))} />
      </Field>
      <Field label={t('settings.field.diarization.shortTurnSeconds')} help={t('settings.help.diarization.shortTurnSeconds')}>
        <NumberInput value={values.shortTurnSeconds} onChange={(v) => onChange('shortTurnSeconds', v)} min={DIARIZATION_RANGES.shortTurnSeconds.min} max={DIARIZATION_RANGES.shortTurnSeconds.max} step={DIARIZATION_RANGES.shortTurnSeconds.step} placeholder={DEFAULT_DIARIZATION.shortTurnSeconds} />
      </Field>
    </>
  );
}
