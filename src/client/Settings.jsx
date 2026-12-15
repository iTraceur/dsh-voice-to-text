// Settings workspace: grouped navigation on the left, one pane at a time, and a single save bar covering config and
// typed credentials. Fields stack (label above a full-width control) so text inputs follow the page width.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { t } from './i18n.js';
import { ACTIVE_STATES, CLOUD_ORDER, CLOUD_PROVIDERS, LOCAL_ORDER, PROVIDER_MODEL_PRESETS, SECRET_SCOPES, defaultSpeakerLabel, diffConfig, providerModelListSupported, set } from '../shared/index.js';
import { EMBEDDING_OPTIONS, MODEL_CATALOG, dedupeByValue, entrySize, normalizeModelPreset } from '../shared/models.js';
import {
  Button, Callout, Chips, Dialog, DiarizationFields, Field, HitOverlay, Icon, Kbd, Meter, ModelField, NumberInput, PathField, Pill, SectionLabel, SecretField, Select, Spinner, SwitchRow, Toggle, bytes, cx, onRoleArrowNav, onTablistKeyDown,
} from './components.jsx';
import { languageOptions } from './Transcript.jsx';

const SECTION_GROUPS = [
  ['st.group.basic', ['general']],
  ['st.group.asr', ['engines', 'diarization']],
  ['st.group.cloud', ['storage']],
  ['st.group.other', ['advanced']],
];
const SECTION_ICON = { general: 'settings', engines: 'mic', diarization: 'users', storage: 'database', advanced: 'wrench' };
/** Section ids kept from earlier layouts resolve to the section that owns the settings now. */
const SECTION_ALIASES = { engine: 'engines', models: 'engines', cloud: 'engines' };
/** Which top-level config keys belong to which section (drives the unsaved dot in the navigation). */
const SECTION_KEYS = {
  general: ['dataRoot', 'threads', 'uploadMaxBytes', 'jobs', 'output'],
  engines: ['defaultProvider', 'defaultLanguage', 'whisperModel', 'whisperPinLanguage', 'paraformer', 'providers'],
  diarization: ['diarization', 'units', 'chunkMaxSeconds'],
  storage: ['storage'],
  advanced: ['modelOrigins', 'filters'],
};
/** The section that owns each credential scope. */
const SECTION_OF_SCOPE = { openai: 'engines', dashscope: 'engines', volcengine: 'engines', xfyun: 'engines', storage: 'storage' };
/** Where each vendor issues the key the plugin asks for. */
const KEY_LINKS = {
  openai: 'https://platform.openai.com/api-keys',
  dashscope: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
  volcengine: 'https://console.volcengine.com/speech/new/setting/apikeys',
  xfyun: 'https://console.xfyun.cn/services/new_lfasr',
  tencent: 'https://console.cloud.tencent.com/cam/capi',
};
const STORAGE_PRESETS = [
  { value: 'custom', endpoint: '', region: 'us-east-1', forcePathStyle: true },
  { value: 'aws', endpoint: 'https://s3.{region}.amazonaws.com', region: 'us-east-1', forcePathStyle: false },
  { value: 'r2', endpoint: 'https://<account-id>.r2.cloudflarestorage.com', region: 'auto', forcePathStyle: true },
  // Aliyun OSS / Tencent COS public endpoints reject path-style access — virtual hosted only.
  { value: 'aliyun', endpoint: 'https://oss-{region}.aliyuncs.com', region: 'oss-cn-hangzhou', forcePathStyle: false },
  { value: 'tencent', endpoint: 'https://cos.{region}.myqcloud.com', region: 'ap-guangzhou', forcePathStyle: false },
  { value: 'minio', endpoint: 'http://127.0.0.1:9000', region: 'us-east-1', forcePathStyle: true },
];
/** All local model kinds; each explains what it is for, when it runs and what happens without it. */
const MODEL_KINDS = ['whisper', 'paraformer', 'sensevoice', 'punctuation', 'diarization', 'embedding', 'vad'];
/** Model files that belong to one engine (shown under that engine only); the diarization models live on their own page. */
const ENGINE_MODELS = { local: ['vad'], paraformer: ['paraformer', 'punctuation', 'vad'], sensevoice: ['sensevoice', 'vad'] };
/** Model kinds each local engine needs installed (the engine-picker dot reflects this); paraformer/sensevoice share their engine's file list. */
const ENGINE_MODEL_KINDS = { whisper: ['whisper', 'vad'], paraformer: ENGINE_MODELS.paraformer, sensevoice: ENGINE_MODELS.sensevoice };
const has = (key) => t(key) !== key;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function messageOf(e) {
  const msg = String(e?.message ?? e);
  const hint = e?.code ? t(`error.hint.${e.code}`) : '';
  if (!e?.code || !hint || hint === `error.hint.${e.code}`) return msg;
  // Credentials are entered right below; the vendor id inside the raw message would only distract.
  return e.code === 'provider/credentials-missing' ? hint : `${hint}（${msg}）`;
}

/* ───────────────────── building blocks ───────────────────── */
/** A titled block; `card` wraps the content in a panel (engine settings, local model files). */
function Block({ title, aside, desc, right, card, children, className }) {
  const inner = children;
  return (
    <section className={cx('stt-block', card && 'is-card', className)}>
      {title ? (
        <header className="stt-block-head">
          <div className="stt-block-copy">
            {title ? <div className="stt-block-title">{title}{aside ? <span className="stt-block-aside">{aside}</span> : null}</div> : null}
            {desc ? <p className="stt-block-desc">{desc}</p> : null}
          </div>
          {right ? <div className="stt-block-acts">{right}</div> : null}
        </header>
      ) : null}
      <div className="stt-block-body">{inner}</div>
    </section>
  );
}

/** Textarea for a string-array setting; commits on blur so a half-typed line never becomes a value. */
function LinesArea({ value, onChange, rows = 4, placeholder }) {
  const [text, setText] = useState((value ?? []).join('\n'));
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setText((value ?? []).join('\n')); }, [value]);
  return (
    <textarea className="stt-input is-area" rows={rows} spellCheck={false} placeholder={placeholder} aria-label={placeholder} value={text}
      onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; onChange(text.split('\n').map((x) => x.trim()).filter(Boolean)); setText(text.split('\n').map((x) => x.trim()).filter(Boolean).join('\n')); }}
      onChange={(e) => setText(e.target.value)} />
  );
}

