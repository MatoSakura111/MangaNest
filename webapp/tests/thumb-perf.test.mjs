import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { onRequestGet } from '../functions/api/proxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bootImagesCode = fs.readFileSync(path.resolve(__dirname, '../web-shim/boot-images.js'), 'utf8');

function loadBootImages(extraMhweb) {
  function FakeImg() { this.dataset = {}; this.__src = ''; this.referrerPolicy = ''; }
  Object.defineProperty(FakeImg.prototype, 'src', {
    configurable: true,
    get() { return this.__src; },
    set(v) { this.__src = v; },
  });
  function FakeEl() {}
  FakeEl.prototype.setAttribute = function () {};
  FakeEl.prototype.getAttribute = function () { return null; };
  const win = {
    location: { href: 'https://web.example/', origin: 'https://web.example/', pathname: '/' },
    devicePixelRatio: 1.5,
    addEventListener() {},
    HTMLImageElement: FakeImg,
  };
  const doc = {
    addEventListener() {},
    getElementById() { return null; },
    querySelectorAll() { return []; },
    documentElement: null,
  };
  const mhweb = Object.assign({
    vfs: { coverPool: { get() { return null; }, putBlob() {} }, pagePool: {} },
  }, extraMhweb || {});
  const fn = new Function('window', 'document', 'HTMLImageElement', 'Element', 'MHWEB', 'Event', 'URL', 'console', 'fetch',
    bootImagesCode + '\nreturn window.MHBOOT_IMAGES({ root: window, MHWEB: MHWEB });');
  const api = fn(win, doc, FakeImg, FakeEl, mhweb,
    function (name) { this.type = name; }, URL, console, win.fetch);
  return { api, FakeImg, win, mhweb };
}

test('prebaked map.json hit serves local static small-tier cover without /api/proxy', async () => {
  const remoteL = 'https://lain.bgm.tv/pic/cover/l/zz/98765.jpg';
  const key = remoteL.replace(/^https?:/i, '');
  const mapJson = { [key]: '/prebaked/covers/98765_static.jpg' };
  let mapFetches = 0;
  const { api, FakeImg, win } = loadBootImages();
  win.fetch = async (u) => {
    mapFetches += 1;
    return { ok: true, json: async () => mapJson };
  };
  // Load module with fetch preconfigured on window
  function FakeImg2() { this.dataset = {}; this.__src = ''; this.referrerPolicy = ''; }
  Object.defineProperty(FakeImg2.prototype, 'src', {
    configurable: true, get() { return this.__src; }, set(v) { this.__src = v; },
  });
  function FakeEl() {}
  FakeEl.prototype.setAttribute = function () {};
  FakeEl.prototype.getAttribute = function () { return null; };
  const win2 = Object.assign(Object.create(win), { fetch: win.fetch, devicePixelRatio: 1.5 });
  win2.HTMLImageElement = FakeImg2;
  const fn = new Function('window', 'document', 'HTMLImageElement', 'Element', 'MHWEB', 'Event', 'URL', 'console',
    bootImagesCode + '\nreturn window.MHBOOT_IMAGES({ root: window, MHWEB: window.__MHWEB_TEST });');
  const mhweb = { vfs: { coverPool: {}, pagePool: {} } };
  win2.__MHWEB_TEST = mhweb;
  const api2 = fn(win2, { addEventListener() {}, getElementById() { return null; } }, FakeImg2, FakeEl, mhweb,
    function (n) { this.type = n; }, URL, console);
  await api2.loadCoverUrlMap();

  const img = new FakeImg2();
  img.dataset.mhVsrc = '';
  api2.scheduleVirtualImg(img, '/api/anime/pic?u=' + encodeURIComponent(remoteL) + '&w=240');
  assert.equal(mapFetches, 1, 'map.json fetched only once');
  assert.ok(img.__src.startsWith('/prebaked/covers/'), `must use local static cover, got ${img.__src}`);
  assert.ok(!img.__src.includes('/api/proxy'), 'local static cover must NOT touch /api/proxy');
  assert.ok(img.__src.startsWith('/prebaked/covers/m/'), `w=240@1.5x picks prebaked m tier: ${img.__src}`);

  // Miss in map falls back to Bangumi small-tier proxy, and map still not refetched
  const imgMiss = new FakeImg2();
  const otherRemote = 'https://lain.bgm.tv/pic/cover/l/zz/unbaked000.jpg';
  api2.scheduleVirtualImg(imgMiss, '/api/anime/pic?u=' + encodeURIComponent(otherRemote) + '&w=240');
  assert.ok(imgMiss.__src.startsWith('/api/proxy?u='), 'unbaked cover uses small-tier proxy fallback');
  assert.ok(!decodeURIComponent(imgMiss.__src).includes('/pic/cover/l/'), 'fallback still avoids /l/ original');
  assert.equal(mapFetches, 1);
  void api;
});

