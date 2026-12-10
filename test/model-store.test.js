import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPinned, MODEL_CATALOG } from '../src/shared/models.js';
import { ModelStore } from '../src/host/model-store.js';

/** Minimal store fixture with a throwaway data root. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'stt-models-'));
  return new ModelStore(root, { fetch: async () => { throw new Error('network not allowed in tests'); } });
}

describe('model supply-chain pinning', () => {
  it('every catalog source carries pinned sha256 (and rev for HF files)', () => {
    for (const [kind, models] of Object.entries(MODEL_CATALOG)) {
      for (const id of Object.keys(models)) assertPinned({ dir: `${kind}/${id}`, files: models[id].files });
    }
  });

  it('assertPinned names the exact missing pins', () => {
    assert.throws(() => assertPinned({ dir: 'x', files: [{ name: 'a.onnx' }] }), /a\.onnx: sha256.*a\.onnx: rev/);
    assert.throws(() => assertPinned({ dir: 'x', files: [{ name: 'a.onnx', sha256: 'h', rev: 'r', alt: { name: 'b.onnx' } }] }), /b\.onnx: alt sha256/);
    assert.doesNotThrow(() => assertPinned({ dir: 'x', files: [{ name: 'a.tar.bz2', sha256: 'h', archive: 'https://example/a.tar.bz2', members: {} }] }));
  });

  it('downloads refuse non-https sources before touching the network', async () => {
    const store = await fixture();
    await assert.rejects(
      () => store.download('http://example.com/model.onnx', join(store.root, 'm'), 1, 'hash', () => {}, undefined),
      /non-https/,
    );
  });
});
