import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'web-shim', 'virtual-routes-core_cfg.js'), 'utf8');

function loadRoutes(C) {
  const ctx = { window: {}, Promise, Date, JSON, Object, Array, Number, String, Math };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx.window.MHVAPI_ROUTES_G1(C);
}

function makeHandler({ kvExtra = {}, remoteDoc }) {
  const kv = Object.assign({
    'webdav_mounts': [{ id: 'wd1', name: 'T', url: 'https://dav.example', username: '', password: '' }],
    'anime_seen': {},
    'anime_online': { items: [{ id: 'card-1', title: '进击的巨人' }] },
    'anime_online_watch': {},
    'anime_watch': {},
    'progress': { progress: {} },
  }, kvExtra);
  const C = {
    MHWEB: {
      idb: {
        async get(kind, key) { return kv[key] === undefined ? null : JSON.parse(JSON.stringify(kv[key])); },
        async set(kind, key, val) { kv[key] = JSON.parse(JSON.stringify(val)); },
      },
      sync: { mergeSnapshots: (a) => a },
      WebDavClient: function () {
        return {
          async getText() { return JSON.stringify(remoteDoc); },
          async putText() { return true; },
        };
      },
    },
    APP_VERSION: 'test',
    queueState: {},
    fetchSiteDefaults: async () => null,
    siteWall: () => null,
    getConfig: async () => ({}),
    getEffectiveConfig: async () => ({}),
    saveConfig: async (p) => p,
    getProgress: async () => ({ progress: {} }),
    jsonResp: (data, status = 200) => ({ status, data }),
    parseJsonBody: async () => ({ target: 'webdav:wd1' }),
    animeRootsOf: () => [],
    animePathKey: (x) => String(x || ''),
    animeIsEpDone: (pos, dur, done) => !!done || (dur > 0 && pos / dur >= 0.9),
  };
  return { handler: loadRoutes(C), kv };
}

test('sync/cloud reads and writes the real anime watch keys and keeps ISO at', async () => {
  const older = '2026-12-10T08:00:00.000Z';
  const newer = '2026-12-15T09:30:00.000Z';
  const { handler, kv } = makeHandler({
    kvExtra: {
      anime_online_watch: { '进击的巨人': { ep: 3, pos: 100, duration: 1000, done: false, at: older } },
      anime_watch: { 'a/ep01.mp4': { pos: 100, duration: 1000, done: false, at: older } },
    },
    remoteDoc: {
      updatedAt: 1,
      progress: {},
      animeWatch: { '进击的巨人': { ep: 3, pos: 200, duration: 1000, done: false, at: newer } },
      animeLocal: { 'a/ep01.mp4': { pos: 200, duration: 1000, done: false, at: newer } },
    },
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '', {});
  assert.equal(res.data.ok, true);
  assert.equal(kv.anime_online_watch['进击的巨人'].at, newer, '应保留较新的 ISO 时间戳，不能被 Number() 清零');
  assert.equal(kv.anime_online_watch['进击的巨人'].pos, 200);
  assert.equal(kv.anime_watch['a/ep01.mp4'].at, newer);
  assert.equal(kv.anime_watch['a/ep01.mp4'].pos, 200);
  assert.deepEqual(kv.anime_online, { items: [{ id: 'card-1', title: '进击的巨人' }] }, '在线番卡片清单不能被同步污染');
});

test('sync/cloud keeps local ISO at when remote copy is older', async () => {
  const older = '2026-12-01T00:00:00.000Z';
  const newer = '2026-12-15T00:00:00.000Z';
  const { handler, kv } = makeHandler({
    kvExtra: {
      anime_online_watch: { '葬送的芙莉莲': { ep: 5, pos: 500, duration: 1000, done: false, at: newer } },
    },
    remoteDoc: {
      updatedAt: 1,
      progress: {},
      animeWatch: { '葬送的芙莉莲': { ep: 2, pos: 10, duration: 1000, done: false, at: older } },
      animeLocal: {},
    },
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '', {});
  assert.equal(res.data.ok, true);
  const stored = kv.anime_online_watch['葬送的芙莉莲'];
  assert.equal(stored.at, newer);
  assert.equal(stored.ep, 5, '集数更靠后的本地进度应胜出');
});

test('sync/cloud falls back to legacy anime_online.onlineWatch when real key is empty', async () => {
  const at = '2026-12-12T00:00:00.000Z';
  const { handler, kv } = makeHandler({
    kvExtra: {
      anime_online: { items: [], onlineWatch: { '老记录': { ep: 2, pos: 10, duration: 1000, done: false, at } } },
    },
    remoteDoc: { updatedAt: 1, progress: {}, animeWatch: {}, animeLocal: {} },
  });
  const res = await handler('POST', '/api/sync/cloud', new URLSearchParams(), '', {});
  assert.equal(res.data.ok, true);
  assert.equal(kv.anime_online_watch['老记录'].at, at, '老版本误存的数据应被迁回真键');
});
