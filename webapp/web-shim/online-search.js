/** 子模块：online-search.js（从 online-anime.js 拆分）：标签搜索 / 动画详情与标题池。 */
window.MHONLINE_SEARCH = function (C) {
  'use strict';
  var bgmJson = C.bgmJson, mapSubjectItem = C.mapSubjectItem, MHWEB = C.MHWEB, subjectCache = C.subjectCache, pickImg = C.pickImg, lruSet = C.lruSet;
  var tagMem = {};
  var tagIndexPromise = null;
  function loadTagIndex() {
    if (!tagIndexPromise) {
      tagIndexPromise = (async function () {
        var idx = {};
        try {
          var doc = (typeof C.loadPrebakedJson === 'function') ? await C.loadPrebakedJson('/prebaked/tags/index.json') : null;
          if (doc && Array.isArray(doc.tags)) doc.tags.forEach(function (t) { if (t && t.tag && t.key) idx[t.tag] = t.key; });
        } catch (e) { }
        return idx;
      })();
    }
    return tagIndexPromise;
  }
  async function tagCacheGet(k) {
    try { if (MHWEB.idb) { var v = await MHWEB.idb.get('kv', k); if (v && v.ok) return v; } } catch (e) { }
    return null;
  }
  function tagCacheSet(k, v) {
    try { if (MHWEB.idb) MHWEB.idb.set('kv', k, v).catch(function () { }); } catch (e) { }
  }
  async function prebakedTag(tag) {
    var idx = await loadTagIndex();
    var key = idx[tag];
    if (!key) return null;
    try {
      var doc = (typeof C.loadPrebakedJson === 'function') ? await C.loadPrebakedJson('/prebaked/tags/' + key + '.json') : null;
      if (doc && doc.ok && Array.isArray(doc.items)) return doc;
    } catch (e) { }
    return null;
  }
  /* 标签列表条目形状与桌面端 Rust tag_items / 预烤 mapTagItem 对齐（id 兼作 sid，
     tags 为字符串数组）。新增字段必须三处同步。 */
  function mapTagItem(it) {
    if (!it || !it.id) return null;
    var name = it.name ? String(it.name) : '';
    var cn = it.name_cn ? String(it.name_cn) : '';
    var title = (cn.trim() ? cn : name).trim();
    if (!title) return null;
    var images = it.images || {};
    return {
      id: it.id,
      title: title,
      cover: images.large || images.common || images.medium || images.small || '',
      year: String(it.date || '').slice(0, 4),
      score: Number(it.rating && it.rating.score) || 0,
      platform: String(it.platform || ''),
      kind: String(it.platform || ''),
      desc: String(it.summary || '').slice(0, 1200),
      tags: (it.tags || []).slice(0, 12).map(function (t) { return t && t.name; }).filter(Boolean),
      eps: Number(it.eps) || 0,
    };
  }
  async function fetchTagFresh(t, off, cacheKey) {
    try {
      var res = await bgmJson('/v0/search/subjects?limit=20&offset=' + off, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ sort: 'heat', filter: { type: [2], tag: [t], nsfw: false } }),
      });
      var items = (res.data || []).map(mapTagItem).filter(Boolean);
      var total = Number(res.total) || (off + items.length);
      var out = {
        ok: true,
        tag: t,
        items: items,
        count: items.length,
        offset: off,
        total: total,
        hasMore: items.length > 0 && (off + items.length) < total,
      };
      tagMem[cacheKey] = out;
      tagCacheSet(cacheKey, out);
      return out;
    } catch (e) {
      return { ok: false, tag: t, error: '标签搜索失败：' + ((e && e.message) || e) };
    }
  }
  /* 预烤标签文件本身含前 3 页（最多 60 条、每页 20 条、cover 已是本地静态路径）：
     offset 0/20/40 直接切片返回，翻前 3 页零 Bangumi 网络请求、零代理图片加载。 */
  var TAG_PAGE = 20;
  function slicePrebakedTag(pre, t, off) {
    var all = pre.items || [];
    var items = all.slice(off, off + TAG_PAGE);
    if (!items.length && off > 0) return null;
    var total = Number(pre.total) || all.length;
    var nextOff = off + items.length;
    var hasMore = items.length > 0
      && (nextOff < all.length || (!!pre.hasMore && nextOff < total));
    return {
      ok: true, tag: t, items: items, count: items.length, offset: off, total: total,
      hasMore: hasMore,
    };
  }
  async function searchTag(tag, offset) {
    var t = String(tag || '').trim();
    if (!t) return { ok: false, error: '标签不能为空' };
    var off = Math.max(0, Number(offset) || 0);
    var cacheKey = 'tag:v1:' + t + ':' + off;
    if (tagMem[cacheKey]) return tagMem[cacheKey];
    var pre = await prebakedTag(t);
    if (pre) {
      var sliced = slicePrebakedTag(pre, t, off);
      if (sliced) { tagMem[cacheKey] = sliced; tagCacheSet(cacheKey, sliced); return sliced; }
    }
    var saved = await tagCacheGet(cacheKey);
    if (saved) {
      tagMem[cacheKey] = saved;
      fetchTagFresh(t, off, cacheKey).catch(function () { });
      return saved;
    }
    return await fetchTagFresh(t, off, cacheKey);
  }
  async function prefetchTag(tag) {
    var t = String(tag || '').trim();
    if (!t) return null;
    return await searchTag(t, 0);
  }
  async function prefetchPopularTags() {
    /* 只预取前 6 个热门标签（顺序按预烤 index 确定）。 */
    var tags = [];
    try {
      var doc = (typeof C.loadPrebakedJson === 'function') ? await C.loadPrebakedJson('/prebaked/tags/index.json') : null;
      if (doc && Array.isArray(doc.tags)) tags = doc.tags.slice(0, 6).map(function (x) { return x.tag; });
    } catch (e) { }
    for (var i = 0; i < tags.length; i += 1) {
      try { await prefetchTag(tags[i]); } catch (e) { }
    }
  }

  function lookupLocalBgmId(name, dir) {
    var raw = String(dir || '') + ' ' + String(name || '');
    var m = raw.match(/\[bgm-(\d+)\]/i);
    if (m) return Number(m[1]) || 0;
    var norm = function (s) {
      return String(s || '').replace(/\s*\[bgm-\d+\]\s*$/i, '').trim().toLowerCase()
        .replace(/[\s！!·・:：\-—_~～]+$/, '');
    };
    var target = norm(name);
    if (!target || !MHWEB.vfs || !MHWEB.vfs.animeIndex) return 0;
    var list = MHWEB.vfs.animeIndex.series || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].bgmId && norm(list[i].name) === target) {
        return Number(list[i].bgmId) || 0;
      }
    }
    return 0;
  }

  function parseYmdDays(raw) {
    var m = String(raw || '').match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (!m) return null;
    var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (y < 1950 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return Math.floor(Date.UTC(y, mo - 1, d) / 86400000);
  }

  function extractBroadcastEnd(sub) {
    var list = (sub && Array.isArray(sub.infobox)) ? sub.infobox : [];
    for (var i = 0; i < list.length; i += 1) {
      var k = String((list[i] && list[i].key) || '').trim();
      if (k === '放送结束' || k === '完结日期' || k === '结束') {
        var v = String((list[i] && list[i].value) || '').trim();
        if (v) return v;
      }
    }
    return '';
  }

  function evalBgmMainStatus(subjEps, premiere, platform, broadcastEnd, epTotal, epDates, todayStr) {
    var todayDays = parseYmdDays(todayStr || new Date().toISOString().slice(0, 10));
    var premDays = parseYmdDays(premiere);
    var endDays = parseYmdDays(broadcastEnd);
    var plat = String(platform || '');
    var isMovie = plat.indexOf('剧场') >= 0 || plat.toLowerCase() === 'movie';
    var sEps = Math.max(0, Number(subjEps) || 0);
    var eTot = Math.max(0, Number(epTotal) || 0);
    var mainEps = Math.max(sEps, eTot);
    if (isMovie && mainEps === 0) mainEps = 1;

    if (premDays !== null && todayDays !== null && premDays > todayDays) {
      return { bgmEps: mainEps, bgmAired: 0, bgmFinished: false };
    }
    var dates = Array.isArray(epDates) ? epDates : [];
    var airedSample = 0, hasFuture = false, hasUndated = false, lastAirDays = null;
    for (var i = 0; i < dates.length; i += 1) {
      var ad = parseYmdDays(dates[i]);
      if (ad !== null && todayDays !== null) {
        if (ad <= todayDays) {
          airedSample += 1;
          if (lastAirDays === null || ad > lastAirDays) lastAirDays = ad;
        } else {
          hasFuture = true;
        }
      } else {
        hasUndated = true;
      }
    }
    var prefix = Math.max(0, eTot - dates.length);
    var aired = eTot > 0 ? ((!hasFuture && !hasUndated) ? eTot : (prefix + airedSample)) : 0;

    if (hasFuture) return { bgmEps: mainEps, bgmAired: aired, bgmFinished: false };
    if (endDays !== null && todayDays !== null && endDays <= todayDays && mainEps > 0) {
      return { bgmEps: mainEps, bgmAired: Math.max(aired, mainEps), bgmFinished: true };
    }
    if (isMovie) {
      var released = (premDays !== null && todayDays !== null && premDays <= todayDays) || aired >= 1;
      return { bgmEps: Math.max(1, mainEps), bgmAired: released ? Math.max(1, aired) : 0, bgmFinished: released };
    }
    if (mainEps === 0) return { bgmEps: 0, bgmAired: aired, bgmFinished: false };
    var oldArchive = premDays !== null && todayDays !== null && (todayDays - premDays >= Math.max(365, mainEps * 14));
    if (eTot > 0) {
      if (sEps > 0 && eTot < sEps) {
        return oldArchive ? { bgmEps: mainEps, bgmAired: mainEps, bgmFinished: true }
          : { bgmEps: mainEps, bgmAired: aired, bgmFinished: false };
      }
      if (!hasUndated) {
        if (sEps > 0) return { bgmEps: mainEps, bgmAired: Math.min(aired, mainEps), bgmFinished: true };
        var quietDone = lastAirDays !== null && todayDays !== null && (todayDays - lastAirDays >= 28);
        return { bgmEps: mainEps, bgmAired: aired, bgmFinished: quietDone };
      }
      return oldArchive ? { bgmEps: mainEps, bgmAired: mainEps, bgmFinished: true }
        : { bgmEps: mainEps, bgmAired: aired, bgmFinished: false };
    }
    return oldArchive ? { bgmEps: mainEps, bgmAired: mainEps, bgmFinished: true }
      : { bgmEps: mainEps, bgmAired: 0, bgmFinished: false };
  }

  /* 预烤封面索引：bgm-season / bgm-shelf 里已有同源本地封面（/prebaked/covers/...）。
     标题归一匹配命中就直接用本地路径，免掉 /api/proxy 实时搜 Bangumi + 回源。 */
  var prebakedCoverIdx = null;
  function normCoverKey(s) {
    return String(s || '').trim().toLowerCase()
      .replace(/\s*\[bgm-\d+\]\s*$/i, '')
      .replace(/[\s！!·・:：\-—_~～]+$/g, '');
  }
  async function loadPrebakedCoverIdx() {
    if (prebakedCoverIdx) return prebakedCoverIdx;
    var idx = {};
    var put = function (it) {
      if (!it || !it.cover || String(it.cover).charAt(0) !== '/') return;
      [it.name_cn, it.name, it.title, it.jp].forEach(function (n) {
        var k = normCoverKey(n);
        if (k && !idx[k]) idx[k] = String(it.cover);
      });
    };
    var okAny = false;
    try {
      if (typeof C.loadPrebakedJson === 'function') {
        var docs = await Promise.all([
          C.loadPrebakedJson('/prebaked/bgm-season.json'),
          C.loadPrebakedJson('/prebaked/bgm-shelf.json'),
        ]);
        var sea = docs[0], sh = docs[1];
        if (sea && Array.isArray(sea.days)) { okAny = true; sea.days.forEach(function (d) { (d.items || []).forEach(put); }); }
        if (sh && sh.groups) {
          okAny = true;
          ['recommend', 'classic', 'top'].forEach(function (g) {
            var grp = sh.groups[g];
            if (grp && Array.isArray(grp.items)) grp.items.forEach(put);
          });
        }
      }
    } catch (e) { }
    /* 两次都失败时保留 null，下次调用还能重试（不能把空对象永久缓存）。 */
    if (!okAny) return idx;
    prebakedCoverIdx = idx;
    return idx;
  }
  async function prebakedCoverFor(name, dir) {
    var idx = await loadPrebakedCoverIdx();
    return pickPrebakedCover(idx, name, dir);
  }
  function pickPrebakedCover(idx, name, dir) {
    if (!idx) return '';
    var keys = [normCoverKey(name)];
    if (dir) keys.push(normCoverKey(String(dir).split('/').pop()));
    for (var i = 0; i < keys.length; i += 1) if (keys[i] && idx[keys[i]]) return idx[keys[i]];
    return '';
  }
  /* 同步版：只用已加载的预烤索引 / 已缓存的当季榜单，不发请求（避免拖慢 getSubject 主链路）。 */
  function prebakedCoverSync(name, dir) {
    if (prebakedCoverIdx) return pickPrebakedCover(prebakedCoverIdx, name, dir);
    var idx = {};
    var put = function (it) {
      if (!it || !it.cover || String(it.cover).charAt(0) !== '/') return;
      [it.name_cn, it.name, it.title, it.jp].forEach(function (n) {
        var k = normCoverKey(n);
        if (k && !idx[k]) idx[k] = String(it.cover);
      });
    };
    var sc = C.seasonCache, sh = C.shelfCache;
    if (sc && sc.doc && Array.isArray(sc.doc.days)) sc.doc.days.forEach(function (d) { (d.items || []).forEach(put); });
    if (sh && sh.doc && sh.doc.groups) ['recommend', 'classic', 'top'].forEach(function (g) {
      var grp = sh.doc.groups[g];
      if (grp && Array.isArray(grp.items)) grp.items.forEach(put);
    });
    return pickPrebakedCover(idx, name, dir);
  }

  /* 已解析封面落 IndexedDB：同一番二次进入不再等远程。 */
  var coverMap = null;
  async function cachedCoverFor(key) {
    try {
      if (!coverMap) coverMap = (MHWEB.idb && await MHWEB.idb.get('kv', 'bgm_cover_map')) || {};
      return coverMap[key] || '';
    } catch (e) { return ''; }
  }
  async function rememberCover(key, cover) {
    if (!key || !cover) return;
    try {
      if (!coverMap) coverMap = (MHWEB.idb && await MHWEB.idb.get('kv', 'bgm_cover_map')) || {};
      if (coverMap[key] === cover) return;
      coverMap[key] = cover;
      if (MHWEB.idb) MHWEB.idb.set('kv', 'bgm_cover_map', coverMap).catch(function () { });
    } catch (e) { }
  }

  async function getSubject(query) {
    var id = Number(query && query.id) || 0;
    var dir = String((query && query.dir) || '').trim();
    var rawName = String((query && (query.name || query.q)) || '').trim();
    if (!id) id = lookupLocalBgmId(rawName, dir);
    var name = rawName.replace(/\s*\[bgm-\d+\]\s*$/i, '').trim();
    var cacheKey = id ? ('id:' + id) : ('q:' + name);
    if (subjectCache.has(cacheKey)) return subjectCache.get(cacheKey);
    var localCover = prebakedCoverSync(name, dir)
      || (await cachedCoverFor(cacheKey))
      || (id ? await cachedCoverFor('id:' + id) : '');
    try {
      var sub = null;
      if (id > 0) {
        sub = await bgmJson('/v0/subjects/' + id);
      } else if (name) {
        var sr = await bgmJson('/v0/search/subjects?limit=5', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ keyword: name, filter: { type: [2] } }),
        });
        sub = (sr && sr.data && sr.data[0]) || null;
      }
      if (!sub) return { ok: false, error: '未在 Bangumi 找到条目' };
      var epTotal = 0;
      var epDates = [];
      try {
        var epDoc = await bgmJson('/v0/episodes?subject_id=' + sub.id + '&type=0&limit=100&offset=0');
        var epArr = (epDoc && Array.isArray(epDoc.data)) ? epDoc.data : [];
        epTotal = (epDoc && Number(epDoc.total) > 0) ? Number(epDoc.total) : epArr.length;
        var tailArr = epArr;
        if (epTotal > 100) {
          var tailDoc = await bgmJson('/v0/episodes?subject_id=' + sub.id + '&type=0&limit=100&offset=' + Math.max(0, epTotal - 100));
          if (tailDoc && Array.isArray(tailDoc.data) && tailDoc.data.length) tailArr = tailDoc.data;
        }
        epDates = tailArr.map(function (e) { return String((e && e.airdate) || '').trim(); });
      } catch (eEp) { }
      var st = evalBgmMainStatus(
        Number(sub.eps) || 0,
        sub.date || '',
        sub.platform || '',
        extractBroadcastEnd(sub),
        epTotal,
        epDates,
        new Date().toISOString().slice(0, 10)
      );
      var out = {
        ok: true,
        id: sub.id,
        name: sub.name_cn || sub.name || name,
        jp: sub.name || '',
        summary: sub.summary || '',
        date: sub.date || '',
        year: String(sub.date || '').slice(0, 4),
        kind: String(sub.platform || ''),
        eps: st.bgmEps || (Number(sub.eps) || 0),
        bgmEps: st.bgmEps,
        bgmAired: st.bgmAired,
        bgmFinished: st.bgmFinished,
        score: Number(sub.rating && sub.rating.score) || 0,
        rank: Number(sub.rating && sub.rating.rank) || 0,
        votes: Number(sub.rating && sub.rating.total) || 0,
        cover: localCover || pickImg(sub.images),
        tags: (sub.tags || []).slice(0, 12).map(function (t) { return t.name; }),
        url: 'https://bgm.tv/subject/' + sub.id,
      };
      if (out.cover && !localCover) rememberCover(cacheKey, out.cover);
      if (localCover) rememberCover(cacheKey, localCover);
      lruSet(subjectCache, cacheKey, out);
      return out;
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  async function suggestTitles(q) {
    var kw = String(q || '').trim();
    if (!kw) return { ok: true, items: [] };
    try {
      var sr = await bgmJson('/v0/search/subjects?limit=8', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ keyword: kw, filter: { type: [2] } }),
      });
      var items = (sr.data || []).map(function (it) {
        return {
          id: it.id,
          name_cn: it.name_cn || '',
          name: it.name || it.name_cn || '',
          jp: it.name || '',
          year: String(it.date || '').slice(0, 4),
          cover: pickImg(it.images),
          score: Number(it.rating && it.rating.score) || 0,
        };
      });
      return { ok: true, items: items };
    } catch (e) {
      return { ok: true, items: [] };
    }
  }

  async function getTitlePool() {
    var seen = new Set();
    var out = [];
    function pushRow(it) {
      if (!it) return;
      var cn = String(it.name_cn || it.title || it.name || '').trim();
      var jp = String(it.jp || it.name || '').trim();
      var k = (cn || jp).toLowerCase();
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push({
        id: Number(it.id) || 0,
        name_cn: cn,
        name: jp || cn,
        year: String(it.year || '').slice(0, 4),
        cover: String(it.cover || ''),
      });
    }
    try {
      var sc = C.seasonCache || (await MHWEB.idb.get('kv', 'bgm_season_cache'));
      var scDays = (sc && sc.doc && Array.isArray(sc.doc.days)) ? sc.doc.days
        : (sc && Array.isArray(sc.days) ? sc.days : []);
      scDays.forEach(function (d) { (d.items || []).forEach(pushRow); });
      var sh = C.shelfCache || (await MHWEB.idb.get('kv', 'bgm_shelf_cache'));
      if (sh && sh.doc && sh.doc.groups && typeof sh.doc.groups === 'object') {
        ['recommend', 'classic', 'top'].forEach(function (g) {
          var grp = sh.doc.groups[g];
          if (grp && Array.isArray(grp.items)) grp.items.forEach(pushRow);
        });
      } else if (sh && Array.isArray(sh.rows)) {
        sh.rows.forEach(function (r) { (r.items || []).forEach(pushRow); });
      }
      var ao = await MHWEB.idb.get('kv', 'anime_online');
      if (ao && ao.items && typeof ao.items === 'object') {
        Object.keys(ao.items).forEach(function (k) { pushRow(ao.items[k]); });
      }
    } catch (e) { }
    return { ok: true, items: out };
  }

  return { searchTag: searchTag, prefetchTag: prefetchTag, prefetchPopularTags: prefetchPopularTags, lookupLocalBgmId: lookupLocalBgmId, parseYmdDays: parseYmdDays, extractBroadcastEnd: extractBroadcastEnd, evalBgmMainStatus: evalBgmMainStatus, getSubject: getSubject, prebakedCoverFor: prebakedCoverFor, suggestTitles: suggestTitles, getTitlePool: getTitlePool };
};
