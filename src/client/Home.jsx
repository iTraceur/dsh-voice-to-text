// Workbench: masthead + composer, the running strip, and the stage / failure cards shown while a job is selected.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { t } from './i18n.js';
import { CLOUD_PROVIDERS, OUTPUT_FORMATS } from '../shared/index.js';
import { Button, Callout, Chips, Field, HitOverlay, Icon, IconButton, Meter, NumberInput, SectionLabel, Select, Spinner, Toggle, bytes, clock, cx, dateLong, stamp, engineLabel} from './components.jsx';
import { languageOptions } from './Transcript.jsx';

export function humanDuration(sec) {
  const s = Math.round(Number(sec) || 0);
  if (s < 60) return t('dur.s', { s });
  const h = Math.floor(s / 3600); const m = Math.round((s % 3600) / 60);
  if (!h) return t('dur.m', { m });
  return t('dur.hm', { h, m });
}

/** Per-vendor acknowledgement that audio may be uploaded to it (browser-local, survives reloads). */
const ACK_KEY = (/** @type {string} */ id) => `dsh-voice-to-text.cloud-ok.${id}`;
export function cloudAcked(/** @type {string} */ id) { try { return globalThis.localStorage?.getItem(ACK_KEY(id)) === '1'; } catch { return false; } }
export function rememberCloudAck(/** @type {string} */ id) { try { globalThis.localStorage?.setItem(ACK_KEY(id), '1'); } catch { /* no storage: ask again next time */ } }

/** How an uploaded file reaches the vendor: directly, through the user's own bucket, through Alibaba's temporary OSS, or not at all. */
export function relayFor(provider, config, env) {
  if (!provider?.cloud || !String(provider.input ?? '').includes('url')) return 'direct';
  // The Host knows whether a relay is really usable (keys included); without that answer fall back to the saved shape.
  const sc = config?.storage ?? {};
  const own = typeof env?.storage === 'boolean' ? env.storage : Boolean(sc.enabled && sc.endpoint && sc.bucket);
  if (own) return 'own';
  if (provider.id !== 'dashscope') return 'none';
  return env?.aliyunTemp === false ? 'none' : 'aliyun';
}

const CLOUD_ORDER = ['dashscope', 'xfyun', 'volcengine', 'openai'];

const PROVIDER_ICON = { local: 'cpu', paraformer: 'cpu', openai: 'cloud', dashscope: 'cloud', volcengine: 'cloud', xfyun: 'cloud' };
export const providerIcon = (id) => PROVIDER_ICON[id] ?? 'wave';

/* ───────────────────── masthead ───────────────────── */
function RecentCard({ job, onOpen }) {
  const [text, setText] = useState('');
  useEffect(() => {
    let alive = true; setText('');
    api.transcriptJson(job.id).then((tr) => { if (alive) setText((tr?.segments ?? []).slice(0, 6).map((s) => s.text).join('').slice(0, 170)); }).catch(() => {});
    return () => { alive = false; };
  }, [job.id, job.updatedAt]);
  return (
    <button type="button" className="stt-recent" onClick={onOpen}>
      <div className="stt-kicker">{t('home.recent')}</div>
      <div className="stt-recent-title">{job.input?.name || job.id}</div>
      <p className={cx('stt-recent-excerpt', !text && 'is-empty')}>{text || t('home.recentEmpty')}</p>
      <div className="stt-recent-foot">
        <span>{t('home.recentMeta', { d: clock(job.result?.durationSeconds), n: job.result?.speakers ?? 0 })}</span>
        <span className="stt-recent-open">{t('home.open')}<Icon name="arrow-right" size={14} /></span>
      </div>
    </button>
  );
}