function HotwordsArea({ value, onChange }) {
  const [text, setText] = useState(Object.entries(value ?? {}).map(([k, v]) => (v ? `${k} : ${v}` : k)).join('\n'));
  const focused = useRef(false);
  const serialize = (v) => Object.entries(v ?? {}).map(([k, x]) => (x ? `${k} : ${x}` : k)).join('\n');
  useEffect(() => { if (!focused.current) setText(serialize(value)); }, [value]);
  const commit = () => {
    const out = {};
    for (const line of text.split('\n')) { const m = line.match(/^\s*(.+?)\s*(?::\s*(\d+(?:\.\d+)?)\s*)?$/); if (m && m[1]) out[m[1]] = m[2] ?? ''; }
    onChange(out);
  };
  return <textarea className="stt-input is-area" rows={4} spellCheck={false} placeholder={t('settings.hotwords.placeholder')} aria-label={t('option.hotwords')} value={text}
    onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; commit(); }} onChange={(e) => setText(e.target.value)} />;
}

/** SRT speaker prefix: preset select for the common shapes, free-text only behind「自定义」—
 * a bare input invites accidental "name" substrings that get substituted with the speaker.
 * The custom draft is local state (null = a preset is selected): picking「自定义」shows a draft
 * input and only typing commits a value, otherwise the seed would itself match a preset and
 * bounce the selection back. Labels show the real output bytes via defaultSpeakerLabel. */
function SrtSpeakerPrefixField({ value, onChange }) {
  const speaker = defaultSpeakerLabel('spk_0');
  const presets = [
    { value: '', label: t('settings.srtPrefix.none') },
    { value: 'name: ', label: `name: → ${speaker}: ` },
    { value: '[name] ', label: `[name] → [${speaker}] ` },
  ];
  const stored = value ?? 'name: ';
  const isPreset = presets.some((p) => p.value === stored);
  const lastEmitted = useRef(stored);
  const [text, setText] = useState(() => (isPreset ? null : stored));
  // Resync only on external changes (config reload/poller), not on our own emissions.
  useEffect(() => { if (stored !== lastEmitted.current) { lastEmitted.current = stored; setText(isPreset ? null : stored); } }, [stored, isPreset]);
  // `|| !isPreset` covers the one-frame lag after an external change (stored already new, text still old).
  const showCustom = text !== null || !isPreset;
  const emit = (v) => { lastEmitted.current = v; onChange(v); };
  const pick = (v) => {
    if (v === '__custom__') { setText(''); return; }
    setText(null); emit(v);
  };
  return (
    <Field label={t('settings.field.output.srtSpeakerPrefix')} help={t('settings.help.srtSpeakerPrefix')}>
      <div className="stt-inline">
        <Select value={showCustom ? '__custom__' : stored} onChange={pick}
          options={[...presets, { value: '__custom__', label: t('settings.srtPrefix.custom') }]} ariaLabel={t('settings.field.output.srtSpeakerPrefix')} />
        {showCustom ? <input className="stt-input is-mono" type="text" spellCheck={false} value={text ?? stored} placeholder="name: " onChange={(e) => { const v = e.target.value; if (v === '') { setText(null); emit(''); return; } setText(v); emit(v); }} /> : null}
      </div>
    </Field>
  );
}

/** Single-choice list in a bordered tray (models, presets): the whole row is the radio. */
function Ledger({ label, children }) {
  return <div className="stt-ledger" role="radiogroup" aria-label={label}>{children}</div>;
}
function LedgerRow({ on, onSelect, name, id, state, children }) {
  return (
    <div className={cx('stt-ledger-row', on && 'is-on')}>
      {/* The row stays inert; a transparent cover carries the radio semantics so embedded action
          buttons (e.g. install) are never nested inside another control. */}
      <HitOverlay role="radio" label={name} aria={{ 'aria-checked': on ? 'true' : 'false' }} onActivate={onSelect} />
      <span className="stt-radio" aria-hidden="true" />
      <div className="stt-ledger-main"><span className="stt-ledger-name">{name}</span>{id ? <span className="stt-ledger-id">{id}</span> : null}</div>
      <span className="stt-ledger-state">{on ? <b className="stt-state is-on">{t('settings.model.current')}</b> : null}{state}</span>
      {children}
    </div>
  );
}

function ExtLink({ href, children }) {
  return <a className="stt-ext-link" href={href} target="_blank" rel="noreferrer"><span>{children}</span><Icon name="arrow-right" size={12} /></a>;
}

function KbdHint({ keys }) {
  const mac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform ?? navigator.userAgent ?? '');
  return (
    <span className="stt-st-foot-keys">
      {keys.map((k) => (
        <React.Fragment key={k.label}>
          <span className="stt-kbd-group">{k.keys.map((key) => <Kbd key={key}>{key === 'Mod' ? (mac ? '⌘' : 'Ctrl') : key}</Kbd>)}</span>
          <span>{k.label}</span>
        </React.Fragment>
      ))}
    </span>
  );
}

