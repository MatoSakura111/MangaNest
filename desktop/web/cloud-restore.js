/* ============================================================================
 云端恢复—— 把云端认得出的书**放进书库**，一个文件都不下载
   ----------------------------------------------------------------------------
   
     「可以读出漫画，但是无法放入库中」
     「填写完 token，来到教程并关闭后，没有针对已有漫画是否去云端查看的提示，
       因为此时的上传页和漫画依旧是空无一物」

   两件事在这里收口：
     · run()    —— 云端页上的按钮（放进书库 / 全部放进书库 / 补清单）
     · offer()  —— 首启（向导 → 教程关掉之后）问一次「云端这批现在放进来吗」
     · 空库提示 —— 漫画一本都没有时，那句话下面直接挂一颗「放进书库」

   为什么不用下载：书的 id 是**本机路径**的哈希，换台机器对不上；而云端对象是
   真的（逐页图有公开地址、整包能取回），所以账本里只要记下这些引用，书就能
   立刻出现在漫画、打开时才取图。口径见 backend/cloudmeta.py。
   ============================================================================ */
'use strict';

var CLOUDRESTORE = (function () {
  var found = 0;          /* 云端还能进书库的本数（空库提示用） */
  var probed = false;     /* 只在库空着的时候探一次，别每次启动都去列桶 */
  var asking = false;

  function importables(data) {
    var out = [];
    ((data && data.stores) || []).forEach(function (s) {
      (s.books || []).forEach(function (b) {
        if (b.importable) out.push({ store: s.key, id: b.id, title: b.title || '' });
      });
    });
    return out;
  }

  /** 放进书库。`items` = [{store, id}]。返回放进去了几本（失败直接 toast 并返回 -1）。 */
  async function put(items, quiet) {
    if (!items || !items.length) {
      if (!quiet) toast('云端没有可放进书库的书');
      return 0;
    }
    var r;
    try {
      r = await post('/api/cloud/import', { items: items });
    } catch (e) {
      toast('放进书库失败：' + ((e && e.message) || e), 6000);
      return -1;
    }
    if (!r || r.ok === false) {
      toast('放进书库失败：' + ((r && r.error) || '接口没回应'), 6000);
      return -1;
    }
    var n = Number(r.imported) || 0;
    var sk = (r.stores || []).reduce(function (a, x) {
      return a + ((x.skipped || []).length);
    }, 0);
    if (!quiet) {
      toast(n ? ('已放进书库 ' + n + ' 本（不占磁盘，打开时才取图）'
        + (sk ? '；' + sk + ' 本没放（缺书名清单或已经在库里）' : ''))
        : ('没有可放的书' + (sk ? '：' + sk + ' 本缺书名清单（mh.json）' : '')), 7000);
    }
    found = 0;
    await reload();
    return n;
  }

  /** 库和云端清单都要重画：账本变了，两边显示的东西都变了。 */
  async function reload() {
    try { if (typeof _cloudData !== 'undefined') _cloudData = null; } catch (e) { }
    try {
      if (typeof loadLibrary === 'function') await loadLibrary(true);
    } catch (e) { }
    try {
      if (typeof LIB !== 'undefined' && LIB.cloudMode) renderCloudList(mustGet('libContent'));
    } catch (e) { }
  }

  /** 云端页上那几颗按钮（lib-view.js 的 cloudOp 转进来）。 */
  async function run(op, d, box) {
    d = d || {};
    if (op === 'backfill') {
      var r;
      try {
        r = await post('/api/cloud/backfill', { store: d.store || '' });
      } catch (e) {
        return toast('写清单失败：' + ((e && e.message) || e), 6000);
      }
      if (!r || r.ok === false) {
        return toast('写清单失败：' + ((r && r.error) || '接口没回应'), 6000);
      }
      toast('已把 ' + (r.written || 0) + ' 本书名写到云端'
        + ((r.skipped || 0) ? '（' + r.skipped + ' 本早就有）' : '')
        + '；以后换电脑/重装都能认出书名', 7000);
      return reload();
    }
    if (op === 'claim') {
      return put([{ store: d.store || '', id: d.cid || '' }]);
    }
    if (op === 'importall') {
      var data = null;
      try { data = (typeof _cloudData !== 'undefined' && _cloudData) || null; } catch (e) { }
      if (!data) {
        try { data = await api('/api/cloud/list'); } catch (e) { data = null; }
      }
      return put(importables(data));
    }
  }

  /** 首启问一次：「云端还有 N 本，现在放进书库吗？」 */
  async function offer() {
    if (window.MHSYNC && window.MHSYNC.shouldSuppressOffer && window.MHSYNC.shouldSuppressOffer()) return;
    if (asking) return;
    asking = true;
    try {
      var data = null;
      try { data = await api('/api/cloud/list'); } catch (e) { return; }
      var items = importables(data);
      if (!items.length) return;
      var local = (typeof LIB !== 'undefined' && LIB.books) ? LIB.books.length : 0;
      if (local) return;      /* 本机已经有书了：不打扰，云端页里还有那颗按钮 */
      found = items.length;
      if (!(await ask(items.length))) return;
      await put(items);
      try { if (typeof gotoTab === 'function') gotoTab('lib', { animate: true }); } catch (e) { }
    } finally {
      asking = false;
    }
  }

  /** 一句话 + 两颗按钮的小弹层（自建 DOM，复用 .modal；项目禁止原生弹窗）。 */
  function ask(n) {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'modal';
      wrap.innerHTML = '<div class="modalbox" style="width:min(560px,96vw)">'
        + '<div class="mhead"><b></b></div>'
        + '<div class="mbody"><p class="caa"></p><p class="caa2"></p></div>'
        + '<div class="mfoot"><button class="ghost" data-a="no">以后再说</button>'
        + '<button class="primary" data-a="yes">放进书库并查看</button></div></div>';
      wrap.querySelector('.mhead b').textContent = '云端还有 ' + n + ' 本';
      wrap.querySelector('.caa').innerHTML = '这些书以前传上去过，本机一本都没有。'
        + '放进书库<b>不用下载</b> —— 打开哪本才取哪本的图。';
      wrap.querySelector('.caa2').className = 'hint';
      wrap.querySelector('.caa2').textContent = '书名和页数是从云端读回来的'
        + '（每本书的目录里有一份 mh.json），不是编号。';
      var done = false;
      function close(v) {
        if (done) return;
        done = true;
        if (typeof MHMOTION !== 'undefined') MHMOTION.leave(wrap); else wrap.remove();
        resolve(v);
      }
      wrap.querySelector('[data-a="no"]').onclick = function () { close(false); };
      wrap.querySelector('[data-a="yes"]').onclick = function () { close(true); };
      document.body.appendChild(wrap);
      if (typeof MHMOTION !== 'undefined') MHMOTION.enter(wrap);
    });
  }

  /** 库空着的时候探一次云端：有可进书库的书，就把数量给空库提示用。 */
  async function probeQuiet() {
    if (probed) return;
    if (typeof LIB === 'undefined' || !LIB.books || LIB.books.length) return;
    probed = true;
    var data = null;
    try { data = await api('/api/cloud/list'); } catch (e) { return; }
    var items = importables(data);
    found = items.length;
    if (found) { try { renderLibrary(); } catch (e) { } }
  }

  /* 空库提示里那颗按钮（那个位置不归云端页管，所以用事件委托，重画多少次都不丢） */
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-cloud-empty]') : null;
    if (!el) return;
    e.preventDefault();
    run('importall', {}, null);
  });

  window.addEventListener('load', function () {
    setTimeout(function () { probeQuiet(); }, 1200);
  });

  return {
    offer: offer,
    run: run,
    probeQuiet: probeQuiet,
    found: function () { return found; },
  };
})();

