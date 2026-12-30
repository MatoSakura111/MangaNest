import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHIM_DIR = path.resolve(__dirname, '../web-shim');

function makeDocument() {
  const els = new Map();
  const body = {
    children: [],
    appendChild(el) {
      this.children.push(el);
      if (el.id) els.set(el.id, el);
      return el;
    },
  };
  return {
    body,
    getElementById(id) { return els.get(id) || null; },
    createElement() {
      return {
        id: '', textContent: '', hidden: false, attrs: {}, style: {},
        setAttribute(k, v) { this.attrs[k] = v; },
      };
    },
  };
}

function idbContext(withDocument) {
  const events = [];
  const ctx = {
    console, Promise, Date, Math, JSON, Error, Object, Array, Number, String, Boolean,
    setTimeout, clearTimeout,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.dispatchEvent = (ev) => { events.push(ev); return true; };
  if (withDocument) ctx.document = makeDocument();
  ctx.__events = events;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'idb.js'), 'utf8'), ctx, { filename: 'idb.js' });
  return ctx;
}

test('WEB-01/DS-12: missing IndexedDB degrades to memory with status, event, banner and persisted:false', async () => {
  const ctx = idbContext(true);
  const setRes = await ctx.MHWEB.idb.set('kv', 'progress', { progress: { b1: { page: 2 } }, readerMode: 'scroll' });
  assert.equal(setRes.persisted, false, 'degraded write must not pretend success');
  assert.equal(setRes.degraded, true);
  assert.equal(ctx.MHWEB.idb.status.mode, 'memory');
  assert.equal(ctx.MHWEB.idb.isDegraded(), true);
  assert.ok(ctx.__events.some((ev) => ev.type === 'mh:storage-degraded'), 'must broadcast degraded event');
  const banner = ctx.document.getElementById('mhStorageBanner');
  assert.ok(banner, 'persistent banner must be created');
  assert.ok(banner.textContent.includes('刷新即丢'));
  const got = await ctx.MHWEB.idb.get('kv', 'progress');
  assert.equal(got.progress.b1.page, 2, 'memory fallback keeps in-session read-after-write');
  const thumbRes = await ctx.MHWEB.idb.set('thumbs', 't1', { at: 1 });
  assert.equal(thumbRes.persisted, false, 're-generable cache also reports not persisted, never throws');
  const delRes = await ctx.MHWEB.idb.del('kv', 'progress');
  assert.equal(delRes.persisted, false);
});

test('WEB-01: IndexedDB onblocked/onerror reject and record blocked message', async () => {
  const ctx = idbContext(true);
  let req = null;
  ctx.indexedDB = { open() { req = {}; return req; } };
  const pBlocked = ctx.MHWEB.idb.set('kv', 'config', { a: 1 });
  assert.ok(req && typeof req.onblocked === 'function');
  req.onblocked();
  const blockedRes = await pBlocked;
  assert.equal(blockedRes.persisted, false);
  assert.equal(ctx.MHWEB.idb.status.reason, 'blocked');
  assert.ok(ctx.MHWEB.idb.status.message.includes('另一标签页'));

  req = null;
  const pErr = ctx.MHWEB.idb.set('kv', 'anime_watch', {});
  assert.ok(req && typeof req.onerror === 'function');
  req.error = new Error('quota denied');
  req.onerror();
  const errRes = await pErr;
  assert.equal(errRes.persisted, false);
  assert.equal(ctx.MHWEB.idb.status.reason, 'open-error');
});

