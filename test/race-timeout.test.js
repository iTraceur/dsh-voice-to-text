import test from 'node:test';
import assert from 'node:assert/strict';
import { SttError } from '../src/host/errors.js';
import { raceTimeout } from '../src/shared/http.js';

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

test('raceTimeout 超时后以 makeError 的结果拒绝', async () => {
  await assert.rejects(
    () => raceTimeout(new Promise(() => {}), 10, () => new SttError('provider/request-failed', 'probe timed out', { retryable: true })),
    (/** @type {any} */ e) => e instanceof SttError && e.code === 'provider/request-failed' && e.retryable === true,
  );
});

test('raceTimeout 先完成则透传结果，迟到的超时分支不触发 makeError', async () => {
  let made = 0;
  const makeError = () => { made += 1; return new Error('late'); };
  assert.equal(await raceTimeout(Promise.resolve('ok'), 5, makeError), 'ok');
  await sleep(30); // 若定时器未被清理，这里会触发 makeError 并留下一次无意义的 makeError 调用
  assert.equal(made, 0);
  // promise 自身先拒绝时同样直接透传，不走 makeError。
  await assert.rejects(() => raceTimeout(Promise.reject(new Error('boom')), 5_000, makeError), /boom/);
  assert.equal(made, 0);
});

test('raceTimeout 超时获胜后，落选 promise 稍后拒绝是安全的（race 已挂上 handler）', async () => {
  const loser = new Promise((/** @type {() => void} */ _, /** @type {(e: Error) => void} */ rej) => setTimeout(() => rej(new Error('late loser')), 20));
  await assert.rejects(() => raceTimeout(loser, 5, () => new Error('timed out')), /timed out/);
  await sleep(40); // 若 race 没给落选 promise 挂 handler，这里的迟到拒绝会以 unhandled rejection 炸掉测试
});
