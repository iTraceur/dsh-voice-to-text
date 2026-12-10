import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/client/api.js';

/* ── Regression guard: long-running client requests must not inherit a blanket fetch timeout ──
 * History: the 300s undici cap at the engine layer once killed long diarize requests ("fetch
 * failed" while the job kept running) — fixed by switching engine.request to node:http. Later a
 * 30s client guard was added to api.js and reintroduced the same class of bug at a new layer for
 * rediarize ("request timed out" while the job kept going). These tests pin the contract:
 * long-running POSTs carry no timeout signal; ordinary calls keep theirs. */

let captured;
test.beforeEach(() => {
  captured = undefined;
  globalThis.fetch = async (_url, init) => {
    captured = init;
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
});

test('rediarize opts out of the blanket fetch timeout', async () => {
  await api.rediarize('j1', {});
  assert.equal(captured.signal, undefined);
});

test('ordinary calls keep the 30s timeout guard', async () => {
  await api.job('j1');
  assert.ok(captured.signal instanceof AbortSignal, 'expected an AbortSignal timeout on ordinary calls');
});
