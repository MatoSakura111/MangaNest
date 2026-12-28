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
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function makeEnv(store, series) {
  const db = new Map(Object.entries(store || {}).map(([k, v]) => [k, clone(v)]));
  const MHWEB = {
    idb: {
      get: async (_s, key) => (db.has(key) ? clone(db.get(key)) : undefined),
      set: async (_s, key, value) => { db.set(key, clone(value)); },
    },
    vfs: {
      init: async () => {},
      webdavClients: new Map(),
      needsPermRoots: new Set(),
      scanAnimeRoots: async () => ({ files: [], series: [] }),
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
  return {
    db,
    call: (method, url, body) => route(method, url, new URLSearchParams(), body === undefined ? null : JSON.stringify(body), cfg),
  };
}

// #1 · 一次 count=1 之后不再永久锁死第 1 集，且保留逐集合并的 eps
test('progress recovers from count=1 lock and keeps per-episode eps', async () => {
  const env = makeEnv({});
  const r1 = await (await env.call('POST', '/api/anime/progress', { name: '某十二集番', ep: 1, count: 1, pos: 120, duration: 1200, label: '第 1 集' })).json();
  assert.equal(r1.ep, 1);
  assert.equal(r1.count, 1);

  const r2 = await (await env.call('POST', '/api/anime/progress', { name: '某十二集番', ep: 2, count: 12, pos: 30, duration: 1200, label: '第 2 集' })).json();
  assert.equal(r2.ep, 2, '第 2 集进度不能被 -*- count=1 自锁压回第 1 集');
  assert.equal(r2.count, 12, '本次明确的多集总数必须生效');

  const stored = env.db.get('anime_online_watch')['某十二集番'];
  assert.equal(stored.count, 12, '落库 count 必须为 12');
  assert.ok(stored.eps['1'], '必须保留第 1 集的 eps 键（按集合并，不能清空）');
  assert.ok(stored.eps['2'], '必须写入第 2 集的 eps 键');

  const r3 = await (await env.call('POST', '/api/anime/progress', { name: '某十二集番', ep: 3, count: 24, pos: 20, duration: 1200, label: '第 3 集' })).json();
  assert.equal(r3.ep, 3, '后续更高集号必须正常推进');
  assert.equal(r3.count, 24);
});

// #1 附录 A2 · 源列表分页导致的 count=1（label 明确为第 2 集）不把 ep2 压成 1，也不锁死后续
test('源列表 count=1 分页产物不把明确第 N 集压回第 1 集，也不锁死后续', async () => {
  const env = makeEnv({});
  await (await env.call('POST', '/api/anime/progress', { name: '另一部番', ep: 1, pos: 50, duration: 1000, label: '第 1 集' })).json();

  const r2 = await (await env.call('POST', '/api/anime/progress', { name: '另一部番', ep: 2, count: 1, pos: 20, duration: 1000, label: '第 2 集' })).json();
  assert.equal(r2.ep, 2, '明确「第 2 集」且 ep>1 时，count=1 不得把集号压回 1');

  const r3 = await (await env.call('POST', '/api/anime/progress', { name: '另一部番', ep: 3, count: 24, pos: 20, duration: 1000, label: '第 3 集' })).json();
  assert.equal(r3.ep, 3, '后续上报 count=24 必须恢复正常集号');
  assert.equal(r3.count, 24);
});

// #2 · 缺 count 的长番合法集号（>500）不能被当作 1080P 误解析重置为第 1 集
test('缺 count 的长番长集号在 list/resume 中原样保留', async () => {
  const at = '2026-12-28T10:00:00.000Z';
  const env = makeEnv({
    anime_online_watch: {
      '海贼王': {
        name: '海贼王', ep: 1150, label: '第 1150 集', pos: 600, duration: 1400, done: false, at,
        eps: { '1150': { pos: 600, duration: 1400, done: false, at } },
      },
    },
  });

  const list = JSON.parse(await (await env.call('GET', '/api/anime/list')).text());
  assert.equal(list.ok, true);
  assert.equal(list.onlineWatch['海贼王'].ep, 1150, 'list 不能把 1150 改回 1');
  assert.notEqual(list.onlineWatch['海贼王'].label, '第 1 集');

  const resume = await (await env.call('GET', '/api/anime/resume')).json();
  assert.equal(resume.ok, true);
  assert.equal(resume.items.length, 1);
  assert.equal(resume.items[0].ep, 1150, 'resume 不能把 1150 改回 1');
  assert.notEqual(resume.items[0].label, '第 1 集');
});

test('缺 count 的「第 1080 集」与「EP 1080」保留真实集号', async () => {
  const at = '2026-12-28T10:00:00.000Z';
  for (const label of ['第 1080 集', 'EP 1080']) {
    const env = makeEnv({
      anime_online_watch: {
        '长番': {
          name: '长番', ep: 1080, label, pos: 600, duration: 1400, done: false, at,
          eps: { '1080': { pos: 600, duration: 1400, done: false, at } },
        },
      },
    });
    const list = JSON.parse(await (await env.call('GET', '/api/anime/list')).text());
    assert.equal(list.onlineWatch['长番'].ep, 1080, '明确集号「' + label + '」必须保留 1080');
    assert.equal(list.onlineWatch['长番'].label, label, 'label 不应被改成第 1 集');

    const resume = await (await env.call('GET', '/api/anime/resume')).json();
    assert.equal(resume.items[0].ep, 1080, 'resume「' + label + '」必须保留 1080');
  }
});

// #2 · 真正的 1080P 误解析形态仍按原契约归一为第 1 集
test('count=1 且标签为「第 1080 集」的旧误解析记录仍归一为第 1 集', async () => {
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

  const listText = await (await env.call('GET', '/api/anime/list')).text();
  const list = JSON.parse(listText);
  assert.equal(list.onlineWatch['电锯人蕾塞篇'].ep, 1);
  assert.equal(list.onlineWatch['电锯人蕾塞篇'].label, '第 1 集');

  const resumeText = await (await env.call('GET', '/api/anime/resume')).text();
  const resume = JSON.parse(resumeText);
  assert.equal(resume.items[0].ep, 1);
  assert.equal(resume.items[0].count, 1);

  const prog = await (await env.call('POST', '/api/anime/progress', {
    name: '电锯人 蕾塞篇', ep: 1080, label: '第 1080 集', pos: 60, duration: 100, done: true, count: 1,
  })).json();
  assert.equal(prog.ep, 1);
  assert.equal(prog.label, '第 1 集');
  const stored = env.db.get('anime_online_watch')['电锯人蕾塞篇'];
  assert.equal(stored.ep, 1);
  assert.ok(stored.eps['1'], '必须迁移到 eps["1"]');
  assert.equal(stored.eps['1080'], undefined, '旧 eps["1080"] 必须删除');
});

// #2 · 纯分辨率标签（1080P）缺 count 时仍视为误解析归一为第 1 集
test('纯分辨率标签 1080P 缺 count 仍归一为第 1 集', async () => {
  const at = '2026-12-27T10:00:00.000Z';
  const env = makeEnv({
    anime_online_watch: {
      '误解析番': {
        name: '误解析番', ep: 1080, label: '1080P', pos: 42, duration: 100, done: false, at,
        eps: { '1080': { pos: 42, duration: 100, done: false, at } },
      },
    },
  });
  const list = JSON.parse(await (await env.call('GET', '/api/anime/list')).text());
  assert.equal(list.onlineWatch['误解析番'].ep, 1, '纯分辨率标签应按原契约归一');
  assert.equal(list.onlineWatch['误解析番'].label, '第 1 集');
});
