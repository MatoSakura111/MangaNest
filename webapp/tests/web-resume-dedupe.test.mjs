import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHIM_DIR = path.resolve(__dirname, '../web-shim');

function createRouterContext() {
  const ctx = {
    console, Response, URLSearchParams, Promise, Date, Math, JSON,
    Object, Array, Number, String, Boolean, RegExp, Error, Set, Map,
    setTimeout, clearTimeout,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const file of ['virtual-core.js', 'virtual-anime-helpers.js', 'virtual-routes-anime1.js']) {
    const code = fs.readFileSync(path.join(SHIM_DIR, file), 'utf8');
    vm.runInContext(code, ctx, { filename: file });
  }
  return ctx;
}

const ctx = createRouterContext();

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function makeEnv(store, series) {
  const db = new Map(Object.entries(store || {}).map(([k, v]) => [k, clone(v)]));
  const MHWEB = {
    idb: {
      get: async (_store, key) => (db.has(key) ? clone(db.get(key)) : undefined),
      set: async (_store, key, value) => { db.set(key, clone(value)); },
    },
    vfs: {
      init: async () => {},
      webdavClients: new Map(),
      animeIndex: { files: [], series: series || [], ts: 0, at: '' },
    },
  };
  const C0 = { root: ctx, MHWEB, DEFAULT_CONFIG: {}, APP_VERSION: 'test', onlineJsCache: new Map() };
  const core = ctx.MHVAPI_CORE(C0);
  const helpers = ctx.MHVAPI_ANIME_HELPERS({});
  const cfg = { animeRoot: '', animeSources: [], animeBlocked: [] };
  const C = {
    MHWEB,
    saveConfig: async () => {},
    jsonResp: core.jsonResp,
    parseJsonBody: core.parseJsonBody,
    animeRootsOf: core.animeRootsOf,
    animeNameKey: core.animeNameKey,
    animePathKey: core.animePathKey,
    animeVisibleSeries: core.animeVisibleSeries,
    animeIsEpDone: helpers.animeIsEpDone,
    animeFurthestOnline: helpers.animeFurthestOnline,
    animeResumeCmp: helpers.animeResumeCmp,
  };
  const route = ctx.MHVAPI_ROUTES_G3(C);
  const call = async (method, url, body) => {
    const raw = body === undefined ? null : JSON.stringify(body);
    const resp = await route(method, url, new URLSearchParams(), raw, cfg);
    return resp;
  };
  return { db, call };
}

test('resume keeps 剧场版 movie online record separate from TV local series and clamps 1080 to count 1', async () => {
  const localEp = '/anime/链锯人 蕾塞篇/ep01.mkv';
  const atLocal = '2026-12-25T10:00:00.000Z';
  const atOnline = '2026-12-25T09:00:00.000Z';
  const env = makeEnv({
    anime_watch: { [localEp]: { pos: 30, duration: 100, done: false, at: atLocal } },
    anime_seen: { [localEp]: atLocal },
    anime_online_watch: {
      '剧场版链锯人蕾塞篇': {
        name: '剧场版 链锯人 蕾塞篇',
        ep: 1, label: '第 1 集', pos: 20, duration: 100, done: false,
        at: atOnline, count: 1080, kind: '',
        eps: { '1': { pos: 20, duration: 100, done: false, at: atOnline } },
      },
    },
  }, [{
    online: false,
    dir: '/anime/链锯人 蕾塞篇',
    name: '链锯人 蕾塞篇',
    count: 1,
    eps: [{ path: localEp, e: 1, s: 0 }],
  }]);

  const resp = await env.call('GET', '/api/anime/resume');
  const text = await resp.text();
  const data = JSON.parse(text);
  assert.equal(data.ok, true);
  assert.equal(data.items.length, 2, 'movie edition and TV must not merge into one card');
  const onlineItem = data.items.find((it) => it.online);
  const localItem = data.items.find((it) => !it.online);
  assert.ok(onlineItem && localItem);
  assert.equal(onlineItem.key.startsWith('title:movie:'), true);
  assert.equal(onlineItem.count, 1, 'movie card must not carry 1080');
  assert.equal(localItem.count, 1);
  assert.equal(text.includes('1080'), false, 'response JSON must not leak 1080');
});

