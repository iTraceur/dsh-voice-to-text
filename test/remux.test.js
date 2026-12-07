import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { remuxFaststart, resolveFfmpeg } from '../src/host/ffmpeg.js';

test('remuxFaststart puts the moov atom at the front (stream copy)', async (t) => {
  let ffmpeg;
  try { ffmpeg = await resolveFfmpeg(undefined); } catch { t.skip('ffmpeg unavailable'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'stt-remux-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 2s of 440Hz AAC in m4a; default mov muxer writes moov at the end (no faststart).
  const src = join(dir, 'in.m4a');
  const { nodeSpawnFn } = await import('../src/host/process.js');
  const { startProcess } = await import('../src/host/process.js');
  await new Promise((resolve, reject) => {
    const p = startProcess(nodeSpawnFn, [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', src], { stdio: ['ignore', 'ignore', 'inherit'] });
    p.done.then(resolve).catch(reject);
  });
  const out = join(dir, 'playback.m4a');
  await remuxFaststart(ffmpeg, src, out, { spawn: nodeSpawnFn });
  const { readFile } = await import('node:fs/promises');
  const head = await readFile(out); // whole 2s file is tiny — head covers it
  assert.ok(head.indexOf(Buffer.from('moov')) < head.indexOf(Buffer.from('mdat')), 'moov must precede mdat');
});
