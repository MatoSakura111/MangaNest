import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHIM = path.join(ROOT, 'web-shim');
const SYNC_KEY = 'MangaNest-云同步备份.json';
const LEGACY_KEY = 'manganest-sync/snapshot.json';

/** 内存 WebDAV 服务端：支持 MKCOL、GET(ETag)、PUT(If-Match / If-None-Match 412 冲突)、DELETE、PROPFIND */
function createDavServer() {
  const files = new Map();
  const dirs = new Set(['']);
  let seq = 1;
  const calls = [];
  let onBeforePut = null;
  let denyDelete = false;

  function etagFor(path, text) {
    seq += 1;
    return `"etag-${seq}"`;
  }

  async function handle(urlStr, init = {}) {
    const u = new URL(urlStr);
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const method = String(init.method || 'GET').toUpperCase();
    const hdrs = new Headers(init.headers || {});
    calls.push({ method, path: rel, ifMatch: hdrs.get('if-match'), ifNone: hdrs.get('if-none-match') });

    if (method === 'MKCOL') {
      if (dirs.has(rel)) return new Response('exists', { status: 405 });
      dirs.add(rel);
      return new Response('', { status: 201 });
    }
    if (method === 'GET') {
      if (!files.has(rel)) return new Response('nf', { status: 404 });
      const f = files.get(rel);
      return new Response(f.text, { status: 200, headers: { ETag: f.etag, 'Content-Type': 'application/json' } });
    }
    if (method === 'PUT') {
      if (onBeforePut && rel === SYNC_KEY) {
        const hook = onBeforePut;
        onBeforePut = null;
        await hook(files, rel, etagFor);
      }
      const im = hdrs.get('if-match');
      const inm = hdrs.get('if-none-match');
      const existing = files.get(rel);
      if (im && (!existing || existing.etag !== im)) {
        return new Response('precondition failed', { status: 412 });
      }
      if (inm === '*' && existing) {
        return new Response('already exists', { status: 412 });
      }
      const text = typeof init.body === 'string' ? init.body : String(init.body || '');
      const et = etagFor(rel, text);
      files.set(rel, { text, etag: et });
      return new Response('', { status: 201, headers: { ETag: et } });
    }
    if (method === 'DELETE') {
      if (denyDelete) return new Response('forbidden', { status: 403 });
      if (!files.has(rel)) return new Response('nf', { status: 404 });
      files.delete(rel);
      return new Response('', { status: 204 });
    }
    if (method === 'PROPFIND') {
      const prefix = rel.endsWith('/') ? rel : rel + '/';
      const entries = [...files.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
      const body = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">'
        + entries.map((k) => `<D:response><D:href>/${k}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>${files.get(k).text.length}</D:getcontentlength></D:prop></D:propstat></D:response>`).join('')
        + '</D:multistatus>';
      return new Response(body, { status: 207, headers: { 'Content-Type': 'application/xml' } });
    }
    return new Response('unsupported', { status: 405 });
  }
  return {
    files, calls,
    setBeforePutHook(fn) { onBeforePut = fn; },
    setDenyDelete(v) { denyDelete = !!v; },
    async fetch(url, init) { return handle(url, init); },
  };
}

/* Node 无 DOMParser：仅实现 webdav.js parsePropfind 用到的最小子树接口。 */
function makeFakeDOMParser() {
  return class {
    parseFromString(xml) {
      const responses = [...String(xml).matchAll(/<(?:D:)?response\b[^>]*>([\s\S]*?)<\/(?:D:)?response>/g)].map((m) => m[1]);
      const nodes = responses.map((body) => ({
        getElementsByTagNameNS: (_ns, name) => {
          if (name === 'href') {
            const h = /<(?:D:)?href[^>]*>([\s\S]*?)<\/(?:D:)?href>/.exec(body);
            return h ? [{ textContent: h[1].trim() }] : [];
          }
          if (name === 'collection') return /<(?:D:)?collection\b/.test(body) ? [{}] : [];
          if (name === 'getcontentlength') {
            const m = /<(?:D:)?getcontentlength[^>]*>(\d+)<\/(?:D:)?getcontentlength>/.exec(body);
            return m ? [{ textContent: m[1] }] : [];
          }
          if (name === 'getlastmodified') {
            const m = /<(?:D:)?getlastmodified[^>]*>([\s\S]*?)<\/(?:D:)?getlastmodified>/.exec(body);
            return m ? [{ textContent: m[1] }] : [];
          }
          return [];
        },
        getElementsByTagName: () => [],
      }));
      return {
        getElementsByTagName: (name) => (name === 'parsererror' ? [] : nodes),
        getElementsByTagNameNS: (_ns, name) => (name === 'response' ? nodes : []),
      };
    }
  };
}

function loadEnv({ localKv = {}, server, mountName = 'T' }) {
  const kv = Object.assign({
    webdav_mounts: [{ id: 'wd1', name: mountName, url: 'https://dav.example', username: '', password: '' }],
    config: { cloudSyncEnabled: true },
  }, localKv);
  const ls = new Map();
  const ctx = {
    window: {}, console, Date, JSON, Math, Object, Array, Number, String, Boolean,
    Map, Set, Promise, TextEncoder, TextDecoder, crypto: globalThis.crypto,
    Headers, Response, Request, URL, DOMParser: makeFakeDOMParser(),
    localStorage: { setItem: (k, v) => ls.set(k, String(v)), getItem: (k) => ls.get(k) || null },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.MHWEB = {
    origFetch: (url, init) => server.fetch(url, init),
    idb: {
      async get(kind, key) { return kv[key] === undefined ? null : JSON.parse(JSON.stringify(kv[key])); },
      async set(kind, key, val) { kv[key] = JSON.parse(JSON.stringify(val)); },
    },
    vfs: { booksById: new Map(), reloadWebDavMounts: async () => {} },
  };
  vm.createContext(ctx);
  for (const f of ['webdav.js', 'sync-snapshot-core.js', 'sync-manager.js', 'virtual-routes-core_cfg.js']) {
    vm.runInContext(fs.readFileSync(path.join(SHIM, f), 'utf8'), ctx, { filename: f });
  }
  const C = {
    MHWEB: ctx.MHWEB,
    APP_VERSION: 'test',
    queueState: {},
    fetchSiteDefaults: async () => null,
    siteWall: () => null,
    getConfig: async () => ctx.MHWEB.idb.get('kv', 'config'),
    getEffectiveConfig: async () => ({}),
    saveConfig: async (p) => p,
    getProgress: async () => kv.progress || { progress: {} },
    jsonResp: (data, status = 200) => ({ status, data }),
    parseJsonBody: async (raw) => (raw ? JSON.parse(raw) : { target: 'webdav:wd1' }),
    animeRootsOf: () => [],
    animePathKey: (x) => String(x || ''),
    animeIsEpDone: (pos, dur, done) => !!done || (dur > 0 && pos / dur >= 0.9),
  };
  return { handler: ctx.window.MHVAPI_ROUTES_G1(C), kv, sync: ctx.MHWEB.sync, ctx };
}

test('sync/cloud reads and writes canonical MangaNest-云同步备份.json with ETag', async () => {
  const server = createDavServer();
  const { handler, kv } = loadEnv({
    localKv: {
      progress: { progress: { bLocal: { page: 7, total: 20, at: '2026-12-20T00:00:00Z' } }, readerMode: 'scroll' },
      anime_online_watch: { '芙莉莲': { ep: 5, pos: 300, duration: 1200, done: false, at: '2026-12-20T00:00:00Z' } },
    },
    server,
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), JSON.stringify({ target: 'webdav:wd1' }), {});
  assert.equal(res.data.ok, true, JSON.stringify(res.data));
  assert.equal(res.data.created, true);
  assert.equal(res.data.mangaCount, 1);
  assert.equal(server.files.has(SYNC_KEY), true, '远端必须写单对象新键 MangaNest-云同步备份.json');
  assert.equal(server.files.has(LEGACY_KEY), false, '新装不再写旧键 manganest-sync/snapshot.json');
  assert.equal(server.files.has('manganest-progress.json'), false, '绝不写旧 manganest-progress.json');
  assert.equal([...server.files.keys()].some((k) => k.startsWith('manganest-sync/history/')), false, '不再堆积历史快照');

  // 模拟桌面端写入了桌面格式快照（含桌面书籍进度 + anime.onlineWatch）
  const snap = JSON.parse(server.files.get(SYNC_KEY).text);
  snap.progress.progress['bDesk'] = { page: 33, total: 60, at: '2026-12-21T00:00:00Z' };
  snap.anime.onlineWatch['芙莉莲'] = { ep: 8, pos: 50, duration: 1200, done: false, at: '2026-12-22T00:00:00Z' };
  server.files.set(SYNC_KEY, { text: JSON.stringify(snap), etag: '"etag-desktop"' });

  const res2 = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(res2.data.ok, true);
  assert.equal(kv.progress.progress.bLocal.page, 7);
  assert.equal(kv.progress.progress.bDesk.page, 33, '网页端拉到了桌面写入的进度');
  assert.equal(kv.anime_online_watch['芙莉莲'].ep, 8, '网页端拉到了桌面追番进度');
  const after = JSON.parse(server.files.get(SYNC_KEY).text);
  assert.equal(after.progress.progress.bLocal.page, 7, '桌面快照里也合并了网页进度（双向互通）');
  assert.equal(server.files.has(LEGACY_KEY), false);
});

test('disabled gate blocks cloud sync without any cloud request unless cloudSyncEnabled is true', async () => {
  const server = createDavServer();
  const { handler, sync } = loadEnv({ localKv: { config: {} }, server });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), JSON.stringify({ target: 'webdav:wd1' }), {});
  assert.equal(res.data.ok, false);
  assert.equal(res.data.disabled, true);
  assert.equal(res.data.error, '云同步未开启');
  assert.equal(res.status, 400);
  assert.equal(server.calls.length, 0, '未开启时不得发起任何云端请求');
  assert.equal(server.files.size, 0);

  const direct = await sync.syncWebDav({ target: 'webdav:wd1' });
  assert.equal(direct.ok, false);
  assert.equal(direct.disabled, true);
  assert.equal(direct.error, '云同步未开启');
  assert.equal(server.calls.length, 0, '直接调用 syncWebDav 同样被门禁拦截');
});

