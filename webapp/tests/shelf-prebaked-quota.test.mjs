import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(__dirname, '../web-shim/online-anime.js'), 'utf8');

const DAY_MS = 24 * 3600 * 1000;
const SHELF_RECIPE = 3;

/** 在独立 vm 上下文里加载真实 online-anime.js；拆分模块工厂用桩替身（只测 online-anime.js 自身）。 */
function loadModule() {
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Map,
    Set,
    URL,
    URLSearchParams,
    TextDecoder,
    TextEncoder,
    AbortController,
    queueMicrotask,
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  // 让 scheduleDanmakuIndexPrefetch 立刻走 setTimeout(0) 分支，避免遗留 1.5s 定时器拖慢测试。
  ctx.requestIdleCallback = (fn) => setTimeout(fn, 0);
  vm.createContext(ctx);

  // 覆盖 online-anime.js 依赖的三个拆分模块工厂（真实文件里是 window.MHONLINE_*）。
  ctx.MHONLINE_SEARCH = function () {
    return {
      searchTag() {},
      evalBgmMainStatus() {},
      getSubject() {},
      prebakedCoverFor() {},
      prefetchTag() {},
      prefetchPopularTags() {},
      suggestTitles() {},
      getTitlePool() {},
    };
  };
  ctx.MHONLINE_ONSRC = function () {
    return {
      getOnsrcSources() {},
      firstInt() {},
      joinAbs() {},
      siteById() {},
      detailCache: new Map(),
      searchCache: new Map(),
      plainText() {},
      nameKey() {},
      searchVariants() {},
      decodeA7PlayUrl() {},
      parsePlayerAaaaUrl() {},
      enabledSites() {},
      searchSiteOnce() {},
      searchOneSite() {},
      onsrcSearch() {},
      onsrcDetail() {},
      onsrcPlay() {},
      scoreCandidate() {},
      onsrcPrepare() {},
      onsrcSwitch() {},
      onsrcOpen() {},
      prewarm() {},
    };
  };
  ctx.MHONLINE_DETAIL = function () {
    return {
      onsrcDetail() {},
      onsrcPlay() {},
      scoreCandidate() {},
      onsrcPrepare() {},
      onsrcSwitch() {},
      onsrcOpen() {},
      prewarm() {},
    };
  };

  vm.runInContext(SRC, ctx, { filename: 'online-anime.js' });
  return ctx;
}

function prebakedSeason(ts) {
  return {
    ok: true,
    _ts: ts,
    at: 'prebaked-test',
    via: 'prebaked',
    days: [
      {
        cn: '星期一',
        items: [
          { id: 1, name: '预烤番A', jp: 'A', score: 8, cover: '/prebaked/covers/a.jpg', url: 'https://bgm.tv/subject/1' },
        ],
      },
    ],
  };
}

function prebakedShelf(ts) {
  const groups = {};
  ['recommend', 'classic', 'top'].forEach((k) => {
    groups[k] = {
      label: k,
      items: [
        { id: 1, name: '预烤番A', jp: 'A', date: '2020-01-01', score: 8, collect: 10, cover: '/prebaked/covers/a.jpg', url: 'https://bgm.tv/subject/1' },
      ],
      quarters: [{ label: '2020 年 1 月番', items: [] }],
      years: [{ label: '2020 年', items: [] }],
    };
  });
  return { ok: true, _ts: ts, recipe: SHELF_RECIPE, at: 'prebaked-test', stale: false, groups };
}

/**
 * 安装 fetch 桩：统计所有 /api/proxy 请求（方法 + 上游 URL），非 /api/proxy 请求计算为 other。
 * proxyResponse 决定 GET /api/proxy 的返回（默认失败 429，模拟 Bangumi 限流/代理不可用）。
 */
function installFetch(ctx, opts) {
  const state = { proxy: [], other: 0 };
  const proxyResponse = (opts && opts.proxyResponse) || (() => ({
    ok: false,
    status: 429,
    json: async () => { throw new Error('bad json'); },
  }));
  ctx.MHWEB.origFetch = async (url, init) => {
    const u = String(url);
    if (u.indexOf('/api/proxy') === 0) {
      const method = String((init && init.method) || 'GET').toUpperCase();
      let upstream = u;
      try {
        const parsed = new URL(u, 'http://x.local');
        upstream = parsed.searchParams.get('u') || u;
      } catch (e) { }
      state.proxy.push({ method, upstream, url: u });
      return proxyResponse(u, init);
    }
    state.other += 1;
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return state;
}

function installBridge(ctx) {
  const state = { calls: 0 };
  ctx.MHWEB.onlineBridge = {
    request: async () => {
      state.calls += 1;
      return { ok: false, status: 0, error: 'bridge must not be called' };
    },
  };
  return state;
}

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 50));

