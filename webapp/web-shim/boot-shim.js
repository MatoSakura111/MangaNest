/**
 * MangaNest Web Boot Shim.
 *
 * Loaded synchronously BEFORE `/veil.js` and all 58 desktop `desktop/web/` scripts:
 *   1. Intercepts `window.fetch` for `/api/*` (routing to virtualApi or same-origin `/api/proxy`).
 *   2. Installs `window.manganest.api` virtual host bridge (docked player, fullscreen, folder sources, drop).
 *   3. Intercepts virtual `/api/*` image URLs on `<img>` elements via LRU ObjectURL pool + IntersectionObserver.
 *   4. Integrates WebDAV Mount + JSON Snapshot Sync + Extension Status inside `#tab-set`.
 *   5. Handles browser drag-and-drop of local folders, `.cbz`/`.zip`, and video files.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var ORIG_FETCH = MHWEB.origFetch || (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);

  // ---------------------------------------------------------------- 1. Fetch Interceptor
  function shouldInterceptApi(urlStr) {
    try {
      var u = new URL(urlStr, root.location ? root.location.href : 'http://localhost/');
      if (root.location && u.origin !== root.location.origin) return null;
      if (u.pathname === '/api/proxy'
        || u.pathname === '/api/site-defaults'
        || u.pathname === '/api/site-defaults/bg') return null; // Pass through to Cloudflare Pages Functions!
      if (u.pathname.indexOf('/api/') === 0) return u;
      return null;
    } catch (e) {
      return null;
    }
  }

  if (typeof root.fetch === 'function') {
    root.fetch = function (input, init) {
      var urlStr = typeof input === 'string' ? input : (input && input.url) || '';
      var parsed = shouldInterceptApi(urlStr);
      if (!parsed) {
        return ORIG_FETCH(input, init);
      }
      var method = (init && init.method) || (input && input.method) || 'GET';
      var body = (init && init.body !== undefined)
        ? init.body
        : (typeof Request !== 'undefined' && input instanceof Request ? input.clone() : (input && input.body));
      if (parsed.pathname === '/api/mem/reader' && method === 'POST') {
        try {
          var parsedBody = typeof body === 'string' ? JSON.parse(body) : null;
          if (parsedBody && parsedBody.on === false && typeof document !== 'undefined' && document.fullscreenElement) {
            setTimeout(function () {
              if (document.fullscreenElement && !(root.readerState && root.readerState.open)) {
                setBrowserFullscreen(false);
              }
            }, 240);
          }
        } catch (e) { }
      }
      return MHWEB.virtualApi.handleRequest(method, parsed.pathname, parsed.searchParams, body);
    };
  }

  // ---------------------------------------------------------------- 2. Virtual host bridge
  var programmaticFsExit = false;
  var readerWasFullscreen = false;
  var virtualFullscreen = false;

  function isMobileWeb() {
    return !!(MHWEB.mobile && typeof MHWEB.mobile.isMobile === 'function' && MHWEB.mobile.isMobile());
  }

  function isFullscreenNow() {
    return !!((typeof document !== 'undefined' && document.fullscreenElement) || virtualFullscreen);
  }

  async function setBrowserFullscreen(on, opts) {
    if (typeof document === 'undefined') return { ok: true };
    opts = opts || {};
    var allowVirtual = opts.allowVirtual !== false;
    try {
      if (on) {
        if (!document.fullscreenElement) {
          var docEl = document.documentElement;
          var reqFs = docEl && (docEl.requestFullscreen || docEl.webkitRequestFullscreen);
          if (typeof reqFs === 'function') {
            try {
              await reqFs.call(docEl);
              virtualFullscreen = false;
            } catch (e) {
              // iOS Safari / restricted mobile WebViews reject requestFullscreen:
              // fall back to full-viewport CSS mode immediately so player-dock does not stall 1s polling.
              if (allowVirtual && isMobileWeb()) virtualFullscreen = true;
            }
          } else if (allowVirtual && isMobileWeb()) {
            virtualFullscreen = true;
          }
        }
      } else {
        virtualFullscreen = false;
        var exitFs = document.exitFullscreen || document.webkitExitFullscreen;
        if (document.fullscreenElement && typeof exitFs === 'function') {
          programmaticFsExit = true;
          try {
            await exitFs.call(document);
          } finally {
            setTimeout(function () { programmaticFsExit = false; }, 120);
          }
        }
      }
    } catch (e) { }
    return { ok: true, fullscreen: isFullscreenNow() };
  }

  function bindReaderFullscreenSync() {
    if (typeof document === 'undefined' || root.__mhReaderFsBound) return;
    root.__mhReaderFsBound = true;
    document.addEventListener('fullscreenchange', function () {
      var isFull = !!document.fullscreenElement;
      var readerOpen = !!(root.readerState && root.readerState.open);
      if (isFull) {
        if (readerOpen) readerWasFullscreen = true;
        if (typeof root.readerFullSync === 'function') {
          try { root.readerFullSync(true); } catch (e) { }
        }
        return;
      }
      var wasReaderFs = readerWasFullscreen;
      readerWasFullscreen = false;
      if (typeof root.readerFullSync === 'function') {
        try { root.readerFullSync(false); } catch (e) { }
      }
      // Browser consumes Esc natively to exit HTML5 fullscreen without dispatching keydown;
      // close the reader immediately so one Esc returns directly to the main page.
      if (wasReaderFs && readerOpen && !programmaticFsExit && typeof root.readerClose === 'function') {
        root.readerClose();
      }
    });
  }

  /* 网页版把播放器画面铺满整个舞台（而不是只铺内接视频矩形），
     画面比例不足时的留白才会是播放器自己的黑底，而不是透出页面壁纸。 */
  function webPlayerSurfaceRect(rect) {
    if (!rect || typeof rect !== 'object') return rect;
    var w = Number(rect.w) || 0;
    var h = Number(rect.h) || 0;
    if (!(w > 0) || !(h > 0)) return rect;
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return rect;
    var stage = document.getElementById('pdStage');
    if (!stage || typeof stage.getBoundingClientRect !== 'function') return rect;
    var sr = stage.getBoundingClientRect();
    if (!sr || !(Number(sr.width) > 0) || !(Number(sr.height) > 0)) return rect;
    return {
      x: sr.left, y: sr.top, w: sr.width, h: sr.height,
      dpr: rect.dpr, vw: rect.vw, vh: rect.vh, r: rect.r
    };
  }

  var hostBridge = {
    // Shell: explicitly report frameless=false so desktop window min/max/close buttons do not render in browser
    mh_shell_info: function () {
      var full = isFullscreenNow();
      return Promise.resolve({ ok: true, frameless: false, supported: false, maximized: full, fullscreen: full });
    },
    mh_shell_geom: function () {
      var full = isFullscreenNow();
      return Promise.resolve({ ok: true, x: 0, y: 0, w: window.innerWidth, h: window.innerHeight, full: full });
    },
    mh_shell_theme: function () { return Promise.resolve({ ok: true }); },
    mh_shell_ctl: function (action) {
      // On mobile web, the reader layer is already edge-to-edge fixed; auto-entering
      // HTML5 Fullscreen on every comic open triggers OS banners and fights edge-swipe back.
      if (action === 'max') {
        if (isMobileWeb()) return Promise.resolve({ ok: true, fullscreen: false });
        return setBrowserFullscreen(true, { allowVirtual: false });
      }
      if (action === 'restore') return setBrowserFullscreen(false);
      return Promise.resolve({ ok: true });
    },

    // Fullscreen (reader & player dock)
    /* 第二个参数 {auto:true} = 打开阅读器时自动进的全屏：移动端不自动请求全屏
       （reader 层本就 edge-to-edge，自动全屏会弹系统横幅、和侧滑返回打架），
       桌面浏览器按用户手势语义请求；用户主动按 F/点按钮仍走普通全屏。 */
    mh_set_fullscreen: function (on, opts) {
      if (on && opts && opts.auto) {
        if (isMobileWeb()) return Promise.resolve({ ok: true, fullscreen: false });
        return setBrowserFullscreen(true, { allowVirtual: false });
      }
      return setBrowserFullscreen(!!on);
    },
    mh_reader_full: function (on) { return setBrowserFullscreen(!!on); },
    toggle_fullscreen: function () { return setBrowserFullscreen(!isFullscreenNow()); },

    // Docked video player surface (exact desktop MHPLAYER parity)
    mh_player_warm: function () { return Promise.resolve(MHWEB.playerSurface.warm()); },
    mh_player_attach: function (rect) { return Promise.resolve(MHWEB.playerSurface.attach(webPlayerSurfaceRect(rect))); },
    mh_player_layout: function (rect) { MHWEB.playerSurface.applyLayout(webPlayerSurfaceRect(rect)); return Promise.resolve({ ok: true }); },
    mh_player_video: function (show) { return Promise.resolve(MHWEB.playerSurface.setVideoVisible(show)); },
    mh_player_open: function (opts) { return MHWEB.playerSurface.open(opts); },
    mh_player_cmd: function (action, arg) { return MHWEB.playerSurface.cmd(action, arg); },
    mh_player_state: function () { return Promise.resolve(MHWEB.playerSurface.getState()); },
    mh_player_media: function () { return Promise.resolve(MHWEB.playerSurface.mediaInfo()); },
    mh_player_shot: function () { return Promise.resolve(MHWEB.playerSurface.screenshot()); },
    mh_player_detach: function () { return Promise.resolve(MHWEB.playerSurface.detach()); },
    mh_player_focus: function () { return Promise.resolve({ ok: true }); },
    mh_player_selftest: function () { return Promise.resolve({ ok: true, engine: 'HTML5 Video + Canvas ASS' }); },
    mh_player_enhance: function () {
      // HTML5 <video> 无 libmpv GPU 滤镜链：不做假成功返回。
      return Promise.resolve({ ok: false, error: '网页版不支持 GPU 超分与插帧（请使用桌面端）' });
    },
    mh_pick_sub: function () { return MHWEB.playerSurface.pickSubtitleFile(); },

    // Manga multi-source management
    mh_sources: async function () {
      var cfg = await MHWEB.virtualApi.getConfig();
      var list = [];
      if (cfg.mangaRoot) list.push(cfg.mangaRoot);
      if (Array.isArray(cfg.mangaSources)) list = list.concat(cfg.mangaSources);
      var uniq = Array.from(new Set(list.filter(Boolean)));
      var books = Array.from(MHWEB.vfs.booksByPath.values());
      var sources = uniq.map(function (p) {
        var norm = MHWEB.util.normPath(p);
        var count = books.filter(function (b) {
          var bp = MHWEB.util.normPath(b.path || '');
          return bp === norm || bp.indexOf(norm + '/') === 0;
        }).length;
        return {
          path: p,
          label: p.split('/').pop() || p,
          books: count,
          exists: true,
        };
      });
      return { ok: true, sources: sources };
    },
    mh_source_add: async function (paths) {
      var cfg = await MHWEB.virtualApi.getConfig();
      var cur = Array.isArray(cfg.mangaSources) ? cfg.mangaSources.slice() : [];
      var incoming = Array.isArray(paths) ? paths : (paths ? [paths] : []);
      if (!incoming.length) {
        var picked = await MHWEB.vfs.pickDirectoryNative();
        if (picked) incoming.push(picked);
      }
      var added = 0;
      for (var i = 0; i < incoming.length; i += 1) {
        if (incoming[i] && cur.indexOf(incoming[i]) < 0 && incoming[i] !== cfg.mangaRoot) {
          cur.push(incoming[i]);
          added += 1;
        }
      }
      var patch = { mangaSources: cur };
      if (!cfg.mangaRoot && incoming[0]) patch.mangaRoot = incoming[0];
      await MHWEB.virtualApi.saveConfig(patch);
      return { ok: true, added: added, sources: cur };
    },
    mh_source_remove: async function (path) {
      var cfg = await MHWEB.virtualApi.getConfig();
      var cur = (Array.isArray(cfg.mangaSources) ? cfg.mangaSources : []).filter(function (x) { return x !== path; });
      var patch = { mangaSources: cur };
      if (cfg.mangaRoot === path) patch.mangaRoot = cur.shift() || '';
      await MHWEB.virtualApi.saveConfig(patch);
      return { ok: true, sources: cur };
    },

    // Drag-and-drop handoff
    mh_take_drop: function () {
      var pending = MHWEB.vfs.pendingDrop;
      if (pending) {
        MHWEB.vfs.pendingDrop = null;
        return Promise.resolve(pending);
      }
      return Promise.resolve({ ver: MHWEB.vfs.dropVer, paths: [] });
    },
    mh_recycle_path: function () {
      return Promise.resolve({ ok: false, error: '浏览器安全限制：请使用「隐藏（从库里移除）」' });
    },
    mh_copy_into_library: function () {
      return Promise.resolve({ ok: false, reason: '浏览器端不支持直接复制本地文件' });
    },
    mh_move_book: function () {
      return Promise.resolve({ ok: false, error: '浏览器端不支持直接跨盘移动本地文件' });
    },
  };

  root.manganest = { api: hostBridge };

  /* 虚拟图片 URL 解析与懒加载扫描 已拆到 boot-images.js，经共享上下文 C 挂回。 */
  var C = { MHWEB: MHWEB, ORIG_FETCH: ORIG_FETCH, shouldInterceptApi: shouldInterceptApi,
      programmaticFsExit: programmaticFsExit, readerWasFullscreen: readerWasFullscreen,
      virtualFullscreen: virtualFullscreen, isMobileWeb: isMobileWeb, isFullscreenNow: isFullscreenNow,
      setBrowserFullscreen: setBrowserFullscreen, bindReaderFullscreenSync: bindReaderFullscreenSync,
      hostBridge: hostBridge, permBannerDismissed: permBannerDismissed,
      syncSettingsReauthRow: syncSettingsReauthRow, syncPermBanner: syncPermBanner, root: root };
  Object.assign(C, window.MHBOOT_IMAGES(C));
  var scanTreeForVirtualImgs = C.scanTreeForVirtualImgs, bindWebResetButton = C.bindWebResetButton,
      setupBrowserDropCapture = C.setupBrowserDropCapture, startDomObserver = C.startDomObserver;


  var permBannerDismissed = false;

  function syncSettingsReauthRow() {
    var reauthBtn = document.getElementById('mhReauthBtn');
    if (!reauthBtn || !MHWEB.vfs) return;
    var row = reauthBtn.closest ? reauthBtn.closest('.ws-row') : null;
    if (!row) return;
    var show = !!(MHWEB.vfs.supportsDirectoryPicker() && MHWEB.vfs.localHandles && MHWEB.vfs.localHandles.size > 0);
    row.hidden = !show;
  }

  function syncPermBanner() {
    syncSettingsReauthRow();
    var tabLib = document.getElementById('tab-lib');
    if (!tabLib || !MHWEB.vfs) return;
    var needs = MHWEB.vfs.needsPermRoots && MHWEB.vfs.needsPermRoots.size > 0;
    var bar = document.getElementById('mhPermBar');
    // Mobile web uses silent on-demand re-authorization when tapping a local book/video
    // instead of plastering a recurring banner across the top of the shelf on every visit.
    if (!needs || isMobileWeb() || permBannerDismissed) {
      if (bar) bar.hidden = true;
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'mhPermBar';
      bar.className = 'mh-perm-bar';
      var msg = document.createElement('span');
      msg.textContent = '浏览器重启后需点击一次恢复本地目录读取授权（已保留上次书架缓存，直接点书也会自动请求授权）。';
      var acts = document.createElement('div');
      acts.className = 'mh-perm-acts';
      var btn = document.createElement('button');
      btn.className = 'primary small';
      btn.type = 'button';
      btn.id = 'mhPermBarBtn';
      btn.textContent = '恢复授权';
      var closeBtn = document.createElement('button');
      closeBtn.className = 'ghost small';
      closeBtn.type = 'button';
      closeBtn.id = 'mhPermBarClose';
      closeBtn.setAttribute('aria-label', '暂时收起');
      closeBtn.textContent = '暂不提示';
      acts.appendChild(btn);
      acts.appendChild(closeBtn);
      bar.appendChild(msg);
      bar.appendChild(acts);
      var content = document.getElementById('libContent');
      if (content && content.parentNode) content.parentNode.insertBefore(bar, content);
      else tabLib.appendChild(bar);
      btn.onclick = async function () {
        btn.disabled = true;
        try {
          var n = await MHWEB.vfs.reauthorizeAll();
          syncPermBanner();
          if (n > 0) {
            if (typeof toast === 'function') toast('已恢复 ' + n + ' 个本地目录授权');
            if (typeof loadLibrary === 'function') loadLibrary(true);
          }
        } finally {
          btn.disabled = false;
        }
      };
      closeBtn.onclick = function () {
        permBannerDismissed = true;
        bar.hidden = true;
      };
    }
    bar.hidden = false;
  }

  MHWEB.syncPermBanner = syncPermBanner;
  MHWEB.ensurePathReadyForTap = async function (vpath) {
    if (!MHWEB.vfs || !vpath || !MHWEB.vfs.hasPendingPermissionFor(vpath)) return true;
    var ok = await MHWEB.vfs.ensurePathPermission(vpath, true, false);
    if (ok) {
      if (MHWEB.vfs.lastMangaRoots && MHWEB.vfs.lastMangaRoots.length) {
        await MHWEB.vfs.scanMangaRoots(MHWEB.vfs.lastMangaRoots);
      }
      syncPermBanner();
    }
    return ok;
  };

  // ---------------------------------------------------------------- 7. Disable resource-download UI (desktop + mobile web)
  // Only targets resource-download triggers/modals; local browser exports (backup JSON, screenshot PNG) stay intact.
  var WEB_DL_HIDE = [
    '#onDLBtn', '[data-dl]', '[data-mhon-act="dl"]',
    '#topDlBtn', '#dlpage', '.modal.anifinder .afmodes',
    '.tchover button[data-act="download"]',
    '#ctxMenu button[data-libact="download"]',
    '#libBatchActs button[data-libop="batchDownload"]',
    'button[data-afmode="dl"]', 'button[data-af="dl"]',
    '[data-cloudop="fetch"]',
    '.modal.dlm', '.modal.torpick',
    '#onlineDlStatus', '#onlineDlStatusContinue', '#onlineDlStatusCancel',
    '#ondlList', '#ondlGo'
  ];
  var WEB_DL_HIDE_SEL = WEB_DL_HIDE.join(',');
  var WEB_DL_BLOCK_SEL = [
    '#onDLBtn', '[data-dl]', '[data-mhon-act="dl"]',
    '#topDlBtn', '.modal.anifinder .afmodes',
    '.tchover button[data-act="download"]',
    '#ctxMenu button[data-libact="download"]',
    '#libBatchActs button[data-libop="batchDownload"]',
    'button[data-afmode="dl"]', 'button[data-af="dl"]',
    '[data-cloudop="fetch"]',
    '.modal.torpick [data-x="go"]', '.modal.torpick [data-x="raw"]',
    '.modal.dlm .dlm-fmt', '.modal.dlm [data-a="all"]',
    '#ondlGo', '#onlineDlStatusContinue'
  ].join(',');
  var WEB_DL_TEXT = { '下载': 1, '下载全集': 1, '批量下载': 1 };

  function webDlTextButton(btn) {
    if (!btn || btn.tagName !== 'BUTTON') return false;
    if (typeof btn.closest === 'function' && btn.closest('.mh-top-sclr')) return false;
    var txt = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
    return !!WEB_DL_TEXT[txt];
  }

  function hideWebDownloadEls(scope) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    try {
      var hits = scope.querySelectorAll(WEB_DL_HIDE_SEL);
      for (var i = 0; i < hits.length; i += 1) {
        hits[i].hidden = true;
        if (hits[i].style) hits[i].style.display = 'none';
      }
      var btns = scope.querySelectorAll('button');
      for (var j = 0; j < btns.length; j += 1) {
        if (webDlTextButton(btns[j])) {
          btns[j].hidden = true;
          if (btns[j].style) btns[j].style.display = 'none';
        }
      }
    } catch (e) { }
  }

  function installWebDownloadBlock() {
    if (typeof document === 'undefined' || !document.addEventListener) return;
    document.addEventListener('click', function (ev) {
      var t = ev && ev.target;
      if (!t || typeof t.closest !== 'function') return;
      var hit = t.closest(WEB_DL_BLOCK_SEL);
      if (!hit && webDlTextButton(t.closest('button'))) hit = t.closest('button');
      if (!hit) return;
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
    }, true);
    hideWebDownloadEls(document.body);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { hideWebDownloadEls(document.body); });
    } else {
      hideWebDownloadEls(document);
    }
    if (typeof MutationObserver === 'undefined' || !document.documentElement || typeof document.querySelectorAll !== 'function') return;
    var pending = [];
    var rafId = 0;
    var flush = function () {
      rafId = 0;
      var batch = pending;
      pending = [];
      for (var i = 0; i < batch.length; i += 1) {
        var n = batch[i];
        if (!n || n.nodeType !== 1) continue;
        hideWebDownloadEls(n);
        try {
          if (n.matches && n.matches(WEB_DL_HIDE_SEL)) {
            n.hidden = true;
            if (n.style) n.style.display = 'none';
          }
        } catch (e) { }
        if (webDlTextButton(n)) {
          n.hidden = true;
          if (n.style) n.style.display = 'none';
        }
      }
    };
    var mo = new MutationObserver(function (list) {
      for (var i = 0; i < list.length; i += 1) {
        var added = list[i].addedNodes || [];
        for (var j = 0; j < added.length; j += 1) {
          if (added[j] && added[j].nodeType === 1) pending.push(added[j]);
        }
      }
      if (!pending.length || rafId) return;
      rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flush) : setTimeout(flush, 30);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  }

  if (typeof document !== 'undefined') {
    bindReaderFullscreenSync();
    installWebDownloadBlock();
    document.addEventListener('load', function (ev) {
      var t = ev.target;
      if (t && t.tagName === 'IMG' && t.dataset && t.dataset.mhVloading && t.naturalWidth > 0) {
        delete t.dataset.mhVloading;
      }
    }, true);
    startDomObserver();
    document.addEventListener('DOMContentLoaded', function () {
      if (document.body) document.body.classList.add('mh-web');
      if (MHWEB.mobile && typeof MHWEB.mobile.init === 'function') {
        MHWEB.mobile.init();
      }
      root.__mhCloudReady = false;
      scanTreeForVirtualImgs(document.body);
      setupBrowserDropCapture();
      bindWebResetButton();
      if (typeof MHWEB.buildSettingsRedesign === 'function') {
        MHWEB.buildSettingsRedesign();
      }
      // Sync rail version label to web edition cleanly after init.js populates it
      setTimeout(function () {
        var rv = document.getElementById('railVer');
        if (rv && rv.textContent.indexOf('本地版') >= 0) {
          rv.textContent = rv.textContent.replace('本地版', '网页版');
        }
        syncPermBanner();
      }, 600);
      // Re-check perm banner after initial library scan settles
      setTimeout(syncPermBanner, 1800);

      // True lazy loading: expose __mhEnsureLazy() and only load on demand or 3s idle
      var lazySrc = root.__MH_LAZY || '';
      var lazyPromise = null;
      root.__mhEnsureLazy = function () {
        if (lazyPromise) return lazyPromise;
        if (!lazySrc || document.querySelector('script[data-mh-lazy="1"]')) {
          lazyPromise = Promise.resolve();
          return lazyPromise;
        }
        lazyPromise = new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src = lazySrc;
          s.async = true;
          s.setAttribute('data-mh-lazy', '1');
          s.onload = function () { resolve(); };
          s.onerror = function (e) { lazyPromise = null; reject(e); };
          document.body.appendChild(s);
        });
        return lazyPromise;
      };
      if (lazySrc) {
        setTimeout(function () { try { root.__mhEnsureLazy().catch(function () { }); } catch (e) { } }, 3000);
      }

      root.__mhWithLazy = async function (fn, label) {
        var timer = setTimeout(function () {
          if (typeof root.toast === 'function') root.toast(label || '正在加载阅读器…', 2000);
        }, 200);
        try {
          await root.__mhEnsureLazy();
        } finally {
          clearTimeout(timer);
        }
        return fn();
      };

      if (typeof root.openReader !== 'function') {
        root.openReader = function () {
          var args = arguments;
          return root.__mhWithLazy(function () {
            if (typeof root.openReader === 'function') return root.openReader.apply(root, args);
          }, '正在加载阅读器…');
        };
      }
      if (!root.MHPLAYER) {
        root.MHPLAYER = {
          isOpen: function () { return false; },
          open: function () {
            var args = arguments;
            return root.__mhWithLazy(function () {
              if (root.MHPLAYER && typeof root.MHPLAYER.open === 'function') return root.MHPLAYER.open.apply(root.MHPLAYER, args);
            }, '正在加载播放器…');
          }
        };
      }
      if (!root.WIZARD) {
        root.WIZARD = {
          init: function () {
            var args = arguments;
            return root.__mhWithLazy(function () {
              if (root.WIZARD && typeof root.WIZARD.init === 'function') return root.WIZARD.init.apply(root.WIZARD, args);
            }, '正在加载引导…');
          },
          open: function () {
            var args = arguments;
            return root.__mhWithLazy(function () {
              if (root.WIZARD && typeof root.WIZARD.open === 'function') return root.WIZARD.open.apply(root.WIZARD, args);
            }, '正在加载引导…');
          },
          rerun: function () {
            var args = arguments;
            return root.__mhWithLazy(function () {
              if (root.WIZARD && typeof root.WIZARD.rerun === 'function') return root.WIZARD.rerun.apply(root.WIZARD, args);
            }, '正在加载引导…');
          }
        };
      }

      // Defer non-critical background work (SW registration & Bangumi prewarm) until after load/idle
      // so cold first visits dedicate 100% bandwidth to critical UI assets.
      var runIdleTasks = function () {
        if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
          var hadController = !!navigator.serviceWorker.controller;
          var swReloaded = false;
          navigator.serviceWorker.addEventListener('controllerchange', function () {
            if (hadController && !swReloaded) {
              swReloaded = true;
              location.reload();
            }
          });
          var promptSwUpdate = function (waitingWorker) {
            if (!waitingWorker || document.getElementById('mhSwUpdateBar')) return;
            var bar = document.createElement('button');
            bar.id = 'mhSwUpdateBar';
            bar.className = 'mh-sw-update';
            bar.type = 'button';
            bar.textContent = '发现新版本，点击刷新';
            bar.onclick = function () {
              if (bar.dataset.mhSwiped === '1') return;
              bar.disabled = true;
              bar.textContent = '正在更新…';
              try { waitingWorker.postMessage({ type: 'SKIP_WAITING' }); } catch (e) { location.reload(); }
            };
            if (document.body) document.body.appendChild(bar);
          };
          navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
            .then(function (reg) {
              if (!reg) return;
              if (hadController && reg.waiting) promptSwUpdate(reg.waiting);
              reg.addEventListener('updatefound', function () {
                var nw = reg.installing;
                if (!nw) return;
                nw.addEventListener('statechange', function () {
                  if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                    promptSwUpdate(nw);
                  }
                });
              });
              if (typeof reg.update === 'function') reg.update().catch(function () { });
            })
            .catch(function () { });
        }
      };
      var prewarmDone = false;
      var maybePrewarmAnime = function (tab) {
        if (prewarmDone) return;
        var cur = tab || (document.body && document.body.getAttribute('data-tab')) || '';
        if (cur === 'anime' && MHWEB.onlineAnime && typeof MHWEB.onlineAnime.prewarm === 'function') {
          prewarmDone = true;
          MHWEB.onlineAnime.prewarm();
        }
      };
      window.addEventListener('mh:tabchange', function (ev) { maybePrewarmAnime(ev && ev.detail); });
      maybePrewarmAnime();
      var scheduleIdle = function () {
        if (typeof requestIdleCallback === 'function') {
          requestIdleCallback(runIdleTasks, { timeout: 3000 });
        } else {
          setTimeout(runIdleTasks, 1500);
        }
      };
      if (document.readyState === 'complete') {
        scheduleIdle();
      } else {
        window.addEventListener('load', scheduleIdle, { once: true });
      }
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