test('DS-12/WEB-01: upgrade with oldVersion creates missing stores; tx read error rejects instead of empty', async () => {
  const ctx = idbContext(false);
  const have = new Set(['kv']);
  const created = [];
  const db = {
    objectStoreNames: { contains: (n) => have.has(n) },
    createObjectStore: (n) => { have.add(n); created.push(n); return { name: n }; },
    transaction() {
      return {
        objectStore() {
          return {
            get() {
              const rq = {};
              setTimeout(() => { if (rq.onsuccess) rq.onsuccess(); }, 0);
              return rq;
            },
          };
        },
      };
    },
  };
  let req = null;
  ctx.indexedDB = { open() { req = { result: db }; return req; } };
  const p = ctx.MHWEB.idb.get('kv', 'kept');
  req.onupgradeneeded({ oldVersion: 1 });
  req.onsuccess();
  await p;
  assert.deepEqual(created.slice().sort(), ['blobs', 'handles', 'thumbs']);
  assert.equal(ctx.MHWEB.idb.status.upgradedFrom, 1);

  // transaction read error must reject to caller, never fall back to empty {}
  const ctx2 = idbContext(false);
  const badDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      return {
        objectStore() {
          return {
            get() {
              const rq = { error: new Error('tx boom') };
              setTimeout(() => { if (rq.onerror) rq.onerror(); }, 0);
              return rq;
            },
          };
        },
      };
    },
  };
  let open2 = null;
  ctx2.indexedDB = { open() { open2 = { result: badDb }; return open2; } };
  const getP = ctx2.MHWEB.idb.get('kv', 'anime_watch');
  open2.onsuccess();
  await assert.rejects(getP, /tx boom/);
});

