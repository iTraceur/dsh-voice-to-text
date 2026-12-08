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
 *   POST /punctuate  { model, texts, numThreads? }
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readWav } from '../shared/wav.js';
import { groupWords, sentencesFromWords, syntheticTimestamps, wordsFromTokens, guessLanguage } from '../shared/align.js';
import { DEFAULT_DIARIZATION } from '../shared/models.js';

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

const IDLE_UNLOAD_MS = Number(process.env.DSH_STT_IDLE_UNLOAD_MS ?? 10 * 60_000);
const MAX_LOADED = 4;

/** @type {Map<string, { model: any, lastUsed: number }>} */
const loaded = new Map();

function cached(/** @type {string} */ key, /** @type {() => any} */ build) {
  let entry = loaded.get(key);
  if (!entry) {
    entry = { model: build(), lastUsed: Date.now() };
    loaded.set(key, entry);
    while (loaded.size > MAX_LOADED) {
      const oldest = [...loaded.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      loaded.delete(oldest[0]);
    }
  }
  entry.lastUsed = Date.now();
  return entry.model;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of loaded) if (now - entry.lastUsed > IDLE_UNLOAD_MS) loaded.delete(key);
}, 60_000).unref();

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

function buildParaformer(/** @type {{model: string, tokens: string}} */ files, /** @type {number|undefined} */ numThreads, /** @type {{file: string, modelingUnit: string, bpeVocab: string}|undefined} */ hot) {
  const base = { featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 }, modelConfig: { paraformer: { model: files.model }, tokens: files.tokens, numThreads: threads(numThreads), provider: 'cpu', debug: 0 } };
  if (!hot) return new sherpa.OfflineRecognizer(base);
  // Hotword fields are only read by newer native builds; fall back when the build rejects them.
  const withHot = { ...base, modelConfig: { ...base.modelConfig, paraformer: { model: files.model, hotwordsFile: hot.file, modelingUnit: hot.modelingUnit, bpeVocab: hot.bpeVocab } } };
  try {
    return new sherpa.OfflineRecognizer(withHot);
  } catch {
    return new sherpa.OfflineRecognizer(base);
  }
}

