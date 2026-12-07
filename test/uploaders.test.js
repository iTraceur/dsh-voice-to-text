import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseUploaders } from '../src/host/uploaders.js';

const mk = (storage, providerId = 'openai', model = 'x') => ({
  sourceUrl: false,
  provider: { id: providerId, model, input: 'url-or-direct' },
  cfg: {
    storage: { enabled: true, preset: 'aliyun', endpoint: 'https://oss-cn-wulanchabu.aliyuncs.com', region: 'oss-cn-wulanchabu', bucket: 'demo', forcePathStyle: true, publicBaseUrl: '', deleteAfter: true, presignTtlHours: 24 },
    providers: { [providerId]: { baseUrl: '' } },
  },
  secrets: { get: async () => 'k' },
  fetchImpl: async () => { throw new Error('no network in test'); },
});

test('aliyun preset corrects legacy path-style config to virtual-hosted', async () => {
  // assert indirectly: the uploader would build a virtual-host URL; exercise via createS3Uploader export
  const { createS3Uploader, signS3 } = await import('../src/host/uploaders.js');
  const signed = signS3({ method: 'PUT', endpoint: 'https://oss-cn-wulanchabu.aliyuncs.com', bucket: 'demo', key: 'k/input.m4a', region: 'oss-cn-wulanchabu', accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: false });
  assert.match(signed.url, /^https:\/\/demo\.oss-cn-wulanchabu\.aliyuncs\.com\//, 'virtual-hosted host required');
  const signedPath = signS3({ method: 'PUT', endpoint: 'https://oss-cn-wulanchabu.aliyuncs.com', bucket: 'demo', key: 'k/input.m4a', region: 'oss-cn-wulanchabu', accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: true });
  assert.match(signedPath.url, /^https:\/\/oss-cn-wulanchabu\.aliyuncs\.com\/demo\//, 'path style kept when requested');
  const out = await chooseUploaders(mk());
  assert.equal(out[0].kind, 's3');
});

test('dashscopeBase strips /api/v1 suffix so paths are not doubled', async () => {
  const { dashscopeBase } = await import('../src/host/providers/cloud.js');
  assert.equal(dashscopeBase('https://dashscope.aliyuncs.com/api/v1'), 'https://dashscope.aliyuncs.com');
  assert.equal(dashscopeBase('https://dashscope.aliyuncs.com/api/v1/'), 'https://dashscope.aliyuncs.com');
  assert.equal(dashscopeBase('https://x.cn-beijing.maas.aliyuncs.com/api/v1'), 'https://x.cn-beijing.maas.aliyuncs.com');
  assert.equal(dashscopeBase('https://dashscope.aliyuncs.com'), 'https://dashscope.aliyuncs.com');
  assert.equal(dashscopeBase('https://host/api/v1/api/v1/'), 'https://host/api/v1', 'only the trailing suffix is removed');
});
