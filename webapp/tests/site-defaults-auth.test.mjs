import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequestDelete, onRequestPut } from '../functions/api/site-defaults.js';

function createMockKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
  };
}

function makeContext(method, key, kv) {
  const headers = {};
  if (key !== undefined) headers['x-admin-key'] = key;
  return {
    request: new Request('https://manganest-web.pages.dev/api/site-defaults', { method, headers }),
    env: { SITE_DEFAULTS: kv, ADMIN_KEY: 'owner-secret' },
  };
}

test('site-defaults DELETE rejects requests without a valid admin key', async () => {
  const kv = createMockKv({ defaults: JSON.stringify({ presetName: 'glass' }) });
  const noKey = await onRequestDelete(makeContext('DELETE', undefined, kv));
  assert.equal(noKey.status, 401);
  const wrongKey = await onRequestDelete(makeContext('DELETE', 'nope', kv));
  assert.equal(wrongKey.status, 401);
  assert.equal(kv.store.has('defaults'), true, '未授权删除不能清掉站长默认值');
});

test('site-defaults DELETE accepts the owner admin key', async () => {
  const kv = createMockKv({ defaults: JSON.stringify({ presetName: 'glass' }) });
  const ok = await onRequestDelete(makeContext('DELETE', 'owner-secret', kv));
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.equal(kv.store.has('defaults'), false);
});

test('site-defaults PUT still requires the admin key', async () => {
  const kv = createMockKv();
  const res = await onRequestPut({
    request: new Request('https://manganest-web.pages.dev/api/site-defaults', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ look: { accent: '#ff0000' } }),
    }),
    env: { SITE_DEFAULTS: kv, ADMIN_KEY: 'owner-secret' },
  });
  assert.equal(res.status, 401);
  assert.equal(kv.store.has('defaults'), false);
});