test('searchTag serves offsets 0/20/40 from prebaked local-cover pages without live Bangumi calls', async () => {
  const items = [];
  for (let i = 0; i < 60; i++) {
    items.push({ id: i + 1, title: '番' + i, cover: '/prebaked/covers/c' + i + '.jpg' });
  }
  let liveCalls = 0;
  const C = {
    MHWEB: { idb: null },
    loadPrebakedJson: async (p) => {
      if (p === '/prebaked/tags/index.json') return { tags: [{ tag: '治愈', key: 'k001' }] };
      if (p === '/prebaked/tags/k001.json') return { ok: true, items, total: 100, hasMore: items.length < 100 };
      return null;
    },
    bgmJson: async () => {
      liveCalls += 1;
      return { data: [{ id: 900, name: 'Live', name_cn: '实时番', images: { large: 'https://lain.bgm.tv/pic/cover/l/1.jpg' } }], total: 100 };
    },
    mapSubjectItem: (it) => it,
    subjectCache: new Map(),
    pickImg: (im) => (im && im.large) || '',
    lruSet: () => {},
  };
  const searchCode = fs.readFileSync(path.resolve(__dirname, '../web-shim/online-search.js'), 'utf8');
  const mod = new Function('window', 'C', searchCode + '\nreturn window.MHONLINE_SEARCH(C);')({}, C);
  const p0 = await mod.searchTag('治愈', 0);
  const p1 = await mod.searchTag('治愈', 20);
  const p2 = await mod.searchTag('治愈', 40);
  assert.equal(p0.items.length, 20);
  assert.equal(p1.items[0].title, '番20');
  assert.equal(p2.items[0].title, '番40');
  assert.equal(p2.hasMore, true);
  assert.ok(p0.items.every((x) => x.cover.startsWith('/prebaked/covers/')), 'all page covers are local static paths');
  assert.equal(liveCalls, 0, 'first 3 pages must never call live Bangumi');
  await mod.searchTag('治愈', 60);
  assert.equal(liveCalls, 1, 'page 4 (beyond 60 prebaked items) falls back to live search');
});

test('bgmThumbUrl maps Bangumi covers to smallest crisp tier per requested w (drops /l/ for thumbnails)', () => {
  const { api } = loadBootImages();
  const lUrl = 'https://lain.bgm.tv/pic/cover/l/ab/12345.jpg';
  const u400 = api.resolveAnimePicUrl(lUrl, '400');
  assert.ok(u400.startsWith('/api/proxy?u='));
  const decoded400 = decodeURIComponent(u400);
  assert.ok(decoded400.includes('/pic/cover/c/ab/12345.jpg'), `w=400 must map to /c/ tier: ${decoded400}`);
  assert.ok(!decoded400.includes('/pic/cover/l/'), 'w=400 must not pull /l/ large original');

  const u108 = api.resolveAnimePicUrl(lUrl, '108');
  assert.ok(decodeURIComponent(u108).includes('/pic/cover/m/ab/12345.jpg'), 'w=108 maps to /m/ tier');

  const u800 = api.resolveAnimePicUrl(lUrl, '800');
  assert.ok(decodeURIComponent(u800).includes('/pic/cover/l/ab/12345.jpg'), 'explicit w=800 keeps /l/ tier');

  // Non-Bangumi host unchanged and still gets referer
  const srcCover = api.resolveAnimePicUrl('https://img.example-source.com/a.jpg', '400');
  assert.ok(srcCover.includes('r=' + encodeURIComponent('https://img.example-source.com')));
});

