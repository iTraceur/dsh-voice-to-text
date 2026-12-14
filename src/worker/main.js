/**
 * Local engine worker: a private child process that owns every sherpa-onnx model. It listens on an
 * ephemeral loopback port, prints `{"port":N}` once ready, and requires `Authorization: Bearer
 * <DSH_STT_WORKER_TOKEN>` on every request. Native inference blocks the event loop, so the Host
 * runs one worker per machine and streams ASR progress as NDJSON lines.
 *
 * Request bodies carry absolute model file paths chosen by the Host (from the model catalog):
 *   POST /ping
 *   POST /vad        { model, wavPath, threshold?, minSilence?, minSpeech?, maxSpeech? }
 *   POST /asr        { engine: 'whisper'|'paraformer', files, wavPath, language?, hotwords?, numThreads?, units, punctModel? }
 *   POST /diarize    { segModel, embModel, wavPath, numThreads?, numSpeakers?, threshold? }
 *   POST /embed      { embModel, wavPath, spans: [{ start, end }], numThreads? }
 *   POST /punctuate  { model, texts, numThreads? }
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readWav } from '../shared/wav.js';
import { groupWords, sentencesFromWords, stripRichTagTokens, syntheticTimestamps, withConfidence, wordsFromTokens, guessLanguage } from '../shared/align.js';
import { DEFAULT_DIARIZATION } from '../shared/models.js';
import { readJson } from '../shared/http.js';
import { cached, claim, hold, loadedKeys, releaseIfIdle, releaseModel, sweep, unclaim } from './cache.js';

const require = createRequire(import.meta.url);
const token = process.env.DSH_STT_WORKER_TOKEN;
const addon = require('sherpa-onnx-node/addon.js');
if (!token) { console.error('DSH_STT_WORKER_TOKEN is required'); process.exit(2); }

/** @type {any} */
let sherpa;
try {
  sherpa = require('sherpa-onnx-node');
} catch (e) {
  console.error(`cannot load sherpa-onnx-node: ${/** @type {Error} */ (e).message}`);
  process.exit(3);
}

// Model cache bookkeeping lives in ./cache.js; only the idle sweep timer stays here.
setInterval(() => sweep(), 60_000).unref();

const threads = (/** @type {number|undefined} */ n) => (n && n > 0 ? Math.floor(n) : 4);
const SAMPLE_RATE = 16000;

// ---------------------------------------------------------------- model builders

function buildVad(/** @type {string} */ model, /** @type {any} */ p) {
  return new sherpa.Vad({
    sileroVad: { model, threshold: p.threshold ?? 0.5, minSilenceDuration: p.minSilence ?? 0.5, minSpeechDuration: p.minSpeech ?? 0.25, maxSpeechDuration: p.maxSpeech ?? 15, windowSize: 512 },
    sampleRate: SAMPLE_RATE, numThreads: 1, provider: 'cpu', debug: 0,
  }, 60);
}

function buildWhisper(/** @type {{encoder: string, decoder: string, tokens: string}} */ files, /** @type {string} */ language, /** @type {number|undefined} */ numThreads) {
  return new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      whisper: { encoder: files.encoder, decoder: files.decoder, language: language || '', task: 'transcribe', tailPaddings: 0 },
      tokens: files.tokens, numThreads: threads(numThreads), provider: 'cpu', debug: 0,
    },
  });
}

/**
 * Build a paraformer recognizer and report whether the native build accepted the hotword fields
 * (only newer sherpa-onnx builds read them; older ones throw and we fall back to no hotwords).
 * @returns {{ recognizer: any, hotwordsApplied: boolean }}
 */
