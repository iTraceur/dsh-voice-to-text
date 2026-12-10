import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EngineClient } from '../src/host/engine.js';

/* ── Regression guard: cancelling a streamed diarize must tear the worker down ──
 * The ndjson progress loop only runs after the response head, so a cancel that lands mid-diarize
 * exits through send()'s SECOND catch. That catch used to rethrow job/cancelled without
 * this.stop(), leaving the uninterruptible native pass grinding to completion in the background. */

const FIXTURE = { port: 0, token: 't', server: null };

test.beforeEach(async () => {
  // A worker stand-in: streams a progress line every 25 ms and never finishes on its own.
  FIXTURE.server = createServer((req, res) => {
    res.setHeader('content-type', 'application/x-ndjson');
    res.writeHead(200);
    let i = 0;
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); return; }
      if (req.url === '/diarize') res.write(`${JSON.stringify({ type: 'progress', done: ++i, total: 1000 })}\n`);
    }, 25);
    req.on('close', () => clearInterval(timer));
  });
  await new Promise((r) => FIXTURE.server.listen(0, '127.0.0.1', r));
  FIXTURE.port = FIXTURE.server.address().port;
});

test.afterEach(() => new Promise((r) => FIXTURE.server.close(r)));

/** EngineClient pointed at the stand-in server, with a recording fake proc for stop(). */
function client() {
  const c = new EngineClient({ spawn: async () => { throw new Error('unused'); }, workerPath: 'x' });
  c.ensure = async () => ({ port: FIXTURE.port, token: FIXTURE.token });
  let killed = 0;
  c.proc = { done: Promise.resolve({ code: 0, signal: null }), kill: () => { killed += 1; } };
  c.kills = () => killed;
  return c;
}

const post = (path, signal) => fetch(`http://127.0.0.1:${FIXTURE.port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${FIXTURE.token}` }, signal }).then(async (r) => { for await (const c of r) void c; });

test('cancelling mid-diarize stops the worker (late cancel must not keep grinding)', async () => {
  const c = client();
  const ac = new AbortController();
  const p = c.send('/diarize', {}, { signal: ac.signal }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 80)); // let progress lines flow — this is the late-cancel shape
  ac.abort(new Error('cancelled by user'));
  const err = await p;
  assert.equal(err.code, 'job/cancelled');
  assert.equal(c.kills(), 1, 'worker must be torn down on a cancelled diarize');
});

test('cancelling a non-diarize stream still relies on the worker-side guard (no teardown)', async () => {
  const c = client();
  const ac = new AbortController();
  const p = c.send('/asr', {}, { signal: ac.signal }).then(() => null, (e) => e);
  await new Promise((r) => setTimeout(r, 40));
  ac.abort(new Error('cancelled by user'));
  await p;
  assert.equal(c.kills(), 0, 'asr cancels are honoured by the worker loop itself');
});

test("a late joiner's abort still cancels the shared start once every caller aborted", async () => {
  const c = new EngineClient({ spawn: async () => { throw new Error('unused'); }, workerPath: 'x' });
  let startSignal = null;
  let releaseStart = () => {};
  c.start = (/** @type {AbortSignal} */ signal) => new Promise((resolve) => {
    startSignal = signal;
    releaseStart = () => resolve({ port: 1, token: 't' });
  });
  const a = new AbortController();
  const b = new AbortController();
  const pa = c.ensure(a.signal).catch(() => null);
  const pb = c.ensure(b.signal).catch(() => null); // late joiner: no derived-abort hook before the fix
  a.abort(); // b is still live — the start must survive
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(startSignal.aborted, false, 'start survives while a caller is still live');
  b.abort(); // every caller has now aborted — the derived signal must fire (this was dead before the fix)
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(startSignal.aborted, true, 'start must cancel once every caller has aborted');
  releaseStart();
  await Promise.all([pa, pb]);
});
