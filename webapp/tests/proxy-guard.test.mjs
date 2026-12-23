import test from 'node:test';
import assert from 'node:assert/strict';

import { onRequestGet, onRequestPost } from '../functions/api/proxy.js';
import { consumeRateLimit } from '../functions/_shared/rate-limit.js';

test('proxy POST rejects unsupported upstream methods without fetching', async () => {
  const origFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; return new Response('ok'); };
  try {
    const req = new Request('https://manganest-web.pages.dev/api/proxy', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/x', method: 'DELETE' }),
    });
    const res = await onRequestPost({ request: req });
    assert.equal(res.status, 405);
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('proxy POST rejects oversized request bodies before parsing', async () => {
  const origFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; return new Response('ok'); };
  try {
    const big = 'x'.repeat(600 * 1024);
    const req = new Request('https://manganest-web.pages.dev/api/proxy', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/x', body: big }),
    });
    const res = await onRequestPost({ request: req });
    assert.equal(res.status, 413);
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('proxy GET rejects upstream responses declared over the byte cap', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const r = new Response('x', { status: 200, headers: { 'content-type': 'image/jpeg' } });
    r.headers.set('content-length', String(100 * 1024 * 1024));
    return r;
  };
  try {
    const target = 'https://lain.bgm.tv/big.jpg';
    const req = new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(target), {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    const res = await onRequestGet({ request: req });
    assert.equal(res.status, 413);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('proxy GET cache key ignores unrelated query params', async () => {
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) { const hit = store.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { store.set(req.url, res.clone()); },
    },
  };
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  };
  try {
    const target = 'https://lain.bgm.tv/pic/cover/l/a/b/123.jpg';
    const makeReq = (extra) => new Request(
      'https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(target) + extra,
      { headers: { 'sec-fetch-site': 'same-origin' } },
    );
    const pending = [];
    await onRequestGet({ request: makeReq(''), waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    await onRequestGet({ request: makeReq('&x=rand'), waitUntil: (p) => pending.push(p) });
    assert.equal(calls, 1, 'extra random query params must not bypass the edge cache');
  } finally {
    globalThis.caches = origCaches;
    globalThis.fetch = origFetch;
  }
});

test('consumeRateLimit blocks requests beyond the window limit', async () => {
  const req = new Request('https://manganest-web.pages.dev/api/proxy', {
    headers: { 'cf-connecting-ip': '203.0.113.9' },
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await consumeRateLimit({}, req, 'test-scope', 3, 60)).ok, true);
  }
  const blocked = await consumeRateLimit({}, req, 'test-scope', 3, 60);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter > 0);
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProxyAllowlist, checkProxyTarget, isKnownSourceHost } from '../functions/_shared/proxy-policy.js';
import { clientIp } from '../functions/_shared/rate-limit.js';
import { collectDynamicProxyHosts } from '../../tools/sync_proxy_allowlist.mjs';

const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function proxyGetReq(u, extra = {}) {
  return new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(u), {
    headers: { 'sec-fetch-site': 'same-origin', ...extra },
  });
}

test('proxy rejects non-allowlisted text and image domains (including lookalike suffix)', async () => {
  const origFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; return new Response('secret'); };
  try {
    for (const u of [
      'https://example.com/page',
      'https://api.bgm.tv.evil.com/x.json',
      'https://lain.bgm.tv.attacker.org/pic.jpg',
      'https://example.com/photo.jpg',
    ]) {
      const res = await onRequestGet({ request: proxyGetReq(u) });
      assert.equal(res.status, 403, u + ' must be rejected by allowlist');
    }
    const postRes = await onRequestPost({
      request: new Request('https://manganest-web.pages.dev/api/proxy', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/api', method: 'GET' }),
      }),
    });
    assert.equal(postRes.status, 403);
    assert.equal(called, 0, 'rejected targets must never trigger upstream fetch');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('proxy allows non-allowlisted HLS segments but blocks non-media content-type on media channel', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('html')) {
      return new Response('<html>free proxy</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    return new Response(new Uint8Array([0x47, 0x40]), { status: 200, headers: { 'Content-Type': 'video/MP2T' } });
  };
  try {
    const okRes = await onRequestGet({ request: proxyGetReq('https://cdn-unknown-xyz.example/ts/1.ts') });
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('cache-control') || '', /no-store/);

    // 用 .ts 路径伪装但上游返回网页，必须拒绝
    const badRes = await onRequestGet({ request: proxyGetReq('https://cdn-unknown-xyz.example/html.ts') });
    assert.equal(badRes.status, 403);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('proxy .key is never edge-cached and is capped at 1KB', async () => {
  const origFetch = globalThis.fetch;
  const seenInit = [];
  globalThis.fetch = async (url, init) => {
    seenInit.push(init);
    if (String(url).includes('big')) {
      return new Response(new Uint8Array(2048), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    return new Response(new Uint8Array(16), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  };
  try {
    const r1 = await onRequestGet({ request: proxyGetReq('https://lain.bgm.tv/hls/k.key') });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.equal(seenInit[0].cf, undefined, '.key must not set cacheEverything');
    const r2 = await onRequestGet({ request: proxyGetReq('https://lain.bgm.tv/hls/big.key') });
    assert.equal(r2.status, 413);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('proxy redirect hop to non-allowlisted host is blocked', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 302, headers: { Location: 'https://evil.example/steal' } });
  try {
    const res = await onRequestGet({ request: proxyGetReq('https://api.bgm.tv/v0/subjects/1') });
    assert.equal(res.status, 502);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('allowlist combines static suffixes, KV dynamic hosts and PROXY_EXTRA_HOSTS', () => {
  const allow = buildProxyAllowlist({ PROXY_EXTRA_HOSTS: 'custom-source.example.com' }, { hosts: ['www.dyn-jm-example.cc'] });
  assert.equal(isKnownSourceHost('www.dyn-jm-example.cc', allow), true);
  assert.equal(isKnownSourceHost('custom-source.example.com', allow), true);
  assert.equal(isKnownSourceHost('evil.com', allow), false);
  assert.equal(isKnownSourceHost('bgm.tv.evil.com', allow), false);
});

test('onsrc_sites.json base/api/cover_hosts are all covered by static allowlist', () => {
  const seed = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'desktop/online_seed/onsrc_sites.json'), 'utf8'));
  const allow = buildProxyAllowlist({}, null);
  for (const s of seed.sites) {
    const hosts = [s.base, s.api].filter(Boolean).map((u) => new URL(u).hostname);
    for (const h of hosts) assert.equal(isKnownSourceHost(h, allow), true, s.id + ' host ' + h);
    for (const ch of (s.cover_hosts || [])) {
      const clean = ch.replace(/^\./, '');
      assert.equal(checkProxyTarget(new URL('https://' + clean + '/cover/a.jpg'), 'GET', allow).ok, true, s.id + ' cover_host ' + ch);
    }
  }
});

test('collectDynamicProxyHosts decrypts JM feed and setting img_host with mock fetch', async () => {
  const crypto = await import('node:crypto');
  function enc(obj, secret) {
    const md5Hex = crypto.createHash('md5').update(secret, 'utf8').digest('hex');
    const c = crypto.createCipheriv('aes-256-ecb', Buffer.from(md5Hex, 'utf8'), null);
    return Buffer.concat([c.update(Buffer.from(JSON.stringify(obj), 'utf8')), c.final()]).toString('base64');
  }
  const nowSpy = Date.now;
  const fixedMs = 1700000000000;
  Date.now = () => fixedMs;
  try {
    const time = Math.floor(fixedMs / 1000);
    const exactMock = async (url) => {
      const u = String(url);
      if (u.includes('newsvr')) {
        return new Response(enc({ Server: ['www.mock-jm-a.test', 'www.mock-jm-b.test'] }, 'diosfjckwpqpdfjkvnqQjsik'));
      }
      if (u.startsWith('https://www.mock-jm-a.test/setting')) {
        return new Response(JSON.stringify({ data: enc({ img_host: 'https://img.mock-jm.test' }, `${time}185Hcomic3PAPP7R`) }), { status: 200 });
      }
      return new Response('blocked', { status: 403 });
    };
    const r = await collectDynamicProxyHosts(exactMock);
    assert.ok(r.hosts.includes('www.mock-jm-a.test'));
    assert.ok(r.hosts.includes('www.mock-jm-b.test'));
    assert.ok(r.hosts.includes('img.mock-jm.test'));
  } finally {
    Date.now = nowSpy;
  }
});

test('clientIp trusts only CF-Connecting-IP and ignores spoofed X-Forwarded-For', () => {
  const req = new Request('https://manganest-web.pages.dev/api/proxy', {
    headers: { 'x-forwarded-for': '1.2.3.4' },
  });
  assert.equal(clientIp(req), 'unknown');
  const cfReq = new Request('https://manganest-web.pages.dev/api/proxy', {
    headers: { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4' },
  });
  assert.equal(clientIp(cfReq), '203.0.113.7');
});

test('service worker activate keeps current and previous build caches only', async () => {
  const vm = await import('node:vm');
  const swCode = fs.readFileSync(path.join(TEST_ROOT, 'webapp/sw.js'), 'utf8');
  const existing = ['manganest-web-old1', 'manganest-web-old2', 'manganest-web-new', 'manganest-covers-v2', 'stale-other'];
  const deleted = [];
  const handlers = {};
  const cacheStore = new Map(existing.map((k) => [k, { match: async () => null, put: async () => {} }]));
  const ctx = {
    self: {
      location: { origin: 'https://manganest-web.pages.dev' },
      addEventListener: (ev, fn) => { handlers[ev] = fn; },
      clients: { claim: async () => {} },
    },
    caches: {
      keys: async () => existing,
      open: async (k) => cacheStore.get(k) || { match: async () => null, put: async () => {} },
      match: async () => null,
      delete: async (k) => { deleted.push(k); return true; },
    },
    fetch: async () => ({ ok: false }),
    Promise, RegExp, URL, console,
  };
  vm.createContext(ctx);
  vm.runInContext(swCode.replace('__BUILD_ID__', 'new').replace('__PRECACHE_COVERS__', '[]'), ctx);
  await new Promise((resolve) => {
    handlers.activate({ waitUntil: (p) => p.then(resolve) });
  });
  assert.ok(!deleted.includes('manganest-web-new'));
  assert.ok(!deleted.includes('manganest-web-old2'), 'previous generation cache must be kept');
  assert.ok(!deleted.includes('manganest-covers-v2'));
  assert.ok(deleted.includes('manganest-web-old1'), 'two generations old must be deleted');
});