function buildParaformer(/** @type {{model: string, tokens: string}} */ files, /** @type {number|undefined} */ numThreads, /** @type {{file: string, modelingUnit: string, bpeVocab: string}|undefined} */ hot) {
  const base = { featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 }, modelConfig: { paraformer: { model: files.model }, tokens: files.tokens, numThreads: threads(numThreads), provider: 'cpu', debug: 0 } };
  if (!hot) return { recognizer: new sherpa.OfflineRecognizer(base), hotwordsApplied: false };
  const withHot = { ...base, modelConfig: { ...base.modelConfig, paraformer: { model: files.model, hotwordsFile: hot.file, modelingUnit: hot.modelingUnit, bpeVocab: hot.bpeVocab } } };
  try {
    return { recognizer: new sherpa.OfflineRecognizer(withHot), hotwordsApplied: true };
  } catch (err) {
    console.error(`[dsh-voice-to-text worker] hotwords rejected by this sherpa-onnx build; continuing without them (${err?.message ?? err})`);
    return { recognizer: new sherpa.OfflineRecognizer(base), hotwordsApplied: false };
  }
}

function buildPunctuator(/** @type {string} */ model, /** @type {number|undefined} */ numThreads) {
  return new sherpa.OfflinePunctuation({ model: { ctTransformer: model, numThreads: threads(numThreads), provider: 'cpu', debug: 0 } });
}

function buildSenseVoice(/** @type {{model: string, tokens: string}} */ files, /** @type {number|undefined} */ numThreads) {
  return new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      // An empty per-request language lets SenseVoice tag each slice itself (it emits a rich
      // language tag we strip); ITN keeps digits as "2024 年" instead of "二零二四年".
      senseVoice: { model: files.model, language: '', useInverseTextNormalization: 1 },
      tokens: files.tokens, numThreads: threads(numThreads), provider: 'cpu', debug: 0,
    },
  });
}

function buildDiarizer(/** @type {string} */ segModel, /** @type {string} */ embModel, /** @type {number|undefined} */ numThreads) {
  return new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: segModel }, numThreads: threads(numThreads), provider: 'cpu', debug: 0 },
    embedding: { model: embModel, numThreads: threads(numThreads), provider: 'cpu', debug: 0 },
    clustering: { threshold: 0.5 },
    minDurationOn: 0.3,
    minDurationOff: 0.5,
  });
}

function buildSpeakerEmbedder(/** @type {string} */ embModel, /** @type {number|undefined} */ numThreads) {
  return new sherpa.SpeakerEmbeddingExtractor({ model: embModel, numThreads: threads(numThreads), provider: 'cpu', debug: 0 });
}

// ---------------------------------------------------------------- handlers

// One job's request sequence (/diarize → /asr → /embed) decodes the same 16 kHz wav up to three
// times; remembering the last result skips re-reading a 1-hour recording's ~230 MB of samples.
// Capacity 1 + a byte admission cap: a job's requests run sequentially, so the slot always holds
// the current job's wav; a file beyond the cap (~2.3h at 16 kHz Float32) is used and dropped
// instead of pinning hundreds of MB for the rest of the worker's life.
const WAV_CACHE_MAX_BYTES = 512 * 1024 * 1024;
let lastWav;
async function loadWav(/** @type {string} */ wavPath) {
  if (lastWav?.path === wavPath) return lastWav.wav;
  const wav = await readWav(wavPath);
  if (wav.sampleRate !== SAMPLE_RATE) throw Object.assign(new Error(`expected 16 kHz WAV, got ${wav.sampleRate}`), { code: 'env/decode-failed' });
  lastWav = wav.samples.byteLength <= WAV_CACHE_MAX_BYTES ? { path: wavPath, wav } : undefined;
  return wav;
}

