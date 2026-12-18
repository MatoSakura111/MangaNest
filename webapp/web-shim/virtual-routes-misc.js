/** 子模块：mhvapi_routes_g5.js（从 virtual-api.js 拆分）：频道/队列/云存储/缓存/备份/自检/诊断。 */
window.MHVAPI_ROUTES_G5 = function (C) {
  'use strict';
  var MHWEB = C.MHWEB, APP_VERSION = C.APP_VERSION, DEFAULT_CONFIG = C.DEFAULT_CONFIG, queueState = C.queueState, saveConfig = C.saveConfig, jsonResp = C.jsonResp, parseJsonBody = C.parseJsonBody;
  return async function (m, pathname, q, rawBody, cfg) {
    // ---------------- Channels / Queue / Cloud / Backup / Selfcheck ----------------
    if (pathname === '/api/channels') {
      if (m === 'POST') {
        var chBody = await parseJsonBody(rawBody);
        if (Array.isArray(chBody.channels)) {
          cfg = await saveConfig({
            channels: chBody.channels,
            defaultChannel: chBody.defaultKey || cfg.defaultChannel || 'main',
            channelRules: chBody.channelRules || cfg.channelRules || {},
          });
        }
      }
      return jsonResp({
        ok: true,
        channels: cfg.channels || DEFAULT_CONFIG.channels,
        defaultKey: cfg.defaultChannel || 'main',
        channelRules: cfg.channelRules || {},
        apiBase: 'https://api.telegram.org',
      });
    }

    if (pathname === '/api/queue' || pathname === '/api/queue/') {
      return jsonResp(queueState);
    }

    if (pathname.indexOf('/api/queue/') === 0 || pathname === '/api/pause'
      || pathname === '/api/resume' || pathname === '/api/cancel' || pathname === '/api/retry') {
      return jsonResp({ ok: true, queue: queueState, message: '' });
    }

    if (pathname === '/api/cloud/list') {
      return jsonResp({ ok: true, books: [], total: 0 });
    }

    if (pathname === '/api/stores/usage') {
      return jsonResp({ ok: true, stores: {} });
    }

    if (pathname === '/api/cache/list') {
      var thumbStats = typeof MHWEB.idb.cursorStats === 'function'
        ? await MHWEB.idb.cursorStats('thumbs')
        : { count: 0, bytes: 0 };
      return jsonResp({
        ok: true,
        items: [{ id: 'thumbs', label: '网页封面缩略图缓存', files: thumbStats.count, size: thumbStats.bytes }],
        total: thumbStats.bytes,
      });
    }

    if (pathname === '/api/cache/purge') {
      var purgeStats = typeof MHWEB.idb.cursorStats === 'function'
        ? await MHWEB.idb.cursorStats('thumbs')
        : { count: 0, bytes: 0 };
      await MHWEB.idb.clear('thumbs');
      MHWEB.vfs.coverPool.clear();
      return jsonResp({ ok: true, files: purgeStats.count, freed: purgeStats.bytes });
    }

    if (pathname === '/api/data/health') {
      return jsonResp({ ok: true, healthy: true, engine: 'IndexedDB + Cloudflare D1 Sync' });
    }

    if (pathname === '/api/data/backup') {
      var snap = await MHWEB.sync.exportSnapshot();
      var blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'manganest-web-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
      return jsonResp({ ok: true, path: a.download });
    }

    if (pathname === '/api/data/restore') {
      var rBody = await parseJsonBody(rawBody);
      if (rBody && rBody.snapshot) {
        await MHWEB.sync.importSnapshot(rBody.snapshot);
        C.cfgCache = null;
        return jsonResp({ ok: true });
      }
      return jsonResp({ ok: false, error: '请在下方「跨设备云同步与数据」导入 JSON 备份' });
    }

    if (pathname === '/api/selfcheck' || pathname === '/api/selftest') {
      var hasExt = !!(MHWEB.onlineBridge && MHWEB.onlineBridge.extAvailable);
      return jsonResp({
        ok: true,
        running: false,
        checks: [
          { key: 'root', ok: !!cfg.mangaRoot, label: '本地/远程漫画目录', detail: cfg.mangaRoot || '尚未选择目录' },
          { key: 'ext', ok: true, label: '在线源网络通道', detail: hasExt ? ('跨域扩展已连接 ' + MHWEB.onlineBridge.version + '（直连模式）') : '内置同源代理已就绪（免安装可用；跨域扩展未安装·可选）' },
        ],
      });
    }

    if (pathname === '/api/archive/status') {
      return jsonResp({ ok: true, zip: true, cbz: true, rar: true, sevenz: false });
    }

    if (pathname === '/api/auth/state') {
      return jsonResp({ ok: true, required: false, authed: true });
    }

    if (pathname === '/api/diagnostics') {
      return jsonResp({
        ok: true,
        version: APP_VERSION,
        platform: 'web',
        ua: (typeof navigator !== 'undefined' && navigator.userAgent) || '',
        mangaRoot: cfg.mangaRoot || '',
        animeRoot: cfg.animeRoot || '',
        books: MHWEB.vfs.booksById.size,
        animeFiles: (MHWEB.vfs.animeIndex && MHWEB.vfs.animeIndex.files && MHWEB.vfs.animeIndex.files.length) || 0,
        coverPool: MHWEB.vfs.coverPool.stats(),
        pagePool: MHWEB.vfs.pagePool.stats(),
      });
    }

    if (pathname === '/api/library/download'
      || pathname.indexOf('/api/cloud/') === 0
      || pathname.indexOf('/api/telegraph/') === 0
      || pathname.indexOf('/api/store/') === 0) {
      return jsonResp({ ok: false, error: '纯网页版不支持此功能（请使用桌面端）' });
    }
  };
};
