/** 子模块：boot-images.js（从 boot-shim.js 拆分）：虚拟图片 URL 解析与懒加载扫描。 */
window.MHBOOT_IMAGES = function (C) {
  'use strict';
  var root = C.root, MHWEB = C.MHWEB;
  // ---------------------------------------------------------------- 3. Virtual <img> Resolver (Anti-Lag + LRU)
  var VIRTUAL_IMG_PREFIXES = [
    '/api/thumb/', '/api/thumbdir', '/api/thumbfile',
    '/api/reader/page', '/api/reader/arch',
    '/api/anime/cover', '/api/anime/pic',
    '/api/online_img', '/api/online/favcover',
  ];

  function isVirtualImgUrl(val) {
    if (!val || typeof val !== 'string') return false;
    var s = val.trim();
    if (s.indexOf('blob:') === 0 || s.indexOf('data:') === 0) return false;
    try {
      var u = new URL(s, root.location.href);
      if (u.origin !== root.location.origin) return false;
      for (var i = 0; i < VIRTUAL_IMG_PREFIXES.length; i += 1) {
        if (u.pathname.indexOf(VIRTUAL_IMG_PREFIXES[i]) === 0) return true;
      }
    } catch (e) { }
    return false;
  }

  var rawImgSrcDesc = typeof HTMLImageElement !== 'undefined'
    ? Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
    : null;
  var rawSetAttr = typeof Element !== 'undefined' ? Element.prototype.setAttribute : null;
  var rawGetAttr = typeof Element !== 'undefined' ? Element.prototype.getAttribute : null;

  var imgObserver = null;
  function getImgObserver() {
    if (imgObserver || typeof IntersectionObserver === 'undefined') return imgObserver;
    imgObserver = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i += 1) {
        if (!entries[i].isIntersecting) continue;
        var img = entries[i].target;
        imgObserver.unobserve(img);
        var pendingUrl = img.dataset && img.dataset.mhVsrc;
        if (pendingUrl) resolveImgElement(img, pendingUrl);
      }
    }, { rootMargin: '320px 0px' });
    return imgObserver;
  }

  // Route all remote anime covers (including lain.bgm.tv, which fails TLS in mainland China
  // without VPN) through same-origin /api/proxy so they multiplex over HTTP/2 and hit CF Edge Cache.
  var BGM_PIC_HOSTS = {
    'lain.bgm.tv': true,
    'bgm.tv': true,
    'chii.in': true,
    'api.bgm.tv': true,
  };

  /* Bangumi 图床自带尺寸档（/pic/cover/{s|m|c|l}/ 同一张图的不同规格，s≈100、m≈200、c≈400、l≈800+）：
     列表/搜索缩略图直接映射到 m 或 c 档，不再从 Cloudflare 代理拉 /l/ 大原图。 */
  /* 预烤封面映射表 /prebaked/covers/map.json（构建时由 prebake_bgm.mjs 生成）：
     启动先拉一次这个同源静态 JSON 并缓存，之后查表同步命中零延迟。 */
  var coverUrlMap = null, coverUrlMapPromise = null;
  function loadCoverUrlMap() {
    if (coverUrlMap) return Promise.resolve(coverUrlMap);
    if (coverUrlMapPromise) return coverUrlMapPromise;
    var fetchFn = (root && typeof root.fetch === 'function') ? root.fetch.bind(root)
      : (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) { coverUrlMap = {}; return Promise.resolve(coverUrlMap); }
    coverUrlMapPromise = fetchFn('/prebaked/covers/map.json', { cache: 'default' })
      .then(function (r) { return r && r.ok ? r.json() : {}; })
      .then(function (m) { coverUrlMap = (m && typeof m === 'object') ? m : {}; return coverUrlMap; })
      .catch(function () { coverUrlMap = {}; return coverUrlMap; });
    return coverUrlMapPromise;
  }

  var BGM_COVER_TIER_RE = /^(https?:\/\/[^/]+)\/pic\/cover\/(?:l|c|m|s|g)\/(.+)$/i;
  function bgmThumbUrl(httpsPic, reqW, img) {
    var m = BGM_COVER_TIER_RE.exec(httpsPic);
    if (!m) return httpsPic;
    var wNum = Number(reqW) || 0, need;
    if (wNum > 0) {
      /* URL 上的 w 已是调用方按 DPR 换算后的目标物理像素（如 topic.js 的 400/800） */
      need = wNum;
    } else {
      var hint = Number(img && img.getAttribute ? img.getAttribute('data-w') : 0) || 220;
      var dpr = Math.min(Number(root.devicePixelRatio) || 1, 2);
      need = hint * dpr;
    }
    var tier = need <= 180 ? 'm' : (need <= 440 ? 'c' : 'l');
    return m[1] + '/pic/cover/' + tier + '/' + m[2];
  }

  function prebakedCoverFromUrlMap(remoteUrl) {
    if (!coverUrlMap || !remoteUrl) return '';
    var key = String(remoteUrl).replace(/^https?:/i, '');
    var hit = coverUrlMap[key];
    return (typeof hit === 'string' && hit.indexOf('/prebaked/covers/') === 0) ? hit : '';
  }

  function applyAnimePicSrc(img, vurl, directPic, reqW) {
    if (img.dataset) img.dataset.mhVsrcLoaded = vurl;
    img.referrerPolicy = 'same-origin';
    var localHit = prebakedCoverFromUrlMap(directPic);
    var finalSrc = localHit
      ? prebakedTierPath(localHit, img, reqW)
      : resolveAnimePicUrl(directPic, reqW, img);
    rawImgSrcDesc.set.call(img, finalSrc);
  }

  function resolveAnimePicUrl(directPic, reqW, img) {
    var httpsPic = bgmThumbUrl(directPic.replace(/^http:\/\//i, 'https://'), reqW, img);
    try {
      var u = new URL(httpsPic);
      if (BGM_PIC_HOSTS[u.hostname.toLowerCase()]) {
        return '/api/proxy?u=' + encodeURIComponent(httpsPic);
      }
      return '/api/proxy?u=' + encodeURIComponent(httpsPic) + '&r=' + encodeURIComponent(u.origin + '/');
    } catch (e) {
      return '/api/proxy?u=' + encodeURIComponent(httpsPic);
    }
  }

  var COVER_CACHE_NAME = 'manganest-covers-v2';
  var COVER_CACHE_MAX = 120;
  function coverCacheKey(parsed) {
    try {
      var p = new URL(parsed.pathname + parsed.search, root.location.href);
      p.searchParams.delete('retry');
      p.searchParams.delete('_r');
      return p.href;
    } catch (e) { return parsed.pathname + parsed.search; }
  }
  /* 只缓存“内容由 URL 决定”的图片（如 /api/online_img?u=http...）。
     可变本地资源（/api/thumb*、/api/online/favcover、/api/anime/cover）不写永久缓存，
     否则书封面/收藏封面更新后永远返回旧图。 */
  function isCoverCacheable(parsed) {
    var p = parsed.pathname || '';
    if (p.indexOf('/api/reader/') === 0) return false;
    if (p.indexOf('/api/online_img') === 0) return true;
    return false;
  }
  async function coverCacheGet(k) {
    try {
      if (typeof caches === 'undefined') return null;
      var c = await caches.open(COVER_CACHE_NAME);
      var r = await c.match(k);
      return r ? await r.blob() : null;
    } catch (e) { return null; }
  }
  function coverCachePut(k, blob) {
    try {
      if (typeof caches === 'undefined' || !blob) return;
      caches.open(COVER_CACHE_NAME).then(async function (c) {
        await c.put(k, new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } }));
        /* 简单容量上限：超 N 删最旧（同 sw.js putBoundedDanmaku 做法）。 */
        var keys = await c.keys();
        if (keys.length > COVER_CACHE_MAX) {
          var excess = keys.length - COVER_CACHE_MAX;
          for (var i = 0; i < excess; i += 1) {
            await c.delete(keys[i]);
          }
        }
      }).catch(function () { });
    } catch (e) { }
  }

  /* 预烤封面三档：l=800（主目录）、m=400、s=200；按请求宽度/data-w × DPR 选档，缺省按卡片 220px。
     requestedW 优先：URL 上的 w（/api/anime/pic?...&w=、/api/anime/cover?...&w=）> img data-w > 220。 */
  function prebakedTierPath(localPath, img, requestedW) {
    if (!localPath || localPath.indexOf('/prebaked/covers/') !== 0) return localPath;
    if (localPath.indexOf('/prebaked/covers/m/') === 0 || localPath.indexOf('/prebaked/covers/s/') === 0) return localPath;
    var name = localPath.slice('/prebaked/covers/'.length);
    if (!name || name.indexOf('/') >= 0) return localPath;
    var reqW = Number(requestedW) || 0;
    var hint = reqW > 0 ? reqW : (img && img.getAttribute ? Number(img.getAttribute('data-w')) || 0 : 0);
    var dpr = Number(root.devicePixelRatio) || 1;
    var need = (hint || 220) * dpr;
    if (need <= 200) return '/prebaked/covers/s/' + name;
    if (need <= 400) return '/prebaked/covers/m/' + name;
    return localPath;
  }

  async function resolveImgElement(img, vurl) {
    if (!img || !vurl) return;
    if (img.dataset) img.dataset.mhVsrcLoaded = vurl;
    try {
      var parsed = new URL(vurl, root.location.href);
      // Remote anime covers: prefer prebaked local static cover (from map.json), else small-tier /api/proxy
      if (parsed.pathname === '/api/anime/pic') {
        var directPic = (parsed.searchParams.get('u') || parsed.searchParams.get('url') || '').trim();
        if (/^https?:\/\//i.test(directPic)) {
          await loadCoverUrlMap();
          if (!img.dataset || img.dataset.mhVsrc === vurl || !img.dataset.mhVsrc) {
            applyAnimePicSrc(img, vurl, directPic, parsed.searchParams.get('w'));
          }
          return;
        }
        /* 预置进 Pages 静态目录的封面（/prebaked/covers/...）：同源静态文件，
           直接交给 <img>，不走 /api/proxy 现拉上游。 */
        if (directPic.charAt(0) === '/') {
          img.referrerPolicy = 'same-origin';
          rawImgSrcDesc.set.call(img, prebakedTierPath(directPic, img, parsed.searchParams.get('w')));
          return;
        }
      }
      if (parsed.pathname === '/api/anime/cover') {
        var cname = parsed.searchParams.get('name') || '';
        var cdir = parsed.searchParams.get('dir') || '';
        var cw = parsed.searchParams.get('w') || '';
        var mKey = cname + '\n' + cdir + '\n' + cw;
        /* 会话内记住封面解析结果：切页/重绘直接复用最终小图代理 URL（命中浏览器 HTTP 缓存），
           不再每张图重跑 prebaked 索引 + getSubject 网络往返。 */
        if (!MHWEB.__aniCoverUrlMemo) MHWEB.__aniCoverUrlMemo = new Map();
        var memo = MHWEB.__aniCoverUrlMemo;
        if (memo.has(mKey)) {
          img.referrerPolicy = 'same-origin';
          rawImgSrcDesc.set.call(img, memo.get(mKey));
          return;
        }
        var memoPut = function (finalSrc) {
          if (memo.size >= 400) memo.delete(memo.keys().next().value);
          memo.set(mKey, finalSrc);
        };
        var localCover = '';
        try {
          if (MHWEB.onlineAnime && typeof MHWEB.onlineAnime.prebakedCoverFor === 'function') {
            localCover = await MHWEB.onlineAnime.prebakedCoverFor(cname || cdir.split('/').pop(), cdir);
          }
        } catch (eCov) { }
        if (localCover) {
          var localSrc = prebakedTierPath(localCover, img, cw);
          memoPut(localSrc);
          img.referrerPolicy = 'same-origin';
          rawImgSrcDesc.set.call(img, localSrc);
          return;
        }
        var sub = await MHWEB.onlineAnime.getSubject({ dir: cdir, name: cname || cdir.split('/').pop() });
        if (sub && sub.ok && sub.cover) {
          var coverSrc = String(sub.cover);
          /* 预烤本地封面（/prebaked/covers/...）是同源静态文件，直接给 <img>；
             送进 resolveAnimePicUrl 会被拼成 /api/proxy?u=%2Fprebaked... 而 400。 */
          var finalRemote = coverSrc.charAt(0) === '/'
            ? prebakedTierPath(coverSrc, img, cw)
            : resolveAnimePicUrl(coverSrc, cw, img);
          memoPut(finalRemote);
          img.referrerPolicy = 'same-origin';
          rawImgSrcDesc.set.call(img, finalRemote);
          return;
        }
        img.dispatchEvent(new Event('error'));
        return;
      }
      var key = parsed.pathname + parsed.search;
      var isReader = parsed.pathname.indexOf('/api/reader/') === 0;
      var cKey = isCoverCacheable(parsed) ? coverCacheKey(parsed) : '';
      var pool = isReader
        ? MHWEB.vfs.pagePool
        : MHWEB.vfs.coverPool;
      if (cKey) {
        var cachedBlob = await coverCacheGet(cKey);
        if (cachedBlob && cachedBlob.size > 64) {
          /* 命中 Cache API 后复用现有 ImagePool（LRU + revokeObjectURL），不再裸 createObjectURL。 */
          var cachedUrl = pool.get(key) || pool.putBlob(key, cachedBlob);
          if (!img.dataset || img.dataset.mhVsrc === vurl) rawImgSrcDesc.set.call(img, cachedUrl);
          return;
        }
      }
      var blobUrl = await pool.getOrLoad(key, async function () {
        var resp = await MHWEB.virtualApi.handleRequest('GET', parsed.pathname, parsed.searchParams, null);
        if (!resp || !resp.ok) return null;
        var blob = await resp.blob();
        if (cKey) coverCachePut(cKey, blob);
        return blob;
      });
      if (!img.dataset || img.dataset.mhVsrc === vurl) {
        if (blobUrl) {
          rawImgSrcDesc.set.call(img, blobUrl);
        } else {
          img.dispatchEvent(new Event('error'));
        }
      }
    } catch (e) {
      try { img.dispatchEvent(new Event('error')); } catch (e2) { }
    }
  }

  if (root && typeof root.fetch === 'function') loadCoverUrlMap();

  function scheduleVirtualImg(img, vurl) {
    if (!img || !rawImgSrcDesc) return;
    if (img.dataset && img.dataset.mhVsrcLoaded === vurl && img.complete && img.naturalWidth > 0) {
      return;
    }
    if (img.dataset) {
      img.dataset.mhVsrc = vurl;
      img.dataset.mhVloading = '1';
    }
    if (img.classList && img.classList.contains('skel')) {
      img.classList.remove('skeldone');
    }
    // /api/anime/pic 直接同步改写到同源可缓存 /api/proxy，零微任务延迟，直接命中浏览器缓存。
    if (vurl.indexOf('/api/anime/pic') === 0) {
      try {
        var parsedPic = new URL(vurl, root.location.href);
        var directPic = (parsedPic.searchParams.get('u') || parsedPic.searchParams.get('url') || '').trim();
        if (/^https?:\/\//i.test(directPic)) {
          var reqW = parsedPic.searchParams.get('w');
          if (coverUrlMap) {
            applyAnimePicSrc(img, vurl, directPic, reqW);
          } else {
            if (img.dataset) img.dataset.mhVsrc = vurl;
            loadCoverUrlMap().then(function () {
              if (!img.dataset || img.dataset.mhVsrc === vurl) applyAnimePicSrc(img, vurl, directPic, reqW);
            });
          }
          return;
        }
        if (directPic.charAt(0) === '/') {
          if (img.dataset) img.dataset.mhVsrcLoaded = vurl;
          img.referrerPolicy = 'same-origin';
          rawImgSrcDesc.set.call(img, prebakedTierPath(directPic, img, parsedPic.searchParams.get('w')));
          return;
        }
      } catch (e) { }
    }
    // Reader images, external anime pic rewrites, and detached nodes resolve immediately (zero IDB/blob cost)
    var immediate = vurl.indexOf('/api/reader/') === 0
      || vurl.indexOf('/api/anime/pic') === 0
      || !img.isConnected;
    var io = immediate ? null : getImgObserver();
    if (io) {
      io.observe(img);
    } else {
      resolveImgElement(img, vurl);
    }
  }

  if (rawImgSrcDesc && rawImgSrcDesc.set) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      enumerable: true,
      get: function () {
        return (this.dataset && this.dataset.mhVsrc) || rawImgSrcDesc.get.call(this);
      },
      set: function (val) {
        if (isVirtualImgUrl(val)) {
          scheduleVirtualImg(this, String(val));
          return;
        }
        if (this.dataset) {
          if (this.dataset.mhVsrc) delete this.dataset.mhVsrc;
          if (this.dataset.mhVloading) delete this.dataset.mhVloading;
        }
        rawImgSrcDesc.set.call(this, val);
      },
    });
  }

  if (rawSetAttr) {
    Element.prototype.setAttribute = function (name, val) {
      if (this.tagName === 'IMG' && String(name).toLowerCase() === 'src' && isVirtualImgUrl(val)) {
        scheduleVirtualImg(this, String(val));
        return;
      }
      return rawSetAttr.call(this, name, val);
    };
  }

  if (rawGetAttr) {
    Element.prototype.getAttribute = function (name) {
      var val = rawGetAttr.call(this, name);
      if (!val && this.tagName === 'IMG' && String(name).toLowerCase() === 'src'
        && this.dataset && this.dataset.mhVsrc) {
        return this.dataset.mhVsrc;
      }
      return val;
    };
  }

  function scanTreeForVirtualImgs(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'IMG') {
      var a = rawGetAttr ? rawGetAttr.call(node, 'src') : node.getAttribute('src');
      if (a && isVirtualImgUrl(a)) {
        node.removeAttribute('src');
        scheduleVirtualImg(node, a);
      }
    } else if (node.querySelectorAll) {
      var imgs = node.querySelectorAll('img[src^="/api/"]');
      for (var i = 0; i < imgs.length; i += 1) {
        var s = rawGetAttr ? rawGetAttr.call(imgs[i], 'src') : imgs[i].getAttribute('src');
        if (s && isVirtualImgUrl(s)) {
          imgs[i].removeAttribute('src');
          scheduleVirtualImg(imgs[i], s);
        }
      }
    }
  }

  // ---------------------------------------------------------------- 4. Browser Drag & Drop + Web Reset (inside 维护)
  function bindWebResetButton() {
    var btn = document.getElementById('webResetBtn');
    if (!btn || btn.__mhBound) return;
    btn.__mhBound = true;
    btn.onclick = async function () {
      var msg = '确定初始化网页版数据？\n\n将清空当前浏览器保存的本地目录授权、外观、阅读/追番进度、在线源、远程库与离线缓存，并重新加载（等同于全新无痕打开）。';
      var ok = typeof root.appConfirm === 'function' ? await root.appConfirm(msg) : true;
      if (!ok) return;
      btn.disabled = true;
      btn.textContent = '正在初始化…';
      root.__mhResetting = true;
      // Block any beforeunload / flushLook writeback while wiping storage
      try {
        var origSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function () {
          if (root.__mhResetting) return;
          return origSetItem.apply(this, arguments);
        };
      } catch (e) { }
      try { localStorage.clear(); } catch (e) { }
      try { sessionStorage.clear(); } catch (e) { }
      try {
        if (MHWEB.idb && typeof MHWEB.idb.nuke === 'function') {
          await MHWEB.idb.nuke();
        }
      } catch (e) { }
      try {
        if (typeof caches !== 'undefined' && caches.keys) {
          var ks = await caches.keys();
          await Promise.all(ks.map(function (k) { return caches.delete(k).catch(function () { }); }));
        }
      } catch (e) { }
      try {
        if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
          var regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map(function (r) { return r.unregister().catch(function () { }); }));
        }
      } catch (e) { }
      location.replace(location.pathname);
    };
  }

  function setupBrowserDropCapture() {
    window.addEventListener('drop', async function (ev) {
      var types = ev.dataTransfer && ev.dataTransfer.types;
      if (!types || Array.prototype.indexOf.call(types, 'Files') < 0) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (typeof root.dropHint === 'function') { try { root.dropHint(false); } catch (e) { } }
      var added = await MHWEB.vfs.ingestDroppedFiles(ev.dataTransfer);
      if (added.length) {
        var cfg = await MHWEB.virtualApi.getConfig();
        var dirs = added.filter(function (p) { return p.indexOf('local:/') === 0; });
        if (dirs.length) {
          var patch = {};
          if (!cfg.mangaRoot) patch.mangaRoot = dirs[0];
          else {
            var srcs = Array.isArray(cfg.mangaSources) ? cfg.mangaSources.slice() : [];
            dirs.forEach(function (d) { if (d !== cfg.mangaRoot && srcs.indexOf(d) < 0) srcs.push(d); });
            patch.mangaSources = srcs;
          }
          await MHWEB.virtualApi.saveConfig(patch);
        }
        if (typeof loadLibrary === 'function') loadLibrary(true);
        if (typeof toast === 'function') toast('已导入 ' + added.length + ' 项');
      }
    }, true);
  }

  function startDomObserver() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i += 1) {
        var rec = records[i];
        if (rec.type === 'childList') {
          for (var j = 0; j < rec.addedNodes.length; j += 1) {
            scanTreeForVirtualImgs(rec.addedNodes[j]);
          }
        }
      }
    });
    if (document.documentElement) {
      mo.observe(document.documentElement, { childList: true, subtree: true });
    }
  }
  return { VIRTUAL_IMG_PREFIXES: VIRTUAL_IMG_PREFIXES, isVirtualImgUrl: isVirtualImgUrl, rawImgSrcDesc: rawImgSrcDesc, rawSetAttr: rawSetAttr, rawGetAttr: rawGetAttr, imgObserver: imgObserver, getImgObserver: getImgObserver, BGM_PIC_HOSTS: BGM_PIC_HOSTS, bgmThumbUrl: bgmThumbUrl, loadCoverUrlMap: loadCoverUrlMap, resolveAnimePicUrl: resolveAnimePicUrl, prebakedTierPath: prebakedTierPath, resolveImgElement: resolveImgElement, scheduleVirtualImg: scheduleVirtualImg, scanTreeForVirtualImgs: scanTreeForVirtualImgs, bindWebResetButton: bindWebResetButton, setupBrowserDropCapture: setupBrowserDropCapture, startDomObserver: startDomObserver };
};