/* ───────────────────── local model files ───────────────────── */
function ModelRows({ models, onAction, defaultWhisper, kinds = MODEL_KINDS }) {
  const byKey = new Map(models.map((m) => [`${m.kind}/${m.id}`, m]));
  const installedOf = (kind) => Object.keys(MODEL_CATALOG[kind]).filter((id) => byKey.get(`${kind}/${id}`)?.installed).length;
  return (
    <div className="stt-models">
      {kinds.filter((k) => MODEL_CATALOG[k]).map((kind) => (
        <section key={kind} className="stt-model-group">
          <header className="stt-model-group-head">
            <div className="stt-model-group-title">
              <span>{t(`settings.models.kind.${kind}`)}</span>
              <small>{t('settings.models.installedCount', { n: installedOf(kind), total: Object.keys(MODEL_CATALOG[kind]).length })}</small>
            </div>
            <p className="stt-model-group-desc">{t(`settings.models.kind.${kind}.desc`)}</p>
            <p className="stt-model-group-when">{t('settings.models.kind.when')}{t(`settings.models.kind.${kind}.when`)}{t('settings.models.kind.without')}{t(`settings.models.kind.${kind}.without`)}</p>
          </header>
          {Object.entries(MODEL_CATALOG[kind]).map(([id, entry]) => {
            const m = byKey.get(`${kind}/${id}`) ?? { kind, id, label: entry.label, bytes: entrySize(entry), installed: false };
            const dl = m.downloading?.progress;
            const downloading = Boolean(dl) && dl.phase !== 'done' && dl.phase !== 'error';
            const failed = dl?.phase === 'error';
            const isDefault = kind === 'whisper' && (defaultWhisper ?? 'small') === id;
            return (
              <div key={id} className={cx('stt-model', m.installed && 'is-installed', downloading && 'is-busy')}>
                <span className="stt-tile-ico"><Icon name={m.installed ? 'check' : downloading ? 'download' : 'hard-drive'} size={15} /></span>
                <div className="stt-model-main">
                  <div className="stt-model-name">{m.label ?? id}{isDefault ? <Pill>{t('settings.models.isDefault')}</Pill> : null}</div>
                  <div className="stt-model-meta">
                    <span>{bytes(m.bytes ?? entrySize(entry))}</span>
                    {m.installed ? <span>{t('settings.models.installed')}</span> : null}
                    {downloading ? <span>{Math.round((dl.percent ?? 0) * 100)}%{dl.file ? ` · ${dl.file}` : ''}</span> : null}
                    {failed ? <span className="is-bad">{dl.error?.message ?? t('settings.models.failed')}</span> : null}
                  </div>
                  {downloading ? <Meter value={(dl.percent ?? 0) * 100} className="is-thin" /> : null}
                </div>
                <div className="stt-model-acts">
                  {downloading ? <Button size="sm" onClick={() => onAction(kind, id, 'cancel')}>{t('common.cancel')}</Button>
                    : m.installed ? <Button size="sm" icon="trash" onClick={() => onAction(kind, id, 'remove')}>{t('settings.models.remove')}</Button>
                      : <Button size="sm" icon="download" onClick={() => onAction(kind, id, 'download')}>{t('settings.models.install')}</Button>}
                </div>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

/* ───────────────────── panel ───────────────────── */
/**
 * @param {{ section?: string, onSection?: (id: string) => void, onClose?: () => void, env?: any, config?: any, providers?: any[],
 *   notify?: (text: string, kind?: string) => void, onSaved?: () => Promise<void> }} props
 */
export function Settings({ section, onSection, onClose, env, config, providers = [], notify, onSaved }) {
  const [draft, setDraft] = useState(() => structuredClone(config ?? {}));
  const [credentials, setCredentials] = useState({});
  const [models, setModels] = useState([]);
  const [typed, setTyped] = useState({});
  const [tests, setTests] = useState({});
  /** Live model lists: provider id → { models, fetched, total }. */
  const [live, setLive] = useState({});
  const [refreshing, setRefreshing] = useState({});
  const [saving, setSaving] = useState(false);
  const timers = useRef({});

  useEffect(() => { setDraft(structuredClone(config ?? {})); }, [config]);
  useEffect(() => () => Object.values(timers.current).forEach(clearTimeout), []);

  const loadExtras = useCallback(async (attempts = 1) => {
    for (let i = 0; i < attempts; i += 1) {
      try {
        const [c, m] = await Promise.all([api.credentials(), api.models()]);
        setCredentials(c ?? {}); setModels(m ?? []);
        return true;
      } catch { if (i < attempts - 1) await sleep(900); }
    }
    return false;
  }, []);
  useEffect(() => { loadExtras().catch(() => {}); }, [loadExtras]);

  const downloading = models.some((m) => m.downloading);
  useEffect(() => {
    if (!downloading) return undefined;
    const id = setInterval(() => api.models().then((m) => setModels(m ?? [])).catch(() => {}), 1000);
    return () => clearInterval(id);
  }, [downloading]);

  const current = SECTION_ICON[section] ? section : (SECTION_ALIASES[section] ?? 'general');
  const d = draft;
  // Which engine card is expanded is a view concern; it must not write the default-provider draft
  // (browsing the settings page used to mark the config dirty and arm the save bar).
  const [viewSel, setViewSel] = useState(null);
  const sel = viewSel ?? d.defaultProvider ?? 'whisper';
  const selProvider = providers.find((p) => p.id === sel);
  const selCloud = CLOUD_PROVIDERS.includes(sel);
  const selConfigured = selCloud ? Boolean(selProvider?.credentials?.configured) : true;

  const patch = useMemo(() => (config ? diffConfig(config, draft) : {}), [config, draft]);
  const dirtySections = useMemo(() => {
    const out = new Set();
    for (const key of Object.keys(patch)) { for (const [id, keys] of Object.entries(SECTION_KEYS)) if (keys.includes(key)) out.add(id); }
    for (const [scope, fields] of Object.entries(typed)) if (Object.values(fields).some((v) => v && v.trim())) out.add(SECTION_OF_SCOPE[scope] ?? 'engines');
    return out;
  }, [patch, typed]);
  const dirty = dirtySections.size > 0;
  const dirtyNames = SECTION_GROUPS.flatMap(([, ids]) => ids).filter((id) => dirtySections.has(id)).map((id) => t(`st.${id}`));

  const change = (path, value, keepEmpty) => setDraft((prev) => { const n = structuredClone(prev); set(n, path, value, keepEmpty); return n; });
  const onType = (scope, name, value) => setTyped((x) => ({ ...x, [scope]: { ...(x[scope] ?? {}), [name]: value } }));
  const applyPreset = (value) => {
    const p = STORAGE_PRESETS.find((x) => x.value === value);
    setDraft((prev) => { const n = structuredClone(prev); set(n, 'storage.preset', value); if (p) { set(n, 'storage.endpoint', p.endpoint); set(n, 'storage.region', p.region); set(n, 'storage.forcePathStyle', p.forcePathStyle); } return n; });
  };

  // Writing config restarts the host plugin (DSH restarts it on any field change), which fails
  // running jobs as `job/interrupted`. When jobs are active, save only after the user accepts that;
  // a failed poll must not block saving, so the guard stays best-effort.
  const [restartGuard, setRestartGuard] = useState(null);
  const doSave = async () => {
    setSaving(true);
    try {
      for (const [scope, fields] of Object.entries(typed)) {
        const values = Object.fromEntries(Object.entries(fields).filter(([, v]) => v && v.trim()));
        if (Object.keys(values).length) await api.saveCredentials(scope, values);
      }
      if (Object.keys(patch).length) await api.saveConfig(patch);
      setTyped({});
      notify?.(t('settings.saved'), 'ok');
      await onSaved?.();
      await loadExtras(4); // the host plugin reloads after a config write; retry until it answers again
    } catch (e) { notify?.(messageOf(e), 'error'); } finally { setSaving(false); }
  };
  const save = async () => {
    if (Object.keys(patch).length) {
      let active = 0;
      try { active = ((await api.jobs({ limit: 100 })).jobs ?? []).filter((j) => ACTIVE_STATES.includes(j.state)).length; } catch { /* best-effort guard */ }
      if (active > 0) { setRestartGuard(active); return; }
    }
    await doSave();
  };
  const discard = () => { setDraft(structuredClone(config ?? {})); setTyped({}); };
  const test = async (id) => {
    setTests((x) => ({ ...x, [id]: { ok: null, text: '' } }));
    try {
      const fields = Object.fromEntries(Object.entries(typed[id] ?? {}).filter(([, v]) => v && v.trim()));
      if (Object.keys(fields).length) { await api.saveCredentials(id, fields); setTyped((x) => { const n = { ...x }; delete n[id]; return n; }); await loadExtras(); }
      const r = await api.testProvider(id);
      setTests((x) => ({ ...x, [id]: { ok: true, text: t('settings.testOk', { detail: r?.detail ?? '' }) } }));
    } catch (e) { setTests((x) => ({ ...x, [id]: { ok: false, text: messageOf(e) } })); }
    clearTimeout(timers.current[`test:${id}`]); // a rerun must not let the previous timer clear the fresh result
    timers.current[`test:${id}`] = setTimeout(() => setTests((x) => { const n = { ...x }; delete n[id]; return n; }), 12000);
  };
  const liveFailed = useRef(new Set());
  const refreshModels = async (id, silent = false) => {
    setRefreshing((x) => ({ ...x, [id]: true }));
    try {
      const fields = Object.fromEntries(Object.entries(typed[id] ?? {}).filter(([, v]) => v && v.trim()));
      const r = await api.providerModels(id, Object.keys(fields).length ? fields : undefined);
      setLive((x) => ({ ...x, [id]: r }));
      liveFailed.current.delete(id);
      if (!silent && r.fetched > 0) notify?.(t('settings.model.fetchedToast', { n: r.fetched }), 'ok'); // a 0.2s refresh looks like a no-op otherwise
      return true;
    } catch (e) { liveFailed.current.add(id); setLive((x) => ({ ...x, [id]: { failed: true, errorMessage: messageOf(e) } })); if (!silent) notify?.(messageOf(e), 'error'); return false; } finally { setRefreshing((x) => ({ ...x, [id]: false })); }
  };
  // A vendor's current model list is fetched the first time its engine is selected and its key is configured.
  // A failed auto-fetch is remembered so the effect does not hammer the provider on every render;
  // re-selecting the engine or changing its availability retries once.
  const typedKey = Boolean(typed[sel]?.apiKey?.trim());
  const wantLive = current === 'engines' && selCloud && providerModelListSupported(sel) && (selConfigured || typedKey);
  useEffect(() => { if (wantLive && !live[sel] && !refreshing[sel] && !liveFailed.current.has(sel)) refreshModels(sel, true); }, [wantLive, sel]); // eslint-disable-line react-hooks/exhaustive-deps
  const modelAction = async (kind, id, action) => {
    try {
      if (action === 'download') await api.downloadModel(kind, id);
      else if (action === 'cancel') await api.cancelDownload(kind, id);
      else await api.removeModel(kind, id);
      setModels((await api.models()) ?? []);
    } catch (e) { notify?.(messageOf(e), 'error'); }
  };

  useEffect(() => {
    if (!dirty) return undefined;
    const onKey = (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (!saving) save(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }); // rebind on every render so the handler closes over the latest patch/typed state
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  useEffect(() => {
    const onKey = (e) => {
      // Leave menus and dialogs to their own Escape handling.
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.stt-menu, .stt-scrim')) return;
      onCloseRef.current?.();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /* ───────────────────────── panes ───────────────────────── */
  const engineState = env?.engine?.state ?? 'stopped';
  const credConfigured = (scope) => credentials[scope]?.fields?.some((f) => f.configured) ?? false;
  const credFields = (scope, values, onTypeFn = onType) => (credentials[scope]?.fields ?? SECRET_SCOPES[scope]?.fields ?? []).map((f) => (
    <SecretField key={f.name} label={has(`cred.${scope}.${f.name}`) ? t(`cred.${scope}.${f.name}`) : f.label} configured={f.configured}
      value={values[f.name] ?? ''} placeholder={t('settings.credential.placeholder', { name: f.label })} onChange={(v) => onTypeFn(scope, f.name, v)} />
  ));

  let pane = null;
  let headRight = null;

  if (current === 'general') {
    // ffmpeg decodes audio for every job (cloud engines included), so its status is general infrastructure.
    headRight = <Pill kind={env?.ffmpeg?.ok ? 'ok' : 'bad'} dot title={env?.ffmpeg?.path ?? env?.ffmpeg?.error}>{t(`settings.env.ffmpeg.${env?.ffmpeg?.ok ? 'ok' : 'missing'}`)}</Pill>;
    pane = (
      <>
        {!env?.ffmpeg?.ok ? <Callout kind="warn" icon="alert"><strong>{t('settings.env.ffmpeg.missing')}</strong><span>{t('settings.help.ffmpegMissing')}</span></Callout> : null}
        <Block title={t('settings.dataDir')} desc={t('settings.help.dataRoot')}>
          <PathField ariaLabel={t('settings.field.dataRoot')} value={d.dataRoot} placeholder="~/.dsh/data/dsh-voice-to-text" onChange={(v) => change('dataRoot', v)} />
          <p className="stt-block-desc">{t('settings.dataDir.note')}</p>
        </Block>
        <Block title={t('settings.limits')} desc={t('settings.help.threads')}>
          <div className="stt-st-grid">
            <Field label={t('settings.field.threads')}><NumberInput value={d.threads} onChange={(v) => change('threads', v)} min={1} max={32} placeholder="4" /></Field>
            <Field label={t('settings.field.uploadMaxBytes')} help={t('settings.help.uploadMaxBytes')}>
              <div className="stt-inline"><NumberInput value={d.uploadMaxBytes ? Math.round(d.uploadMaxBytes / 1048576) : undefined} onChange={(v) => change('uploadMaxBytes', v === undefined ? undefined : v * 1048576)} min={1} step={256} placeholder="2048" ariaLabel={t('settings.field.uploadMaxBytes')} /><span className="stt-static">{t('settings.unit.mb')}</span></div>
            </Field>
          </div>
        </Block>
        <Block title={t('settings.jobs')} desc={t('settings.jobs.desc')}>
          <div className="stt-st-grid">
            <Field label={t('settings.field.jobs.maxConcurrent')}><NumberInput value={d.jobs?.maxConcurrent} onChange={(v) => change('jobs.maxConcurrent', v)} min={1} max={4} placeholder="1" /></Field>
            <Field label={t('settings.field.jobs.maxDurationMinutes')}><NumberInput value={d.jobs?.maxDurationMinutes} onChange={(v) => change('jobs.maxDurationMinutes', v)} min={1} placeholder="240" /></Field>
            <Field label={t('settings.field.jobs.keepWav')} help={t('settings.help.keepWav')}><Select value={d.jobs?.keepWav ?? 'auto'} onChange={(v) => change('jobs.keepWav', v)} options={['auto', 'always', 'never'].map((v) => ({ value: v, label: t(`settings.keepWav.${v}`) }))} /></Field>
            <Field label={t('settings.field.jobs.retentionDays')}><NumberInput value={d.jobs?.retentionDays} onChange={(v) => change('jobs.retentionDays', v)} min={0} max={365} placeholder="30" /></Field>
          </div>
        </Block>
        <Block title={t('settings.export')} desc={t('settings.export.desc')}>
          <SwitchRow label={t('settings.field.output.timestamps')} help={t('settings.help.timestamps')} on={(d.output?.timestamps ?? 'segment') === 'segment'} onChange={(v) => change('output.timestamps', v ? 'segment' : 'none')} />
          <SrtSpeakerPrefixField value={d.output?.srtSpeakerPrefix} onChange={(v) => change('output.srtSpeakerPrefix', v, true)} />
        </Block>
      </>
    );
  } else if (current === 'engines') {
    const modelOptions = (id) => (live[id]?.fetched > 0 ? live[id].models : dedupeByValue((PROVIDER_MODEL_PRESETS[id] ?? []).map(normalizeModelPreset), live[id]?.models ?? [])); // vendor list wins once fetched; presets stay as fallback
    const modelNote = (id) => {
      if (!live[id]) return t('settings.model.presetNote');
      if (live[id].failed) return t('settings.model.failedNote', { message: live[id].errorMessage ?? '' });
      const n = live[id].fetched ?? 0;
      return n > 0 ? t('settings.model.liveNote', { n }) : t('settings.model.noLive', { total: live[id].total ?? 0 });
    };
    const pcOf = (id) => (k, v) => change(`providers.${id}.${k}`, v);
    const cfgOf = (id) => d.providers?.[id] ?? {};
    const byId = (scope) => providers.find((p) => p.id === scope);
    const storageWanted = Boolean(d.storage?.enabled);
    const storageReady = storageWanted && Boolean(d.storage?.endpoint) && Boolean(d.storage?.bucket) && credConfigured('storage');
    // How an uploaded file reaches the selected vendor — stated in the page instead of hidden behind switches.
    const uploadRoute = selCloud
      ? String(byId(sel)?.input ?? '').includes('url')
        ? (storageReady ? 'own' : storageWanted ? 'ownUnready' : sel === 'dashscope' ? (cfgOf(sel).temporaryOss === false ? 'aliyunOff' : 'aliyun') : 'none')
        : 'direct'
      : null;
    const modelCount = (kinds) => {
      const all = kinds.flatMap((kind) => Object.keys(MODEL_CATALOG[kind] ?? {}).map((id) => `${kind}/${id}`));
      return { n: all.filter((key) => models.some((m) => `${m.kind}/${m.id}` === key && m.installed)).length, total: all.length };
    };

    let enginePane = null;
    /** Local model files that belong to the selected engine alone (cloud engines need none). */
    let engineModels = null;
    if (sel === 'whisper') {
      const byKey = new Map(models.filter((m) => m.kind === 'whisper').map((m) => [m.id, m]));
      const chosen = d.whisperModel ?? 'small';
      enginePane = (
        <>
          <SectionLabel aside={t('settings.models.installedCount', { n: Object.keys(MODEL_CATALOG.whisper).filter((id) => byKey.get(id)?.installed).length, total: Object.keys(MODEL_CATALOG.whisper).length })}>{t('settings.field.whisperModel')}</SectionLabel>
          <Ledger label={t('settings.field.whisperModel')}>
            {Object.entries(MODEL_CATALOG.whisper).map(([id, entry]) => {
              const m = byKey.get(id); const dl = m?.downloading?.progress;
              const downloading = Boolean(dl) && dl.phase !== 'done' && dl.phase !== 'error';
              return (
                <LedgerRow key={id} name={id} id={`${bytes(entrySize(entry))}${m?.installed ? ` · ${t('settings.models.installed')}` : ''}`} on={chosen === id} onSelect={() => change('whisperModel', id)}
                  state={downloading ? <b className="stt-state">{Math.round((dl.percent ?? 0) * 100)}%</b>
                    : !m?.installed ? <button type="button" className="stt-ghost-btn" onClick={(e) => { e.stopPropagation(); modelAction('whisper', id, 'download'); }}>{t('settings.models.install')}</button> : null} />
              );
            })}
          </Ledger>
          <SwitchRow label={t('settings.field.whisperPinLanguage')} help={t('settings.help.whisperPinLanguage')} on={d.whisperPinLanguage !== false} onChange={(v) => change('whisperPinLanguage', v)} />
          <Field label={t('settings.field.defaultLanguage')} help={t('settings.help.defaultLanguage')}><Select value={d.defaultLanguage ?? ''} onChange={(v) => change('defaultLanguage', v)} options={languageOptions()} /></Field>
        </>
      );
      engineModels = ENGINE_MODELS.local;
    } else if (sel === 'paraformer') {
      enginePane = (
        <>
          <Field label={t('option.hotwords')} help={t('settings.help.hotwords')} wide><HotwordsArea value={d.paraformer?.hotwords ?? {}} onChange={(v) => change('paraformer.hotwords', v)} /></Field>
          <Field label={t('settings.field.paraformer.hotwordsScore')} help={t('settings.help.hotwordsScore')}>
            <NumberInput value={d.paraformer?.hotwordsScore} onChange={(v) => change('paraformer.hotwordsScore', v)} min={0} max={10} step={0.5} placeholder="1.5" />
          </Field>
        </>
      );
      engineModels = ENGINE_MODELS.paraformer;
    } else if (sel === 'sensevoice') {
      enginePane = <p className="stt-block-desc">{t('settings.engine.sensevoiceNote')}</p>;
      engineModels = ENGINE_MODELS.sensevoice;
    } else if (selCloud) {
      const cfg = cfgOf(sel); const pc = pcOf(sel);
      enginePane = (
        <>
          <div className="stt-st-grid">
            <Field label={t('settings.field.provider.baseUrl')} wide><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.provider.baseUrl')} value={cfg.baseUrl ?? ''} placeholder="https://" onChange={(e) => pc('baseUrl', e.target.value.trim() || undefined)} /></Field>
            {sel !== 'xfyun' && sel !== 'volcengine' ? ( // volcengine model is fixed to bigmodel (2.0 resource)
              <Field label={t('settings.field.provider.model')} help={t('settings.help.providerModel')} wide>
                <ModelField ariaLabel={t('settings.field.provider.model')} value={cfg.model} onChange={(v) => pc('model', v)} options={modelOptions(sel)} note={modelNote(sel)}
                  refreshable={providerModelListSupported(sel)} refreshing={Boolean(refreshing[sel])} onRefresh={() => refreshModels(sel)} />
              </Field>
            ) : null}
            {sel === 'openai' ? (
              <>
                <Field label={t('settings.field.responseFormat')} help={t('settings.help.responseFormat')}><Select value={cfg.responseFormat ?? 'auto'} onChange={(v) => pc('responseFormat', v)} options={['auto', 'verbose_json', 'json', 'text'].map((v) => ({ value: v, label: v }))} /></Field>
                <Field label={t('settings.field.temperature')} help={t('settings.help.temperature')}><NumberInput value={cfg.temperature ?? 0} onChange={(v) => pc('temperature', v)} min={0} max={1} step={0.1} /></Field>
              </>
            ) : null}
            {sel === 'dashscope' ? (
              <Field label={t('settings.field.provider.workspaceId')} help={t('settings.help.workspaceId')}><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.provider.workspaceId')} value={cfg.workspaceId ?? ''} onChange={(e) => pc('workspaceId', e.target.value.trim() || undefined)} /></Field>
            ) : null}
            {sel === 'dashscope' && cfg.model === 'paraformer-v2' ? (
              <Field label={t('settings.field.provider.vocabularyId')} help={t('settings.help.vocabularyId')} wide><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.provider.vocabularyId')} value={cfg.vocabularyId ?? ''} onChange={(e) => pc('vocabularyId', e.target.value.trim() || undefined)} /></Field>
            ) : null}
          </div>
          <div className="stt-creds">
            <SectionLabel>{t('settings.credentials', { name: t(`engine.${sel}`) })}</SectionLabel>
            <div className="stt-st-grid">{credFields(sel, typed[sel] ?? {})}</div>
          </div>
          <div className="stt-upload-route">
            <span className="stt-upload-route-label">{t('settings.upload.route')}</span>
            <span className={cx('stt-upload-route-text', uploadRoute === 'none' && 'is-bad')}>{t(`settings.upload.via.${uploadRoute}`)}</span>
            {uploadRoute !== 'direct' ? <button type="button" className="stt-link" onClick={() => onSection?.('storage')}>{uploadRoute === 'none' ? t('home.goRelay') : t('settings.upload.goStorage')}</button> : null}
          </div>
        </>
      );
    }

    // One status pill per pane: cloud engines show credential state; the local engine shows its
    // worker runtime state (the old static「本地运行」pill read contradictory next to「未运行」).
    headRight = (
      <>
        {selCloud
          ? <Pill kind={selConfigured ? 'ok' : 'neutral'} dot>{selConfigured ? t('settings.credential.configured') : t('settings.credential.notConfigured')}</Pill>
          : <Pill kind={engineState === 'error' ? 'bad' : engineState === 'ready' ? 'ok' : 'neutral'} dot title={engineState === 'stopped' ? t('settings.env.engine.idleHint') : undefined}>{t(`settings.env.engine.${engineState}`)}</Pill>}
        {KEY_LINKS[sel] ? <ExtLink href={KEY_LINKS[sel]}>{t('settings.getKey', { name: t(`engine.${sel}`) })}</ExtLink> : null}
      </>
    );
    // Arrow keys walk the engine cards (WAI-ARIA radio pattern): focus roves across the radios,
    // Enter/Space selects — selection handled on each card, movement on the group container.
    const onPickerGroupKeyDown = (/** @type {any} */ e) => onRoleArrowNav(e, { role: 'radio', vertical: true });
    const picker = (id) => {
      const p = byId(id);
      if (!p) return null;
      const on = p.id === sel; // expanded card = view selection, not the default-provider draft
      const isDefault = p.id === (d.defaultProvider ?? 'whisper');
      const ready = p.cloud
        ? Boolean(p.credentials?.configured)
        : ENGINE_MODEL_KINDS[p.id]?.every((kind) => models.some((m) => m.kind === kind && m.installed)) ?? true;
      return (
        // A div, not a button: the card hosts a nested "set as default" control, which <button> cannot legally contain.
        // aria-checked follows the viewed card (`on`), not the default draft — the nested button owns that decision.
        <div key={p.id} role="radio" tabIndex={on ? 0 : -1} aria-checked={on ? 'true' : 'false'} className={cx('stt-picker', on && 'is-on')}
          onClick={() => setViewSel(id)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return; // the nested set-default button keeps its own keys
            if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setViewSel(id); }
          }}
          title={!ready ? (p.cloud ? t('settings.credential.notConfigured') : t('settings.models.notInstalled')) : undefined}>
          <span className="stt-picker-top"><strong>{t(`engine.${p.id}`)}</strong>{ready ? <i className="stt-picker-dot is-ready" /> : <i className="stt-picker-dot is-warn" />}{isDefault
            ? <span className="stt-picker-default">{t('settings.engine.isDefault')}</span>
            : <button type="button" className="stt-picker-setdefault" onClick={(e) => { e.stopPropagation(); change('defaultProvider', p.id); }}>{t('settings.engine.setDefault')}</button>}</span>
          <small>{t(`engine.${p.id}.desc`)}</small>
        </div>
      );
    };
    const settingsCard = (
      <Block card className="stt-engine-card">
          <div className="stt-bacts">
            <span className="stt-kicker">{t('settings.engine.settingsOf', { name: t(`engine.${sel}`) })}</span>
            {selCloud ? <Button size="sm" icon="crosshair" onClick={() => test(sel)} disabled={tests[sel]?.ok === null}>{tests[sel]?.ok === null ? <Spinner size={13} /> : null}{t('settings.test')}</Button> : null}
          </div>
          {tests[sel] && tests[sel].ok !== null ? <div className={cx('stt-card-test', tests[sel].ok ? 'is-ok' : 'is-bad')}><Icon name={tests[sel].ok ? 'check' : 'alert'} size={13} />{tests[sel].text}</div> : null}
        {enginePane}
      </Block>
    );
    const modelsBlock = engineModels ? (
      <Block card>
        <div className="stt-bacts">
          <span className="stt-kicker">{t('settings.models.title')}</span>
          <span className="stt-mono stt-bacts-meta">{t('settings.models.count', modelCount(engineModels))}</span>
        </div>
        <p className="stt-block-desc">{t('settings.models.hint')}</p>
        <ModelRows models={models} onAction={modelAction} kinds={engineModels} />
      </Block>
    ) : null;
    // The selected engine's settings card sits inside its own group, so configuring a local engine
    // never reads the cloud tray as an interruption.
    // Only the selected engine's own group is shown; the group tabs above the pane switch between
    // them (a tab click also selects the first engine of that group, so the card is never empty).
    const eeTabs = (
      <div className="stt-tabs" role="tablist" aria-label={t('st.engines')} onKeyDown={onTablistKeyDown}>
        <button type="button" role="tab" aria-selected={!selCloud} className={cx('stt-tab', !selCloud && 'is-on')} onClick={() => { if (selCloud) setViewSel('whisper'); }}>{t('settings.engine.group.local')}</button>
        <button type="button" role="tab" aria-selected={selCloud} className={cx('stt-tab', selCloud && 'is-on')} onClick={() => { if (!selCloud) setViewSel('dashscope'); }}>{t('settings.engine.group.cloud')}</button>
      </div>
    );
    pane = (
      <>
        {eeTabs}
        {selCloud ? (
          <Block>
            <div className="stt-pickers" role="radiogroup" aria-label={t('settings.engine.group.cloud')} onKeyDown={onPickerGroupKeyDown}>{CLOUD_ORDER.map(picker)}</div>
            {settingsCard}
          </Block>
        ) : (
          <Block>
            <div className="stt-pickers" role="radiogroup" aria-label={t('settings.engine.group.local')} onKeyDown={onPickerGroupKeyDown}>{LOCAL_ORDER.map(picker)}</div>
            {settingsCard}
            {modelsBlock}
          </Block>
        )}
      </>
    );
  } else if (current === 'diarization') {
    const diarAll = ['diarization', 'embedding'].flatMap((kind) => Object.keys(MODEL_CATALOG[kind]).map((id) => `${kind}/${id}`));
    const diarModels = { n: diarAll.filter((key) => models.some((m) => `${m.kind}/${m.id}` === key && m.installed)).length, total: diarAll.length };
    const diarOn = d.diarization?.enabled !== false;
    pane = (
      <>
        <SwitchRow label={t('settings.field.diarization.enabled')} help={t('settings.help.diarization')} on={diarOn} onChange={(v) => change('diarization.enabled', v)} />
        {diarOn ? (
          <div className="stt-rows-nested">
            <div className="stt-st-grid">
              <DiarizationFields values={d.diarization} onChange={(key, value) => change(`diarization.${key}`, value)}
                countHelp={t('settings.help.maxSpeakers')} countPlaceholder="10" />
            </div>
          </div>
        ) : null}
        <SectionLabel>{t('settings.units')}</SectionLabel>
        <p className="stt-block-desc">{t('settings.units.desc')}</p>
        <div className="stt-st-grid">
          <Field label={t('settings.field.units.maxSeconds')} help={t('settings.help.units.maxSeconds')}><NumberInput value={d.units?.maxSeconds} onChange={(v) => change('units.maxSeconds', v)} min={5} max={60} step={1} placeholder="20" /></Field>
          <Field label={t('settings.field.chunkMaxSeconds')} help={t('settings.help.units.chunkMaxSeconds')}><NumberInput value={d.chunkMaxSeconds} onChange={(v) => change('chunkMaxSeconds', v)} min={5} max={60} placeholder="30" /></Field>
          <Field label={t('settings.field.units.padSeconds')} help={t('settings.help.units.padSeconds')}><NumberInput value={d.units?.padSeconds} onChange={(v) => change('units.padSeconds', v)} min={0} max={2} step={0.1} placeholder="0.2" /></Field>
          <Field label={t('settings.field.units.mergeGapSeconds')} help={t('settings.help.units.mergeGapSeconds')}><NumberInput value={d.units?.mergeGapSeconds} onChange={(v) => change('units.mergeGapSeconds', v)} min={0} max={5} step={0.1} placeholder="0.5" /></Field>
          <Field label={t('settings.field.units.minSeconds')} help={t('settings.help.units.minSeconds')}><NumberInput value={d.units?.minSeconds} onChange={(v) => change('units.minSeconds', v)} min={0} max={2} step={0.1} placeholder="0.3" /></Field>
        </div>
        {diarOn ? (
          <Block card>
            <div className="stt-bacts">
              <span className="stt-kicker">{t('settings.models.title')}</span>
              <span className="stt-mono stt-bacts-meta">{t('settings.models.count', diarModels)}</span>
            </div>
            <p className="stt-block-desc">{t('settings.models.diarHint')}</p>
            <ModelRows models={models} onAction={modelAction} kinds={['diarization', 'embedding']} />
          </Block>
        ) : null}
      </>
    );
  } else if (current === 'storage') {
    const sc = d.storage ?? {};
    const ready = credConfigured('storage');
    headRight = !sc.enabled
      ? <Pill dot>{t('settings.storage.off')}</Pill>
      : <Pill kind={ready ? 'ok' : 'bad'} dot>{ready ? t('settings.credential.configured') : t('settings.credential.notConfigured')}</Pill>;
    pane = (
      <>
        <Block title={t('settings.storage.route')} desc={t('settings.storage.route.desc')}>
          <ol className="stt-route-list">
            {['1', '2', '3'].map((n) => (
              <li key={n}><b>{t(`settings.storage.route.${n}`)}</b><span>{t(`settings.storage.route.${n}.desc`)}</span></li>
            ))}
          </ol>
        </Block>
        <SwitchRow label={t('settings.field.storage.enabled')} help={t('settings.help.storage')} on={Boolean(sc.enabled)} onChange={(v) => change('storage.enabled', v)} />
        {sc.enabled ? (
          <div className="stt-rows-nested">
          <div className="stt-st-grid">
            <Field label={t('settings.field.storage.preset')}><Select value={sc.preset ?? 'custom'} onChange={applyPreset} options={STORAGE_PRESETS.map((x) => ({ value: x.value, label: t(`settings.preset.${x.value}`) }))} /></Field>
            <Field label={t('settings.field.storage.region')}><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.storage.region')} value={sc.region ?? ''} placeholder="us-east-1" onChange={(e) => change('storage.region', e.target.value.trim() || undefined)} /></Field>
            <Field label={t('settings.field.storage.endpoint')} wide><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.storage.endpoint')} value={sc.endpoint ?? ''} placeholder="https://" onChange={(e) => change('storage.endpoint', e.target.value.trim() || undefined)} /></Field>
            <Field label={t('settings.field.storage.bucket')} wide><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.storage.bucket')} value={sc.bucket ?? ''} placeholder="transcripts" onChange={(e) => change('storage.bucket', e.target.value.trim() || undefined)} /></Field>
            <Field label={t('settings.field.storage.publicBaseUrl')} help={t('settings.help.publicBaseUrl')} wide><input className="stt-input is-mono" type="text" spellCheck={false} aria-label={t('settings.field.storage.publicBaseUrl')} value={sc.publicBaseUrl ?? ''} placeholder="https://" onChange={(e) => change('storage.publicBaseUrl', e.target.value.trim() || undefined)} /></Field>
            <Field label={t('settings.field.storage.presignTtlHours')}><div className="stt-inline"><NumberInput value={sc.presignTtlHours} onChange={(v) => change('storage.presignTtlHours', v)} min={1} max={168} placeholder="24" /><span className="stt-static">{t('settings.unit.hours')}</span></div></Field>
          </div>
          {/* Public Aliyun OSS / Tencent COS endpoints hard-reject path-style URLs, so the toggle
              would be misleading there — the host forces virtual-hosted style regardless. */}
          {!(sc.preset === 'aliyun' || sc.preset === 'tencent') && (
            <SwitchRow label={t('settings.field.storage.forcePathStyle')} help={t('settings.help.forcePathStyle')} on={Boolean(sc.forcePathStyle)} onChange={(v) => change('storage.forcePathStyle', v)} />
          )}
          <SwitchRow label={t('settings.field.storage.deleteAfter')} help={t('settings.help.deleteAfter')} on={sc.deleteAfter !== false} onChange={(v) => change('storage.deleteAfter', v)} />
          <div className="stt-creds">
            <SectionLabel aside={credConfigured('storage') ? t('settings.credential.configured') : t('settings.credential.notConfigured')}>{t('settings.credentials', { name: t('settings.storage.title') })}</SectionLabel>
            <div className="stt-st-grid">{credFields('storage', typed.storage ?? {})}</div>
          </div>
          </div>
        ) : null}
      </>
    );
  } else if (current === 'advanced') {
    pane = (
      <>
        <Field label={t('settings.field.modelOrigins')} help={t('settings.help.modelOrigins')} wide><LinesArea value={d.modelOrigins ?? []} onChange={(v) => change('modelOrigins', v)} rows={3} placeholder="https://huggingface.co" /></Field>
        <Field label={t('settings.field.filters.hallucinationPhrases')} help={t('settings.help.hallucination')} wide><LinesArea rows={12} value={d.filters?.hallucinationPhrases ?? []} onChange={(v) => change('filters.hallucinationPhrases', v)} /></Field>
        <Field label={t('settings.field.filters.repeatLimit')} help={t('settings.help.repeatLimit')}><NumberInput value={d.filters?.repeatLimit} onChange={(v) => change('filters.repeatLimit', v)} min={0} max={20} placeholder="4" /></Field>
      </>
    );
  }

  // a navigation dot only asks for something: unsaved changes, or a section that cannot work yet
  const warnSections = new Set();
  if (selCloud && !selConfigured) warnSections.add('engines');
  if (d.storage?.enabled && !credConfigured('storage')) warnSections.add('storage');

  return (
    <div className="stt-st">
      <nav className="stt-st-nav" aria-label={t('settings.nav')}>
        {SECTION_GROUPS.map(([label, ids]) => (
          <div key={label} className="stt-st-nav-group">
            <div className="stt-st-nav-label">{t(label)}</div>
            {ids.map((id) => (
              <button key={id} type="button" role="tab" aria-selected={current === id} className={cx('stt-st-tab', current === id && 'is-on', dirtySections.has(id) && 'is-dirty', warnSections.has(id) && 'is-warn')}
                onClick={() => onSection?.(id)}>
                <span className="stt-st-tab-ico"><Icon name={SECTION_ICON[id]} size={15} /></span>
                <span className="stt-st-tab-label">{t(`st.${id}`)}</span>
                <i className="stt-st-tab-dot" aria-label={dirtySections.has(id) ? t('settings.unsaved') : warnSections.has(id) ? t('settings.credential.notConfigured') : undefined} />
              </button>
            ))}
          </div>
        ))}
        <div className="stt-st-nav-foot">
          <span className="stt-st-nav-label">{t('settings.version')}</span>
          <span className="stt-mono">{env?.version ? `dsh-voice-to-text ${env.version}` : 'dsh-voice-to-text'}</span>
        </div>
      </nav>

      <div className="stt-st-canvas">
        <header className="stt-st-head" key={`h-${current}`}>
          <div className="stt-st-page-top">
            <h2 className="stt-st-title">{t(`st.${current}`)}</h2>
            {headRight ? <div className="stt-st-page-meta">{headRight}</div> : null}
          </div>
          <p className="stt-st-desc">{t(`st.${current}.desc`)}</p>
        </header>
        <div className="stt-st-pane" key={current}>{pane}</div>
      </div>

      <footer className="stt-st-foot">
        <div className="stt-st-foot-left">
          {dirty ? <span className="stt-st-foot-dirty"><i aria-hidden="true" /><span>{t('settings.unsavedList', { names: dirtyNames.join(' · ') })}</span></span> : <span className="stt-st-foot-meta">{t('settings.allSaved')}</span>}
        </div>
        <div className="stt-st-foot-acts">
          <KbdHint keys={[{ keys: ['Mod', 'S'], label: t('common.save') }, { keys: ['Esc'], label: t('settings.back') }]} />
          {dirty ? <Button onClick={discard} disabled={saving}>{t('common.cancel')}</Button> : null}
          <Button variant="primary" icon="check" onClick={save} disabled={!dirty || saving}>{saving ? <Spinner /> : null}{saving ? t('common.saving') : t('settings.save')}</Button>
        </div>
      </footer>

      {restartGuard != null ? (
        <Dialog title={t('settings.restartGuardTitle')} onClose={() => setRestartGuard(null)} width={440}
          foot={<>
            <Button onClick={() => setRestartGuard(null)}>{t('common.cancel')}</Button>
            <Button variant="primary" icon="check" onClick={() => { setRestartGuard(null); doSave(); }}>{t('settings.restartGuardConfirm')}</Button>
          </>}>
          <p className="stt-dialog-desc">{t('settings.restartGuardDesc', { n: restartGuard })}</p>
        </Dialog>
      ) : null}
    </div>
  );
}
