// Panel shell: window chrome, the library (task list + workbench / stage / reader) and the settings workspace.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { t } from './i18n.js';
import { ACTIVE_STATES, CLOUD_PROVIDERS } from '../shared/index.js';
import { Button, Dialog, HitOverlay, Icon, IconButton, Pill, Spinner, Toast, bytes, clock, cx, dayLabel, onTablistKeyDown, stamp, engineLabel } from './components.jsx';
import { cloudAcked, Failed, Home, Progress, pct, relayFor, rememberCloudAck } from './Home.jsx';
import { Transcript } from './Transcript.jsx';
import { Settings } from './Settings.jsx';

const ACCEPTED = /\.(wav|mp3|m4a|aac|flac|ogg|oga|opus|wma|amr|aiff|aif|mp4|mov|mkv|webm|mp2|m4b|m4v|wv|ac3|ts)$/i;
const TABS = [['library', 'inbox', () => t('tab.library')], ['settings', 'settings', () => t('tab.settings')]];
const FILTERS = ['all', 'active', 'done', 'failed'];
const isActiveJob = (j) => ACTIVE_STATES.includes(j?.state);
/** Jobs whose transcript is viewable: finished, or failed/cancelled after a retry kept the old result. */
const hasTranscript = (j) => j.state === 'done' || (j.result && (j.state === 'failed' || j.state === 'cancelled'));

function messageOf(e) {
  const msg = String(e?.message ?? e);
  const code = e?.code;
  const key = code ? `error.hint.${code}` : '';
  const hint = key ? t(key) : '';
  if (hint && hint !== key) {
    // The localized hint is written to be self-sufficient; showing the raw server message
    // next to it produced mixed-language toasts. Keep the raw text in the console instead.
    console.warn('[stt]', code ?? '', msg);
    return hint;
  }
  return msg;
}

/* ───────────────────── task list ───────────────────── */
function ItemMark({ job }) {
  if (isActiveJob(job)) return <Icon name="refresh" size={14} strokeWidth={2} className="is-spin" />;
  if (job.state === 'done') return <Icon name="check" size={13} strokeWidth={2.4} />;
  if (job.state === 'failed') return <Icon name="alert" size={13} strokeWidth={2} />;
  return <Icon name="minus" size={13} strokeWidth={2} />;
}

export function JobItem({ job, selected, onSelect, onCancel, onRetry, onRemove }) {
  const active = isActiveJob(job);
  return (
    <div className={cx('stt-item', selected && 'is-on', `is-${job.state}`)}>
      {/* The row stays inert; a transparent cover carries the button semantics so the real action
          buttons (cancel / export / retry / delete) are never nested inside another control. */}
      <HitOverlay label={job.input?.name || job.id} aria={selected ? { 'aria-current': 'true' } : undefined} onActivate={() => onSelect(job.id)} />
      <span className="stt-item-mark"><ItemMark job={job} /></span>
      <div className="stt-item-main">
        <div className="stt-item-title" title={job.input?.name || job.id}>{job.input?.name || job.id}</div>
        <div className="stt-item-sub">
          <span>{engineLabel(job, t)}</span>
          {active ? <span className="stt-item-phase">{t(`phase.${job.progress?.phase ?? 'queued'}`)}</span> : null}
          {job.result?.durationSeconds ? <span>{clock(job.result.durationSeconds)}</span> : null}
        </div>
        {active ? <div className="stt-item-meter"><i style={{ width: `${Math.max(4, pct(job))}%` }} /></div> : null}
      </div>
      <div className="stt-item-end">
        <span className="stt-item-time">{stamp(job.createdAt)}</span>
        <span className="stt-item-acts">
          {active ? <IconButton icon="x" size={14} label={t('job.cancel')} onClick={(e) => { e.stopPropagation(); onCancel(job.id); }} /> : null}
          {job.state === 'done' ? (
            <a className="stt-icon-btn" href={api.downloadUrl(job.id, 'md')} download aria-label={t('job.export')} title={t('job.export')} onClick={(e) => e.stopPropagation()}>
              <Icon name="download" size={14} />
            </a>
          ) : null}
          {job.state === 'failed' || job.state === 'cancelled' ? (
            <IconButton icon="refresh" size={14} label={t('job.retry')} onClick={(e) => { e.stopPropagation(); onRetry(job.id); }} />
          ) : null}
          {!active ? <IconButton icon="trash" size={14} label={t('job.delete')} onClick={(e) => { e.stopPropagation(); onRemove(job.id); }} /> : null}
        </span>
      </div>
    </div>
  );
}