test('resume clamps movie online record to one episode and never invents 第 2 集', async () => {
  const at = '2026-12-25T10:00:00.000Z';
  const env = makeEnv({
    anime_online_watch: {
      '某剧场版': {
        name: '某剧场版',
        kind: 'movie',
        ep: 1, label: '第 1 集', pos: 100, duration: 100, done: true,
        at, count: 1080,
        eps: { '1': { pos: 100, duration: 100, done: true, at } },
      },
    },
  });

  const resp = await env.call('GET', '/api/anime/resume');
  const text = await resp.text();
  const data = JSON.parse(text);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].count, 1);
  assert.equal(data.items[0].ep, 1);
  assert.equal(data.items[0].nextUp, false);
  assert.equal(String(data.items[0].label).includes('第 2 集'), false);
  assert.equal(text.includes('第 2 集'), false);

  // 写入端同样钳正：电影进度写入 count=1080 时只存 1
  const resp2 = await env.call('POST', '/api/anime/progress', {
    name: '某剧场版', kind: 'movie', ep: 1, label: '第 1 集',
    pos: 100, duration: 100, done: true, count: 1080,
  });
  const prog = await resp2.json();
  assert.equal(prog.ok, true);
  assert.equal(prog.count, 1);
  const stored = env.db.get('anime_online_watch');
  assert.equal(stored['某剧场版'].count, 1);
});

test('resume still honors hidden entries stored under legacy non-normalized key', async () => {
  const localEp = '/anime/链锯人 蕾塞篇/ep01.mkv';
  const at = '2026-12-25T10:00:00.000Z';
  const env = makeEnv({
    anime_watch: { [localEp]: { pos: 30, duration: 100, done: false, at } },
    anime_seen: { [localEp]: at },
    anime_online_watch: {
      '剧场版链锯人蕾塞篇': {
        name: '剧场版 链锯人 蕾塞篇',
        ep: 1, label: '第 1 集', pos: 20, duration: 100, done: false,
        at: '2026-12-25T09:00:00.000Z', count: 1080,
        eps: { '1': { pos: 20, duration: 100, done: false, at: '2026-12-25T09:00:00.000Z' } },
      },
    },
    anime_resume_hidden: { '剧场版链锯人蕾塞篇': '2026-12-25T12:00:00.000Z' },
  }, [{
    online: false,
    dir: '/anime/链锯人 蕾塞篇',
    name: '链锯人 蕾塞篇',
    count: 1,
    eps: [{ path: localEp, e: 1, s: 0 }],
  }]);

  const resp = await env.call('GET', '/api/anime/resume');
  const data = await resp.json();
  assert.equal(data.ok, true);
  assert.equal(data.items.length, 1, 'legacy hidden key hides the online movie card but not the distinct TV card');
  assert.equal(data.items[0].online, false, 'remaining visible item is the local TV series');
});

test('legacy single-episode online record (1080) normalizes to episode 1 in list/resume/progress', async () => {
  const at = '2026-12-27T10:00:00.000Z';
  const env = makeEnv({
    anime_online_watch: {
      '电锯人蕾塞篇': {
        name: '电锯人 蕾塞篇',
        ep: 1080, label: '第 1080 集', pos: 42, duration: 100, done: true,
        at, count: 1,
        eps: { '1080': { pos: 42, duration: 100, done: true, at } },
      },
    },
  });

  // /api/anime/list 返回的 onlineWatch 不能继续显示 1080
  const listResp = await env.call('GET', '/api/anime/list');
  const listText = await listResp.text();
  const listData = JSON.parse(listText);
  assert.equal(listData.ok, true);
  assert.equal(listData.onlineWatch['电锯人蕾塞篇'].ep, 1);
  assert.equal(listData.onlineWatch['电锯人蕾塞篇'].label, '第 1 集');
  assert.equal(listText.includes('1080'), false, 'list response must not leak 1080');

  // /api/anime/resume 不能显示第 1080 集，也不能因 done 推进到第 2 集
  const resumeResp = await env.call('GET', '/api/anime/resume');
  const resumeText = await resumeResp.text();
  const resumeData = JSON.parse(resumeText);
  assert.equal(resumeData.ok, true);
  assert.equal(resumeData.items.length, 1);
  assert.equal(resumeData.items[0].ep, 1);
  assert.equal(resumeData.items[0].label, '第 1 集');
  assert.equal(resumeData.items[0].count, 1);
  assert.equal(resumeData.items[0].nextUp, false);
  assert.equal(resumeText.includes('1080'), false);
  assert.equal(resumeText.includes('第 2 集'), false);

  // 旧前端仍写入 ep=1080 时，写入端也要钳正并迁移逐集记录
  const progResp = await env.call('POST', '/api/anime/progress', {
    name: '电锯人 蕾塞篇', ep: 1080, label: '第 1080 集',
    pos: 60, duration: 100, done: true, count: 1,
  });
  const prog = await progResp.json();
  assert.equal(prog.ok, true);
  assert.equal(prog.ep, 1);
  assert.equal(prog.label, '第 1 集');
  assert.equal(prog.maxEp, 1);
  const stored = env.db.get('anime_online_watch')['电锯人蕾塞篇'];
  assert.equal(stored.ep, 1);
  assert.equal(stored.label, '第 1 集');
  assert.equal(stored.count, 1);
  assert.ok(stored.eps['1'], 'progress must migrate to eps["1"]');
  assert.equal(stored.eps['1080'], undefined, 'legacy eps["1080"] must be removed');
});
