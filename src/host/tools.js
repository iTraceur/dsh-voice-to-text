/**
 * Agent tools (design §7.3). The rules the model must follow live in the parameter descriptions.
 * `transcribe_audio` blocks by default (polls the job) and returns a bounded summary; the full text is read with `get_transcript`.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { PROVIDER_IDS, PROVIDER_LABELS } from '../shared/constants.js';
import { extensionOf } from '../shared/format.js';
import { SttError } from './errors.js';

/** @typedef {import('@deepseek-ai/dsh-tools').ToolRunContext} ToolRunContext */

const text = (/** @type {unknown} */ v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }];
const jsonOutput = { schema: /** @type {const} */ ({ type: 'json' }), render: (_args, value) => text(value) };

/** @param {any} job */
export function summarizeJob(job) {
  const r = job.result ?? {};
  return {
    jobId: job.id, state: job.state, provider: job.provider, model: r.model ?? job.model,
    input: job.input?.name, durationSeconds: r.durationSeconds ?? job.progress?.durationSeconds ?? null,
    speakers: r.speakers ?? null, segments: r.segments ?? null, elapsedMs: r.elapsedMs ?? null,
    transcriptPath: r.transcriptPath ?? null, outputs: r.outputs ?? [],
    error: job.error ? { code: job.error.code, message: job.error.message } : null,
  };
}