/** Run Silero VAD over the whole file, streaming coarse progress. @param {{ model: string, wavPath: string, threshold?: number, minSilence?: number, minSpeech?: number, maxSpeech?: number }} body */
async function handleVad(body, res) {
  const { samples, sampleRate } = await loadWav(body.wavPath);
  const vad = buildVad(body.model, body);
  try {
    const spans = [];
    const drain = () => {
      while (!vad.isEmpty()) {
        const seg = vad.front(false);
        vad.pop();
        const start = seg.start / sampleRate;
        spans.push({ start, end: start + seg.samples.length / sampleRate });
      }
    };
    const window = 512;
    const totalWindows = Math.ceil(samples.length / window);
    // Report ~100 progress lines regardless of length, and let pending socket events run every few
    // seconds of audio so a client disconnect is observed and the event loop stays responsive.
    const reportEvery = Math.max(1, Math.floor(totalWindows / 100));
    const yieldEvery = Math.max(1, Math.floor((4 * SAMPLE_RATE) / window));
    let w = 0;
    for (let i = 0; i < samples.length; i += window, w++) {
      vad.acceptWaveform(samples.subarray(i, i + window));
      drain();
      if (!res.destroyed && !res.writableEnded && (w % reportEvery === 0 || w + 1 === totalWindows)) {
        res.write(`${JSON.stringify({ type: 'progress', done: w + 1, total: totalWindows })}\n`);
      }
      if (w % yieldEvery === 0) {
        // The yield point is where a disconnect becomes observable: stop instead of grinding the
        // rest of the file for a client that is already gone (mirrors the ASR loops below).
        if (res.destroyed || res.req.socket?.destroyed) throw Object.assign(new Error('client disconnected'), { code: 'job/cancelled' });
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    vad.flush();
    drain();
    return { spans, durationSeconds: samples.length / sampleRate };
  } finally { releaseModel(vad); } // per-request instance, never shared: safe to release unconditionally
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   engine: 'whisper'|'paraformer', files: any, wavPath: string, language?: string,
 *   pinLanguage?: boolean,
 *   hotwords?: { file: string, modelingUnit: string, bpeVocab: string }, numThreads?: number,
 *   units: { start: number, end: number, sliceStart: number, sliceEnd: number, speaker?: string }[],
 *   punctModel?: string, chunkSeconds?: number,
 * }} body
 */
async function handleAsr(body, res) {
  const { samples, sampleRate } = await loadWav(body.wavPath);
  const slice = (/** @type {number} */ from, /** @type {number} */ to) => samples.subarray(Math.max(0, Math.floor(from * sampleRate)), Math.min(samples.length, Math.ceil(to * sampleRate)));
  const total = body.units.length;
  /** @type {any[]} */
  const results = [];
  /** The language the units were finally decoded in: the request, the pinned guess, or `auto`. @type {string} */
  let finalLanguage = '';
  /** Whether the paraformer's hotword fields were accepted by the native build. */
  let hotwordsApplied = false;
  /**
   * Shared CTC unit loop (paraformer / sensevoice): token timestamps → words → grouped chunks →
   * punctuated sentences. Streams per-unit progress and honours client cancellation.
   * @param {any} recognizer
   * @param {{ stripRichTags?: boolean, chunkSeconds?: number }} opts stripRichTags drops SenseVoice's <|…|> tokens
   * @param {any} punctuator optional CT-Transformer punctuator applied per chunk
   */
  const runCtcUnits = async (/** @type {any} */ recognizer, /** @type {{ stripRichTags?: boolean, chunkSeconds?: number }} */ opts, /** @type {any} */ punctuator) => {
    /** @type {any[]} */
    const out = [];
    for (let i = 0; i < body.units.length; i++) {
      // Let pending socket events run between units so a client disconnect is observed.
      await new Promise((resolve) => setImmediate(resolve));
      if (res.destroyed || res.req.socket?.destroyed) throw Object.assign(new Error('client disconnected'), { code: 'job/cancelled' });
      const u = body.units[i];
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate, samples: slice(u.sliceStart ?? u.start, u.sliceEnd ?? u.end) });
      recognizer.decode(stream);
      const r = recognizer.getResult(stream);
      // Timestamps are relative to the slice: shift them onto the recording's timeline. Some
      // sherpa-onnx builds return no timestamps at all (empty array), which used to collapse every
      // sentence onto the unit start — a 20s+ seek error. Fall back to distributing the tokens
      // evenly across the slice, so sentence times stay within a couple of seconds.
      const offset = u.sliceStart ?? u.start;
      let tokens = r.tokens ?? [];
      if (opts.stripRichTags) tokens = stripRichTagTokens(tokens);
      const real = r.timestamps ?? [];
      const realUsable = real.length >= tokens.length && real.some((x) => x > 0);
      const times = realUsable ? real : syntheticTimestamps(tokens, 0, (u.sliceEnd ?? u.end) - offset);
      const words = wordsFromTokens(tokens, times).map((w) => ({ ...w, s: w.s + offset, e: w.e + offset }));
      const chunkSeconds = opts.chunkSeconds ?? 15;
      for (const group of groupWords(words, { maxSeconds: chunkSeconds })) {
        const raw = group.map((w) => w.w).join('');
        const punctuated = punctuator ? punctuator.addPunct(raw) : raw;
        for (const s of sentencesFromWords(group, punctuated, { maxSeconds: chunkSeconds })) {
          out.push({ start: s.start, end: s.end, speaker: u.speaker, ...withConfidence(u), text: s.text, words: s.words, unit: i });
        }
      }
      res.write(`${JSON.stringify({ type: 'progress', done: i + 1, total })}\n`);
    }
    return out;
  };
  if (body.engine === 'whisper') {
    const requested = (body.language ?? '').trim().toLowerCase();
    // "" and "auto" both leave Whisper to detect the language itself for every unit.
    const auto = requested === '' || requested === 'auto';
    const keyFor = (/** @type {string} */ lang) => `whisper:${body.files.encoder}:${lang}`;
    // heldKeys stays live: force() appends to it so the sweep can never release a model this
    // request is still decoding with.
    const heldKeys = [keyFor(auto ? 'auto' : requested)];
    const release = hold(heldKeys);
    try {
      let recognizer = cached(heldKeys[0], () => buildWhisper(body.files, auto ? '' : requested, body.numThreads));
      // Whisper left on "auto" decides the language per unit, and short units of one recording are regularly
      // misread as a different language. The first unit with enough text pins the language for all units.
      // A forced language also makes the decoder more stable than its own detection, so the unit is decoded
      // again and a contradiction (pinned zh, English text) corrects the choice once.
      const pinning = auto && body.pinLanguage !== false;
      finalLanguage = auto ? 'auto' : requested;
      /** @type {string | undefined} */
      let forced = auto ? undefined : requested;
      let corrections = 0;
      const decodeUnit = (/** @type {any} */ u) => {
        const stream = recognizer.createStream();
        stream.acceptWaveform({ sampleRate, samples: slice(u.sliceStart ?? u.start, u.sliceEnd ?? u.end) });
        recognizer.decode(stream);
        return (recognizer.getResult(stream).text ?? '').trim();
      };
      const force = (/** @type {string} */ lang) => {
        forced = lang;
        finalLanguage = lang;
        const key = keyFor(lang);
        heldKeys.push(key); claim(key); // claim before cached() so the sweep cannot race us
        recognizer = cached(key, () => buildWhisper(body.files, lang, body.numThreads));
        // Free the auto-detect copy instead of keeping two Whisper models resident. This request
        // was its only user so far: hand the auto key back first (release() must not unclaim it
        // again), then release if nobody else picked it up mid-flight. releaseIfIdle leaves the
        // entry cache-managed when a concurrent request still holds a claim. (R2 H-1: the old code
        // asked "claims === 0?" while its own claim was still live, so releaseModel never ran and
        // the detached entry leaked one native model per request.)
        const staleKey = keyFor('auto');
        const own = heldKeys.indexOf(staleKey);
        if (own !== -1) { heldKeys.splice(own, 1); unclaim(staleKey); }
        releaseIfIdle(staleKey);
      };
      for (let i = 0; i < total; i++) {
        // Let pending socket events run between units so a client disconnect is observed.
        await new Promise((resolve) => setImmediate(resolve));
        if (res.destroyed || res.req.socket?.destroyed) throw Object.assign(new Error('client disconnected'), { code: 'job/cancelled' });
        const u = body.units[i];
        let text = decodeUnit(u);
        if (pinning) {
          // Decode the unit again under the forced language and let a contradicting result correct it once.
          for (let attempt = 0; attempt < 2; attempt++) {
            const seen = guessLanguage(text);
            if (seen === undefined || seen === forced) break;
            if (forced !== undefined && corrections >= 1) break;
            if (forced !== undefined) corrections += 1;
            if (process.env.DSH_STT_WORKER_DEBUG) console.error(`[dsh-voice-to-text worker] unit ${i}: auto/forced=${forced} text=${JSON.stringify(text)} -> guess=${seen}`);
            force(seen);
            text = decodeUnit(u);
            if (process.env.DSH_STT_WORKER_DEBUG) console.error(`[dsh-voice-to-text worker] unit ${i}: re-decoded as ${forced}: ${JSON.stringify(text)}`);
          }
        }
        results.push({ start: u.start, end: u.end, speaker: u.speaker, ...withConfidence(u), text });
        res.write(`${JSON.stringify({ type: 'progress', done: i + 1, total })}\n`);
      }
    } finally { release(); }
  } else if (body.engine === 'sensevoice') {
    // SenseVoice punctuates and ITN-normalises itself, so unlike paraformer no punctuator model
    // is requested; the host never sends punctModel for this engine.
    const key = `sensevoice:${body.files.model}`;
    const release = hold([key]);
    try {
      const recognizer = cached(key, () => buildSenseVoice(body.files, body.numThreads));
      results.push(...await runCtcUnits(recognizer, { stripRichTags: true, chunkSeconds: body.chunkSeconds }, undefined));
    } finally { release(); }
  } else {
    const paraKey = `paraformer:${body.files.model}:${body.hotwords?.file ?? ''}`;
    const punctKey = body.punctModel ? `punct:${body.punctModel}` : '';
    const release = hold(punctKey ? [paraKey, punctKey] : [paraKey]);
    try {
      const built = cached(paraKey, () => buildParaformer(body.files, body.numThreads, body.hotwords));
      hotwordsApplied = built.hotwordsApplied;
      const punctuator = punctKey ? cached(punctKey, () => buildPunctuator(body.punctModel, body.numThreads)) : undefined;
      // Paraformer emits no punctuation: the shared loop groups the raw words, punctuates each
      // group, then cuts sentences.
      results.push(...await runCtcUnits(built.recognizer, { chunkSeconds: body.chunkSeconds }, punctuator));
    } finally { release(); }
  }
  return { segments: results, language: finalLanguage, hotwordsApplied };
}

