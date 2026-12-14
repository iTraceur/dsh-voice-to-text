/**
 * ffmpeg discovery, media probing and 16 kHz mono WAV decoding. Every process goes through an
 * injected {@link SpawnFn} (see process.js) so the module runs under Node in tests and under the
 * DSH subprocess Service in production.
 */
import { createRequire } from 'node:module';
import { rm, stat } from 'node:fs/promises';
import { SttError } from './errors.js';
import { nodeSpawnFn, runProcess, startProcess } from './process.js';

const require = createRequire(import.meta.url);

/**
 * Resolve the ffmpeg binary: configured path → bundled @ffmpeg-installer binary → PATH.
 * @param {string|undefined} configured
 * @param {import('./process.js').SpawnFn} [spawn]
 * @returns {Promise<string>}
 */
export async function resolveFfmpeg(configured, spawn = nodeSpawnFn) {
  const candidates = [];
  if (configured) candidates.push(configured);
  try { candidates.push(require('@ffmpeg-installer/ffmpeg').path); } catch { /* not installed */ }
  candidates.push('ffmpeg');
  for (const candidate of candidates) {
    if (await canRun(candidate, spawn)) return candidate;
  }
  throw new SttError('env/ffmpeg-missing', `ffmpeg was not found: neither the bundled binary nor one on PATH could be run. Install it (e.g. ${installHint()}) and restart DSH.`);
}

/** Package-manager hint for the current platform, so the error is actionable everywhere. */
function installHint() {
  if (process.platform === 'darwin') return '`brew install ffmpeg`';
  if (process.platform === 'win32') return '`winget install Gyan.FFmpeg` (or `choco install ffmpeg`)';
  return '`apt install ffmpeg` / `dnf install ffmpeg` / `pacman -S ffmpeg`';
}

/** @param {string} bin @param {import('./process.js').SpawnFn} spawn */
function canRun(bin, spawn) {
  return runProcess(spawn, [bin, '-version'], { maxBytes: 1024 }).then((r) => r.code === 0, () => false);
}

/**
 * @typedef {{ durationSeconds: number, container: string, audioCodec: string }} MediaInfo
 */

/**
 * Probe duration / container / audio codec by parsing `ffmpeg -i` stderr.
 * @param {string} ffmpeg
 * @param {string} file
 * @param {import('./process.js').SpawnFn} [spawn]
 * @returns {Promise<MediaInfo>}
 */
export async function probeMedia(ffmpeg, file, spawn = nodeSpawnFn) {
  const s = await stat(file);
  if (!s.isFile()) throw new SttError('upload/invalid-file', `not a file: ${file}`);
  const r = await runProcess(spawn, [ffmpeg, '-hide_banner', '-i', file], { maxBytes: 64 * 1024 }).catch((e) => {
    throw new SttError('env/ffmpeg-missing', `cannot run ffmpeg: ${e.message}`, { cause: e });
  });
  const stderr = r.stderr;
  const duration = /Duration:\s*(\d+):(\d+):(\d+)(?:\.(\d+))?/.exec(stderr);
  const audio = /Stream #\d+:\d+.*?:\s*Audio:\s*([A-Za-z0-9_]+)/.exec(stderr);
  const container = /Input #0,\s*([A-Za-z0-9_]+),\s*from/.exec(stderr);
  if (!duration || duration[1] === 'N' || !audio) {
    throw new SttError('env/no-audio-stream', 'the file has no readable audio stream or its duration is unknown', {
      details: { container: container?.[1] ?? '', hint: stderr.split('\n').filter((l) => /Stream|Duration|Invalid|not/.test(l)).slice(0, 6) },
    });
  }
  const durationSeconds = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) + Number(`0.${duration[4] ?? 0}`);
  return {
    durationSeconds: Math.round(durationSeconds * 100) / 100,
    container: container?.[1] ?? '',
    audioCodec: audio[1],
  };
}