function buildPunctuator(/** @type {string} */ model, /** @type {number|undefined} */ numThreads) {
  return new sherpa.OfflinePunctuation({ model: { ctTransformer: model, numThreads: threads(numThreads), provider: 'cpu', debug: 0 } });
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

// ---------------------------------------------------------------- handlers

async function loadWav(/** @type {string} */ wavPath) {
  const wav = await readWav(wavPath);
  if (wav.sampleRate !== SAMPLE_RATE) throw Object.assign(new Error(`expected 16 kHz WAV, got ${wav.sampleRate}`), { code: 'env/decode-failed' });
  return wav;
}

/** Run Silero VAD over the whole file, streaming coarse progress. @param {{ model: string, wavPath: string, threshold?: number, minSilence?: number, minSpeech?: number, maxSpeech?: number }} body */
async function handleVad(body, res) {
  const { samples, sampleRate } = await loadWav(body.wavPath);
  const vad = buildVad(body.model, body);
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
    if (w % yieldEvery === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  vad.flush();
  drain();
  return { spans, durationSeconds: samples.length / sampleRate };
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   engine: 'whisper'|'paraformer', files: any, wavPath: string, language?: string,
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
  if (body.engine === 'whisper') {
    const requested = (body.language ?? '').trim().toLowerCase();
    // "" and "auto" both leave Whisper to detect the language itself for every unit.
    const auto = requested === '' || requested === 'auto';
    const keyFor = (/** @type {string} */ lang) => `whisper:${body.files.encoder}:${lang}`;
    let recognizer = cached(keyFor(auto ? 'auto' : requested), () => buildWhisper(body.files, auto ? '' : requested, body.numThreads));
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
      recognizer = cached(keyFor(lang), () => buildWhisper(body.files, lang, body.numThreads));
      loaded.delete(keyFor('auto')); // free the auto-detect copy instead of keeping two Whisper models resident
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
      results.push({ start: u.start, end: u.end, speaker: u.speaker, text });
      res.write(`${JSON.stringify({ type: 'progress', index: i + 1, total })}\n`);
    }
  } else {
    const recognizer = cached(`paraformer:${body.files.model}:${body.hotwords?.file ?? ''}`, () => buildParaformer(body.files, body.numThreads, body.hotwords));
    const punctuator = body.punctModel ? cached(`punct:${body.punctModel}`, () => buildPunctuator(body.punctModel, body.numThreads)) : undefined;
    for (let i = 0; i < total; i++) {
      // Let pending socket events run between units so a client disconnect is observed.
      await new Promise((resolve) => setImmediate(resolve));
      if (res.destroyed || res.req.socket?.destroyed) throw Object.assign(new Error('client disconnected'), { code: 'job/cancelled' });
      const u = body.units[i];
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate, samples: slice(u.sliceStart ?? u.start, u.sliceEnd ?? u.end) });
      recognizer.decode(stream);
      const r = recognizer.getResult(stream);
      // Timestamps are relative to the slice: shift them onto the recording's timeline. Some
      // sherpa-onnx builds return no timestamps at all for paraformer (empty array), which used to
      // collapse every sentence onto the unit start — a 20s+ seek error. Fall back to distributing
      // the tokens evenly across the slice, so sentence times stay within a couple of seconds.
      const offset = u.sliceStart ?? u.start;
      const tokens = r.tokens ?? [];
      const real = r.timestamps ?? [];
      const realUsable = real.length >= tokens.length && real.some((x) => x > 0);
      const times = realUsable ? real : syntheticTimestamps(tokens, 0, (u.sliceEnd ?? u.end) - offset);
      const words = wordsFromTokens(tokens, times).map((w) => ({ ...w, s: w.s + offset, e: w.e + offset }));
      // Paraformer emits no punctuation: group the raw words, punctuate each group, then cut sentences.
      for (const group of groupWords(words, { maxSeconds: body.chunkSeconds ?? 15 })) {
        const raw = group.map((w) => w.w).join('');
        const punctuated = punctuator ? punctuator.addPunct(raw) : raw;
        for (const s of sentencesFromWords(group, punctuated, { maxSeconds: body.chunkSeconds ?? 15 })) {
          results.push({ start: s.start, end: s.end, speaker: u.speaker, text: s.text, words: s.words, unit: i });
        }
      }
      res.write(`${JSON.stringify({ type: 'progress', index: i + 1, total })}\n`);
    }
  }
  return { segments: results, language: finalLanguage };
}

/** @param {{ segModel: string, embModel: string, wavPath: string, numThreads?: number, numSpeakers?: number, threshold?: number }} body */
async function handleDiarize(body, res) {
  const { samples } = await loadWav(body.wavPath);
  const diar = cached(`diar:${body.segModel}:${body.embModel}`, () => buildDiarizer(body.segModel, body.embModel, body.numThreads));
  diar.setConfig({ clustering: body.numSpeakers ? { numClusters: body.numSpeakers } : { threshold: body.threshold ?? DEFAULT_DIARIZATION.threshold } });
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
}

/** @param {{ model: string, texts: string[], numThreads?: number }} body */
async function handlePunctuate(body) {
  const punctuator = cached(`punct:${body.model}`, () => buildPunctuator(body.model, body.numThreads));
  return { texts: body.texts.map((t) => (t.trim() ? punctuator.addPunct(t) : t)) };
}

// ---------------------------------------------------------------- server

async function readBody(/** @type {import('node:http').IncomingMessage} */ req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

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
    const body = await readBody(req);
    if (path === '/ping') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, loaded: [...loaded.keys()] })); return; }
    if (path === '/vad') { await streamNdjson(res, () => handleVad(body, res)); return; }
    if (path === '/diarize') { await streamNdjson(res, () => handleDiarize(body, res)); return; }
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

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