test('legacy manganest-sync/snapshot.json is read once for migration, written to new key, then deleted with history', async () => {
  const server = createDavServer();
  const legacyUpdatedAt = Date.now() - 5000;
  const legacyDoc = {
    version: 2, schemaVersion: 2, app: 'manganest', updatedAt: legacyUpdatedAt,
    config: { startTab: 'anime', look: { bg: '#old' } },
    progress: { progress: { bOld: { page: 9, at: '2024-02-01T00:00:00Z' } }, readerMode: 'scroll' },
  };
  server.files.set(LEGACY_KEY, { text: JSON.stringify(legacyDoc), etag: '"legacy-v1"' });
  server.files.set('manganest-sync/history/snapshot-0.json', { text: JSON.stringify({ old: 1 }), etag: '"hist0"' });
  server.files.set('manganest-sync/history/snapshot-1.json', { text: JSON.stringify({ old: 2 }), etag: '"hist1"' });
  const { handler, kv } = loadEnv({
    localKv: { progress: { progress: { bLocal: { page: 2, at: '2024-01-01T00:00:00Z' } }, readerMode: 'scroll' } },
    server,
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(res.data.ok, true, JSON.stringify(res.data));
  assert.equal(res.data.uploaded, true, '迁移时即使内容相同也必须写入新键');
  assert.equal(kv.progress.progress.bOld.page, 9, '旧键内容被回退读取并合并');
  assert.equal(server.files.has(SYNC_KEY), true, '迁移后写入新键');
  const mergedNew = JSON.parse(server.files.get(SYNC_KEY).text);
  assert.equal(mergedNew.progress.progress.bLocal.page, 2, '本地进度也合并进新键');
  assert.equal(server.files.has(LEGACY_KEY), false, '迁移成功后删除旧键');
  assert.equal(server.files.has('manganest-sync/history/snapshot-0.json'), false, '旧历史快照被清理');
  assert.equal(server.files.has('manganest-sync/history/snapshot-1.json'), false, '旧历史快照被清理');
  assert.equal([...server.files.keys()].some((k) => k.startsWith('manganest-sync/history/')), false);
  assert.ok(server.calls.some((c) => c.method === 'DELETE' && c.path === LEGACY_KEY), '必须对旧键发 DELETE');
  const legacyGets = server.calls.filter((c) => c.method === 'GET' && c.path === LEGACY_KEY).length;
  assert.equal(legacyGets, 1, '旧键只在迁移时回退读一次');
});

test('PUT success deletes old manganest-sync/snapshot.json and DELETE failure does not block sync', async () => {
  const server = createDavServer();
  server.files.set(SYNC_KEY, {
    text: JSON.stringify({ version: 2, schemaVersion: 2, app: 'manganest', updatedAt: 1000, progress: { progress: {}, readerMode: 'scroll' } }),
    etag: '"new-v1"',
  });
  server.files.set(LEGACY_KEY, { text: JSON.stringify({ version: 2, updatedAt: 900, progress: { progress: {} } }), etag: '"legacy"' });
  server.setDenyDelete(true);
  const { handler } = loadEnv({
    localKv: { progress: { progress: { bNew: { page: 5, at: 5000 } } } },
    server,
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(res.data.ok, true, '删旧失败只告警不阻塞主同步');
  assert.equal(res.data.uploaded, true);
  assert.ok(Array.isArray(res.data.cleanupWarnings) && res.data.cleanupWarnings.length > 0, '删旧失败必须记录告警');
  assert.equal(server.files.has(LEGACY_KEY), true, '403 时旧键保留');

  // 服务端允许 DELETE 后再次上传：旧键被删除
  server.setDenyDelete(false);
  server.files.set(SYNC_KEY, {
    text: JSON.stringify({ version: 2, schemaVersion: 2, app: 'manganest', updatedAt: 1000, progress: { progress: {}, readerMode: 'scroll' } }),
    etag: '"new-v2"',
  });
  const { handler: h2, kv: kv2 } = loadEnv({
    localKv: { progress: { progress: { bNew2: { page: 6, at: 6000 } } } },
    server,
  });
  const res2 = await h2('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(res2.data.ok, true, JSON.stringify(res2.data));
  assert.equal(res2.data.uploaded, true);
  assert.equal(server.files.has(LEGACY_KEY), false, 'PUT 成功后立即删除旧键');
  assert.equal(kv2.progress.progress.bNew2.page, 6);
});

test('webdav sync prefers remote config updated later when local data is unchanged', async () => {
  const server = createDavServer();
  const remoteUpdatedAt = Date.now() - 5000;
  server.files.set(SYNC_KEY, {
    text: JSON.stringify({
      version: 2, schemaVersion: 2, app: 'manganest', updatedAt: remoteUpdatedAt,
      config: { startTab: 'anime', look: { bg: '#desktop' }, readingPref: 'dbl', libView: 'list' },
      progress: { progress: { bDesk: { page: 3, at: '2024-02-01T00:00:00Z' } }, readerMode: 'scroll' },
    }),
    etag: '"remote-newer"',
  });
  const { handler, kv } = loadEnv({
    localKv: {
      config: { cloudSyncEnabled: true, startTab: 'lib', look: { bg: '#web-old' }, readingPref: 'scroll', libView: 'card' },
      progress: { progress: { bLocal: { page: 1, at: '2024-01-01T00:00:00Z' } }, readerMode: 'scroll' },
    },
    server,
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), JSON.stringify({ target: 'webdav:wd1' }), {});
  assert.equal(res.data.ok, true, JSON.stringify(res.data));
  assert.equal(kv.config.startTab, 'anime', '桌面端较晚更新的配置同步到网页生效');
  assert.equal(kv.config.look.bg, '#desktop');
  assert.equal(kv.config.readingPref, 'dbl');
  assert.equal(kv.config.libView, 'list');
  assert.equal(kv.progress.progress.bLocal.page, 1, '本地进度不丢');
  assert.equal(kv.progress.progress.bDesk.page, 3, '远端进度导入');
});

test('ETag 412 conflict triggers refetch, re-merge and conditional retry without losing concurrent writes', async () => {
  const server = createDavServer();
  server.files.set(SYNC_KEY, {
    text: JSON.stringify({ version: 2, schemaVersion: 2, updatedAt: Date.now() - 10000, progress: { progress: { base: { page: 2, at: 1000 } } } }),
    etag: '"v1"',
  });
  const { handler, kv } = loadEnv({
    localKv: { progress: { progress: { mine: { page: 4, at: 2000 } } } },
    server,
  });
  // 第一次 PUT 前，另一个客户端抢先写入并改了 ETag
  server.setBeforePutHook(async (files, rel, makeTag) => {
    const cur = JSON.parse(files.get(rel).text);
    cur.progress.progress.racer = { page: 99, at: 3000 };
    files.set(rel, { text: JSON.stringify(cur), etag: makeTag(rel) });
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(res.data.ok, true, JSON.stringify(res.data));
  const finalRemote = JSON.parse(server.files.get(SYNC_KEY).text);
  for (const id of ['mine', 'racer', 'base']) {
    assert.ok(finalRemote.progress.progress[id], '远端并发数据与本地数据都必须保留：' + id);
    assert.ok(kv.progress.progress[id], '本地合并结果也必须包含：' + id);
  }
  const putIfMatchCalls = server.calls.filter((c) => c.method === 'PUT' && c.ifMatch);
  assert.ok(putIfMatchCalls.length >= 2, '首次 If-Match 失败后必须携带新 ETag 重试');
});

test('unchanged web export does not override newer desktop config during cloud sync', async () => {
  const server = createDavServer();
  const remoteUpdatedAt = Date.now() - 1000;
  server.files.set(SYNC_KEY, {
    text: JSON.stringify({
      version: 2, schemaVersion: 2, app: 'manganest', updatedAt: remoteUpdatedAt,
      config: { startTab: 'anime', look: { bg: '#desktop' }, readingPref: 'page' },
      progress: { progress: {}, readerMode: 'scroll' },
    }),
    etag: '"desk1"',
  });
  const { handler, kv } = loadEnv({
    localKv: { config: { cloudSyncEnabled: true, startTab: 'lib', look: { bg: '#web' }, readingPref: 'scroll' } },
    server,
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(res.data.ok, true, JSON.stringify(res.data));
  assert.equal(kv.config.startTab, 'anime', '桌面较新配置应同步到网页');
  assert.equal(kv.config.look.bg, '#desktop');
  assert.equal(kv.config.readingPref, 'page');
});

test('legacy manganest-progress.json is imported read-only once and never written again', async () => {
  const server = createDavServer();
  server.files.set('manganest-progress.json', {
    text: JSON.stringify({
      updatedAt: 1700000000000,
      progress: { progress: { oldBook: { page: 11, total: 50, at: '2026-12-01T00:00:00Z' } } },
      animeWatch: { '老番': { ep: 3, pos: 100, duration: 1200, at: '2026-12-01T00:00:00Z' } },
    }),
    etag: '"legacy1"',
  });
  const { handler, kv } = loadEnv({ server });
  const r1 = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(r1.data.ok, true);
  assert.equal(kv.progress.progress.oldBook.page, 11, '旧文件进度被一次性迁移进本地');
  assert.equal(kv.anime_online_watch['老番'].ep, 3);
  assert.equal(server.files.get('manganest-progress.json').text.includes('"page":11'), true, '旧文件原内容未被改写');

  const legacyGetsBefore = server.calls.filter((c) => c.method === 'GET' && c.path === 'manganest-progress.json').length;
  const r2 = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(r2.data.ok, true);
  const legacyGetsAfter = server.calls.filter((c) => c.method === 'GET' && c.path === 'manganest-progress.json').length;
  assert.equal(legacyGetsBefore, 1);
  assert.equal(legacyGetsAfter, 1, '迁移标记生效后第二次同步不再读取旧文件');
});
