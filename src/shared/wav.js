/** Minimal RIFF/WAVE reader for the 16-bit PCM files produced by the decoder. */
import { open } from 'node:fs/promises';

/**
 * @param {string} file
 * @returns {Promise<{ samples: Float32Array, sampleRate: number, durationSeconds: number }>}
 */
export async function readWav(file) {
  const fh = await open(file, 'r');
  try {
    const head = Buffer.alloc(12);
    await fh.read(head, 0, 12, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
    let offset = 12;
    let fmt = /** @type {Buffer|undefined} */ undefined;
    let dataStart = -1;
    let dataLength = 0;
    while (offset + 8 <= (await fh.stat()).size) {
      const hdr = Buffer.alloc(8);
      await fh.read(hdr, 0, 8, offset);
      const id = hdr.toString('ascii', 0, 4);
      const size = hdr.readUInt32LE(4);
      if (id === 'fmt ') { fmt = Buffer.alloc(size); await fh.read(fmt, 0, size, offset + 8); }
      else if (id === 'data') { dataStart = offset + 8; dataLength = size; break; }
      offset += 8 + size + (size % 2);
    }
    if (!fmt || dataStart < 0) throw new Error('WAVE file lacks fmt/data chunks');
    const channels = fmt.readUInt16LE(2);
    const sampleRate = fmt.readUInt32LE(4);
    const bits = fmt.readUInt16LE(14);
    if (bits !== 16 || (channels !== 1 && channels !== 2)) throw new Error(`unsupported WAV format: ${bits}-bit ${channels}ch`);
    // Clamp to the bytes actually on disk and verify the read: a truncated file must not decode as trailing zeros.
    const available = Math.max(0, Math.min(dataStart + dataLength, (await fh.stat()).size) - dataStart);
    const bytesToRead = Math.floor(available / (channels * 2)) * channels * 2;
    const buf = Buffer.alloc(bytesToRead);
    const { bytesRead } = await fh.read(buf, 0, bytesToRead, dataStart);
    const frames = Math.floor(Math.min(bytesRead, bytesToRead) / (channels * 2));
    if (frames <= 0) throw new Error('WAVE data chunk is empty');
    const samples = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      let v = buf.readInt16LE(i * channels * 2);
      if (channels === 2) v = Math.round((v + buf.readInt16LE(i * 4 + 2)) / 2);
      samples[i] = v / 32768;
    }
    return { samples, sampleRate, durationSeconds: frames / sampleRate };
  } finally {
    await fh.close();
  }
}

/** Locate the `data` chunk of a PCM WAV without reading the samples. @param {string} file */
export async function wavLayout(file) {
  const fh = await open(file, 'r');
  try {
    const head = Buffer.alloc(12);
    await fh.read(head, 0, 12, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
    let offset = 12;
    const size = (await fh.stat()).size;
    let channels = 0;
    while (offset + 8 <= size) {
      const hdr = Buffer.alloc(8);
      await fh.read(hdr, 0, 8, offset);
      const id = hdr.toString('ascii', 0, 4);
      const chunkSize = hdr.readUInt32LE(4);
      if (id === 'fmt ') {
        const fmt = Buffer.alloc(Math.min(chunkSize, 16));
        await fh.read(fmt, 0, fmt.length, offset + 8);
        if (fmt.length >= 4) channels = fmt.readUInt16LE(2);
      } else if (id === 'data') {
        // No guessing: a data chunk without a valid preceding fmt chunk is not something we decode.
        if (channels !== 1 && channels !== 2) throw new Error(`unsupported WAV channel layout: ${channels || 'unknown'}ch`);
        // Clamp the declared chunk size to the file size so truncated files cannot yield reads past EOF.
        const dataLength = Math.max(0, Math.min(offset + 8 + chunkSize, size) - (offset + 8));
        return { dataStart: offset + 8, dataLength, channels };
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    throw new Error('WAVE file lacks a data chunk');
  } finally {
    await fh.close();
  }
}

/** Build a 16-bit mono PCM WAV file from int16 samples. @param {Buffer} pcm @param {number} sampleRate */
export function encodeWav(pcm, sampleRate) {
  const buf = Buffer.alloc(44 + pcm.length);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + pcm.length, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(pcm.length, 40);
  pcm.copy(buf, 44);
  return buf;
}

/**
 * Extract `[start, end)` seconds of a 16 kHz mono 16-bit WAV as an in-memory WAV file.
 * @param {string} file @param {number} start @param {number} end @param {number} sampleRate
 */
export async function readWavSlice(file, start, end, sampleRate = 16000) {
  const layout = await wavLayout(file);
  const from = Math.max(0, Math.floor(start * sampleRate)) * 2;
  const to = Math.min(layout.dataLength, Math.ceil(end * sampleRate) * 2);
  const length = Math.max(0, to - from);
  const pcm = Buffer.alloc(length);
  if (length > 0) {
    const fh = await open(file, 'r');
    try {
      const { bytesRead } = await fh.read(pcm, 0, length, layout.dataStart + from);
      if (bytesRead !== length) throw new Error(`truncated WAV: read ${bytesRead} of ${length} bytes`);
    } finally { await fh.close(); }
  }
  return encodeWav(pcm, sampleRate);
}
