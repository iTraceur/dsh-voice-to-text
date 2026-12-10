import test from 'node:test';
import assert from 'node:assert/strict';
import { formatClock } from '../src/shared/format.js';

test('formatClock carries milliseconds into the next second and hour', () => {
  assert.equal(formatClock(1.9995, true), '00:00:02.000');
  assert.equal(formatClock(3599.9995, true), '01:00:00.000');
  assert.equal(formatClock(7322.5, true), '02:02:02.500');
});

test('formatClock clamps negative and non-finite input to zero', () => {
  assert.equal(formatClock(-3), '00:00:00');
  assert.equal(formatClock(Number.NaN), '00:00:00');
  assert.equal(formatClock(Number.POSITIVE_INFINITY), '00:00:00');
});
