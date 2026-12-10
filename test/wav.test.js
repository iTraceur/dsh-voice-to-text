import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeWav, readWav, readWavSlice } from '../src/shared/wav.js';

test('readWav roundtrips samples written by encodeWav', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-wav-'));
  try {
    const pcm = Buffer.alloc(6 * 2);
    [100, -200, 300, -400, 500, -600].forEach((v, i) => pcm.writeInt16LE(v, i * 2));
    const file = join(dir, 'a.wav');
    await writeFile(file, encodeWav(pcm, 16000));
    const { samples, sampleRate, durationSeconds } = await readWav(file);
    assert.equal(sampleRate, 16000);
    assert.equal(durationSeconds, 6 / 16000);
    assert.deepEqual([...samples], [100, -200, 300, -400, 500, -600].map((v) => v / 32768));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readWav clamps a truncated file to the bytes on disk instead of decoding zeros', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-wav-'));
  try {
    // 16000 frames (32000 pcm bytes) declared; keep only half of the data chunk on disk.
    const full = encodeWav(Buffer.alloc(32000, 0x11), 16000);
    const file = join(dir, 'cut.wav');
    await writeFile(file, full.subarray(0, 44 + 16000));
    const { samples, durationSeconds } = await readWav(file);
    assert.equal(samples.length, 8000);
    assert.equal(durationSeconds, 0.5);
    // Every surviving sample must come from disk, not from zero padding.
    assert.ok([...samples].every((v) => Math.abs(v - 0x1111 / 32768) < 1e-6));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readWavSlice serves only what a truncated file actually holds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-wav-'));
  try {
    const full = encodeWav(Buffer.alloc(32000, 0x22), 16000);
    const file = join(dir, 'cut.wav');
    await writeFile(file, full.subarray(0, 44 + 16000)); // data chunk declares 32000 bytes, only 16000 present
    const wav = await readWavSlice(file, 0, 1); // asks for 1 s; only 0.5 s exists on disk
    assert.equal(wav.length, 44 + 16000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readWav rejects a file whose data chunk is empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-wav-'));
  try {
    const file = join(dir, 'empty.wav');
    await writeFile(file, encodeWav(Buffer.alloc(0), 16000));
    await assert.rejects(() => readWav(file), /data chunk is empty/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readWav downmixes a stereo file to mono by averaging the channels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-wav-'));
  try {
    // Three interleaved L/R frames; encodeWav cannot write stereo, so build the header by hand.
    const stereo = Buffer.from(encodeWav(Buffer.alloc(12, 0), 16000));
    stereo.writeUInt16LE(2, 22);
    stereo.writeUInt32LE(12, 40);
    [[100, 200], [-400, -200], [3000, -1000]].forEach(([l, r], i) => {
      stereo.writeInt16LE(l, 44 + i * 4);
      stereo.writeInt16LE(r, 44 + i * 4 + 2);
    });
    const file = join(dir, 'stereo.wav');
    await writeFile(file, stereo);
    const { samples, durationSeconds } = await readWav(file);
    assert.equal(samples.length, 3);
    assert.equal(durationSeconds, 3 / 16000);
    assert.deepEqual([...samples], [150, -300, 1000].map((v) => v / 32768));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readWavSlice past the end of the audio yields an empty WAV and clamps partial reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-wav-'));
  try {
    const file = join(dir, 'short.wav');
    await writeFile(file, encodeWav(Buffer.alloc(32000, 0x44), 16000)); // 2 s of audio
    const past = await readWavSlice(file, 10, 12); // fully past the end
    assert.equal(past.length, 44); // header only
    const partial = await readWavSlice(file, 0.75, 5); // end clamps to the audio on disk
    assert.equal(partial.length, 44 + 8000); // the surviving 0.25 s
  } finally { await rm(dir, { recursive: true, force: true }); }
});