/** @param {{ segModel: string, embModel: string, wavPath: string, numThreads?: number, numSpeakers?: number, threshold?: number }} body */
async function handleDiarize(body, res) {
  const { samples } = await loadWav(body.wavPath);
  const key = `diar:${body.segModel}:${body.embModel}`;
  const release = hold([key]);
  try {
    const diar = cached(key, () => buildDiarizer(body.segModel, body.embModel, body.numThreads));
    // numClusters mode is broken in sherpa-onnx-node 1.13.8 (it returns one segment spanning the
    // whole file), so clustering always runs in threshold mode; enforcing a requested speaker
    // count is done downstream by limitSpeakers + refineSpeakers in the host.
    diar.setConfig({ clustering: { threshold: body.threshold ?? DEFAULT_DIARIZATION.threshold } });
    const t0 = Date.now();
    let segs;
    // Newer sherpa-onnx builds run the pass on a worker thread and report per-chunk progress;
    // stream it so long recordings show a moving percentage instead of a frozen phase. Each line
    // costs the Host an atomic job.json rewrite, so bucket to whole percent like handleVad does.
    if (typeof addon.offlineSpeakerDiarizationProcessAsync === 'function') {
      let lastBucket = -1;
      segs = await addon.offlineSpeakerDiarizationProcessAsync(diar.handle, samples, (done, total) => {
        if (res.destroyed || res.writableEnded) return;
        const bucket = Math.floor((done / total) * 100);
        if (bucket === lastBucket) return;
        lastBucket = bucket;
        res.write(`${JSON.stringify({ type: 'progress', done, total })}\n`);
      });
    } else {
      segs = diar.process(samples);
    }
    return { turns: segs.map((/** @type {any} */ s) => ({ start: s.start, end: s.end, speaker: `spk_${s.speaker}` })), elapsedMs: Date.now() - t0 };
  } finally { release(); }
}