function Masthead({ jobs, onOpen }) {
  const latest = useMemo(() => jobs.find((j) => j.state === 'done' && j.result?.outputs?.length), [jobs]);
  const total = useMemo(() => jobs.reduce((acc, j) => acc + (Number(j.result?.durationSeconds) || 0), 0), [jobs]);
  const now = new Date();
  return (
    <header className="stt-masthead">
      <div className="stt-mast-copy">
        <div className="stt-kicker">{t('home.kicker')}</div>
        <h1 className="stt-display">{t('home.title')}</h1>
        <p className="stt-lede">{t('home.lede')}</p>
        <div className="stt-dateline">
          <span>{dateLine(now)}</span>
          <span aria-hidden="true">·</span>
          <span>{t('home.stats', { n: jobs.length, d: humanDuration(total) })}</span>
        </div>
      </div>
      {latest ? <RecentCard job={latest} onOpen={() => onOpen(latest.id)} /> : null}
    </header>
  );
}

function dateLine(d) {
  return `${dateLong(d.getTime())} ${t(`date.weekday.${d.getDay()}`)}`;
}

/* ───────────────────── running strip ───────────────────── */
function ActiveStrip({ jobs, onOpen, onCancel }) {
  return (
    <section className="stt-active" aria-label={t('home.running')}>
      {jobs.map((job) => (
        <div key={job.id} className="stt-active-card">
          {/* Cover carries the open semantics; the cancel button stays a sibling, not a descendant. */}
          <HitOverlay label={job.input?.name || job.id} onActivate={() => onOpen(job.id)} />
          {/* Same spinning mark as the task list / stage card (Icon refresh + .is-spin). */}
          <span className="stt-active-glyph"><Icon name="refresh" size={16} strokeWidth={2} className="is-spin" /></span>
          <div className="stt-active-main">
            <div className="stt-active-title">{job.input?.name || job.id}</div>
            <div className="stt-active-meta"><span>{t(`phase.${job.progress?.phase ?? 'queued'}`)}</span><span className="stt-active-pct">{Math.round(pct(job))}%</span></div>
            <Meter value={pct(job)} className="is-thin" />
          </div>
          <IconButton icon="x" label={t('job.cancel')} onClick={(e) => { e.stopPropagation(); onCancel(job.id); }} />
        </div>
      ))}
    </section>
  );
}

export function pct(job) {
  const p = job?.progress?.percent;
  if (p == null || !Number.isFinite(Number(p))) return 0;
  return Number(p) <= 1 ? Math.round(Number(p) * 100) : Math.round(Number(p));
}