function routerContext() {
  const ctx = {
    console, Response, URLSearchParams, Promise, Date, Math, JSON,
    Object, Array, Number, String, Boolean, RegExp, Error, Set, Map,
    setTimeout, clearTimeout,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const file of ['virtual-core.js', 'virtual-anime-helpers.js', 'virtual-routes-anime1.js']) {
    vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, file), 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function makeAnimeEnv(store, series, opts) {
  const ctx = opts && opts.ctx ? opts.ctx : routerContext();
  const db = new Map(Object.entries(store || {}).map(([k, v]) => [k, clone(v)]));
  const idbOverride = opts && opts.idb;
  const MHWEB = {
    idb: idbOverride || {
      get: async (_s, key) => (db.has(key) ? clone(db.get(key)) : undefined),
      set: async (_s, key, value) => { db.set(key, clone(value)); return { ok: true, persisted: true }; },
    },
    vfs: {
      init: async () => {},
      webdavClients: new Map(),
      needsPermRoots: new Set(),
      animeIndex: { files: [], series: series || [], ts: 0, at: '' },
    },
  };
  const C0 = { root: ctx, MHWEB, DEFAULT_CONFIG: {}, APP_VERSION: 'test', onlineJsCache: new Map() };
  const core = ctx.MHVAPI_CORE(C0);
  const helpers = ctx.MHVAPI_ANIME_HELPERS({});
  const cfg = { animeRoot: '', animeSources: [], animeBlocked: [] };
  const route = ctx.MHVAPI_ROUTES_G3({
    MHWEB, saveConfig: async () => {}, jsonResp: core.jsonResp, parseJsonBody: core.parseJsonBody,
    animeRootsOf: core.animeRootsOf, animeNameKey: core.animeNameKey, animePathKey: core.animePathKey,
    animeVisibleSeries: core.animeVisibleSeries, animeIsEpDone: helpers.animeIsEpDone,
    animeFurthestOnline: helpers.animeFurthestOnline, animeResumeCmp: helpers.animeResumeCmp,
  });
  const call = (method, url, body) => route(method, url, new URLSearchParams(), body === undefined ? null : JSON.stringify(body), cfg);
  return { ctx, db, call, route, MHWEB };
}

test('02 §F: card_key season/kind/bgmSid pure rules match desktop identity', () => {
  const env = makeAnimeEnv({});
  const id = env.MHWEB.animeIdentity;
  assert.ok(id, 'animeIdentity helper must be exported');
  assert.equal(id.cardKey('无职转生 第三季', '', 0, ''), 'title:无职转生#S3');
  assert.equal(id.cardKey('无职转生Ⅲ 到了异世界就拿出真本事', '', 0, ''), 'title:无职转生#S3');
  assert.notEqual(id.cardKey('无职转生 第二季', '', 0, ''), id.cardKey('无职转生 第三季', '', 0, ''));
  assert.equal(id.cardKey('无职转生 第四季', '', 0, ''), 'title:无职转生#S4');
  assert.equal(id.cardKey('无职转生 第六季', '', 0, ''), 'title:无职转生#S6');
  assert.equal(id.cardKey('无职转生 第十一季', '', 0, ''), 'title:无职转生#S11');
  assert.equal(id.cardKey('SPY×FAMILY Season 2 - 05', '', 0, ''), 'title:spy×family#S2');
  assert.equal(id.cardKey('某番 S03E14', '', 0, ''), 'title:某番#S3');
  assert.equal(id.cardKey('某番 Ⅳ', '', 0, ''), 'title:某番#S4');
  assert.equal(id.cardKey('The 100', '', 0, ''), 'title:the100#S1');
  assert.equal(id.cardKey('赛博朋克 2077', '', 0, ''), 'title:赛博朋克2077#S1');
  assert.equal(id.cardKey('86 不存在的战区', '', 0, ''), 'title:86不存在的战区#S1');
  assert.notEqual(id.cardKey('剧场版 X', '', 0, ''), id.cardKey('X', '', 0, ''));
  assert.equal(id.cardKey('剧场版 X', '', 0, 'movie'), 'title:movie:剧场版x#S1');
  assert.equal(id.cardKey('X', 'D:/x', 0, 'movie'), 'title:movie:x#S1');
  assert.equal(id.cardKey('无职转生 第三季', '', 501963, ''), 'bgm:501963');
  assert.notEqual(id.cardKey('同名', '', 501963, ''), id.cardKey('同名', '', 501964, ''));
  // episode parser sanity: 无职转生 3 - 14.mkv -> season 3, base 无职转生
  assert.equal(id.seasonOf('无职转生 3 - 14.mkv'), 3);
  assert.equal(id.parseTitle('无职转生 3 - 14.mkv').base, '无职转生');
});

test('04 mirror PL-12: unified isEpDone table including short clips', () => {
  const env = makeAnimeEnv({});
  const isDone = env.MHWEB.animeIdentity.isEpDone;
  assert.equal(isDone(1368, 1440, false), true);
  assert.equal(isDone(1320, 1440, false), true);
  assert.equal(isDone(1295, 1440, false), false);
  assert.equal(isDone(39, 40, false), true);
  assert.equal(isDone(30, 40, false), false);
  assert.equal(isDone(57, 60, false), true);
  assert.equal(isDone(55, 60, false), false);
  assert.equal(isDone(0, 0, true), true);
  assert.equal(isDone(0, 0, false), false);
});

test('WEB-01/02 §F: progress writes bgmSid, keeps per-source targets, degraded persisted:false', async () => {
  const localEp = '/anime/无职转生 S03/14.mkv';
  // 相对当前时间取确定未来值：保证 local 的 updatedAt 永远新于进度路由写入的在线记录（Date.now()）
  const localAt = new Date(Date.now() + 60_000).toISOString();
  const env = makeAnimeEnv({
    anime_bgm_meta: { '无职转生 第三季': { id: 501963 } },
    anime_watch: { [localEp]: { pos: 1200, duration: 1400, done: false, at: localAt } },
    anime_seen: { [localEp]: localAt },
  }, [{
    online: false, dir: '/anime/无职转生 S03', name: '无职转生 第三季', count: 14,
    eps: [{ path: localEp, e: 14, s: 3 }],
  }]);
  const progResp = await env.call('POST', '/api/anime/progress', {
    name: '无职转生Ⅲ 到了异世界就拿出真本事', kind: '', ep: 3, count: 12,
    label: '第 3 集', pos: 300, duration: 1400, done: false, bgmSid: 501963,
  });
  const prog = await progResp.json();
  assert.equal(prog.ok, true);
  assert.equal(prog.persisted, true);
  const stored = env.db.get('anime_online_watch');
  const rec = Object.values(stored)[0];
  assert.equal(rec.bgmSid, 501963, 'onlineWatch must persist bgmSid');
  const resume = await (await env.call('GET', '/api/anime/resume')).json();
  assert.equal(resume.items.length, 1, 'same bgmSid merges into one card');
  assert.equal(resume.items[0].key, 'bgm:501963');
  const targets = resume.items[0].targets;
  assert.equal(targets.length, 2, 'local and online targets kept independently');
  const tLocal = targets.find((t) => t.sourceKind === 'local');
  const tOnline = targets.find((t) => t.sourceKind === 'online');
  assert.equal(tLocal.ep, 14);
  assert.equal(tOnline.ep, 3, 'must not convert 14 <-> 3 across sources');
  assert.equal(resume.items[0].primaryTarget.sourceKind, 'local', 'primary chosen by updatedAt, not ep');

  // no bgmSid: TV season 3 merges; different season & movie stay separate
  const env2 = makeAnimeEnv({
    anime_watch: { '/x/ep14.mkv': { pos: 10, duration: 100, at: localAt } },
    anime_seen: { '/x/ep14.mkv': localAt },
    anime_online_watch: {
      '无职转生2': { name: '无职转生 第二季', ep: 1, label: '第 1 集', pos: 10, duration: 100, at: localAt, count: 12 },
      '剧场版无职': { name: '剧场版 无职转生', ep: 1, label: '第 1 集', pos: 10, duration: 100, at: localAt, count: 1 },
    },
  }, [{ online: false, dir: '/x', name: '无职转生 第三季', count: 14, eps: [{ path: '/x/ep14.mkv', e: 14, s: 3 }] }]);
  const r2 = await (await env2.call('GET', '/api/anime/resume')).json();
  assert.equal(r2.items.length, 3, 'S3, S2 and movie are distinct cards');

  // degraded IDB: progress route must not claim persisted
  const degradedIdb = {
    get: async () => undefined,
    set: async () => ({ ok: true, persisted: false, degraded: true, warning: '浏览器存储不可用' }),
    status: { mode: 'memory', message: '浏览器存储不可用' },
  };
  const envDeg = makeAnimeEnv({}, [], { idb: degradedIdb });
  const deg = await (await envDeg.call('POST', '/api/anime/progress', {
    path: '/x/ep01.mkv', pos: 10, duration: 100, done: false,
  })).json();
  assert.equal(deg.ok, true);
  assert.equal(deg.persisted, false);
  assert.ok(deg.warning && deg.warning.includes('存储不可用'));
});

test('WEB-03/02: player-settings enhance guarded, sync status field/failure and mobile copy', async () => {
  // WEB-03 guard: source still has catch + existence check (FE-07 preserved)
  const psSrc = fs.readFileSync(path.resolve(__dirname, '../../desktop/web/player-settings.js'), 'utf8');
  assert.ok(psSrc.includes("typeof enhanceApi.mh_player_enhance !== 'function'"));
  assert.ok(psSrc.includes("enhanceApi.mh_player_enhance(pdEnhancePayload(cfg))"));
  assert.ok(psSrc.includes(".catch(function (e)"));

  // WEB-02 mobile copy does not hint automatic realtime sync
  const mctx = { console, Promise, Object, String, Number, Boolean, Array, Math, Date, JSON };
  mctx.window = mctx; mctx.globalThis = mctx;
  vm.createContext(mctx);
  mctx.MHWEB = {};
  vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'mobile/settings.js'), 'utf8'), mctx, { filename: 'mobile/settings.js' });
  const backupMeta = mctx.MHWEB._m.SET_CAT_META.backup;
  assert.ok(backupMeta.sub.includes('手动'));
  assert.ok(backupMeta.sub.includes('不会自动'));

  // WEB-02 sync status field + failure propagation
  const rctx = { console, Response, URLSearchParams, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, RegExp, Error, Set, Map };
  rctx.window = rctx; rctx.globalThis = rctx;
  vm.createContext(rctx);
  for (const f of ['virtual-core.js', 'virtual-routes-core_cfg.js']) {
    vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, f), 'utf8'), rctx, { filename: f });
  }
  const core = rctx.MHVAPI_CORE({ root: rctx, MHWEB: { vfs: { webdavClients: new Map() } }, DEFAULT_CONFIG: {}, APP_VERSION: 'test', onlineJsCache: new Map() });
  let syncReturn = { ok: false, code: 'sync_failed', error: '云端同步失败：连接断开' };
  const G1 = rctx.MHVAPI_ROUTES_G1({
    MHWEB: {
      idb: { get: async (_s, k) => (k === 'webdav_mounts' ? [{ id: 'w1', name: 'D' }] : undefined) },
      sync: { syncWebDav: async () => syncReturn },
    },
    APP_VERSION: 'test', queueState: {}, fetchSiteDefaults: async () => null, siteWall: () => null,
    getConfig: async () => ({ lastCloudSyncAt: 123 }), getEffectiveConfig: async () => null,
    saveConfig: async () => null, getProgress: async () => null,
    jsonResp: core.jsonResp, parseJsonBody: core.parseJsonBody,
    animeRootsOf: () => [], animePathKey: (x) => x, animeIsEpDone: () => false,
  });
  const statusResp = await G1('GET', '/api/sync/status', new URLSearchParams(), null, { lastCloudSyncAt: 456 });
  const statusData = await statusResp.json();
  assert.equal(statusData.lastCloudSyncAt, 456);
  assert.equal(statusData.lastSyncAt, 456);
  assert.equal(statusData.ready, true);
  const cloudFail = await G1('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(cloudFail.status, 502, 'sync failure must not look like HTTP 200 success');
  const failData = await cloudFail.json();
  assert.equal(failData.ok, false);
  syncReturn = { ok: true, backend: 'WebDAV', updatedAt: 789 };
  const cloudOk = await G1('POST', '/api/sync/cloud', new URLSearchParams(), '{}', {});
  assert.equal(cloudOk.status, 200);
  const okData = await cloudOk.json();
  assert.equal(okData.ok, true);
});