/** @param {{ model: string, texts: string[], numThreads?: number }} body */
async function handlePunctuate(body) {
  const key = `punct:${body.model}`;
  const release = hold([key]);
  try {
    const punctuator = cached(key, () => buildPunctuator(body.model, body.numThreads));
    return { texts: body.texts.map((t) => (t.trim() ? punctuator.addPunct(t) : t)) };
  } finally { release(); }
}

/**
 * Per-span speaker embeddings for the Host's centroid rescoring: the diarizer's clustering decides
 * turn boundaries, but short answers and boundary straddlers are where it errs; an embedding lets
 * the Host compare each span against per-speaker centroids and reassign with a confidence.
 * Spans shorter than 0.25 s (or clipped to nothing) yield null — such embeddings are unreliable.
 * @param {{ embModel: string, wavPath: string, spans?: { start: number, end: number }[], numThreads?: number }} body
 * @param {import('node:http').ServerResponse} res
 */
async function handleEmbed(body, res) {
  if (!Array.isArray(body.spans) || body.spans.length === 0) return { embeddings: [], elapsedMs: 0 };
  const { samples, sampleRate } = await loadWav(body.wavPath);
  const key = `embed:${body.embModel}`;
  const release = hold([key]);
  try {
    const extractor = cached(key, () => buildSpeakerEmbedder(body.embModel, body.numThreads));
    const duration = samples.length / sampleRate;
    const t0 = Date.now();
    const embeddings = [];
    for (const span of body.spans) {
      // A cancelled job must not keep the worker grinding through the remaining spans.
      if (res.destroyed || res.req?.socket?.destroyed) throw Object.assign(new Error('client disconnected'), { code: 'job/cancelled' });
      const start = Math.max(0, Math.min(span.start ?? 0, duration));
      const end = Math.max(start, Math.min(span.end ?? 0, duration));
      const clip = samples.subarray(Math.floor(start * sampleRate), Math.ceil(end * sampleRate));
      let embedding = null;
      if (clip.length >= sampleRate * 0.25) {
        const stream = extractor.createStream();
        stream.acceptWaveform({ sampleRate, samples: clip });
        // enableExternalBuffer=false: the default creates an N-API external buffer that Electron's
        // runtime refuses ("External buffers are not allowed") — DSH spawns the worker with its own
        // Electron binary, which silently killed every /embed request (turn-level AND sentence-level).
        if (extractor.isReady(stream)) embedding = Array.from(/** @type {Float32Array} */ (extractor.compute(stream, false)));
      }
      embeddings.push(embedding);
    }
    return { embeddings, elapsedMs: Date.now() - t0 };
  } finally { release(); }
}

