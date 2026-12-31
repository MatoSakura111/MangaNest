/** 子模块：virtual-core.js（从 virtual-api.js 拆分）：虚拟后端配置/存储/站点默认值/响应与路径辅助函数。 */
window.MHVAPI_CORE = function (C) {
  'use strict';
  var root = C.root, MHWEB = C.MHWEB, DEFAULT_CONFIG = C.DEFAULT_CONFIG, APP_VERSION = C.APP_VERSION, onlineJsCache = C.onlineJsCache;
  /* 同一 localStorage/IDB 键的读改写串行队列：防并发保存丢更新；失败仍向调用方 reject。 */
  var kvChains = Object.create(null);
  function kvLock(key, fn) {
    var k = String(key || '');
    var prev = kvChains[k] || Promise.resolve();
    var run = prev.then(function () { return fn(); }, function () { return fn(); });
    kvChains[k] = run.then(function () { }, function () { });
    return run;
  }
  if (MHWEB) MHWEB.kvLock = kvLock;
  function fetchSiteDefaults() {
    if (C.siteDefaultsPromise) return C.siteDefaultsPromise;
    if ('MH_SITE_DEFAULTS' in root) {
      var pre = (root.MH_SITE_DEFAULTS && typeof root.MH_SITE_DEFAULTS === 'object') ? root.MH_SITE_DEFAULTS : null;
      C.siteDefaultsPromise = Promise.resolve(pre);
      return C.siteDefaultsPromise;
    }
    if (typeof root.location === 'undefined' || !/^https?:/i.test(String(root.location.protocol || ''))) {
      C.siteDefaultsPromise = Promise.resolve(null);
      return C.siteDefaultsPromise;
    }
    var fn = MHWEB.origFetch || (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);
    if (!fn) {
      C.siteDefaultsPromise = Promise.resolve(null);
      return C.siteDefaultsPromise;
    }
    C.siteDefaultsPromise = (async function () {
      var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ac ? setTimeout(function () { try { ac.abort(); } catch (e) { } }, 3000) : 0;
      try {
        var res = await fn('/api/site-defaults', {
          method: 'GET',
          signal: ac ? ac.signal : undefined,
        });
        if (timer) clearTimeout(timer);
        if (!res || !res.ok) return null;
        var doc = await res.json();
        return (doc && doc.ok && doc.defaults && typeof doc.defaults === 'object') ? doc.defaults : null;
      } catch (e) {
        if (timer) clearTimeout(timer);
        return null;
      }
    })();
    return C.siteDefaultsPromise;
  }

  /* 站长给电脑版和手机版各发了一份默认（doc.mobile）：手机/移动端访客用手机档，
     与 mobile/core.js 的 detectDevice 同口径（含窄屏 <=768 与触控平板）；
     站长还没单独发过手机档（doc.mobile 为空）就跟随电脑档。 */
  function isPhoneVisitor() {
    try {
      if (MHWEB.device && typeof MHWEB.device.isMobile === 'function') {
        return MHWEB.device.isMobile();
      }
      if (MHWEB.mobile && typeof MHWEB.mobile.detectDevice === 'function') {
        return !!MHWEB.mobile.detectDevice().mobile;
      }
      if (Number(window.innerWidth) > 0 && Number(window.innerWidth) <= 768) return true;
    } catch (e) { }
    return false;
  }

  function siteSlot(sd) {
    if (!sd) return null;
    if (isPhoneVisitor() && sd.mobile && typeof sd.mobile === 'object') {
      var m = sd.mobile;
      /* 站长可能只给手机档传过壁纸（bg.js 只写 hasBg/bgVersion/bgFrom），
         手机档里没有外观/阅读底色时回退电脑档，别让手机访客丢掉站长默认外观。 */
      var hasMobileLook = !!(m.look && typeof m.look === 'object' && Object.keys(m.look).length > 0);
      return Object.assign({}, sd, m, {
        look: hasMobileLook ? m.look : (sd.look || m.look || null),
        readerBg: m.readerBg || sd.readerBg || '',
        presetName: m.presetName || sd.presetName || '',
      });
    }
    return sd;
  }

  /* 壁纸归谁：手机档说「用电脑版那张」时必须回电脑档取图（手机档自己没存图）。 */
  function siteWall(sd) {
    var slot = siteSlot(sd);
    if (!slot) return null;
    if (slot !== sd && slot.bgFrom === 'desktop') {
      return { hasBg: !!sd.hasBg, bgVersion: sd.bgVersion, mobileBlob: false };
    }
    return { hasBg: !!slot.hasBg, bgVersion: slot.bgVersion, mobileBlob: slot !== sd };
  }

  async function getConfig() {
    if (C.cfgCache) return C.cfgCache;
    var saved = (await MHWEB.idb.get('kv', 'config')) || {};
    C.cfgCache = Object.assign({}, DEFAULT_CONFIG, saved);
    return C.cfgCache;
  }

  async function getEffectiveConfig() {
    var saved = (await MHWEB.idb.get('kv', 'config')) || {};
    var cfg = await getConfig();
    var hasUserLook = !!(saved.look && typeof saved.look === 'object' && Object.keys(saved.look).length > 0);
    var hasUserReaderBg = !!(saved.readerBg && typeof saved.readerBg === 'string');
    /* 播放器栏两个键是后加的：只写过外观/阅读器的老访客也得拿到站长的栏默认值，
       所以「全都自定义过」才算不用再取站点默认。 */
    var hasUserBar = saved.pdBarAlpha !== undefined && saved.pdBarTone !== undefined;
    if (hasUserLook && hasUserReaderBg && hasUserBar) return cfg;

    var sd = await fetchSiteDefaults();
    if (!sd) return cfg;
    var slot = siteSlot(sd) || {};

    var merged = Object.assign({}, cfg);
    if (!hasUserLook && slot.look && typeof slot.look === 'object' && Object.keys(slot.look).length > 0) {
      merged.look = Object.assign({}, slot.look);
      try {
        localStorage.setItem('mh_web_look', JSON.stringify(merged.look));
        localStorage.setItem('look', JSON.stringify(merged.look));
      } catch (e) { }
    }
    if (!hasUserReaderBg && slot.readerBg && typeof slot.readerBg === 'string') {
      merged.readerBg = slot.readerBg;
    }
    /* 播放器栏默认值：只有访客自己没写过这个键时才套站长的偏好，
       否则会把访客在播放器里调好的栏外观顶掉。 */
    if (saved.pdBarAlpha === undefined && typeof slot.pdBarAlpha === 'number') {
      merged.pdBarAlpha = slot.pdBarAlpha;
    }
    if (saved.pdBarTone === undefined
      && (slot.pdBarTone === 'auto' || slot.pdBarTone === 'dark' || slot.pdBarTone === 'light')) {
      merged.pdBarTone = slot.pdBarTone;
    }
    return merged;
  }

  async function saveConfig(patch) {
    return kvLock('config', async function () {
      var cur = await getConfig();
      var next = Object.assign({}, cur, patch || {});
      var res = await MHWEB.idb.set('kv', 'config', next);
      C.cfgCache = next;
      if (patch && patch.look) {
        try {
          localStorage.setItem('mh_web_look', JSON.stringify(next.look));
          localStorage.setItem('look', JSON.stringify(next.look));
        } catch (e) { }
      }
      return next;
    });
  }

  async function getProgress() {
    var p = await MHWEB.idb.get('kv', 'progress');
    if (p && typeof p === 'object') return p;
    return { progress: {}, readerMode: 'scroll' };
  }

  async function saveProgress(patch) {
    return kvLock('progress', async function () {
      var cur = await getProgress();
      var next = {
        progress: Object.assign({}, cur.progress || {}),
        readerMode: cur.readerMode || 'scroll',
      };
      if (patch && typeof patch.readerMode === 'string') next.readerMode = patch.readerMode;
      if (patch && patch.bookId !== undefined) {
        next.progress[String(patch.bookId)] = Object.assign(
          {},
          next.progress[String(patch.bookId)] || {},
          patch,
          { ts: Date.now() },
        );
      } else if (patch && patch.id !== undefined) {
        next.progress[String(patch.id)] = Object.assign(
          {},
          next.progress[String(patch.id)] || {},
          patch,
          { ts: Date.now() },
        );
      } else if (patch && typeof patch.progress === 'object') {
        next.progress = Object.assign(next.progress, patch.progress);
      }
      var res = await MHWEB.idb.set('kv', 'progress', next);
      if (res && res.persisted === false) {
        return {
          ok: true, persisted: false, degraded: true,
          warning: res.warning || '浏览器存储不可用：进度仅在本次会话内存暂存，刷新即丢',
        };
      }
      return true;
    });
  }

  async function getBookMetaMap() {
    return (await MHWEB.idb.get('kv', 'book_meta')) || {};
  }

  async function saveBookMetaMap(map) {
    await MHWEB.idb.set('kv', 'book_meta', map);
  }

  function guessAuthorFromPath(pathStr) {
    var base = String(pathStr || '').split(/[\\/]/).pop() || '';
    var m = base.match(/^\s*[\[【(（]([^\]】)）]{1,40})[\]】)）]/);
    return m ? m[1].trim() : '';
  }

  async function loadSeedIndex() {
    if (C.seedIndexCache) return C.seedIndexCache;
    try {
      var fn = MHWEB.origFetch || fetch;
      var res = await fn('/online_seed/index.json?v=' + encodeURIComponent(APP_VERSION), { cache: 'no-store' });
      if (res.ok) {
        C.seedIndexCache = await res.json();
        return C.seedIndexCache;
      }
    } catch (e) { }
    C.seedIndexCache = { sources: [], repos: [] };
    return C.seedIndexCache;
  }

  async function getOnlineSourcesList() {
    var seed = await loadSeedIndex();
    var removed = new Set((await MHWEB.idb.get('kv', 'online_removed')) || []);
    var custom = (await MHWEB.idb.get('kv', 'online_sources')) || {};
    var savedRepos = (await MHWEB.idb.get('kv', 'online_repos')) || [];
    var byKey = new Map();
    var descByKey = new Map();

    var seedArr = Array.isArray(seed) ? seed : (seed.sources || []);
    for (var i = 0; i < seedArr.length; i += 1) {
      var s = seedArr[i];
      if (!s || !s.key) continue;
      if (s.description) descByKey.set(s.key, s.description);
      if (removed.has(s.key)) continue;
      byKey.set(s.key, Object.assign({ builtin: true, missing: false }, s));
    }
    Object.keys(custom).forEach(function (k) {
      var rec = custom[k];
      if (!rec) return;
      byKey.set(k, {
        key: k,
        name: rec.name || k,
        version: rec.version || '1.0',
        cls: rec.cls || '',
        description: rec.description || descByKey.get(k) || '',
        url: rec.url || '',
        fileName: k + '.js',
        file: k + '.js',
        custom: true,
        missing: false,
      });
    });

    var seedRepos = (seed && !Array.isArray(seed) && Array.isArray(seed.repos)) ? seed.repos : [];
    var repos = seedRepos.slice();
    var seenRepo = new Set(repos.map(function (r) { return r && r.url; }).filter(Boolean));
    (Array.isArray(savedRepos) ? savedRepos : []).forEach(function (r) {
      if (r && r.url && !seenRepo.has(r.url)) {
        seenRepo.add(r.url);
        repos.push(r);
      }
    });

    return {
      ok: true,
      sources: Array.from(byKey.values()),
      repos: repos,
      dir: 'web://online_sources',
    };
  }

  function verTuple(v) {
    return String(v || '').split('.').map(function (p) {
      var m = /^\d+/.exec(p);
      return m ? Number(m[0]) : 0;
    });
  }

  function verGt(a, b) {
    var va = verTuple(a), vb = verTuple(b);
    var n = Math.max(va.length, vb.length);
    for (var i = 0; i < n; i += 1) {
      var x = va[i] || 0, y = vb[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }

  function parseSourceHeader(jsText, fallbackKey) {
    var text = String(jsText || '');
    var clsMatch = text.match(/class\s+([A-Za-z0-9_$]+)\s+extends\s+ComicSource/);
    var cls = clsMatch ? clsMatch[1] : '';
    var scope = clsMatch ? text.slice(clsMatch.index, clsMatch.index + 4000) : text.slice(0, 4000);
    var pick = function (prop) {
      var re = new RegExp('^\\s*' + prop + '\\s*=\\s*[\'"]([^\'"]{1,120})[\'"]', 'm');
      var m = scope.match(re);
      return m ? m[1].trim() : '';
    };
    var key = pick('key') || fallbackKey || '';
    var name = pick('name') || key;
    var version = pick('version') || '1.0';
    var url = pick('url') || '';
    return { key: key, name: name, version: version, cls: cls, url: url };
  }

  async function getOnlineSourceJs(key) {
    if (onlineJsCache.has(key)) return onlineJsCache.get(key);
    var custom = (await MHWEB.idb.get('kv', 'online_sources')) || {};
    if (custom[key] && custom[key].js) {
      onlineJsCache.set(key, custom[key].js);
      return custom[key].js;
    }
    var seed = await loadSeedIndex();
    var seedArr = Array.isArray(seed) ? seed : (seed.sources || []);
    var hit = seedArr.find(function (s) { return s && s.key === key; });
    var file = (hit && (hit.fileName || hit.file)) || (key + '.js');
    var fn = MHWEB.origFetch || fetch;
    var res = await fn('/online_seed/' + encodeURIComponent(file));
    if (!res.ok) return null;
    var text = await res.text();
    onlineJsCache.set(key, text);
    return text;
  }

  function jsonResp(data, status) {
    return new Response(JSON.stringify(data), {
      status: status || 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  function blobResp(blob, mime) {
    if (!blob) return jsonResp({ ok: false, error: '找不到图片资源' }, 404);
    return new Response(blob, {
      status: 200,
      headers: { 'Content-Type': mime || blob.type || 'image/jpeg', 'Cache-Control': 'private, max-age=300' },
    });
  }

  async function parseJsonBody(body) {
    if (!body) return {};
    if (typeof body === 'object' && !(body instanceof ArrayBuffer) && !(body instanceof Uint8Array)) {
      if (typeof body.text === 'function') {
        try { return JSON.parse(await body.text()); } catch (e) { return {}; }
      }
      return body;
    }
    try {
      var str = typeof body === 'string' ? body : new TextDecoder().decode(body);
      return str ? JSON.parse(str) : {};
    } catch (e) {
      return {};
    }
  }

  function mangaRootsOf(cfg) {
    var list = [];
    if (cfg.mangaRoot) list.push(cfg.mangaRoot);
    if (Array.isArray(cfg.mangaSources)) {
      for (var i = 0; i < cfg.mangaSources.length; i += 1) {
        if (cfg.mangaSources[i] && list.indexOf(cfg.mangaSources[i]) < 0) {
          list.push(cfg.mangaSources[i]);
        }
      }
    }
    // Also include any mounted webdav manga roots
    MHWEB.vfs.webdavClients.forEach(function (w, mp) {
      if (w.cfg && w.cfg.kind !== 'anime' && list.indexOf(mp) < 0) list.push(mp);
    });
    return list;
  }

  function animeRootsOf(cfg) {
    var list = [];
    if (cfg.animeRoot) list.push(cfg.animeRoot);
    if (Array.isArray(cfg.animeSources)) {
      for (var i = 0; i < cfg.animeSources.length; i += 1) {
        if (cfg.animeSources[i] && list.indexOf(cfg.animeSources[i]) < 0) {
          list.push(cfg.animeSources[i]);
        }
      }
    }
    MHWEB.vfs.webdavClients.forEach(function (w, mp) {
      if (w.cfg && w.cfg.kind === 'anime' && list.indexOf(mp) < 0) list.push(mp);
    });
    return list;
  }

  // ---------------- Anime library state helpers ----------------
  // `anime_online` 与桌面端 `anime_online.json` 同形：{ items: { <番名键>: 记录 } }。

  function animeNameKey(name) {
    return String(name || '').replace(/\s*\[bgm-\d+\]\s*$/i, '').trim().toLowerCase()
      .replace(/[\s！!·・:：\-—_~～]+$/, '');
  }

  function animePathKey(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  // 屏蔽目录整棵生效：屏蔽 `a/b` 时 `a/b/c` 也算命中。
  function animeIsBlocked(blockedKeys, dir) {
    var d = animePathKey(dir);
    if (!d) return false;
    for (var i = 0; i < blockedKeys.length; i += 1) {
      var bk = blockedKeys[i];
      if (!bk) continue;
      if (d === bk || d.indexOf(bk + '/') === 0) return true;
    }
    return false;
  }

  /* 匹配与某目录/番名对应的在线登记键：优先目录键（online:/番名 或记录 dir），
     其次番名键（含目录末段同名）；兼容墓碑记录 {deleted_at, rec}。 */
  function animeOnlineMatchKeys(items, dir, name) {
    var map = (items && typeof items === 'object') ? items : {};
    var dirKey = animePathKey(dir);
    var dirBase = dirKey ? dirKey.slice(dirKey.lastIndexOf('/') + 1) : '';
    var nameKey = animeNameKey(name || '');
    var baseNameKey = animeNameKey(dirBase);
    var out = [];
    Object.keys(map).forEach(function (k) {
      var raw = map[k];
      var rec = (raw && typeof raw === 'object' && raw.rec && typeof raw.rec === 'object') ? raw.rec : raw;
      if (!rec || typeof rec !== 'object') rec = {};
      var rName = String(rec.name || '');
      var cNameKey = animeNameKey(rName);
      var kNameKey = animeNameKey(k);
      var hit = false;
      if (dirKey && (animePathKey('online:/' + rName) === dirKey || animePathKey(rec.dir || '') === dirKey)) hit = true;
      if (!hit && nameKey && (cNameKey === nameKey || kNameKey === nameKey)) hit = true;
      if (!hit && !nameKey && baseNameKey && (cNameKey === baseNameKey || kNameKey === baseNameKey)) hit = true;
      if (hit) out.push(k);
    });
    return out;
  }
  if (MHWEB) MHWEB.animeOnlineMatchKeys = animeOnlineMatchKeys;

  async function loadAnimeOnline() {
    var raw = (await MHWEB.idb.get('kv', 'anime_online')) || {};
    if (raw.items && typeof raw.items === 'object') return { items: Object.assign({}, raw.items) };
    var items = {};
    (Array.isArray(raw.kept) ? raw.kept : []).forEach(function (r) {
      var k = animeNameKey(r && r.name);
      if (k) items[k] = { name: r.name, ts: Number(r.latest) || 0, eps: Number(r.count) || 0 };
    });
    return { items: items };
  }

  function saveAnimeOnline(state) {
    return MHWEB.idb.set('kv', 'anime_online', { items: state.items });
  }

  function animeOnlineCard(rec) {
    return {
      dir: 'online:/' + rec.name,
      folder: rec.name,
      name: rec.name,
      tag: '',
      count: Number(rec.eps) || 0,
      bytes: 0,
      latest: Number(rec.ts) || 0,
      eps: [],
      online: true,
      sid: String(rec.sid || ''),
      source: String(rec.source || ''),
      cover: String(rec.cover || ''),
      seenLabel: String(rec.seen || ''),
      bgmId: Number(rec.bgmId) || 0,
      sites: [],
      score: Number(rec.score) || 0,
    };
  }

  // 库里能看到的番 = 没被屏蔽的本地番 + 没和本地同名的在线登记卡。
  async function animeVisibleSeries(cfg) {
    var idx = MHWEB.vfs.animeIndex || { files: [], series: [] };
    var blockedKeys = (Array.isArray(cfg.animeBlocked) ? cfg.animeBlocked : []).map(animePathKey);
    var local = (idx.series || []).filter(function (s) { return !animeIsBlocked(blockedKeys, s.dir); });
    var have = new Set();
    local.forEach(function (s) {
      have.add(animeNameKey(s.name));
      have.add(animeNameKey(String(s.dir || '').split('/').pop()));
    });
    var online = await loadAnimeOnline();
    var cards = Object.keys(online.items).map(function (k) { return animeOnlineCard(online.items[k]); })
      .filter(function (c) {
        return !have.has(animeNameKey(c.name)) && !animeIsBlocked(blockedKeys, c.dir);
      });
    return local.concat(cards);
  }

  function parseTagList(raw) {
    var list = Array.isArray(raw) ? raw : String(raw || '').split(/[,，、;\n]+/);
    var seen = new Set();
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var t = String(list[i] || '').trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  }

  function isWebPath(p) {
    return /^(?:local|webdav|online|drop):\//i.test(String(p || '').trim());
  }

  function animeHideKey(sid, name) {
    var s = String(sid || '').trim();
    if (s) return 'sid:' + s;
    var k = animeNameKey(name);
    return k ? ('name:' + k) : '';
  }

  async function loadAnimeHideMap() {
    var raw = (await MHWEB.idb.get('kv', 'anime_online_hide')) || {};
    return (raw && typeof raw === 'object' && raw.by && typeof raw.by === 'object')
      ? Object.assign({}, raw.by)
      : {};
  }

  async function saveAnimeHideMap(by) {
    await MHWEB.idb.set('kv', 'anime_online_hide', { by: by || {} });
  }

  function sortedHideNums(row) {
    if (!row || typeof row !== 'object') return [];
    return Object.keys(row)
      .map(function (x) { return Number(String(x).trim()); })
      .filter(function (n) { return Number.isFinite(n) && n > 0; })
      .sort(function (a, b) { return a - b; });
  }
  return { fetchSiteDefaults: fetchSiteDefaults, isPhoneVisitor: isPhoneVisitor, siteSlot: siteSlot, siteWall: siteWall, getConfig: getConfig, getEffectiveConfig: getEffectiveConfig, saveConfig: saveConfig, getProgress: getProgress, saveProgress: saveProgress, getBookMetaMap: getBookMetaMap, saveBookMetaMap: saveBookMetaMap, guessAuthorFromPath: guessAuthorFromPath, loadSeedIndex: loadSeedIndex, getOnlineSourcesList: getOnlineSourcesList, verGt: verGt, parseSourceHeader: parseSourceHeader, getOnlineSourceJs: getOnlineSourceJs, jsonResp: jsonResp, blobResp: blobResp, parseJsonBody: parseJsonBody, mangaRootsOf: mangaRootsOf, animeRootsOf: animeRootsOf, animeNameKey: animeNameKey, animePathKey: animePathKey, animeIsBlocked: animeIsBlocked, animeOnlineMatchKeys: animeOnlineMatchKeys, loadAnimeOnline: loadAnimeOnline, saveAnimeOnline: saveAnimeOnline, animeOnlineCard: animeOnlineCard, animeVisibleSeries: animeVisibleSeries, parseTagList: parseTagList, isWebPath: isWebPath, animeHideKey: animeHideKey, loadAnimeHideMap: loadAnimeHideMap, saveAnimeHideMap: saveAnimeHideMap, sortedHideNums: sortedHideNums };
};
