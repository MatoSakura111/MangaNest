/**
 * Complete Browser Virtual Backend Router (`/api/*`) for MangaNest Web.
 *
 * Implements the full desktop `mh-server` HTTP contract in-browser using IndexedDB,
 * File System Access API / WebDAV VFS, streaming ZIP/CBZ reader, Worker thumbnail cache,
 * Bangumi API, online source extension bridge, and HTML5 docked video surface.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var APP_VERSION = '0.1.0-web';

  var DEFAULT_CONFIG = {
    mangaRoot: '',
    mangaSources: [],
    downloadRoot: '',
    animeRoot: '',
    animeSources: [],
    cacheRoot: '',
    startTab: 'lib',
    readingPref: 'local',
    archiveMode: 'raw',
    libView: 'thumb',
    thumbSize: null,
    folder: '',
    lastFolder: '',
    windowShell: 'system',
    maxImagesPerPage: 80,
    pageBudgetBytes: 15000000,
    batchGapSec: 2,
    uploadConcurrency: 3,
    minSendIntervalSec: 0.5,
    verifyConcurrency: 4,
    animeBtCacheGB: 10,
    animeBlocked: [],
    animeOnsrcSource: 'girigiri',
    animeOnsrcOrder: ['girigiri', 'akianime', 'mxdm', 'anime7', 'age'],
    animeOnsrcDisabled: [],
    channels: [{ key: 'main', label: '本地 / 默认', provider: 'local' }],
    defaultChannel: 'main',
    channelRules: {},
    hiddenBooks: [],
    libSets: [],
    look: {},
    webSync: { account: '', auto: false, lastAt: 0 },
  };

  var cfgCache = null;
  var siteDefaultsPromise = null;
  var seedIndexCache = null;
  var onlineJsCache = new Map();
  var queueState = {
    running: false,
    paused: false,
    done: 0,
    total: 0,
    message: '',
    items: [],
  };

  /* 虚拟后端配置/存储/站点默认值/响应与路径辅助函数 已拆到 virtual-core.js，经共享上下文 C 挂回。 */
  var C = { get siteDefaultsPromise() { return siteDefaultsPromise; }, set siteDefaultsPromise(v) { siteDefaultsPromise = v; },
      root: root, MHWEB: MHWEB, get cfgCache() { return cfgCache; }, set cfgCache(v) { cfgCache = v; },
      DEFAULT_CONFIG: DEFAULT_CONFIG,
      get seedIndexCache() { return seedIndexCache; }, set seedIndexCache(v) { seedIndexCache = v; },
      APP_VERSION: APP_VERSION, onlineJsCache: onlineJsCache };
  Object.assign(C, window.MHVAPI_CORE(C));
  var fetchSiteDefaults = C.fetchSiteDefaults, siteWall = C.siteWall, getConfig = C.getConfig,
      getEffectiveConfig = C.getEffectiveConfig, saveConfig = C.saveConfig, getProgress = C.getProgress,
      saveProgress = C.saveProgress, getBookMetaMap = C.getBookMetaMap, saveBookMetaMap = C.saveBookMetaMap,
      guessAuthorFromPath = C.guessAuthorFromPath, getOnlineSourcesList = C.getOnlineSourcesList,
      parseSourceHeader = C.parseSourceHeader, getOnlineSourceJs = C.getOnlineSourceJs, jsonResp = C.jsonResp,
      blobResp = C.blobResp, parseJsonBody = C.parseJsonBody, mangaRootsOf = C.mangaRootsOf,
      animeRootsOf = C.animeRootsOf, animeNameKey = C.animeNameKey, animePathKey = C.animePathKey,
      loadAnimeOnline = C.loadAnimeOnline, saveAnimeOnline = C.saveAnimeOnline, animeOnlineCard = C.animeOnlineCard,
      animeVisibleSeries = C.animeVisibleSeries, parseTagList = C.parseTagList, isWebPath = C.isWebPath,
      animeHideKey = C.animeHideKey, loadAnimeHideMap = C.loadAnimeHideMap, saveAnimeHideMap = C.saveAnimeHideMap,
      sortedHideNums = C.sortedHideNums;


  /* 动画进度辅助函数（virtual-anime-helpers.js） */

  var C = {  };

  var _animeHelpers = window.MHVAPI_ANIME_HELPERS(C);

  var animeIsEpDone = _animeHelpers.animeIsEpDone, animeFurthestOnline = _animeHelpers.animeFurthestOnline,

      animeResumeCmp = _animeHelpers.animeResumeCmp;

  /* 路由组 G1：核心/配置/WebDAV/状态/背景/路径（virtual-routes-core_cfg.js） */

  var C = { MHWEB: MHWEB, APP_VERSION: APP_VERSION, get cfgCache() { return cfgCache; }, set cfgCache(v) { cfgCache = v; }, queueState: queueState, fetchSiteDefaults: fetchSiteDefaults, siteWall: siteWall, getConfig: getConfig, getEffectiveConfig: getEffectiveConfig, saveConfig: saveConfig, getProgress: getProgress, jsonResp: jsonResp, parseJsonBody: parseJsonBody, animeRootsOf: animeRootsOf, animePathKey: animePathKey, animeIsEpDone: animeIsEpDone };

  var vapiRoutes_G1 = window.MHVAPI_ROUTES_G1(C);

  /* 路由组 G2：目录浏览/书库/元数据/缩略图/阅读进度/在线漫画源（virtual-routes-vfs_lib.js） */

  var C = { MHWEB: MHWEB, onlineJsCache: onlineJsCache, queueState: queueState, saveConfig: saveConfig, getProgress: getProgress, saveProgress: saveProgress, getBookMetaMap: getBookMetaMap, saveBookMetaMap: saveBookMetaMap, guessAuthorFromPath: guessAuthorFromPath, getOnlineSourcesList: getOnlineSourcesList, parseSourceHeader: parseSourceHeader, getOnlineSourceJs: getOnlineSourceJs, jsonResp: jsonResp, blobResp: blobResp, parseJsonBody: parseJsonBody, mangaRootsOf: mangaRootsOf, parseTagList: parseTagList };

  var vapiRoutes_G2 = window.MHVAPI_ROUTES_G2(C);

  /* 路由组 G3：动画列表/扫描/进度/续播/管理/打开（virtual-routes-anime1.js） */

  var C = { MHWEB: MHWEB, saveConfig: saveConfig, jsonResp: jsonResp, parseJsonBody: parseJsonBody, animeRootsOf: animeRootsOf, animeNameKey: animeNameKey, animePathKey: animePathKey, animeVisibleSeries: animeVisibleSeries, animeIsEpDone: animeIsEpDone, animeFurthestOnline: animeFurthestOnline, animeResumeCmp: animeResumeCmp };

  var vapiRoutes_G3 = window.MHVAPI_ROUTES_G3(C);

  /* 路由组 G4：动画弹幕/封面/发现/在线源/增强/资源（virtual-routes-anime2.js） */

  var C = { root: root, MHWEB: MHWEB, saveConfig: saveConfig, jsonResp: jsonResp, blobResp: blobResp, parseJsonBody: parseJsonBody, animeNameKey: animeNameKey, animePathKey: animePathKey, loadAnimeOnline: loadAnimeOnline, saveAnimeOnline: saveAnimeOnline, animeOnlineCard: animeOnlineCard, isWebPath: isWebPath, animeHideKey: animeHideKey, loadAnimeHideMap: loadAnimeHideMap, saveAnimeHideMap: saveAnimeHideMap, sortedHideNums: sortedHideNums };

  var vapiRoutes_G4 = window.MHVAPI_ROUTES_G4(C);

  /* 路由组 G5：频道/队列/云存储/缓存/备份/自检/诊断（virtual-routes-misc.js） */

  var C = { MHWEB: MHWEB, APP_VERSION: APP_VERSION, DEFAULT_CONFIG: DEFAULT_CONFIG, get cfgCache() { return cfgCache; }, set cfgCache(v) { cfgCache = v; }, queueState: queueState, saveConfig: saveConfig, jsonResp: jsonResp, parseJsonBody: parseJsonBody };

  var vapiRoutes_G5 = window.MHVAPI_ROUTES_G5(C);

  async function handleRequest(method, pathname, params, rawBody) {
    var m = String(method || 'GET').toUpperCase();
    var q = params || new URLSearchParams();
    if (pathname === '/api/version') {
      return jsonResp({ version: APP_VERSION, dataDir: '浏览器本地存储 (IndexedDB)', web: true });
    }
    if (pathname === '/api/archive/status') {
      return jsonResp({ ok: true, zip: true, cbz: true, rar: true, sevenz: false });
    }
    if (pathname === '/api/auth/state') {
      return jsonResp({ ok: true, required: false, authed: true });
    }
    await MHWEB.vfs.init();
    var cfg = await getConfig();

    var _rG1 = await vapiRoutes_G1(m, pathname, q, rawBody, cfg);
    if (_rG1 !== undefined) return _rG1;

    var _rG2 = await vapiRoutes_G2(m, pathname, q, rawBody, cfg);
    if (_rG2 !== undefined) return _rG2;

    // ---------------- Anime Library & Discovery & Online Anime ----------------

    var _rG3 = await vapiRoutes_G3(m, pathname, q, rawBody, cfg);
    if (_rG3 !== undefined) return _rG3;

    var _rG4 = await vapiRoutes_G4(m, pathname, q, rawBody, cfg);
    if (_rG4 !== undefined) return _rG4;

    var _rG5 = await vapiRoutes_G5(m, pathname, q, rawBody, cfg);
    if (_rG5 !== undefined) return _rG5;

    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[virtual-api] unsupported endpoint:', pathname);
    }
    return jsonResp({ ok: false, error: 'unsupported in web' });
  }

  MHWEB.virtualApi = {
    handleRequest: handleRequest,
    getConfig: getConfig,
    saveConfig: saveConfig,
    invalidateConfigCache: function () { cfgCache = null; },
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
