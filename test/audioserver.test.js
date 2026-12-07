import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioServer } from '../src/host/audioserver.js';

test('AudioServer serves byte ranges on loopback and rejects unknown tokens', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'stt-audio-'));
  t.after(() => { server.stop(); return rm(dir, { recursive: true, force: true }); });
  const server = new AudioServer(() => {});
  const payload = Buffer.alloc(4096, 7);
  const file = join(dir, 'a.m4a');
  await writeFile(file, payload);
  const url = await server.url(file, 'audio/mp4', 'a.m4a');
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/a\//);
  const base = new URL(url);
  const get = async (path, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${base.port}${path}`, { headers });
    return { status: res.status, headers: res.headers, body: await res.arrayBuffer() };
  };
  const full = await get(new URL(url).pathname);
  assert.equal(full.status, 200);
  assert.equal(full.body.byteLength, 4096);
  const range = await get(new URL(url).pathname, { range: 'bytes=100-199' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-length'), '100');
  assert.equal(range.headers.get('content-range'), 'bytes 100-199/4096');
  const missing = await get('/a/deadbeef/a.m4a');
  assert.equal(missing.status, 404);
  const traversal = await get(`/a/${new URL(url).pathname.split('/')[2]}/../etc/passwd`);
  assert.notEqual(traversal.status, 200);
});