// ---------------------------------------------------------------- server

/** Answer a streaming endpoint as ndjson: the handler may write progress lines, we bookend with `done`. */
async function streamNdjson(/** @type {import('node:http').ServerResponse} */ res, /** @type {() => Promise<any>} */ handler) {
  res.setHeader('content-type', 'application/x-ndjson');
  res.writeHead(200);
  const result = await handler();
  res.write(`${JSON.stringify({ type: 'done', ...result })}\n`);
  res.end();
}

const server = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) { res.statusCode = 401; res.end(); return; }
  const path = req.url?.split('?')[0];
  try {
    if (req.method !== 'POST') { res.statusCode = 404; res.end('not found'); return; }
    const body = await readJson(req);
    if (path === '/ping') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, loaded: loadedKeys() })); return; }
    if (path === '/vad') { await streamNdjson(res, () => handleVad(body, res)); return; }
    if (path === '/diarize') { await streamNdjson(res, () => handleDiarize(body, res)); return; }
    if (path === '/embed') { await streamNdjson(res, () => handleEmbed(body, res)); return; }
    if (path === '/punctuate') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(await handlePunctuate(body))); return; }
    if (path === '/asr') { await streamNdjson(res, () => handleAsr(body, res)); return; }
    res.statusCode = 404; res.end('not found');
  } catch (e) {
    const err = /** @type {any} */ (e);
    const payload = { error: { code: err.code ?? 'engine/failed', message: err.message } };
    if (res.headersSent) {
      res.write(`${JSON.stringify({ type: 'error', ...payload })}\n`);
      res.end();
    } else {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(payload));
    }
  }
});

server.listen(0, '127.0.0.1', () => {
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  process.stdout.write(`${JSON.stringify({ port })}\n`);
});

function shutdown() {
  server.close(() => process.exit(0));
  // An in-flight stream can hold `close` open indefinitely; fall back to a hard exit so the
  // host never waits on us after the process was signalled.
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