/* ───────────────────── composer ───────────────────── */
const CLOUD_RANK = (/** @type {string} */ id) => { const i = CLOUD_ORDER.indexOf(id); return i < 0 ? CLOUD_ORDER.length : i; };
/** Local engines first, then the cloud engines in the order the settings page shows them. */
const rank = (/** @type {any} */ p) => (p.cloud ? CLOUD_ORDER.length + CLOUD_RANK(p.id) : 0);
function EngineGroup({ title, items, value, onChange }) {
  if (items.length === 0) return null;
  return (
    <div className="stt-engine-group">
      <div className="stt-engine-group-label">{title}</div>
      <div className="stt-engines" role="radiogroup" aria-label={title}>
        {items.map((p) => {
          const on = p.id === value;
          const unready = Boolean(p.cloud) && !p.credentials?.configured;
          return (
            <button key={p.id} type="button" role="radio" aria-checked={on} className={cx('stt-engine', on && 'is-on')} onClick={() => onChange(p.id)}>
              <span className="stt-engine-top"><i className={cx('stt-dot', unready ? 'is-warn' : 'is-ok')} />{p.cloud ? t('home.cloud') : t('home.local')}</span>
              <span className="stt-engine-name">{t(`engine.${p.id}`)}</span>
              <span className="stt-engine-desc">{unready ? t('home.needCredentials') : t(`engine.${p.id}.desc`)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
function EngineGrid({ providers, value, onChange }) {
  const sorted = [...(providers ?? [])].sort((a, b) => rank(a) - rank(b));
  return (
    <div className="stt-engine-groups">
      <EngineGroup title={t('home.local')} items={sorted.filter((p) => !p.cloud)} value={value} onChange={onChange} />
      <EngineGroup title={t('home.cloud')} items={sorted.filter((p) => p.cloud)} value={value} onChange={onChange} />
    </div>
  );
}

function Composer({ draft, setDraft, providers, config, env, uploading, onPickFile, onStart, onSettings, onCancelUpload }) {
  const inputRef = useRef(null);
  const [drag, setDrag] = useState(false);
  const provider = providers.find((p) => p.id === draft.provider);
  const isPara = draft.provider === 'paraformer';
  const noDiar = draft.provider === 'openai'; // every other engine diarizes (locally or at the vendor)
  const cloud = CLOUD_PROVIDERS.includes(draft.provider);
  const limit = config?.uploadMaxBytes;
  const unready = cloud && !provider?.credentials?.configured;
  const relay = relayFor(provider, config, env);
  // The upload acknowledgement is per vendor and remembered; switching engines always starts unchecked.
  useEffect(() => { setDraft((d) => ({ ...d, agree: false, acked: cloudAcked(d.provider) })); }, [draft.provider]); // eslint-disable-line react-hooks/exhaustive-deps

  const onDrop = (e) => { e.preventDefault(); e.stopPropagation(); setDrag(false); const f = e.dataTransfer?.files?.[0]; if (f) onPickFile(f); };
  const accept = '.wav,.mp3,.m4a,.aac,.flac,.ogg,.oga,.opus,.wma,.amr,.aiff,.aif,.mp4,.mov,.mkv,.webm,.mp2,.m4b,.m4v,.wv,.ac3,.ts';

  return (
    <section className="stt-composer" aria-label={t('home.new')}>
      <div className="stt-comp-grid">
        <div className="stt-comp-cell">
          <SectionLabel aside={t('home.step.file')}>{t('home.file')}</SectionLabel>
          <div className={cx('stt-drop', drag && 'is-drag', draft.file && 'has-file')}
            onDragOver={(e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); setDrag(true); } }}
            onDragLeave={() => setDrag(false)} onDrop={onDrop}>
            {draft.file ? (
              <div className="stt-file">
                <span className="stt-file-glyph"><Icon name="file-audio" size={20} /></span>
                <div className="stt-file-main">
                  <div className="stt-file-name" title={draft.file.name}>{draft.file.name}</div>
                  <div className="stt-file-meta">{bytes(draft.file.size)}{uploading ? <><span aria-hidden="true"> · </span>{t('home.uploading', { p: Math.round(uploading.p * 100) })}</> : null}</div>
                  {uploading != null ? <Meter value={uploading.p * 100} className="is-thin" /> : null}
                </div>
                {!uploading ? <IconButton icon="x" label={t('home.removeFile')} onClick={(e) => { e.stopPropagation(); setDraft((d) => ({ ...d, file: null })); }} /> : null}
              </div>
            ) : (
              <button type="button" className="stt-drop-btn" onClick={() => inputRef.current?.click()}>
                <span className="stt-drop-glyph"><Icon name="upload" size={22} strokeWidth={1.6} /></span>
                <span className="stt-drop-title">{t('home.dropTitle')}</span>
                <span className="stt-drop-hint">{t('home.dropHint', { n: limit ? bytes(limit) : '2 GB' })}</span>
              </button>
            )}
            <input ref={inputRef} type="file" hidden accept={accept} onChange={(e) => { const f = e.target.files?.[0]; if (f) onPickFile(f); e.target.value = ''; }} />
          </div>
        </div>

        <div className="stt-comp-cell">
          <SectionLabel aside={t('home.step.engine')}>{t('home.engine')}</SectionLabel>
          <EngineGrid providers={providers} value={draft.provider} onChange={(id) => setDraft((d) => ({ ...d, provider: id }))} />
          {unready ? (
            <div className="stt-engine-warn">
              <span>{t('home.needCredentialsFor', { name: provider?.label ?? draft.provider })}</span>
              <button type="button" className="stt-link" onClick={onSettings}>{t('home.goSettings')}</button>
            </div>
          ) : null}
        </div>

        <div className="stt-comp-cell">
          <SectionLabel aside={t('home.step.options')}>{t('home.options')}</SectionLabel>
          <div className="stt-opt-rows">
            {!isPara ? (
              <Field label={t('option.language')}><Select value={draft.language} onChange={(v) => setDraft((d) => ({ ...d, language: v }))} options={languageOptions()} ariaLabel={t('option.language')} /></Field>
            ) : <Field label={t('option.language')}><span className="stt-static">{t('home.paraLanguage')}</span></Field> }
            {!noDiar ? (
              <div className="stt-opt-pair">
                <Field label={t('option.diarization')} help={t('option.diarization.help')} className="stt-field-compact"><Toggle on={draft.diarization} onChange={(v) => setDraft((d) => ({ ...d, diarization: v }))} /></Field>
                {draft.diarization ? <Field label={t('option.speakers')} help={t('option.speakers.help')}><NumberInput value={draft.speakers} onChange={(v) => setDraft((d) => ({ ...d, speakers: v }))} min={1} max={50} placeholder={t('option.speakers.auto')} /></Field> : null}
              </div>
            ) : null}
            <Field label={t('option.formats')} className="is-wide"><Chips multiple value={draft.formats} onChange={(v) => setDraft((d) => ({ ...d, formats: v.length ? v : ['md'] }))} options={OUTPUT_FORMATS.map((f) => ({ value: f, label: t(`format.${f}.label`) }))} ariaLabel={t('option.formats')} size="sm" /></Field>
          </div>
          {isPara ? (
            <Field label={t('option.hotwords')} help={t('option.hotwords.help')} className="is-wide">
              <input className="stt-input" value={draft.hotwords ?? ''} placeholder={t('option.hotwords.placeholder')} aria-label={t('option.hotwords')} onChange={(e) => setDraft((d) => ({ ...d, hotwords: e.target.value }))} />
            </Field>
          ) : null}
        </div>
      </div>

      {cloud ? (
        <div className="stt-comp-consent">
          <Callout kind={relay === 'none' ? 'warn' : 'info'} icon="cloud">
            <strong>{t('home.consentTitle', { name: t(`engine.${draft.provider}`) })}</strong>
            <span>{t(`home.consentRoute.${relay}`, { name: t(`engine.${draft.provider}`) })}</span>
            {relay === 'none' ? <button type="button" className="stt-link" onClick={() => onSettings('storage')}>{t('home.goRelay')}</button> : null}
            {!(draft.acked || relay === 'none') ? (
              <label className="stt-consent-check">
                <input type="checkbox" checked={Boolean(draft.agree)} onChange={(e) => setDraft((d) => ({ ...d, agree: e.target.checked }))} />
                <span>{t('home.consentAgree')}</span>
              </label>
            ) : null}
          </Callout>
        </div>
      ) : null}

      <footer className="stt-comp-foot">
        <span className="stt-comp-hint"><Icon name="terminal" size={14} />{t('home.agentHint')}</span>
        <div className="stt-comp-actions">
          {draft.file && uploading == null ? <Button onClick={() => setDraft((d) => ({ ...d, file: null }))}>{t('common.cancel')}</Button> : null}
          {/* Submitting can no longer be cancelled (the transfer is done) — no fake cancel button. */}
          {uploading?.phase === 'upload' ? <Button onClick={onCancelUpload}>{t('common.cancelUpload')}</Button> : null}
          <Button variant="primary" size="lg" icon="wave" onClick={onStart} disabled={!draft.file || uploading != null}>
            {uploading != null ? <Spinner /> : null}
            {uploading == null ? t('home.start') : uploading.phase === 'submit' ? t('common.submitting') : t('home.uploading', { p: Math.round(uploading.p * 100) })}
          </Button>
        </div>
      </footer>
    </section>
  );
}

/* ───────────────────── first-run guide ───────────────────── */
function Steps() {
  const steps = [[t('steps.1.title'), t('steps.1.desc')], [t('steps.2.title'), t('steps.2.desc')], [t('steps.3.title'), t('steps.3.desc')]];
  return (
    <section className="stt-steps" aria-label={t('steps.title')}>
      {steps.map(([title, desc], i) => (
        <div key={i} className="stt-step"><span className="stt-num">{`0${i + 1}`}</span><div><div className="stt-step-title">{title}</div><p className="stt-step-desc">{desc}</p></div></div>
      ))}
    </section>
  );
}

export function Home({ jobs, config, providers, env, draft, setDraft, uploading, onPickFile, onStart, onOpen, onCancel, onCancelUpload, onSettings }) {
  const running = jobs.filter((j) => j.state === 'queued' || (j.progress?.percent != null && j.state !== 'done' && j.state !== 'failed' && j.state !== 'cancelled'));
  return (
    <div className="stt-home">
      <Masthead jobs={jobs} onOpen={onOpen} />
      {running.length ? <ActiveStrip jobs={running} onOpen={onOpen} onCancel={onCancel} /> : null}
      <Composer draft={draft} setDraft={setDraft} providers={providers} config={config} env={env} uploading={uploading} onPickFile={onPickFile} onStart={onStart} onSettings={onSettings} onCancelUpload={onCancelUpload} />
      {jobs.length === 0 ? <Steps /> : null}
    </div>
  );
}

/* ───────────────────── stage card (job in flight) ───────────────────── */
export function Progress({ job, onCancel }) {
  const cloud = CLOUD_PROVIDERS.includes(job.provider);
  const phase = job.progress?.phase ?? 'queued';
  // A re-split (host rediarize) runs on an already-finished job and drives state=diarizing again;
  // the host's explicit rediarizing flag marks it. It queues (phase=queued) before a slot frees,
  // then runs (phase=diarizing) — show just that one step instead of the full transcription pipeline.
  const rediar = Boolean(job.rediarizing);
  const diar = rediar || (!cloud && job.request?.diarization !== false);
  const phases = useMemo(() => rediar ? ['diarizing'] : ['probing', 'decoding', ...(cloud ? ['uploading'] : []), ...(diar ? ['diarizing'] : []), 'transcribing', 'merging', 'exporting'], [cloud, diar, rediar]);
  // Model downloads happen inside a step: recognition models belong to transcribing, the rest to diarizing.
  const asrDownload = /whisper|paraformer|punct/i.test(job.progress?.model ?? '');
  const cur = phase === 'queued' ? -1 : phase === 'downloading' ? Math.max(0, phases.indexOf(diar && !asrDownload ? 'diarizing' : 'transcribing')) : phases.indexOf(phase);
  const started = job.timings?.startedAt ?? job.timings?.queuedAt ?? job.createdAt;
  const ended = job.timings?.finishedAt;
  const elapsed = ended ? (new Date(ended) - new Date(started)) / 1000 : (Date.now() - new Date(started)) / 1000;
  const p = pct(job);
  const dl = job.progress?.file && job.progress?.totalBytes ? job.progress : null;

  return (
    <div className="stt-stage-wrap">
      <section className="stt-stage" aria-live="polite">
        <div className="stt-kicker">{t(`phase.${phase}`)} · {p}%</div>
        <h1 className="stt-display is-sm">{job.input?.name || job.id}</h1>
        <div className="stt-meta">
          <span>{engineLabel(job, t)}</span>
          <span>{t('stage.elapsed', { t: clock(elapsed) })}</span>
        </div>
        <div className="stt-stage-meter"><Meter value={Math.max(3, p)} /><span className="stt-stage-pct">{p}<small>%</small></span></div>

        <ol className="stt-steps-line">
          {phases.map((id, i) => (
            <li key={id} className={cx('stt-step-line', i < cur && 'is-done', i === cur && 'is-active')}>
              <span className="stt-step-node">{i < cur ? <Icon name="check" size={12} strokeWidth={2.4} /> : i === cur ? <Icon name="refresh" size={13} strokeWidth={2} className="is-spin" /> : null}</span>
              <span className="stt-step-label">{t(`phase.${id}`)}</span>
            </li>
          ))}
        </ol>

        <div className="stt-stage-detail">
          {dl ? (
            <>
              <span>{t('stage.downloading', { file: dl.file })}</span>
              <span>{bytes(dl.downloadedBytes)} / {bytes(dl.totalBytes)}</span>
              <Meter value={(dl.downloadedBytes / dl.totalBytes) * 100} className="is-thin" />
              <span className="stt-stage-hint">{t('phase.downloading.hint')}</span>
            </>
          ) : null}
          {phase === 'transcribing' && job.progress?.unitTotal ? <span>{t('stage.units', { n: job.progress.unit, total: job.progress.unitTotal })}</span> : null}
          {phase === 'transcribing' && job.provider === 'paraformer' ? <span>{t('stage.punctuating')}</span> : null}
          {phase === 'queued' ? <span>{t('stage.queued')}</span> : null}
          {!dl && !(phase === 'transcribing') && phase !== 'queued' ? <span>{t(`phase.${phase}.hint`)}</span> : null}
        </div>

        <div className="stt-stage-actions">
          <Button icon="x" onClick={onCancel}>{t('job.cancel')}</Button>
        </div>
      </section>
    </div>
  );
}

/* ───────────────────── failure card ───────────────────── */
export function Failed({ job, onRetry, onRemove, onBack, resultAvailable, onOpenResult }) {
  const cancelled = job.state === 'cancelled';
  const code = job.error?.code ?? (cancelled ? 'job/cancelled' : 'internal');
  const hint = t(`error.hint.${code}`);
  const details = job.error?.details ? (typeof job.error.details === 'string' ? job.error.details : JSON.stringify(job.error.details, null, 2)) : '';
  return (
    <div className="stt-stage-wrap">
      <section className={cx('stt-stage', 'is-failed', cancelled && 'is-cancelled')}>
        <span className="stt-fail-glyph"><Icon name={cancelled ? 'minus' : 'alert'} size={22} strokeWidth={1.6} /></span>
        <div className={cx('stt-kicker', !cancelled && 'is-bad')}>{cancelled ? t('stage.cancelled') : t('stage.failed', { code })}</div>
        <h1 className="stt-display is-sm">{job.error?.message || t('stage.cancelledTitle')}</h1>
        <div className="stt-meta"><span>{job.input?.name || job.id}</span>{job.input?.size ? <span>{bytes(job.input.size)}</span> : null}<span>{stamp(job.updatedAt)}</span></div>
        {hint !== `error.hint.${code}` ? <p className="stt-fail-hint">{hint}</p> : null}
        {resultAvailable && onOpenResult ? <p className="stt-fail-hint"><button type="button" className="stt-link" onClick={onOpenResult}>{t('failed.viewTranscript')}</button></p> : null}
        {details ? <pre className="stt-fail-details">{details}</pre> : null}
        <div className="stt-stage-actions">
          <Button onClick={onBack} icon="arrow-left">{t('common.back')}</Button>
          <div className="stt-stage-actions-end">
            <Button variant="danger" icon="trash" onClick={onRemove}>{t('job.delete')}</Button>
            <Button variant="primary" icon="refresh" onClick={onRetry}>{t('job.retry')}</Button>
          </div>
        </div>
      </section>
    </div>
  );
}