test('/api/anime/cover resolves subject once per session memo and reuses small-tier proxy URL', async () => {
  let getSubjectCalls = 0;
  const { api, FakeImg } = loadBootImages({
    onlineAnime: {
      prebakedCoverFor: async () => '',
      getSubject: async () => {
        getSubjectCalls += 1;
        return { ok: true, cover: 'https://lain.bgm.tv/pic/cover/l/ab/999.jpg' };
      },
    },
  });
  const vurl = '/api/anime/cover?name=TestShow&w=320';
  const img1 = new FakeImg();
  const img2 = new FakeImg();
  await api.resolveImgElement(img1, vurl);
  await api.resolveImgElement(img2, vurl);
  assert.equal(getSubjectCalls, 1, 'second render must reuse session memo without another getSubject request');
  assert.ok(img1.__src && img1.__src === img2.__src, 'both imgs get identical cached proxy URL');
  assert.ok(decodeURIComponent(img1.__src).includes('/pic/cover/c/ab/999.jpg'), 'resolved cover uses /c/ tier');
});

test('proxy GET serves static image edge-cache hits before rate limiter or KV allowlist lookups', async () => {
  const origCaches = globalThis.caches;
  const origFetch = globalThis.fetch;
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) { const hit = store.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { store.set(req.url, res.clone()); },
    },
  };
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  };
  try {
    const target = 'https://lain.bgm.tv/pic/cover/c/ab/unique777.jpg';
    const req = new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(target), {
      headers: { 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': '203.0.113.201' },
    });
    const pending = [];
    const r1 = await onRequestGet({
      request: req, env: {}, waitUntil: (p) => pending.push(p),
    });
    await Promise.all(pending);
    assert.equal(r1.status, 200);
    assert.equal(upstreamCalls, 1);

    let limitCalls = 0, kvCalls = 0;
    const hostileEnv = {
      RATE_LIMITER: { limit: async () => { limitCalls += 1; return { success: false }; } },
      SITE_DEFAULTS: { get: async () => { kvCalls += 1; throw new Error('KV must not run on cache hit'); } },
    };
    const r2 = await onRequestGet({ request: req, env: hostileEnv, waitUntil: () => {} });
    assert.equal(r2.status, 200, 'cache hit must succeed even when rate limiter is exhausted');
    assert.equal(limitCalls, 0, 'rate limiter not called on cache hit');
    assert.equal(kvCalls, 0, 'KV allowlist not queried on cache hit');
    assert.equal(upstreamCalls, 1, 'upstream not called on cache hit');
  } finally {
    globalThis.caches = origCaches;
    globalThis.fetch = origFetch;
  }
});

test('proxy GET separates image rate-limit scope (proxy-img) from text API scope (proxy-get)', async () => {
  const origFetch = globalThis.fetch;
  const scopes = [];
  globalThis.fetch = async (url) => {
    const isJpg = String(url).endsWith('.jpg');
    return new Response(isJpg ? new Uint8Array([1, 2, 3]) : JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': isJpg ? 'image/jpeg' : 'application/json' },
    });
  };
  const env = {
    RATE_LIMITER: {
      limit: async ({ key }) => { scopes.push(key.split(':')[0]); return { success: true }; },
    },
  };
  try {
    const imgUrl = 'https://lain.bgm.tv/pic/cover/m/no-cache-img-' + Date.now() + '.jpg';
    const apiUrl = 'https://api.bgm.tv/v0/subjects/' + (Date.now() % 100000);
    await onRequestGet({
      request: new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(imgUrl), {
        headers: { 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': '198.51.100.77' },
      }),
      env, waitUntil: () => {},
    });
    await onRequestGet({
      request: new Request('https://manganest-web.pages.dev/api/proxy?u=' + encodeURIComponent(apiUrl), {
        headers: { 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': '198.51.100.77' },
      }),
      env, waitUntil: () => {},
    });
    assert.ok(scopes.includes('proxy-img'), `expected proxy-img scope, got ${scopes.join(',')}`);
    assert.ok(scopes.includes('proxy-get'), `expected proxy-get scope, got ${scopes.join(',')}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});