test('预烤 _ts 为 30 天前（超出 CACHE_STALE_MS）与 10h 前时，getShelf(false)/getSeason(false) 返回预烤内容且 /api/proxy 请求数 === 0', async () => {
  for (const ageMs of [30 * DAY_MS, 10 * 3600 * 1000]) {
    const ts = Date.now() - ageMs;

    // --- getShelf(false) ---
    {
      const ctx = loadModule();
      const pre = prebakedShelf(ts);
      ctx.__MH_PREFETCH = { '/prebaked/bgm-shelf.json': Promise.resolve(pre) };
      ctx.MHWEB.idb = { get: async () => null, set: async () => { } };
      const fetchState = installFetch(ctx);
      const bridgeState = installBridge(ctx);

      const doc = await ctx.MHWEB.onlineAnime.getShelf(false);
      await tick(60);

      assert.ok(doc && doc.groups && doc.groups.top, `shelf(${ageMs}ms) 应返回预烤内容`);
      assert.equal(doc.groups.top.items[0].name, '预烤番A', `shelf(${ageMs}ms) 返回的是预烤文档`);
      assert.equal(fetchState.proxy.length, 0, `shelf(${ageMs}ms) 非 force 不得偷跑 /api/proxy，实际 ${fetchState.proxy.length} 次`);
      assert.equal(bridgeState.calls, 0, `shelf(${ageMs}ms) 不得调用 onlineBridge`);
    }

    // --- getSeason(false) ---
    {
      const ctx = loadModule();
      const pre = prebakedSeason(ts);
      ctx.__MH_PREFETCH = { '/prebaked/bgm-season.json': Promise.resolve(pre) };
      ctx.MHWEB.idb = { get: async () => null, set: async () => { } };
      const fetchState = installFetch(ctx);
      const bridgeState = installBridge(ctx);

      const doc = await ctx.MHWEB.onlineAnime.getSeason(false);
      await tick(60);

      assert.ok(doc && Array.isArray(doc.days) && doc.days.length, `season(${ageMs}ms) 应返回预烤内容`);
      assert.equal(doc.days[0].items[0].name, '预烤番A', `season(${ageMs}ms) 返回的是预烤文档`);
      assert.equal(fetchState.proxy.length, 0, `season(${ageMs}ms) 非 force 不得偷跑 /api/proxy，实际 ${fetchState.proxy.length} 次`);
      assert.equal(bridgeState.calls, 0, `season(${ageMs}ms) 不得调用 onlineBridge`);
    }
  }
});

test('本地 IndexedDB 有可用缓存时，非 force 也不后台偷跑 /api/proxy', async () => {
  const ts = Date.now() - 30 * DAY_MS;

  // getShelf(false) 走 IDB
  {
    const ctx = loadModule();
    const savedShelf = { ts, doc: prebakedShelf(ts) };
    ctx.__MH_PREFETCH = {};
    ctx.MHWEB.idb = { get: async (ns, key) => (key === 'bgm_shelf_cache' ? savedShelf : null), set: async () => { } };
    const fetchState = installFetch(ctx);
    const bridgeState = installBridge(ctx);

    const doc = await ctx.MHWEB.onlineAnime.getShelf(false);
    await tick(60);
    assert.equal(doc.groups.top.items[0].name, '预烤番A', 'IDB shelf 缓存应被返回');
    assert.equal(fetchState.proxy.length, 0, `IDB shelf 非 force 不得偷跑 /api/proxy，实际 ${fetchState.proxy.length} 次`);
    assert.equal(bridgeState.calls, 0, 'IDB shelf 不得调用 onlineBridge');
  }

  // getSeason(false) 走 IDB
  {
    const ctx = loadModule();
    const savedSeason = { ts, doc: prebakedSeason(ts) };
    ctx.__MH_PREFETCH = {};
    ctx.MHWEB.idb = { get: async (ns, key) => (key === 'bgm_season_cache' ? savedSeason : null), set: async () => { } };
    const fetchState = installFetch(ctx);
    const bridgeState = installBridge(ctx);

    const doc = await ctx.MHWEB.onlineAnime.getSeason(false);
    await tick(60);
    assert.equal(doc.days[0].items[0].name, '预烤番A', 'IDB season 缓存应被返回');
    assert.equal(fetchState.proxy.length, 0, `IDB season 非 force 不得偷跑 /api/proxy，实际 ${fetchState.proxy.length} 次`);
    assert.equal(bridgeState.calls, 0, 'IDB season 不得调用 onlineBridge');
  }
});

test('getShelf(true) force 时 /api/proxy GET 返回 429：每个上游 URL 最多 1 次 GET，绝不追加同 URL POST 重发', async () => {
  const ctx = loadModule();
  ctx.__MH_PREFETCH = {};
  ctx.MHWEB.idb = { get: async () => null, set: async () => { } };
  const fetchState = installFetch(ctx, {
    proxyResponse: () => ({ ok: false, status: 429, json: async () => { throw new Error('bad json'); } }),
  });
  const bridgeState = installBridge(ctx);

  const doc = await ctx.MHWEB.onlineAnime.getShelf(true);
  await tick(50);

  assert.ok(doc && doc.ok, 'force 拉取失败仍返回一个明确文档对象');
  assert.equal(bridgeState.calls, 0, 'GET 拿到 HTTP 错误响应后绝不落入 onlineBridge（POST 重发）');

  const posts = fetchState.proxy.filter((p) => p.method !== 'GET');
  assert.equal(posts.length, 0, `不得出现任何 POST /api/proxy，实际 ${posts.length} 次`);

  const gets = fetchState.proxy.filter((p) => p.method === 'GET');
  assert.ok(gets.length > 0, 'force 应至少发起 GET /api/proxy');

  // 每个上游 URL 严格最多 1 次 GET，且无重复
  const perUpstream = new Map();
  for (const g of gets) perUpstream.set(g.upstream, (perUpstream.get(g.upstream) || 0) + 1);
  for (const [upstream, count] of perUpstream) {
    assert.equal(count, 1, `上游 URL 只允许 1 次 GET，${upstream} 实际 ${count} 次`);
  }
  // 8 个 Bangumi 列表页意图 = 8 个不同上游 URL
  assert.equal(perUpstream.size, gets.length, '每个 GET 对应不同上游 URL（无同 URL 重复拉取）');
});