window.MHSYNC = (function () {
  var lastCheckAt = 0;
  var handledCloud = false;
  var inflight = null;

  function applyChangedDomains(domains) {
    var list = Array.isArray(domains) ? domains : [];
    var has = function (name) { return list.indexOf(name) >= 0; };
    try {
      if (has('look') || has('config')) {
        if (typeof window.syncLookOnFocus === 'function') window.syncLookOnFocus();
      }
      if (has('progress') || has('cloudlist') || has('webdav')) {
        if (window.MHRESUME && typeof window.MHRESUME.reload === 'function') window.MHRESUME.reload();
        if ((has('cloudlist') || has('webdav')) && typeof window.loadLibrary === 'function') window.loadLibrary(true);
      }
      if (has('anime') || has('webdav')) {
        if (window.MHANIME && typeof window.MHANIME.reload === 'function') window.MHANIME.reload();
      }
      if (has('online') && typeof window.loadOnlineFavs === 'function') {
        window.loadOnlineFavs();
      }
    } catch (e) { }
  }

  async function connectSync(opts) {
    opts = opts || {};
    if (window.MHWEB) return { ok: false, skipped: true };
    if (inflight && !opts.force) return inflight;
    var p = (async function () {
      try {
        var r = await post('/api/sync/cloud', {
          target: opts.target || '',
          mode: opts.mode || 'auto',
        });
        if (r && r.ok) {
          handledCloud = true;
          lastCheckAt = Date.now();
          if (r.changed) applyChangedDomains(r.changedDomains);
          if (opts.toast && typeof toast === 'function') {
            var msg = r.created
              ? ('已在 ' + (r.backend || '云端') + ' 自动建档（漫画 ' + (r.mangaCount || 0) + ' 本，番剧 ' + (r.animeCount || 0) + ' 条）')
              : ('已从 ' + (r.backend || '云端') + ' 同步合并（漫画 ' + (r.mangaCount || 0) + ' 本，番剧 ' + (r.animeCount || 0) + ' 条）');
            toast(msg, 3600);
          }
        }
        return r;
      } catch (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      } finally {
        inflight = null;
      }
    })();
    inflight = p;
    return p;
  }

  function onStartup() {
    if (window.MHWEB) return;
    lastCheckAt = Date.now();
    setTimeout(function () {
      connectSync({ mode: 'check', quiet: true });
    }, 600);
  }

  function onFocus() {
    if (window.MHWEB) return;
    if (document.visibilityState === 'hidden') return;
    var now = Date.now();
    if (now - lastCheckAt < 60000) return;
    lastCheckAt = now;
    connectSync({ mode: 'check', quiet: true });
  }

  function flushSync(keepalive) {
    if (window.MHWEB) return Promise.resolve({ ok: false, skipped: true });
    if (keepalive) {
      try {
        if (navigator.sendBeacon) {
          var blob = new Blob([JSON.stringify({ mode: 'flush' })], { type: 'application/json' });
          navigator.sendBeacon('/api/sync/cloud', blob);
          return Promise.resolve({ ok: true, beacon: true });
        }
      } catch (e) { }
    }
    return connectSync({ mode: 'flush', quiet: true, force: true });
  }

  return {
    connectSync: connectSync,
    onStartup: onStartup,
    onFocus: onFocus,
    flushSync: flushSync,
    markHandled: function () { handledCloud = true; },
    shouldSuppressOffer: function () { return handledCloud; },
  };
})();