/**
 * Decode the first audio stream to 16 kHz mono 16-bit PCM WAV.
 * @param {string} ffmpeg
 * @param {string} input
 * @param {string} output
 * @param {{ onProgress?: (seconds: number) => void, signal?: AbortSignal, durationSeconds?: number, spawn?: import('./process.js').SpawnFn }} [options]
 */
export async function decodeToWav(ffmpeg, input, output, options = {}) {
  const spawn = options.spawn ?? nodeSpawnFn;
  const { signal } = options;
  signal?.throwIfAborted();
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', input,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-c:a', 'pcm_s16le', '-f', 'wav', output];
  const proc = startProcess(spawn, [ffmpeg, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr?.on('data', (/** @type {Buffer} */ d) => { stderr += d.toString('utf8'); if (stderr.length > 16_000) stderr = stderr.slice(-16_000); });
  let progressBuf = '';
  proc.stdout?.on('data', (/** @type {Buffer} */ d) => {
    progressBuf += d.toString('utf8');
    const lines = progressBuf.split('\n');
    progressBuf = lines.pop() ?? '';
    for (const line of lines) {
      // `out_time_ms` means microseconds in ffmpeg 4 and milliseconds in newer builds, so prefer
      // `out_time_us` and the unambiguous `out_time=HH:MM:SS.ffffff` clock.
      const us = /^out_time_us=(\d+)/.exec(line);
      const clock = /^out_time=(\d+):(\d+):([\d.]+)/.exec(line);
      if (us) options.onProgress?.(Number(us[1]) / 1_000_000);
      else if (clock) options.onProgress?.(Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]));
    }
  });
  const abort = () => proc.kill();
  signal?.addEventListener('abort', abort, { once: true });
  const outcome = await proc.done.finally(() => signal?.removeEventListener('abort', abort));
  if (signal?.aborted) {
    await rm(output, { force: true });
    throw new SttError('job/cancelled', 'decoding cancelled');
  }
  if (outcome.code !== 0) {
    await rm(output, { force: true });
    throw new SttError('env/decode-failed', `ffmpeg exited with code ${outcome.code ?? outcome.signal}`, { details: { stderr: stderr.trim().split('\n').slice(-5) } });
  }
  const wav = await stat(output);
  if (wav.size <= 44) {
    await rm(output, { force: true });
    throw new SttError('env/no-audio-stream', 'decoding produced no audio');
  }
  options.onProgress?.(options.durationSeconds ?? Number.POSITIVE_INFINITY);
}

/**
 * Remux an MP4-family file with the index (moov atom) at the front (`+faststart`). Stream copy only:
 * no re-encode, so it is fast and lossless. Browsers seek unreliably in masters whose index sits
 * after the media data (a seek can silently restart playback from the beginning).
 * @param {string} ffmpeg resolved ffmpeg binary
 * @param {string} input path of the original recording
 * @param {string} output path of the playback copy (`.m4a`)
 * @param {{ spawn?: typeof nodeSpawnFn }} [options]
 */
export async function remuxFaststart(ffmpeg, input, output, options = {}) {
  const spawn = options.spawn ?? nodeSpawnFn;
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats', '-y', '-i', input,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-c:a', 'copy', '-movflags', '+faststart', '-f', 'ipod', output];
  const proc = startProcess(spawn, [ffmpeg, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr?.on('data', (/** @type {Buffer} */ d) => { stderr += d.toString('utf8'); if (stderr.length > 16_000) stderr = stderr.slice(-16_000); });
  const outcome = await proc.done;
  if (outcome.code !== 0) {
    await rm(output, { force: true });
    throw new SttError('env/remux-failed', `ffmpeg faststart remux exited with code ${outcome.code ?? outcome.signal}`, { details: { stderr: stderr.trim().split('\n').slice(-4) } });
  }
  const info = await stat(output);
  if (!(info.isFile()) || info.size === 0) throw new SttError('env/remux-failed', 'faststart remux produced no output');
  return output;
}