/** @param {any} ctx @param {import('./service.js').SttService} service */
export function registerTools(ctx, service) {
  const tools = ctx.get('tools');
  if (!tools) { service.log('tools service unavailable; Agent tools not registered'); return; }

  ctx.effect(() => tools.register({
    name: 'transcribe_audio',
    description: 'Transcribe a recorded conversation into a speaker-separated transcript (逐字稿). Accepts a local audio/video file path or a public http(s) URL. '
      + 'By default the call blocks until the transcript is ready (about 0.3–1× the audio length locally) and returns a summary plus the output file paths; read the text itself with get_transcript. '
      + 'Cloud engines upload the audio to the named vendor: use them only when the user asked for that engine, and pass confirmCloudUpload=true once the user agreed to the upload. Models are downloaded automatically on first use.',
    parameters: {
      input: { type: 'string', required: true, description: 'Local file path (absolute, or relative to the workspace) of an audio/video recording, or a public http(s) URL (URL inputs only work with cloud engines).' },
      provider: { type: 'string', enum: PROVIDER_IDS, description: `ASR engine. One of: ${PROVIDER_IDS.map((id) => `${id} = ${PROVIDER_LABELS[id]}`).join('; ')}. Defaults to the plugin's configured default (local Whisper).` },
      model: { type: 'string', description: 'Engine model. For provider "whisper": tiny | base | small | medium | large-v3 (default small). For cloud engines: the vendor model id.' },
      language: { type: 'string', description: 'Spoken language hint (BCP-47 such as zh, en, ja). Omit to auto-detect.' },
      speakerCount: { type: 'integer', description: 'Number of speakers when known (1–10); omit for automatic estimation.' },
      hotwords: { type: 'array', items: { type: 'string' }, description: 'Names and terms likely to be misrecognised (Chinese only; local Paraformer engine).' },
      formats: { type: 'array', items: { type: 'string', enum: ['md', 'srt', 'json', 'txt'] }, description: 'Export formats. Default: the configured formats (Markdown).' },
      outputDir: { type: 'string', description: 'Directory for the transcript files. Default: the configured output directory.' },
      diarization: { type: 'boolean', description: 'Separate speakers (default true). Set false for a single-speaker transcript.' },
      confirmCloudUpload: { type: 'boolean', description: 'Required for cloud engines: true once the user agreed that this recording is uploaded to the vendor. The job is refused (provider/consent-required) without it.' },
      wait: { type: 'boolean', description: 'Wait for completion (default true). With false, return immediately with the jobId and poll with get_transcript.' },
      waitSeconds: { type: 'number', description: 'Maximum seconds to wait when wait=true (default 600). On timeout the job keeps running and the jobId is returned.' },
    },
    output: jsonOutput,
    timeoutMs: 3_600_000,
    async execute(args, exec) {
      const isUrl = /^https?:\/\//i.test(args.input);
      const source = isUrl ? { type: 'url', url: args.input } : { type: 'path', path: toAbsolute(args.input) };
      const options = {
        provider: args.provider, model: args.model, language: args.language,
        speakerCount: args.speakerCount, hotwords: args.hotwords?.length ? args.hotwords : undefined,
        formats: args.formats?.length ? args.formats : undefined, outputDir: args.outputDir ? toAbsolute(args.outputDir) : undefined,
        diarization: args.diarization,
        cloudConsent: args.confirmCloudUpload === true ? true : undefined,
      };
      for (const k of Object.keys(options)) if (options[/** @type {keyof typeof options} */ (k)] === undefined) delete options[/** @type {keyof typeof options} */ (k)];
      const job = await service.submit({ ...source, options });
      const rawWait = Number(args.waitSeconds ?? 600);
      const waitSeconds = Math.min(Math.max(1, Number.isFinite(rawWait) ? rawWait : 600), 3600); // a bogus waitSeconds must not become NaN → instant timeout
      const final = args.wait === false ? job : await service.wait(job.id, waitSeconds * 1000, exec.signal);
      const summary = summarizeJob(final);
      if (final.state === 'done') {
        summary.note = `Transcript ready. Call get_transcript with jobId "${job.id}" to read the text.`;
        summary.speakerNames = (await service.transcriptJson(job.id)).speakers.map((/** @type {any} */ s) => s.name);
      } else if (final.state === 'failed') summary.note = `The job failed (${final.error?.code}). ${final.error?.message ?? ''}`;
      else if (final.state === 'cancelled') summary.note = 'The job was cancelled.';
      else summary.note = `Still ${final.state} (${Math.round(final.progress?.percent ?? 0)}%). Poll with get_transcript(jobId: "${job.id}").`;
      return summary;
    },
  }), 'stt tool transcribe_audio');

  ctx.effect(() => tools.register({
    name: 'get_transcript',
    description: 'Read the transcript of a transcription job (or a transcript file written by one), as Markdown by default. Also reports progress while a job runs. '
      + 'Large transcripts are truncated to maxChars; read the file at transcriptPath for the rest.',
    parameters: {
      jobId: { type: 'string', description: 'Job id returned by transcribe_audio.' },
      path: { type: 'string', description: 'Path of a transcript file (.md/.txt/.srt/.json) written earlier, as an alternative to jobId.' },
      format: { type: 'string', enum: ['md', 'txt', 'srt', 'json'], description: 'Format to return (default md).' },
      maxChars: { type: 'number', description: 'Maximum characters to return (default 20000, cap 200000).' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const n = Number(args.maxChars ?? 20000);
      const maxChars = Math.min(Math.max(200, Number.isFinite(n) ? n : 20000), 200000); // NaN input → default, not an empty slice
      const format = args.format ?? 'md';
      if (!args.jobId && !args.path) throw new SttError('job/not-found', 'give jobId or path');
      if (!args.jobId) {
        const file = toAbsolute(/** @type {string} */ (args.path));
        // Strict extension whitelist, checked before reading: anything else is refused (no arbitrary file reads).
        const wanted = { '.md': 'md', '.txt': 'txt', '.srt': 'srt', '.json': 'json' }[extensionOf(file)] ?? null;
        if (!wanted) throw new SttError('upload/invalid-file', `not a transcript file (expected .md/.txt/.srt/.json): ${basename(file)}`);
        if (wanted !== format) throw new SttError('upload/invalid-file', `file is ${wanted}; ask for that format`);
        const body = await readFile(file, 'utf8');
        return { jobId: null, state: 'done', format, path: file, total: body.length, truncated: body.length > maxChars, text: body.slice(0, maxChars) };
      }
      const job = await service.get(args.jobId);
      if (job.state !== 'done') return { jobId: job.id, state: job.state, progress: job.progress, error: job.error, note: job.state === 'failed' ? 'The job failed; use transcribe_audio again to retry.' : 'Not finished yet; call again later.' };
      exec.signal.throwIfAborted();
      const full = await service.readTranscript(job.id, format);
      return { jobId: job.id, state: 'done', format, path: job.result.transcriptPath, speakers: job.result.speakers, total: full.length, truncated: full.length > maxChars, text: full.slice(0, maxChars) };
    },
  }), 'stt tool get_transcript');

  ctx.effect(() => tools.register({
    name: 'list_transcripts',
    description: 'List transcription jobs, newest first, with their state and output paths.',
    parameters: {
      limit: { type: 'number', description: 'Maximum jobs to return (default 20, cap 100).' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute(args) {
      const { jobs } = await service.list({ limit: Math.min(Math.max(1, Number(args.limit ?? 20)), 100) });
      return { total: jobs.length, jobs: jobs.map(summarizeJob) };
    },
  }), 'stt tool list_transcripts');

  ctx.effect(() => tools.register({
    name: 'cancel_transcription',
    description: 'Cancel a running or queued transcription job.',
    parameters: { jobId: { type: 'string', required: true, description: 'Job id returned by transcribe_audio.' } },
    output: jsonOutput,
    async execute(args) {
      const job = await service.cancel(args.jobId);
      return { jobId: job.id, state: job.state };
    },
  }), 'stt tool cancel_transcription');
}

/** Resolve a path the model gave (relative → workspace cwd). @param {string} p */
export function toAbsolute(p) {
  return isAbsolute(p) ? resolve(p) : resolve(process.cwd(), p);
}

/** Validate that a local input exists and looks like media. @param {string} p */
export async function assertMediaFile(p) {
  const s = await stat(p).catch(() => undefined);
  if (!s?.isFile()) throw new SttError('upload/invalid-file', `file not found: ${p}`);
  return { path: p, name: basename(p), size: s.size };
}

