import test from 'node:test';
import assert from 'node:assert/strict';

import { readSiteDefaultsCached, invalidateSiteDefaultsCache } from '../functions/_shared/site-defaults-cache.js';
import { onRequest as middlewareOnRequest } from '../functions/_middleware.js';

function createMockCache() {
  const store = new Map();
  return {
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      store.set(req.url, res.clone());
    },
    async delete(req) {
      return store.delete(req.url);
    },
  };
}

test('site-defaults-cache deduplicates KV reads via memory + Cache API and invalidates on write', async () => {
  const origCaches = globalThis.caches;
  globalThis.caches = { default: createMockCache() };
  try {
    await invalidateSiteDefaultsCache();
    let kvGets = 0;
    let stored = { presetName: 'glass', updatedAt: 1 };
    const kv = {
      async get() {
        kvGets += 1;
        return stored;
      },
    };

    const a = await readSiteDefaultsCached(kv);
    const b = await readSiteDefaultsCached(kv);
    assert.equal(a.presetName, 'glass');
    assert.equal(b.presetName, 'glass');
    assert.equal(kvGets, 1);

    stored = { presetName: 'dark', updatedAt: 2 };
    await invalidateSiteDefaultsCache();
    const c = await readSiteDefaultsCached(kv);
    assert.equal(c.presetName, 'dark');
    assert.equal(kvGets, 2);
  } finally {
    globalThis.caches = origCaches;
  }
});

test('_middleware injects window.MH_SITE_DEFAULTS=null when KV has no defaults', async () => {
  const origCaches = globalThis.caches;
  globalThis.caches = { default: createMockCache() };
  try {
    await invalidateSiteDefaultsCache();
    const kv = { async get() { return null; } };
    const res = await middlewareOnRequest({
      request: new Request('https://example.com/', { method: 'GET' }),
      env: { SITE_DEFAULTS: kv },
      next: async () => new Response('<html><head></head><body>ok</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    });
    const html = await res.text();
    assert.match(html, /window\.MH_SITE_DEFAULTS=null;/);
  } finally {
    globalThis.caches = origCaches;
  }
});