export function Side({ jobs, counts, filter, setFilter, selectedId, onSelect, onCancel, onRetry, onRemove }) {
  const groups = useMemo(() => {
    // Sort client-side so one calendar day is always contiguous even if the API order changes.
    const sorted = [...jobs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const list = filter === 'all' ? sorted : sorted.filter((j) => (filter === 'active' ? isActiveJob(j) : j.state === filter));
    const out = [];
    for (const j of list) {
      const label = dayLabel(j.createdAt); const day = new Date(j.createdAt); day.setHours(0, 0, 0, 0);
      const last = out[out.length - 1];
      if (last && last.key === day.getTime()) last.items.push(j); else out.push({ key: day.getTime(), label, items: [j] });
    }
    return out;
  }, [jobs, filter]);
  return (
    <aside className="stt-side" aria-label={t('side.title')}>
      <div className="stt-side-head"><span className="stt-kicker">{t('side.title')}</span><span className="stt-side-count">{counts.all}</span></div>
      <div className="stt-filters" role="tablist" aria-label={t('side.filter')} onKeyDown={onTablistKeyDown}>
        {FILTERS.map((f) => (
          <button key={f} type="button" role="tab" aria-selected={filter === f} tabIndex={filter === f ? 0 : -1} className={cx('stt-filter', filter === f && 'is-on')} onClick={() => setFilter(f)}>
            {t(`filter.${f}`)}<small>{counts[f] ?? 0}</small>
          </button>
        ))}
      </div>
      <div className="stt-side-list">
        {groups.length === 0 ? <p className="stt-side-empty">{t('side.empty')}</p> : groups.map((g) => (
          <section key={g.key} className="stt-group">
            <div className="stt-group-label">{g.label}</div>
            {g.items.map((job) => (
              <JobItem key={job.id} job={job} selected={job.id === selectedId} onSelect={onSelect} onCancel={onCancel} onRetry={onRetry} onRemove={onRemove} />
            ))}
          </section>
        ))}
      </div>
    </aside>
  );
}

/* ───────────────────── panel ───────────────────── */
export function App() {
  const [tab, setTab] = useState('library');
  const [settingsSection, setSettingsSection] = useState('general');
  const [jobs, setJobs] = useState([]);
  const [filter, setFilter] = useState('all');
  const [selectedId, setSelectedId] = useState(null);
  const [job, setJob] = useState(null);
  const [transcript, setTranscript] = useState(null);
  const [transcriptError, setTranscriptError] = useState(false);
  const [env, setEnv] = useState(null);
  const [config, setConfig] = useState(null);
  const [providers, setProviders] = useState([]);
  const [draft, setDraft] = useState({ file: null, provider: '', language: '', speakers: undefined, diarization: true, hotwords: '', useHotwords: false, agree: false, acked: false });
  /** null, or `{ phase: 'upload' | 'submit', p }` — p is the 0..1 transfer fraction while uploading. */
  const [uploading, setUploading] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [viewFailedResult, setViewFailedResult] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const mainRef = useRef(null);
  // Switching jobs resets the per-job view state in render (React's "adjust state during render"
  // reset pattern): without this the previous job's transcript stays on screen until the new one
  // loads — or forever when the new job has none. A mere refreshTick bump must not clear it.
  const [prevSelectedId, setPrevSelectedId] = useState(selectedId);
  if (prevSelectedId !== selectedId) {
    setPrevSelectedId(selectedId);
    setJob(null); setTranscript(null); setTranscriptError(false); setViewFailedResult(false);
  }
  const toastTimer = useRef(null);
  const dragDepth = useRef(0);
  /** Abort controller for the in-flight upload; lets the workbench cancel button stop the transfer. */
  const uploadAbort = useRef(null);
  /** Latest view coordinates, read after long awaits so completion never yanks the user's view. */
  const viewRef = useRef({ tab, selectedId });
  viewRef.current = { tab, selectedId };

  const notify = useCallback((text, kind = 'info') => {
    setToast({ text, kind });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), kind === 'error' ? 8000 : 3500);
  }, []);
  const fail = useCallback((e) => notify(messageOf(e), 'error'), [notify]);

  // initial library load: environment, saved config and provider readiness
  const loadLibrary = useCallback(async () => {
    const [e, c, p] = await Promise.all([api.env(), api.config(), api.providers()]);
    setEnv(e); setConfig(c); setProviders(p);
    setDraft((d) => ({ ...d, provider: d.provider || c.defaultProvider || 'whisper' }));
    return c;
  }, []);
  useEffect(() => {
    let alive = true;
    loadLibrary().catch((err) => { if (alive) fail(err); });
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** Fetch one page of the library and store it; returns the list so pollers can inspect it. */
  const loadJobs = useCallback(async () => {
    const r = await api.jobs({ limit: 100 });
    const list = r.jobs ?? [];
    setJobs(list);
    return list;
  }, []);

  // task list poller: 1 s while something is running, 5 s when idle
  useEffect(() => {
    let alive = true; let timer = null; let misses = 0;
    const run = async () => {
      let delay = 5000;
      try {
        const list = await loadJobs();
        if (!alive) return;
        if (list.some(isActiveJob)) delay = 1000;
        misses = 0;
      } catch {
        misses += 1;
        if (misses === 3) notify(t('library.refreshStale'), 'error'); // say it once per outage streak
        delay = 5000;
      }
      if (alive) timer = setTimeout(run, delay);
    };
    run();
    return () => { alive = false; clearTimeout(timer); };
  }, []);

  // selected job: poll until it settles, then load the transcript document
  useEffect(() => {
    let alive = true; let timer = null; let misses = 0;
    const id = selectedId;
    if (!id) { setJob(null); setTranscript(null); setTranscriptError(false); setViewFailedResult(false); return undefined; }
    const run = async () => {
      let next = null;
      try {
        // env rides along so the header badge (本地引擎 未运行/启动中/就绪) tracks the live
        // worker state while jobs run instead of freezing on the snapshot taken at page load.
        const [r, e] = await Promise.all([api.job(id), api.env()]);
        next = r.job ?? null; if (alive) setEnv(e); misses = 0;
      }
      catch (err) {
        if (!alive) return;
        if (err?.code === 'job/not-found') { setSelectedId(null); return; }
        // Transient failure (host restarting, network hiccup): keep polling with backoff instead of freezing forever.
        misses += 1;
        timer = setTimeout(run, Math.min(1000 * 2 ** Math.min(misses, 4), 15000));
        return;
      }
      if (!alive) return;
      if (next) {
        setJob(next);
        if (hasTranscript(next)) {
          // A failed re-split keeps the transcript from before the failure — load it so it can still be viewed.
          try { const tr = await api.transcriptJson(id); if (alive) { setTranscript(tr); setTranscriptError(false); } } catch { if (alive) setTranscriptError(true); }
        }
        if (isActiveJob(next)) timer = setTimeout(run, 1000);
      }
    };
    run();
    return () => { alive = false; clearTimeout(timer); };
  }, [selectedId, refreshTick]);

  const counts = useMemo(() => ({ all: jobs.length, active: jobs.filter(isActiveJob).length, done: jobs.filter((j) => j.state === 'done').length, failed: jobs.filter((j) => j.state === 'failed').length }), [jobs]);
  // Warn before closing/reloading the app while any job (transcribe or re-split) is running.
  const hasActiveJob = counts.active > 0;
  useEffect(() => {
    if (!hasActiveJob) return undefined;
    const warn = (/** @type {BeforeUnloadEvent} */ e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasActiveJob]);
  const envState = useMemo(() => {
    if (!env) return null;
    // ffmpeg decodes audio for every job (cloud included), so a missing ffmpeg always matters.
    if (env.ffmpeg && env.ffmpeg.ok === false) return { kind: 'bad', to: 'general', text: t('env.ffmpegMissing') };
    // The local worker is irrelevant while a cloud engine is selected — don't show its state at all.
    const active = providers.find((p) => p.id === draft.provider);
    if (active?.cloud) return null;
    if (env.engine && /fail|error|crash/i.test(String(env.engine.state))) return { kind: 'bad', to: 'engines', text: t('env.engineError') };
    const state = String(env.engine?.state ?? 'stopped');
    if (state === 'ready') {
      return env.engine?.busy
        ? { kind: 'busy', to: 'engines', text: t('env.busy') }
        : { kind: 'ok', to: 'engines', text: t('env.ready') };
    }
    if (state === 'starting') return { kind: 'busy', to: 'engines', text: t('env.starting'), hint: t('settings.env.engine.idleHint') };
    return { kind: 'neutral', to: 'engines', text: t('env.idle'), hint: t('settings.env.engine.idleHint') };
  }, [env, providers, draft.provider]);

  const toTop = () => { const el = mainRef.current; if (!el) return; if (typeof el.scrollTo === 'function') el.scrollTo({ top: 0 }); else el.scrollTop = 0; };
  const select = (id) => { setSelectedId(id); toTop(); };
  const goHome = () => { setSelectedId(null); toTop(); };
  const openSettings = (section = 'general') => { setSettingsSection(section); setTab('settings'); };

  const pickFile = useCallback((file) => {
    if (!ACCEPTED.test(file.name)) { notify(t('home.unsupported', { name: file.name }), 'error'); return; }
    const limit = Number(config?.uploadMaxBytes) || 0;
    if (limit && file.size > limit) { notify(t('home.tooLarge', { n: bytes(limit) }), 'error'); return; }
    setDraft((d) => ({ ...d, file }));
  }, [config, notify]);

  const cancelUpload = useCallback(() => uploadAbort.current?.abort(), []);

  const start = async () => {
    const { file, provider } = draft;
    if (!file || !provider || uploading != null) return;
    const info = providers.find((p) => p.id === provider);
    if (CLOUD_PROVIDERS.includes(provider) && relayFor(info, config, env) === 'none') { notify(t('home.needRelay', { name: t(`engine.${provider}`) }), 'error'); return; }
    if (CLOUD_PROVIDERS.includes(provider) && !draft.acked && !draft.agree) { notify(t('home.needConsent'), 'error'); return; }
    setUploading({ phase: 'upload', p: 0 });
    const abort = new AbortController();
    uploadAbort.current = abort;
    // Only jump to the finished job when the user is still sitting on the workbench; if they went
    // elsewhere during a long upload the job reaches them through the library poller instead.
    const wasHome = !viewRef.current.selectedId && viewRef.current.tab === 'library';
    try {
      const up = await api.upload(file, (p) => setUploading({ phase: 'upload', p }), { signal: abort.signal });
      const options = { provider, language: draft.language || undefined, diarization: draft.diarization, speakerCount: draft.speakers || undefined };
      if (provider === 'paraformer' && draft.useHotwords && draft.hotwords?.trim()) options.hotwords = draft.hotwords.trim();
      if (CLOUD_PROVIDERS.includes(provider)) { options.cloudConsent = true; if (!draft.acked) rememberCloudAck(provider); }
      // Transfer done — the job can no longer be cancelled from here; stop advertising a cancel.
      setUploading({ phase: 'submit', p: 1 });
      const r = await api.submit({ type: 'upload', uploadId: up.uploadId, name: file.name }, options);
      setDraft((d) => ({ ...d, file: null, agree: false, acked: cloudAcked(provider) }));
      refreshJobs(); // idle polling runs every 5s — without this the new job sits invisible in the list
      if (wasHome) select(r.job.id);
      notify(t('home.submitted'), 'ok');
    } catch (err) {
      // Cancelling is the user's own action, not a failure to report.
      if (err?.code !== 'upload/cancelled') fail(err);
    } finally { uploadAbort.current = null; setUploading(null); }
  };

  const refreshJobs = useCallback(() => loadJobs().catch(() => { /* next poll recovers */ }), [loadJobs]);
    const cancel = async (id) => { try { await api.cancel(id); refreshJobs(); } catch (err) { fail(err); } };
  const retry = async (id) => { try { const r = await api.retry(id); if (id === selectedId) { setJob(r.job); setRefreshTick((x) => x + 1); } } catch (err) { fail(err); } };
  const remove = async (id) => {
    setConfirmRemove(null);
    try { await api.remove(id); if (id === selectedId) setSelectedId(null); refreshJobs(); } catch (err) { fail(err); }
  };
  /** Swap the job from a speaker-mutating PATCH response, then land the transcript snapshot it
   *  embeds. Guarded on the job still being selected, before the fetch (skip the request and its
   *  transcript round-trip entirely) and again before the writes: if the user switched away while
   *  the request was in flight, landing the old job/transcript here would clobber the view they
   *  switched to (same guard as retry/remove). */
  const applyTranscriptUpdate = async (doFetch) => {
    const id = job.id;
    if (viewRef.current.selectedId !== id) return;
    const r = await doFetch();
    if (viewRef.current.selectedId !== id) return;
    setJob(r.job ?? r); setTranscript(r.transcript ?? await api.transcriptJson(id));
  };
  const rename = async (speakerId, name) => {
    const names = { ...(job?.speakerNames ?? {}) };
    if (name) names[speakerId] = name; else delete names[speakerId];
    try { await applyTranscriptUpdate(() => api.renameSpeakers(job.id, names)); } catch (err) { fail(err); }
  };
  // Per-sentence speaker correction ("this sentence (and the rest) is speaker X").
  const reassign = async (changes) => {
    // rethrow so split-confirm can tell failure from success (a failed split must not arm "merge
    // back" — the undo would otherwise merge two unrelated adjacent segments).
    try { await applyTranscriptUpdate(() => api.setSegmentSpeakers(job.id, changes)); } catch (err) { fail(err); throw err; }
  };
  const rediarize = async (params) => {
    setBusy(true);
    // 202 fire-and-forget: do NOT overwrite `job` with the ack payload; the poller picks up the diarizing state.
    try { await api.rediarize(job.id, params); setRefreshTick((x) => x + 1); notify(t('job.rediarizeQueued'), 'ok'); }
    catch (err) { fail(err); throw err; } finally { setBusy(false); }
  };

  const onDragEnter = (e) => { if (!e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); dragDepth.current += 1; setDragging(true); };
  const onDragOver = (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } };
  const onDragLeave = () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false); };
  const onDrop = (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault(); dragDepth.current = 0; setDragging(false);
    if (tab !== 'library') setTab('library');
    setSelectedId(null);
    pickFile(f);
  };

  let view;
  if (!job) {
    view = <Home jobs={jobs} config={config} providers={providers} env={env} draft={draft} setDraft={setDraft} uploading={uploading}
      onPickFile={pickFile} onStart={start} onOpen={select} onCancel={cancel} onCancelUpload={cancelUpload} onSettings={(section) => openSettings(section ?? 'engines')} />;
  } else {
    const showTranscript = Boolean(transcript) && hasTranscript(job) && (job.state === 'done' || viewFailedResult);
    if (showTranscript) {
      view = <Transcript key={job.id} job={job} transcript={transcript} diarDefault={config?.diarization} onCancelJob={cancel} onBack={goHome} onRename={rename} onReassign={reassign} onRediarize={rediarize} onRetry={() => retry(job.id)} onRemove={() => setConfirmRemove(job)} notify={notify} busy={busy} />;
    } else if (job.state === 'done') {
      view = transcriptError ? (
        <div className="stt-loading">
          <Icon name="alert" size={16} strokeWidth={2} />
          <span>{t('job.transcriptLoadFailed')}</span>
          <Button icon="refresh" onClick={() => { setTranscriptError(false); setRefreshTick((x) => x + 1); }}>{t('job.transcriptReload')}</Button>
        </div>
      ) : <div className="stt-loading"><Spinner size={18} /><span>{t('job.loading')}</span></div>;
    } else if (job.state === 'failed' || job.state === 'cancelled') {
      view = <Failed job={job} onRetry={() => retry(job.id)} onRemove={() => setConfirmRemove(job)} onBack={goHome}
        resultAvailable={Boolean(job.result && transcript)} onOpenResult={() => setViewFailedResult(true)} />;
    } else {
      view = <Progress job={job} onCancel={() => cancel(job.id)} />;
    }
  }

  return (
    <div className="stt-root" onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      <div className="stt-drag" data-window-drag />
      <header className="stt-top">
        <div className="stt-brand" data-window-drag>
          <span className="stt-brand-mark"><Icon name="mic" size={15} strokeWidth={2} /></span>
          <span className="stt-brand-name">{t('app.title')}</span>
        </div>
        <div className="stt-tabs" role="tablist" aria-label={t('app.tabs')} onKeyDown={onTablistKeyDown}>
          {TABS.map(([id, icon, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} className={cx('stt-tab', tab === id && 'is-on')} onClick={() => setTab(id)}>
              <Icon name={icon} size={15} /><span>{label()}</span>
            </button>
          ))}
        </div>
        <div className="stt-top-end">
          {/* Engine badge is a workbench concern; the settings panes carry their own status pills. */}
          {envState && tab !== 'settings' ? (
            <button type="button" className="stt-env" onClick={() => openSettings(envState.to ?? 'general')} title={envState.hint ?? envState.text}>
              <Pill kind={envState.kind} dot>{envState.text}</Pill>
            </button>
          ) : null}
          {tab === 'library' ? <Button variant="primary" icon="plus" onClick={goHome}>{t('home.new')}</Button> : null}
        </div>
      </header>

      {tab === 'settings' ? (
        <Settings section={settingsSection} onSection={setSettingsSection} env={env} config={config} providers={providers} notify={notify} onClose={() => setTab('library')} onSaved={async () => { try { await loadLibrary(); } catch { /* the host plugin is restarting; the next poll retries */ } }} />
      ) : (
        <div className="stt-body">
          <Side jobs={jobs} counts={counts} filter={filter} setFilter={setFilter} selectedId={selectedId} onSelect={select} onCancel={cancel} onRetry={retry} onRemove={(id) => setConfirmRemove(jobs.find((j) => j.id === id) ?? { id })} />
          <main className="stt-main" ref={mainRef}>{view}</main>
        </div>
      )}

      {dragging && tab === 'library' ? (
        <div className="stt-drop-overlay"><div className="stt-drop-overlay-card"><Icon name="upload" size={26} strokeWidth={1.6} /><span>{t('home.dropOverlay')}</span></div></div>
      ) : null}

      {toast ? <Toast toast={toast} /> : null}
      {confirmRemove ? (
        <Dialog title={t('job.delete')} onClose={() => setConfirmRemove(null)} width={440}
          foot={<>
            <Button onClick={() => setConfirmRemove(null)}>{t('common.cancel')}</Button>
            <Button variant="danger" icon="trash" onClick={() => remove(confirmRemove.id)}>{t('job.deleteConfirm')}</Button>
          </>}>
          <p className="stt-dialog-desc">{t('job.deleteDesc', { name: confirmRemove.input?.name || confirmRemove.id })}</p>
        </Dialog>
      ) : null}
    </div>
  );
}
