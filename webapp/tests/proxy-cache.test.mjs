import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequestGet, onRequestPost } from '../functions/api/proxy.js';

function createMockCache() {
  const store = new Map();
  return {
    store,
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

test('proxy GET keeps edge cache when browser/Cloudflare add hop-by-hop or platform headers', async () => {
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;
  const cache = createMockCache();
  globalThis.caches = { default: cache };
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  };
  try {
    const target = 'https://lain.bgm.tv/pic/cover/l/a/b/123.jpg';
    const req = new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(target), {
      headers: {
        'sec-fetch-site': 'same-origin',
        host: 'manganest-web.pages.dev',
        connection: 'keep-alive',
        'cf-ray': 'abc-SJC',
        'cf-connecting-ip': '1.2.3.4',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '1.2.3.4',
        'sec-ch-ua': '"Chromium";v="131"',
        'user-agent': 'Mozilla/5.0',
        accept: 'image/avif,image/webp,*/*',
        'accept-language': 'zh-CN',
        'accept-encoding': 'gzip',
        referer: 'https://manganest-web.pages.dev/',
      },
    });
    const pending = [];
    const res = await onRequestGet({ request: req, waitUntil: (p) => pending.push(p) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Cache-Control') || '', /public/);
    await Promise.all(pending);
    assert.equal(cache.store.size, 1, 'image response should be written to the edge cache');

    const res2 = await onRequestGet({ request: req, waitUntil: (p) => pending.push(p) });
    assert.equal(res2.status, 200);
    assert.equal(upstreamCalls, 1, 'second request should be served from cache');
  } finally {
    globalThis.caches = origCaches;
    globalThis.fetch = origFetch;
  }
});

test('proxy blocks CGNAT, unspecified IPv6 and trailing-dot local hosts', async () => {
  for (const u of [
    'http://100.64.0.1/x.jpg', 'http://100.127.0.1/x.jpg', 'http://[::]/x.jpg',
    'http://localhost./x.jpg', 'http://printer.local./x.jpg', 'http://svc.internal./x.jpg',
  ]) {
    const req = new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(u), {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    const res = await onRequestGet({ request: req, waitUntil: () => {} });
    assert.equal(res.status, 403, `expected 403 for ${u}`);
  }
});

test('proxy POST keeps custom-header requests out of the edge cache', async () => {
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;
  const cache = createMockCache();
  globalThis.caches = { default: cache };
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  try {
    const req = new Request('https://manganest-web.pages.dev/api/proxy', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://api.bgm.tv/v0/subjects/1',
        method: 'GET',
        headers: { 'x-auth-signature': 'secret' },
      }),
    });
    const pending = [];
    const res = await onRequestPost({ request: req, waitUntil: (p) => pending.push(p) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    await Promise.all(pending);
    assert.equal(cache.store.size, 0, 'custom auth headers must not be cached');
  } finally {
    globalThis.caches = origCaches;
    globalThis.fetch = origFetch;
  }
});
