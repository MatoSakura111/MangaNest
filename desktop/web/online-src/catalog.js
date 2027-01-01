/** 在线源子模块：catalog.js — 内置源目录元数据 / 推荐仓库预设 / 在线阅读历史存储。 */
window.MHONLINE_CATALOG = function (O) {
  'use strict';

  var RECOMMENDED_KEYS = [
    'copy_manga', 'baozi', 'goda', 'ManHuaGui',
    'Komiic', 'manga_dex', 'ccc', 'zaimanhua'
  ];

  var CAT_LABELS = {
    rec: '常用',
    all: '全部',
    main: '综合漫画',
    official: '官方·外语',
    selfhost: '自建书库',
    nsfw: '限制级'
  };

  var CATALOG_META = {
    copy_manga: { cat: 'main', rec: true, probe: 'https://api.copy-manga.com/api/v3/h5/homeIndex', desc: '中文日漫主力源，支持多线路与账号同步' },
    copy_manga_multi_accounts: { cat: 'main', probe: 'https://api.copy-manga.com/api/v3/h5/homeIndex', desc: '拷贝漫画多账号分支，适合多号轮换' },
    baozi: { cat: 'main', rec: true, probe: 'https://www.baozimh.com/', desc: '国漫日漫综合，章节更新快、免登录可看' },
    goda: { cat: 'main', rec: true, probe: 'https://godamh.com/', desc: '综合漫画源，浏览流畅、免登录可看' },
    ManHuaGui: { cat: 'main', rec: true, probe: 'https://www.manhuagui.com/', desc: '老牌综合漫画库，日漫与冷门资源丰富' },
    Komiic: { cat: 'main', rec: true, probe: 'https://komiic.com/', desc: '繁体中文高清日漫源，界面简洁' },
    manga_dex: { cat: 'official', rec: true, probe: 'https://api.mangadex.org/ping', desc: '国际多语种漫画站，支持筛选与登录' },
    ccc: { cat: 'official', rec: true, probe: 'https://www.creative-comic.tw/', desc: 'CCC 追漫台，台湾原创漫画官方平台' },
    zaimanhua: { cat: 'main', rec: true, probe: 'https://v4api.zaimanhua.com/', desc: '再漫画综合源，覆盖热门国漫与日漫' },
    manhuaren: { cat: 'main', probe: 'https://www.manhuaren.com/', desc: '漫画人综合源，收录较多连载漫画' },
    ykmh: { cat: 'main', probe: 'https://www.ykmh.net/', desc: '优酷漫画综合源' },
    ikmmh: { cat: 'main', probe: 'https://www.ikmmh.com/', desc: '爱看漫综合源' },
    mh1234: { cat: 'main', probe: 'https://www.mh1234.com/', desc: '漫画 1234 综合源' },
    mxs: { cat: 'main', probe: 'https://www.mxshm.top/', desc: '漫小肆漫画源' },
    mycomic: { cat: 'main', probe: 'https://mycomic.com/', desc: 'MYCOMIC，遇验证需在源设置里登录' },
    happy: { cat: 'main', probe: 'https://m.happymh.com/', desc: '嗨皮漫画，部分地区 IP 需切换网络' },
    hot_manga: { cat: 'main', probe: 'https://api.relamanhua.com/', desc: '热辣漫画（拷贝系镜像源）' },
    shonen_jump_plus: { cat: 'official', probe: 'https://shonenjumpplus.com/', desc: '少年 Jump+ 日语官方连载平台' },
    comic_walker: { cat: 'official', probe: 'https://comic-walker.com/', desc: 'カドコミ（角川）日语官方漫画平台' },
    comick: { cat: 'official', probe: 'https://comick.io/', desc: '多语种综合漫画聚合站' },
    komga: { cat: 'selfhost', desc: '自建 Komga 书库，需先在设置填写地址' },
    kavita: { cat: 'selfhost', desc: '自建 Kavita 书库，需先在设置填写地址' },
    lanraragi: { cat: 'selfhost', desc: '自建 Lanraragi 书库，需填写地址与 API Key' },
    picacg: { cat: 'nsfw', probe: 'https://picaapi.picacomic.com/', desc: 'Picacg（哔咔），需先登录后浏览推荐页' },
    jm: { cat: 'nsfw', probe: 'https://www.cdn-mspjmapiproxy.xyz/', desc: '禁漫天堂，无法访问时可在设置切换分流' },
    wnacg: { cat: 'nsfw', probe: 'https://www.wnacg.com/', desc: '绅士漫画，无法访问时可在设置更换域名' },
    ehentai: { cat: 'nsfw', probe: 'https://e-hentai.org/', desc: 'E-Hentai，登录或填 Cookie 可看里站' },
    nhentai: { cat: 'nsfw', probe: 'https://nhentai.net/', desc: 'nhentai，部分网络环境需代理或验证' },
    hitomi: { cat: 'nsfw', probe: 'https://hitomi.la/', desc: 'hitomi.la 图集站' },
    manwaba: { cat: 'nsfw', probe: 'https://manwaba.com/', desc: '漫蛙吧' },
    mh18: { cat: 'nsfw', probe: 'https://mjv002.com/', desc: '18 漫画' },
    hcomic: { cat: 'nsfw', probe: 'https://h-comic.com/', desc: 'H-Comic' },
    jcomic: { cat: 'nsfw', probe: 'https://jcomic.net/', desc: 'jcomic.net' }
  };

  var PRESET_REPOS = [
    {
      name: 'Venera 官方源仓库（jsDelivr CDN）',
      desc: '社区维护的 30+ 兼容源索引，国内网络优先推荐',
      url: 'https://cdn.jsdelivr.net/gh/venera-app/venera-configs@main/index.json'
    },
    {
      name: 'Venera 官方源仓库（GitHub 直连）',
      desc: '上游原始地址，CDN 同步延迟或被拦时作为备选',
      url: 'https://raw.githubusercontent.com/venera-app/venera-configs/main/index.json'
    }
  ];

  function metaForSource(src) {
    var key = src && src.key ? String(src.key) : '';
    var m = CATALOG_META[key] || null;
    var cat = (m && m.cat) || 'main';
    /* 优先用本目录里的中文说明：上游 index.json 里个别源（如 MangaDex）的
       description 是英文，直接透出会让源库卡片中英混杂。 */
    var desc = (m && m.desc) || (src && src.description) || '';
    return {
      cat: cat,
      catLabel: CAT_LABELS[cat] || '其他',
      rec: !!(m && m.rec),
      probe: (m && m.probe) || '',
      desc: desc
    };
  }

  function catLabel(cat) {
    return CAT_LABELS[cat] || '其他';
  }

  function avatarText(name) {
    var s = String(name || '?').trim();
    if (!s) return '?';
    var m = /^[\x00-\x7F]{2,}/.exec(s);
    if (m) return m[0].slice(0, 2).toUpperCase();
    return s.charAt(0);
  }

  // ---------------- 在线阅读历史（__mh_hist） ----------------
  var HIST_LS = 'mhOnlineHist';
  var HIST_KEY = '__mh_hist';
  var HIST_MAX = 200;
  var histCache = null;
  var histLoaded = false;
  var histTimer = 0;

  function histKey(srcKey, comicId) {
    return String(srcKey || '') + '#' + String(comicId == null ? '' : comicId);
  }

  function histEnsureLocal() {
    if (histCache) return histCache;
    histCache = window.DedupD2.lsJsonGet(HIST_LS, {});
    return histCache;
  }

  function histLoad() {
    histEnsureLocal();
    if (histLoaded) return Promise.resolve(histCache);
    histLoaded = true;
    return api('/api/online/data?key=' + encodeURIComponent(HIST_KEY)).then(function (r) {
      var got = (r && r.data && typeof r.data === 'object') ? r.data : {};
      if (!Object.keys(got).length && Object.keys(histCache || {}).length) {
        histSave();
        return histCache;
      }
      histCache = got;
      window.DedupD2.lsJsonSet(HIST_LS, got);
      return histCache;
    }).catch(function () {
      histLoaded = false;
      return histCache;
    });
  }

  function histTrim(map) {
    var keys = Object.keys(map || {});
    if (keys.length <= HIST_MAX) return;
    keys.sort(function (a, b) { return ((map[b] && map[b].at) || 0) - ((map[a] && map[a].at) || 0); });
    keys.slice(HIST_MAX).forEach(function (k) { delete map[k]; });
  }

  function histSave() {
    histTrim(histCache);
    window.DedupD2.lsJsonSet(HIST_LS, histCache || {});
    if (histTimer) clearTimeout(histTimer);
    histTimer = setTimeout(function () {
      histTimer = 0;
      post('/api/online/data', { key: HIST_KEY, data: histCache || {} }).catch(function () {});
    }, 350);
  }

  function histFlushBeacon() {
    if (!histTimer) return false;
    clearTimeout(histTimer);
    histTimer = 0;
    var payload = { key: HIST_KEY, data: histCache || {} };
    try {
      if (typeof navigator !== 'undefined' && navigator
          && typeof navigator.sendBeacon === 'function' && typeof Blob === 'function') {
        var body = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        if (navigator.sendBeacon('/api/online/data', body)) return true;
      }
    } catch (e) { }
    try {
      var p = post('/api/online/data', payload);
      if (p && typeof p.catch === 'function') p.catch(function () { });
    } catch (e) { }
    return false;
  }

  function histGet(srcKey, comicId) {
    var map = histEnsureLocal();
    return map[histKey(srcKey, comicId)] || null;
  }

  function histList(srcKeyOrNull) {
    var map = histEnsureLocal();
    return Object.keys(map).map(function (k) { return map[k]; }).filter(function (h) {
      if (!h || h.id == null) return false;
      if (srcKeyOrNull && String(h.s) !== String(srcKeyOrNull)) return false;
      return true;
    }).sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
  }

  function histTouch(entry) {
    if (!entry || !entry.s || entry.id == null) return;
    var map = histEnsureLocal();
    var k = histKey(entry.s, entry.id);
    var prev = map[k] || {};
    var readEps = (prev.read && typeof prev.read === 'object') ? Object.assign({}, prev.read) : {};
    if (entry.ep != null) readEps[String(entry.ep)] = 1;
    map[k] = {
      s: String(entry.s),
      id: String(entry.id),
      title: entry.title || prev.title || '',
      cover: entry.cover || prev.cover || '',
      sub: entry.sub || prev.sub || '',
      ep: entry.ep == null ? '' : String(entry.ep),
      epTitle: entry.epTitle || prev.epTitle || '',
      page: (typeof entry.page === 'number') ? entry.page : (prev.ep === String(entry.ep || '') ? (prev.page || 0) : 0),
      total: (typeof entry.total === 'number') ? entry.total : (prev.total || 0),
      read: readEps,
      at: Date.now()
    };
    histSave();
  }

  function histMarkPage(srcKey, comicId, epId, page, total) {
    var prev = histEnsureLocal()[histKey(srcKey, comicId)];
    if (!prev) return;
    prev.ep = epId == null ? '' : String(epId);
    prev.page = Number(page) || 0;
    if (Number(total) > 0) prev.total = Number(total);
    prev.read = (prev.read && typeof prev.read === 'object') ? prev.read : {};
    if (epId != null) prev.read[String(epId)] = 1;
    prev.at = Date.now();
    histSave();
  }

  function histRemove(srcKey, comicId) {
    delete histEnsureLocal()[histKey(srcKey, comicId)];
    histSave();
  }

  function histClear() {
    histCache = {};
    histSave();
  }

  window.MHOnlineHist = { flush: histFlushBeacon };

  return {
    RECOMMENDED_KEYS: RECOMMENDED_KEYS,
    CATALOG_META: CATALOG_META,
    PRESET_REPOS: PRESET_REPOS,
    metaForSource: metaForSource,
    catLabel: catLabel,
    avatarText: avatarText,
    histLoad: histLoad,
    histGet: histGet,
    histList: histList,
    histTouch: histTouch,
    histMarkPage: histMarkPage,
    histRemove: histRemove,
    histClear: histClear
  };
};
