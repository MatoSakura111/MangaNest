/**
 * Bangumi discovery & Online Anime Source engine for MangaNest Web.
 *
 * - Season Calendar (/api/anime/season), Top/Classic/Recommend Shelves (/api/anime/shelf),
 *   Subject details (/api/anime/subject), Aired count (/api/anime/aired), Tag search (/api/anime/tag),
 *   and Cover images (/api/anime/cover, /api/anime/pic) work DIRECTLY via CORS-friendly api.bgm.tv!
 * - Online Anime streaming sources (girigiri, akianime, mxdm, anime7, age) route through the
 *   lightweight browser CORS extension and hand streams straight to `MHWEB.playerSurface`.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var BGM_API = 'https://api.bgm.tv';
  var WEEK_CN = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

  // Build-time SSOT injected by tools/build_web.ps1 from desktop/online_seed/onsrc_sites.json;
  // inline fallback keeps raw VM tests (e.g. engine.test.mjs) synchronous with zero fetch race.
  var ONSRC_SITES_FALLBACK = {
    default_source: 'girigiri',
    sites: [
      { id: 'girigiri', label: 'GiriGiri', icon: '/icons/onsrc/girigiri.png', tier: 0, order: 0, base: 'https://ani.girigirilove.com', api: 'https://m3u8.girigirilove.com', vip_lines: [] },
      { id: 'akianime', label: 'AkiAnime', icon: '/icons/onsrc/akianime.png', tier: 3, order: 1, base: 'https://www.akianime.cc', api: '', vip_lines: [] },
      { id: 'anime7', label: 'Anime7', icon: '/icons/onsrc/anime7.png', tier: 1, order: 2, base: 'https://anime7.top', api: '', vip_lines: [] },
      { id: 'mxdm', label: 'MX动漫', icon: '/icons/onsrc/mxdm.ico', tier: 2, order: 3, base: 'https://www.dcc3.com', api: '', vip_lines: [] },
      { id: 'age', label: 'AGE', icon: '/icons/onsrc/age.ico', tier: 1, order: 4, base: 'https://www.agedm.io', api: '', vip_lines: ['xigua', 'qq', 'bilibili'] },
    ],
  };
  var ONSRC_CFG = (root.__MH_ONSRC_SITES && Array.isArray(root.__MH_ONSRC_SITES.sites) && root.__MH_ONSRC_SITES.sites.length)
    ? root.__MH_ONSRC_SITES
    : ONSRC_SITES_FALLBACK;
  var ONSRC_SITES = ONSRC_CFG.sites.slice().sort(function (a, b) {
    return (Number(a.order) || 0) - (Number(b.order) || 0);
  });
  var DEFAULT_ONSRC_SOURCE = String(ONSRC_CFG.default_source || (ONSRC_SITES[0] && ONSRC_SITES[0].id) || 'girigiri');

  var seasonCache = null;
  var shelfCache = null;
  var seasonInflight = null;
  var shelfInflight = null;
  var subjectCache = new Map();
  var playTokens = new Map();
  var CACHE_MAX = 200;

  function lruSet(map, key, val, max) {
    var limit = max || CACHE_MAX;
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > limit) {
      var oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }
  var tokenSeq = 1;
  var CACHE_FRESH_MS = 12 * 3600 * 1000;
  var CACHE_STALE_MS = 7 * 24 * 3600 * 1000;

  function mdHm() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  async function bgmJson(pathOrUrl, init) {
    var url = pathOrUrl.indexOf('http') === 0 ? pathOrUrl : (BGM_API + pathOrUrl);
    var opts = Object.assign({ method: 'GET', headers: { Accept: 'application/json' } }, init || {});
    var method = String(opts.method || 'GET').toUpperCase();

    // GET requests go through GET /api/proxy?u=... so Cloudflare Edge caches Bangumi responses.
    if (method === 'GET' && !opts.body) {
      var fn = MHWEB.origFetch || fetch;
      var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ac ? setTimeout(function () { try { ac.abort(); } catch (e) { } }, 15000) : 0;
      var res = null;
      try {
        res = await fn('/api/proxy?u=' + encodeURIComponent(url), {
          method: 'GET',
          signal: ac ? ac.signal : undefined,
        });
      } catch (e) {
        res = null; /* 纯网络层 reject：保留原有桥接回退 */
      } finally {
        if (timer) clearTimeout(timer);
      }
      /* 只要拿到了 Response（哪怕 res.ok 为 false，如 404/429/500，或响应体 JSON 解析失败），
         直接抛错，绝不落入下方 MHWEB.onlineBridge.request 用 POST /api/proxy 把同一 URL 重发一遍。 */
      if (res) {
        if (!res.ok) throw new Error('Bangumi HTTP ' + (res.status || 0));
        try {
          return await res.json();
        } catch (eJson) {
          throw new Error('Bangumi 响应解析失败');
        }
      }
    }

    /* POST（标签搜索等）走同源 /api/proxy：经 Cloudflare 边缘出去、失败自动切镜像，
       比浏览器直连 api.bgm.tv 快很多；失败再退回 onlineBridge 直连。 */
    if (method !== 'GET' && opts.body !== undefined && opts.body !== null) {
      var pfn = MHWEB.origFetch || fetch;
      var acp = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var tmr = acp ? setTimeout(function () { try { acp.abort(); } catch (e) { } }, 12000) : 0;
      var upstreamErr = 0;
      try {
        var pres = await pfn('/api/proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: url, method: method,
            headers: opts.headers || { Accept: 'application/json' },
            body: opts.body, responseType: 'text',
          }),
          signal: acp ? acp.signal : undefined,
        });
        if (pres && pres.ok) {
          var pj = await pres.json();
          if (pj && pj.ok && pj.text) {
            try { return JSON.parse(pj.text); } catch (eParse) { }
          }
          /* 上游已明确返回 4xx（如 404 带 JSON 错误体）：直接作为结果报错，不再重复回退。 */
          if (pj && !pj.ok && Number(pj.status) >= 400 && Number(pj.status) < 500) {
            upstreamErr = Number(pj.status);
          }
        }
      } catch (ePost) {
      } finally {
        if (tmr) clearTimeout(tmr);
      }
      if (upstreamErr) throw new Error('Bangumi HTTP ' + upstreamErr);
    }

    if (MHWEB.onlineBridge && typeof MHWEB.onlineBridge.request === 'function') {
      var pr = await MHWEB.onlineBridge.request({
        url: url,
        method: method,
        headers: opts.headers || { Accept: 'application/json' },
        body: opts.body,
        timeoutMs: 15000,
      });
      if (pr && pr.ok && pr.text) return JSON.parse(pr.text);
      throw new Error((pr && pr.error) || ('Bangumi HTTP ' + ((pr && pr.status) || 0)));
    }
    throw new Error('Bangumi 请求失败');
  }

  function pickImg(imgs) {
    if (!imgs || typeof imgs !== 'object') return '';
    return imgs.large || imgs.common || imgs.medium || imgs.small || '';
  }

  function mapSubjectItem(it) {
    var nameCn = (it && it.name_cn) || '';
    var rawName = (it && it.name) || '';
    var rating = (it && it.rating) || {};
    var col = (it && it.collection) || {};
    return {
      id: it.id,
      name: nameCn || rawName,
      jp: rawName,
      date: String(it.date || it.air_date || '').slice(0, 10),
      score: Number(rating.score) || 0,
      rank: Number(rating.rank) || 0,
      votes: Number(rating.total) || 0,
      collect: Number(col.collect) || 0,
      cover: pickImg(it.images),
      url: it.url || ('https://bgm.tv/subject/' + it.id),
    };
  }

  function quarterOf(dateStr) {
    var s = String(dateStr || '');
    if (s.length < 7 || s[4] !== '-') return '日期未定';
    var y = parseInt(s.slice(0, 4), 10);
    var m = parseInt(s.slice(5, 7), 10);
    if (!y || !m) return '日期未定';
    var start = m <= 3 ? 1 : (m <= 6 ? 4 : (m <= 9 ? 7 : 10));
    return y + ' 年 ' + start + ' 月番';
  }

  function groupItems(items) {
    var qBuckets = new Map();
    var yBuckets = new Map();
    for (var i = 0; i < items.length; i += 1) {
      var it = items[i];
      var ql = quarterOf(it.date);
      if (!qBuckets.has(ql)) qBuckets.set(ql, []);
      qBuckets.get(ql).push(it);
      var yl = (it.date && it.date.length >= 4) ? (it.date.slice(0, 4) + ' 年') : '年份未定';
      if (!yBuckets.has(yl)) yBuckets.set(yl, []);
      yBuckets.get(yl).push(it);
    }
    var quarters = Array.from(qBuckets.entries())
      .sort(function (a, b) { return b[0].localeCompare(a[0], undefined, { numeric: true }); })
      .map(function (kv) { return { label: kv[0], items: kv[1] }; });
    var years = Array.from(yBuckets.entries())
      .sort(function (a, b) { return b[0].localeCompare(a[0], undefined, { numeric: true }); })
      .map(function (kv) { return { label: kv[0], items: kv[1] }; });
    return { items: items, quarters: quarters, years: years };
  }

  async function fetchSeasonFresh() {
    if (seasonInflight) return seasonInflight;
    seasonInflight = (async function () {
      try {
        var cal = await bgmJson('/calendar');
        var days = [];
        for (var i = 0; i < (cal || []).length; i += 1) {
          var row = cal[i];
          var cn = (row.weekday && row.weekday.cn) || WEEK_CN[i] || ('星期' + (i + 1));
          var items = (row.items || []).map(function (it) {
            return {
              id: it.id,
              name: it.name_cn || it.name || '',
              jp: it.name || '',
              score: Number(it.rating && it.rating.score) || 0,
              cover: pickImg(it.images),
              url: it.url || ('https://bgm.tv/subject/' + it.id),
            };
          });
          days.push({ cn: cn, items: items });
        }
        var doc = { ok: true, days: days, at: mdHm(), via: 'bgm' };
        seasonCache = { ts: Date.now(), doc: doc };
        if (MHWEB.idb) MHWEB.idb.set('kv', 'bgm_season_cache', seasonCache).catch(function () { });
        return doc;
      } catch (e) {
        return { ok: false, days: [], at: '', error: '获取 Bangumi 放送表失败：' + ((e && e.message) || e) };
      } finally {
        seasonInflight = null;
      }
    })();
    return seasonInflight;
  }

  var idleDanmakuPrefetched = false;
  function scheduleDanmakuIndexPrefetch() {
    if (idleDanmakuPrefetched || MHWEB._dmStaticIdx) return;
    idleDanmakuPrefetched = true;
    var run = function () {
      if (MHWEB._dmStaticIdx) return;
      var fn = MHWEB.origFetch || fetch;
      MHWEB._dmStaticIdx = fn('/prebaked/danmaku/index.json', { cache: 'default' })
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .catch(function () { return null; });
    };
    if (typeof root.requestIdleCallback === 'function') {
      root.requestIdleCallback(run, { timeout: 3000 });
    } else {
      setTimeout(run, 1500);
    }
  }

  async function loadPrebakedJson(path) {
    try {
      if (root.__MH_PREFETCH && root.__MH_PREFETCH[path]) {
        var prefetched = await root.__MH_PREFETCH[path];
        delete root.__MH_PREFETCH[path];
        if (prefetched) return prefetched;
      }
      var fn = MHWEB.origFetch || fetch;
      var r = await fn(path, { cache: 'default' });
      if (!r || !r.ok) return null;
      return await r.json();
    } catch (e) {
      return null;
    }
  }

  async function getSeason(force) {
    scheduleDanmakuIndexPrefetch();
    if (!force && !seasonCache && MHWEB.idb) {
      try {
        var saved = await MHWEB.idb.get('kv', 'bgm_season_cache');
        if (saved && saved.doc && saved.doc.ok) {
          (saved.doc.days || []).forEach(function (d) {
            (d.items || []).forEach(function (it) {
              if (it && typeof it.cover === 'string') {
                it.cover = it.cover.replace(/\/pic\/cover\/[cms]\//, '/pic/cover/l/');
              }
            });
          });
          seasonCache = saved;
        }
      } catch (e) { }
    }
    if (!force && !seasonCache) {
      var pre = await loadPrebakedJson('/prebaked/bgm-season.json');
      if (pre && pre.ok && Array.isArray(pre.days) && pre.days.length) {
        seasonCache = { ts: Number(pre._ts) || (Date.now() - CACHE_FRESH_MS - 1000), doc: pre };
        if (MHWEB.idb) MHWEB.idb.set('kv', 'bgm_season_cache', seasonCache).catch(function () { });
      }
    }
    if (!force && seasonCache && seasonCache.doc) {
      /* 预烤/IndexedDB/本地已有可用文档：非 force 直接返回，不再后台 SWR 偷跑实时接口。
         实时拉取只发生在 force===true（用户显式 refresh=1）或本地/预烤完全无可用数据时。 */
      return seasonCache.doc;
    }
    return fetchSeasonFresh();
  }

  /* 必须与桌面 Rust `anime_discover/part_a.rs` 的 SHELF_RECIPE、tools/prebake_bgm.mjs 的 recipe 一致
     （webapp/tests/shelf-recipe.test.mjs 会校验），否则预烤榜单会被当成旧版本丢弃。 */
  var SHELF_RECIPE = 3;

  function dedupSubjectLists(lists) {
    var seen = new Set();
    var out = [];
    for (var i = 0; i < lists.length; i += 1) {
      var arr = lists[i] || [];
      for (var j = 0; j < arr.length; j += 1) {
        var it = arr[j];
        if (it.id && seen.has(it.id)) continue;
        if (it.id) seen.add(it.id);
        out.push(it);
      }
    }
    return out;
  }

  async function fetchShelfFresh() {
    if (shelfInflight) return shelfInflight;
    shelfInflight = (async function () {
      try {
        var fetchPage = function (offset, query) {
          return bgmJson('/v0/subjects?type=2&limit=50&offset=' + offset + '&' + query)
            .then(function (d) { return (d && Array.isArray(d.data)) ? d.data.map(mapSubjectItem) : []; })
            .catch(function () { return []; });
        };
        var curYear = new Date().getFullYear();
        var prevYear = curYear - 1;
        var maxClassicYear = curYear - 5;

        var rankPages = await Promise.all([
          fetchPage(0, 'sort=rank'),
          fetchPage(50, 'sort=rank'),
          fetchPage(100, 'sort=rank'),
          fetchPage(150, 'sort=rank'),
        ]);
        var recPages = await Promise.all([
          fetchPage(0, 'sort=rank&year=' + curYear),
          fetchPage(50, 'sort=rank&year=' + curYear),
          fetchPage(0, 'sort=rank&year=' + prevYear),
          fetchPage(50, 'sort=rank&year=' + prevYear),
        ]);

        var rankAll = dedupSubjectLists(rankPages);
        var topItems = rankAll.slice(0, 100);
        var clsItems = rankAll
          .filter(function (it) {
            var y = Number(String(it.date || '').slice(0, 4));
            return y > 0 && y <= maxClassicYear;
          })
          .sort(function (a, b) { return (b.collect || 0) - (a.collect || 0); })
          .slice(0, 100);
        var recItems = dedupSubjectLists(recPages)
          .sort(function (a, b) { return (b.collect || 0) - (a.collect || 0); })
          .slice(0, 100);

        var doc = {
          ok: true,
          recipe: SHELF_RECIPE,
          at: mdHm(),
          stale: false,
          groups: {
            recommend: groupItems(recItems),
            classic: groupItems(clsItems),
            top: groupItems(topItems),
          },
          recommend: groupItems(recItems),
          classic: groupItems(clsItems),
          top: groupItems(topItems),
        };
        shelfCache = { ts: Date.now(), doc: doc };
        if (MHWEB.idb) MHWEB.idb.set('kv', 'bgm_shelf_cache', shelfCache).catch(function () { });
        return doc;
      } catch (e) {
        return { ok: false, at: '', groups: {}, error: '获取 Bangumi 榜单失败：' + ((e && e.message) || e) };
      } finally {
        shelfInflight = null;
      }
    })();
    return shelfInflight;
  }

  async function getShelf(force) {
    if (!force && !shelfCache && MHWEB.idb) {
      try {
        var saved = await MHWEB.idb.get('kv', 'bgm_shelf_cache');
        if (saved && saved.doc && saved.doc.ok && saved.doc.recipe === SHELF_RECIPE) shelfCache = saved;
      } catch (e) { }
    }
    if (!force && !shelfCache) {
      var pre = await loadPrebakedJson('/prebaked/bgm-shelf.json');
      if (pre && pre.ok && pre.groups && pre.recipe === SHELF_RECIPE) {
        ['recommend', 'classic', 'top'].forEach(function (k) {
          var grp = pre.groups[k];
          if (grp && Array.isArray(grp.items) && (!grp.quarters || !grp.years)) {
            pre.groups[k] = groupItems(grp.items);
          }
        });
        shelfCache = { ts: Number(pre._ts) || (Date.now() - CACHE_FRESH_MS - 1000), doc: pre };
        if (MHWEB.idb) MHWEB.idb.set('kv', 'bgm_shelf_cache', shelfCache).catch(function () { });
      }
    }
    if (!force && shelfCache && shelfCache.doc) {
      /* 预烤/IndexedDB/本地已有可用文档：非 force 直接返回，不再后台 SWR 偷跑实时接口。
         实时拉取只发生在 force===true（用户显式 refresh=1）或本地/预烤完全无可用数据时。 */
      return shelfCache.doc;
    }
    return fetchShelfFresh();
  }

  /* 标签搜索 / 动画详情与标题池 已拆到 online-search.js，经共享上下文 C_SEARCH 挂回。 */
  var C_SEARCH = { MHWEB: MHWEB, BGM_API: BGM_API, WEEK_CN: WEEK_CN, ONSRC_SITES: ONSRC_SITES, get seasonCache() { return seasonCache; }, set seasonCache(v) { seasonCache = v; },
      get shelfCache() { return shelfCache; }, set shelfCache(v) { shelfCache = v; }, seasonInflight: seasonInflight, shelfInflight: shelfInflight,
      subjectCache: subjectCache, playTokens: playTokens, CACHE_MAX: CACHE_MAX, lruSet: lruSet, tokenSeq: tokenSeq,
      CACHE_FRESH_MS: CACHE_FRESH_MS, CACHE_STALE_MS: CACHE_STALE_MS, mdHm: mdHm, bgmJson: bgmJson,
      pickImg: pickImg, mapSubjectItem: mapSubjectItem, quarterOf: quarterOf, groupItems: groupItems,
      fetchSeasonFresh: fetchSeasonFresh, loadPrebakedJson: loadPrebakedJson, getSeason: getSeason,
      SHELF_RECIPE: SHELF_RECIPE, dedupSubjectLists: dedupSubjectLists, fetchShelfFresh: fetchShelfFresh,
      getShelf: getShelf, getOnsrcSources: getOnsrcSources, firstInt: firstInt, joinAbs: joinAbs,
      siteById: siteById, detailCache: detailCache, searchCache: searchCache, plainText: plainText,
      nameKey: nameKey, searchVariants: searchVariants, decodeA7PlayUrl: decodeA7PlayUrl,
      parsePlayerAaaaUrl: parsePlayerAaaaUrl, enabledSites: enabledSites, searchSiteOnce: searchSiteOnce,
      searchOneSite: searchOneSite, onsrcSearch: onsrcSearch, onsrcDetail: onsrcDetail, onsrcPlay: onsrcPlay,
      scoreCandidate: scoreCandidate, onsrcPrepare: onsrcPrepare, onsrcSwitch: onsrcSwitch, onsrcOpen: onsrcOpen,
      prewarm: prewarm, root: root };
  Object.assign(C_SEARCH, window.MHONLINE_SEARCH(C_SEARCH));
  var searchTag = C_SEARCH.searchTag, evalBgmMainStatus = C_SEARCH.evalBgmMainStatus, getSubject = C_SEARCH.getSubject,
      prebakedCoverFor = C_SEARCH.prebakedCoverFor, prefetchTag = C_SEARCH.prefetchTag, prefetchPopularTags = C_SEARCH.prefetchPopularTags,
      suggestTitles = C_SEARCH.suggestTitles, getTitlePool = C_SEARCH.getTitlePool;

  /* 在线源站点配置 / 搜索与选集解析 已拆到 online-onsrc.js，经共享上下文 C_ONSRC 挂回。 */
  var C_ONSRC = { MHWEB: MHWEB, BGM_API: BGM_API, WEEK_CN: WEEK_CN, ONSRC_SITES: ONSRC_SITES, DEFAULT_ONSRC_SOURCE: DEFAULT_ONSRC_SOURCE, seasonCache: seasonCache,
      shelfCache: shelfCache, seasonInflight: seasonInflight, shelfInflight: shelfInflight,
      subjectCache: subjectCache, playTokens: playTokens, CACHE_MAX: CACHE_MAX, lruSet: lruSet, tokenSeq: tokenSeq,
      CACHE_FRESH_MS: CACHE_FRESH_MS, CACHE_STALE_MS: CACHE_STALE_MS, mdHm: mdHm, bgmJson: bgmJson,
      pickImg: pickImg, mapSubjectItem: mapSubjectItem, quarterOf: quarterOf, groupItems: groupItems,
      fetchSeasonFresh: fetchSeasonFresh, loadPrebakedJson: loadPrebakedJson, getSeason: getSeason,
      SHELF_RECIPE: SHELF_RECIPE, dedupSubjectLists: dedupSubjectLists, fetchShelfFresh: fetchShelfFresh,
      getShelf: getShelf, searchTag: searchTag, onsrcDetail: onsrcDetail, onsrcPlay: onsrcPlay,
      scoreCandidate: scoreCandidate, onsrcPrepare: onsrcPrepare, onsrcSwitch: onsrcSwitch, onsrcOpen: onsrcOpen,
      prewarm: prewarm, root: root };
  Object.assign(C_ONSRC, window.MHONLINE_ONSRC(C_ONSRC));
  var getOnsrcSources = C_ONSRC.getOnsrcSources, firstInt = C_ONSRC.firstInt, joinAbs = C_ONSRC.joinAbs, siteById = C_ONSRC.siteById,
      detailCache = C_ONSRC.detailCache, searchCache = C_ONSRC.searchCache, plainText = C_ONSRC.plainText, nameKey = C_ONSRC.nameKey,
      searchVariants = C_ONSRC.searchVariants, decodeA7PlayUrl = C_ONSRC.decodeA7PlayUrl,
      parsePlayerAaaaUrl = C_ONSRC.parsePlayerAaaaUrl, enabledSites = C_ONSRC.enabledSites, searchSiteOnce = C_ONSRC.searchSiteOnce,
      searchOneSite = C_ONSRC.searchOneSite, onsrcSearch = C_ONSRC.onsrcSearch;


  /* 在线源详情 / 播放 / 切换与预热 已拆到 online-detail.js，经共享上下文 C_DETAIL 挂回。 */
  var C_DETAIL = { MHWEB: MHWEB, BGM_API: BGM_API, WEEK_CN: WEEK_CN, ONSRC_SITES: ONSRC_SITES, DEFAULT_ONSRC_SOURCE: DEFAULT_ONSRC_SOURCE, seasonCache: seasonCache,
      shelfCache: shelfCache, seasonInflight: seasonInflight, shelfInflight: shelfInflight,
      subjectCache: subjectCache, playTokens: playTokens, CACHE_MAX: CACHE_MAX, lruSet: lruSet,
      get tokenSeq() { return tokenSeq; }, set tokenSeq(v) { tokenSeq = v; }, CACHE_FRESH_MS: CACHE_FRESH_MS,
      CACHE_STALE_MS: CACHE_STALE_MS, mdHm: mdHm, bgmJson: bgmJson, pickImg: pickImg,
      mapSubjectItem: mapSubjectItem, quarterOf: quarterOf, groupItems: groupItems,
      fetchSeasonFresh: fetchSeasonFresh, loadPrebakedJson: loadPrebakedJson, getSeason: getSeason,
      SHELF_RECIPE: SHELF_RECIPE, dedupSubjectLists: dedupSubjectLists, fetchShelfFresh: fetchShelfFresh,
      getShelf: getShelf, detailCache: detailCache, searchCache: searchCache, plainText: plainText, nameKey: nameKey, searchVariants: searchVariants, decodeA7PlayUrl: decodeA7PlayUrl, parsePlayerAaaaUrl: parsePlayerAaaaUrl, enabledSites: enabledSites, searchSiteOnce: searchSiteOnce, searchOneSite: searchOneSite, onsrcSearch: onsrcSearch, searchTag: searchTag, getOnsrcSources: getOnsrcSources, siteById: siteById, firstInt: firstInt, joinAbs: joinAbs, root: root };
  Object.assign(C_DETAIL, window.MHONLINE_DETAIL(C_DETAIL));
  var onsrcDetail = C_DETAIL.onsrcDetail, onsrcPlay = C_DETAIL.onsrcPlay, scoreCandidate = C_DETAIL.scoreCandidate,
      onsrcPrepare = C_DETAIL.onsrcPrepare, onsrcSwitch = C_DETAIL.onsrcSwitch, onsrcOpen = C_DETAIL.onsrcOpen, prewarm = C_DETAIL.prewarm;


  /* 启动后台预取：热门标签 + 动画库/继续观看封面（进入动画 tab 且空闲时才跑，不阻塞首屏）。
     只预取本地预烤封面的 m 档（≤16 张、并发 3）；网络型 getSubject 交给 /api/anime/list 的 needWarm。 */
  async function prefetchLibraryCovers() {
    try {
      var list = (MHWEB.vfs && MHWEB.vfs.animeIndex && MHWEB.vfs.animeIndex.series) || [];
      var urls = [];
      for (var i = 0; i < list.length && urls.length < 16; i += 1) {
        var s = list[i];
        if (!s) continue;
        var cov = await prebakedCoverFor(s.name || '', s.dir || '');
        if (!cov) continue;
        var cs = String(cov);
        if (cs.indexOf('/prebaked/covers/') !== 0) continue;
        urls.push(cs.indexOf('/prebaked/covers/m/') === 0
          ? cs : '/prebaked/covers/m/' + cs.slice('/prebaked/covers/'.length));
      }
      var at = 0;
      async function worker() {
        while (at < urls.length) {
          var u = urls[at++];
          try { await fetch(u, { cache: 'default' }); } catch (e) { }
        }
      }
      var ws = [];
      for (var k = 0; k < 3; k += 1) ws.push(worker());
      await Promise.all(ws);
    } catch (e) { }
  }

  var coverPrefetchScheduled = false, coverPrefetchDone = false;
  function scheduleCoverPrefetch() {
    if (coverPrefetchDone || coverPrefetchScheduled) return;
    var doc = root.document;
    if (!doc || !doc.body) return;
    if (doc.body.getAttribute('data-tab') !== 'anime' || doc.hidden) return;
    coverPrefetchScheduled = true;
    var run = function () {
      coverPrefetchScheduled = false;
      if (doc.hidden || doc.body.getAttribute('data-tab') !== 'anime') return;
      coverPrefetchDone = true;
      try { if (typeof prefetchPopularTags === 'function') prefetchPopularTags(); } catch (e) { }
      try { if (typeof prefetchLibraryCovers === 'function') prefetchLibraryCovers(); } catch (e) { }
    };
    if (typeof root.requestIdleCallback === 'function') root.requestIdleCallback(run, { timeout: 4000 });
    else setTimeout(run, 2000);
  }
  if (root.document && root.document.addEventListener) {
    root.document.addEventListener('visibilitychange', scheduleCoverPrefetch);
    if (root.MutationObserver && root.document.body) {
      try {
        new root.MutationObserver(scheduleCoverPrefetch)
          .observe(root.document.body, { attributes: true, attributeFilter: ['data-tab'] });
      } catch (e) { }
    }
  }
  scheduleCoverPrefetch();

  MHWEB.onlineAnime = {
    getSeason: getSeason,
    getShelf: getShelf,
    prewarm: prewarm,
    searchTag: searchTag,
    getSubject: getSubject,
    prebakedCoverFor: prebakedCoverFor,
    prefetchTag: prefetchTag,
    prefetchPopularTags: prefetchPopularTags,
    prefetchLibraryCovers: prefetchLibraryCovers,
    evalBgmMainStatus: evalBgmMainStatus,
    suggestTitles: suggestTitles,
    getTitlePool: getTitlePool,
    getOnsrcSources: getOnsrcSources,
    onsrcSearch: onsrcSearch,
    onsrcDetail: onsrcDetail,
    onsrcPrepare: onsrcPrepare,
    onsrcPlay: onsrcPlay,
    onsrcSwitch: onsrcSwitch,
    onsrcOpen: onsrcOpen,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
