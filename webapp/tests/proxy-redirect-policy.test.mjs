import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequestGet } from '../functions/api/proxy.js';

/* 每个用例独立替换全局 caches/fetch，并用不同 cf-connecting-ip 隔离限流桶。 */
function makeCtx() {
  const puts = [];
  const cachesStub = {
    default: {
      async match() { return undefined; },
      async put(req) { puts.push(req.url); },
    },
  };
  return { puts, cachesStub };
}

function makeReq(target, ip) {
  return new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(target), {
    headers: { 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': ip },
  });
}

test('allowlisted image 302 -> non-allowlisted .key(4096B): body<=1024, no public cache, no cache.put', async () => {
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const { puts, cachesStub } = makeCtx();
  globalThis.caches = cachesStub;
  globalThis.fetch = async (url) => {
    if (String(url).includes('lain.bgm.tv')) {
      return new Response('', { status: 302, headers: { Location: 'https://non-allowlisted-cdn.example/stolen.key' } });
    }
    return new Response(new Uint8Array(4096).fill(0x41), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
  };
  try {
    const pending = [];
    const res = await onRequestGet({
      request: makeReq('https://lain.bgm.tv/pic/cover/l/a/b/123.jpg', '203.0.113.71'),
      env: {},
      waitUntil: (p) => pending.push(p),
    });
    const buf = await res.arrayBuffer();
    await Promise.all(pending);
    assert.ok(res.status === 413 || res.status === 403, `expected 413/403, got ${res.status}`);
    assert.ok(buf.byteLength <= 1024, `body must not exceed 1KB, got ${buf.byteLength}`);
    assert.ok(!/public/i.test(res.headers.get('cache-control') || ''), 'redirected .key must not be publicly cacheable');
    assert.equal(puts.length, 0, 'redirected .key must never be written to the edge cache');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});

test('allowlisted .ts 302 -> non-allowlisted .ts returning text/html is rejected with 403', async () => {
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const { cachesStub } = makeCtx();
  globalThis.caches = cachesStub;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.bgm.tv')) {
      return new Response('', { status: 302, headers: { Location: 'https://random-host.example/data.ts' } });
    }
    return new Response('<html>private or non-media payload</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  };
  try {
    const res = await onRequestGet({
      request: makeReq('https://api.bgm.tv/v0/test.ts', '203.0.113.72'),
      env: {},
      waitUntil: () => {},
    });
    assert.equal(res.status, 403, 'redirect to non-media text/html must be blocked as 403');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});

test('whitelisted cover without redirect still 200 and is written to the edge cache', async () => {
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const { puts, cachesStub } = makeCtx();
  globalThis.caches = cachesStub;
  globalThis.fetch = async () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
    status: 200,
    headers: { 'Content-Type': 'image/jpeg' },
  });
  try {
    const pending = [];
    const res = await onRequestGet({
      request: makeReq('https://lain.bgm.tv/pic/cover/l/a/b/cover-clean.jpg', '203.0.113.73'),
      env: {},
      waitUntil: (p) => pending.push(p),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /public/, 'non-redirect cover keeps public cache header');
    await Promise.all(pending);
    assert.equal(puts.length, 1, 'non-redirect cover must be written to the edge cache');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});

test('302 redirect to private/loopback addresses is blocked (SSRF safe)', async () => {
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const { cachesStub } = makeCtx();
  globalThis.caches = cachesStub;
  try {
    for (const bad of ['http://127.0.0.1/', 'http://192.168.1.1/']) {
      globalThis.fetch = async () => new Response('', { status: 302, headers: { Location: bad } });
      const res = await onRequestGet({
        request: makeReq('https://lain.bgm.tv/pic/cover/l/a/b/ssrf.jpg', '203.0.113.74'),
        env: {},
        waitUntil: () => {},
      });
      assert.notEqual(res.status, 200, `redirect to ${bad} must not be passed through as 200`);
      assert.ok(res.status >= 400, `redirect to ${bad} must be rejected, got ${res.status}`);
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});
