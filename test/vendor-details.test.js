import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vendorDetails } from '../src/host/providers/cloud.js';

test('vendorDetails keeps small payloads verbatim', () => {
  const d = vendorDetails({ code: 7, msg: 'ok' });
  assert.deepEqual(d, { preview: '{"code":7,"msg":"ok"}' });
});

test('vendorDetails bounds oversized payloads to a 600-char preview', () => {
  const d = vendorDetails({ leak: 'https://vendor.example/signed?X-Amz-Signature=…'.padEnd(5000, 'x') });
  assert.ok(d.preview.length <= 601, `preview too long: ${d.preview.length}`);
  assert.ok(d.preview.endsWith('…'));
});

test('vendorDetails returns undefined for empty payloads so details stays absent', () => {
  assert.equal(vendorDetails(undefined), undefined);
  assert.equal(vendorDetails(null), undefined);
});
