import assert from 'node:assert/strict';
import test from 'node:test';
import { _reset, cached, claim, hold, releaseIfIdle, releaseModel, sweep, unclaim } from '../src/worker/cache.js';

/* ── Regression guard (R2 H-1): the whisper auto-language "force" path must actually free the
 * auto-detect model. History: main.js dropped its claim *after* asking "is anyone else holding
 * this?" — the answer was always yes, so releaseModel was dead code and one native whisper model
 * leaked per request. The pinned sequence below (hold → switch → splice+unclaim → releaseIfIdle)
 * is exactly what main.js force() now performs. */

/** A fake native model that records release/free calls. */
function fakeModel(/** @type {string} */ name) {
  const calls = [];
  return { name, release() { calls.push('release'); }, free() { calls.push('free'); }, calls };
}

test.beforeEach(() => { _reset(); });

test('hold keeps claimed entries resident; release lets them go', () => {
  const model = fakeModel('m');
  const keys = ['k'];
  const release = hold(keys);
  cached('k', () => model);
  assert.equal(releaseIfIdle('k'), false, 'claimed entry must not be released');
  release();
  assert.equal(releaseIfIdle('k'), true);
  assert.deepEqual(model.calls, ['release']);
});

test('release only drops claims still present in the extended array', () => {
  const ma = fakeModel('a');
  const mb = fakeModel('b');
  const keys = ['a'];
  const release = hold(keys);
  cached('a', () => ma);
  keys.push('b'); claim('b');
  cached('b', () => mb);
  release(); // unclaims a and b
  assert.equal(releaseIfIdle('a'), true);
  assert.equal(releaseIfIdle('b'), true);
});

test('force sequence (H-1): splice + unclaim + releaseIfIdle frees the auto model', () => {
  const auto = fakeModel('auto');
  const zh = fakeModel('zh');
  const heldKeys = ['whisper:auto'];
  const release = hold(heldKeys);
  cached('whisper:auto', () => auto);
  // force('zh'): claim before cached, then hand back the auto key…
  heldKeys.push('whisper:zh'); claim('whisper:zh');
  assert.equal(cached('whisper:zh', () => zh), zh);
  const own = heldKeys.indexOf('whisper:auto');
  heldKeys.splice(own, 1); unclaim('whisper:auto');
  // …the auto model is released even though release() has not run yet.
  assert.equal(releaseIfIdle('whisper:auto'), true);
  assert.deepEqual(auto.calls, ['release']);
  // and the request's own release() no longer touches the spliced key.
  release();
  assert.equal(releaseIfIdle('whisper:zh'), true);
  assert.deepEqual(zh.calls, ['release']);
});

test('force sequence under a concurrent auto user: entry stays cache-managed, released later', () => {
  const auto = fakeModel('auto');
  const heldKeys = ['whisper:auto'];
  const release = hold(heldKeys);
  cached('whisper:auto', () => auto);
  const concurrent = hold(['whisper:auto']); // a second request picked the auto model up
  const own = heldKeys.indexOf('whisper:auto');
  heldKeys.splice(own, 1); unclaim('whisper:auto');
  assert.equal(releaseIfIdle('whisper:auto'), false, 'still claimed by the concurrent request');
  assert.equal(cached('whisper:auto', () => { throw new Error('must not rebuild'); }), auto, 'entry stays resident');
  concurrent();
  assert.equal(releaseIfIdle('whisper:auto'), true);
  release();
});

test('cached reuses one build per key', () => {
  let builds = 0;
  const a = cached('x', () => { builds += 1; return fakeModel('x'); });
  const b = cached('x', () => { builds += 1; return fakeModel('x2'); });
  assert.equal(builds, 1);
  assert.equal(a, b);
});

test('LRU eviction releases the oldest unclaimed entry, claimed entries survive', () => {
  const models = ['1', '2', '3', '4', '5', '6'].map((n) => fakeModel(n));
  claim('k2'); // held by a concurrent request
  const keep = cached('k2', () => models[1]);
  for (const [i, n] of ['k1', 'k3', 'k4', 'k5'].entries()) cached(n, () => models[i * 2]);
  cached('k6', () => models[5]); // cap is 4: k1 (oldest unclaimed) is evicted, k2 (claimed) survives
  assert.deepEqual(models[0].calls, ['release']);
  assert.deepEqual(models[1].calls, []);
  assert.equal(cached('k2', () => { throw new Error('must not rebuild'); }), keep);
});

test('sweep releases only entries idle past the deadline and unclaimed', () => {
  const old = fakeModel('old');
  const held = fakeModel('held');
  cached('old', () => old);
  const release = hold(['held']);
  cached('held', () => held);
  sweep(Date.now()); // nothing is stale yet
  assert.deepEqual(old.calls, []);
  assert.deepEqual(held.calls, []);
  const later = Date.now() + 11 * 60_000;
  sweep(later);
  assert.deepEqual(old.calls, ['release']);
  assert.deepEqual(held.calls, [], 'claimed entries stay');
  release();
  sweep(later);
  assert.deepEqual(held.calls, ['release']);
});

test('releaseModel prefers release, falls back to free, tolerates neither', () => {
  const both = fakeModel('both');
  releaseModel(both);
  assert.deepEqual(both.calls, ['release']);
  const onlyFree = { free() { } };
  releaseModel(onlyFree);
  releaseModel({}); // no method: GC finalizers own it; must not throw
  releaseModel(null);
});