test('WEB-01 saveProgress serializes read-modify-write and propagates persisted:false/reject', async () => {
  const store = new Map();
  const makeCtx = (idb) => {
    const ctx = { console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Set, Map, setTimeout, clearTimeout };
    ctx.window = ctx; ctx.globalThis = ctx;
    const MHWEB = { idb, vfs: { webdavClients: new Map() } };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(SHIM_DIR, 'virtual-core.js'), 'utf8'), ctx, { filename: 'virtual-core.js' });
    const core = ctx.MHVAPI_CORE({ root: ctx, MHWEB, DEFAULT_CONFIG: {}, APP_VERSION: 'test', onlineJsCache: new Map() });
    return { ctx, core, MHWEB };
  };
  const delay = () => new Promise((r) => setTimeout(r, 3));
  const slowIdb = {
    async get(_s, k) { await delay(); return store.has(k) ? clone(store.get(k)) : undefined; },
    async set(_s, k, v) { await delay(); store.set(k, clone(v)); return { ok: true, persisted: true }; },
  };
  const { core } = makeCtx(slowIdb);
  await Promise.all([
    core.saveProgress({ bookId: 'a', page: 1 }),
    core.saveProgress({ bookId: 'b', page: 2 }),
    core.saveProgress({ bookId: 'a', page: 3 }),
  ]);
  const saved = store.get('progress');
  assert.equal(saved.progress.a.page, 3, 'serialized writes must not lose later patch for same book');
  assert.equal(saved.progress.b.page, 2, 'serialized writes must not lose concurrent patch for other book');

  const degraded = makeCtx({
    get: async () => ({}),
    set: async () => ({ ok: true, persisted: false, degraded: true, warning: 'IDB 降级' }),
  });
  const degRes = await degraded.core.saveProgress({ bookId: 'c', page: 9 });
  assert.equal(degRes.persisted, false, 'saveProgress must not return blind true when storage degraded');
  assert.equal(degRes.warning, 'IDB 降级');

  const failing = makeCtx({
    get: async () => { throw new Error('read tx failed'); },
    set: async () => { throw new Error('should not write'); },
  });
  await assert.rejects(failing.core.saveProgress({ bookId: 'd', page: 1 }), /read tx failed/);
});
