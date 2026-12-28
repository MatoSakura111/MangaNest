/* 在线漫画源（VeneraNext 兼容脚本）—— 执行层 + 界面。
 * 源脚本通过 blob: ES Module 动态加载（不依赖 CSP unsafe-eval），网络与图片统一走后端代理。
 */
var ONLINE = (function () {
  'use strict';

  var S = {
    on: false,
    loaded: false,
    sources: [],
    repos: [],
    cur: null,
    inst: null,
    q: '',
    busy: false,
    err: '',
    errReason: '',
    loading: false,
    tab: 0,
    view: null,
    cache: {},
    covers: {},
    expand: {},
    catOpen: false,
    countText: '',
    detail: null,
    images: [],
    ep: null,
    readToken: 0,
    readTitle: '',
    favOpen: false,
    favAllSources: false,
    favSel: {},
    histOpen: false,
    chSortDesc: false,
    chFilter: '',
    descOpen: false
  };

  function pane() { return document.getElementById('onlinePane'); }

  function headEl() { return document.getElementById('onHead'); }

  function bodyEl() { return document.getElementById('onBody'); }

  /** 给任意 Promise 加一道硬超时。
   *
   *  截图：进在线源一直停在「读取源列表…」，连返回都找不到。
   *  那次根因是浏览器连接被别的请求占满（窗口按钮也是同一个症状），但不管
   *  原因是什么，**界面都不许无限等**：超时后给错误卡 + 重试，人至少能退出去。 */
  function withTimeout(p, ms, why) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var t = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error((why || '请求') + '等了 ' + Math.round(ms / 1000) + ' 秒还没回来'));
      }, ms);
      p.then(function (v) {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(v);
      }, function (e) {
        if (done) return;
        done = true;
        clearTimeout(t);
        reject(e);
      });
    });
  }

  function storeBtnHtml() {
    return '<button class="ghost small storetab" type="button" id="onStoreBtn"'
      + ' title="换库：本机库 / 云端 / 在线源，都在这一张表里">'
      + '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.4 5.4 8 2.5l5.6 2.9L8 8.3 2.4 5.4Z"/>'
      + '<path d="M2.4 8.3 8 11.2l5.6-2.9"/><path d="M2.4 11.2 8 14.1l5.6-2.9"/></svg>'
      + '库</button>';
  }

  function wireStoreBtn() {
    var osb = document.getElementById('onStoreBtn');
    if (osb) osb.onclick = function () {
      if (typeof window.openStorePicker === 'function') window.openStorePicker();
      else toast('库列表还没准备好，等一下再点', 3000);
    };
  }

  /** 加载态：顶栏固定展示统一的「库」切换入口，三点复用 core.js 的 dotsHtml()。 */
  function renderLoading(text) {
    var h = headEl();
    var b = bodyEl();
    if (h) { h.innerHTML = storeBtnHtml() + '<span class="sp"></span>'; h.__onWired = 0; }
    if (b) {
      b.innerHTML = (h ? '' : '<div class="onbar onloadbar">' + storeBtnHtml() + '<span class="sp"></span></div>')
        + '<div class="on-load">' + dotsHtml()
        + '<em>' + esc0(text || '正在读取源列表…') + '</em></div>';
    }
    wireStoreBtn();
  }

  /** 失败态：原因 + 重试，顶栏复用统一的「库」切换入口。 */
  function renderFail(title, detail, retry) {
    var h = headEl();
    var b = bodyEl();
    if (h) { h.innerHTML = storeBtnHtml() + '<span class="sp"></span>'; h.__onWired = 0; }
    if (b) {
      b.innerHTML = (h ? '' : '<div class="onbar onloadbar">' + storeBtnHtml() + '<span class="sp"></span></div>')
        + '<div class="on-fail">'
        + '<b>' + esc0(title || '没读出来') + '</b>'
        + (detail ? '<p>' + esc0(detail) + '</p>' : '')
        + '<div class="on-failacts">'
        + '<button class="primary small" type="button" id="onRetry">重试</button>'
        + '</div></div>';
    }
    wireStoreBtn();
    var r = document.getElementById('onRetry');
    if (r) r.onclick = function () { (typeof retry === 'function' ? retry : enter)(); };
  }

  function enrichErr(err, inst) {
    var msg = (err && err.message) ? String(err.message) : String(err || '');
    var reason = (err && err.onlineReason) || '';
    var net = inst && inst.__net;
    var lf = net && net.__lastFail;
    if (!reason && lf && lf.reason && (Date.now() - lf.at) < 15000) {
      reason = lf.reason;
      if (OE.WHY && OE.WHY[reason] && (/status|40[13]|429|5\d\d|failed|error|unexpected|json|null|undefined/i.test(msg) || !msg)) {
        msg = OE.WHY[reason];
      }
    }
    return { message: msg, reason: reason };
  }

  function humanErr(msg, reason) {
    msg = String(msg || '');
    if (reason === 'login' || /not logged in|not login|unauthorized|please login|请先登录|需要登录/i.test(msg)) {
      var nm = '';
      try { nm = (curSource() || {}).name || ''; } catch (e) { nm = ''; }
      return (nm ? '「' + nm + '」' : '这个源')
        + '需要先登录才能浏览。点击右侧「去登录」，或直接换一个免登录的源。';
    }
    return msg;
  }

  function detectErrReason(msg, reason) {
    if (reason) return reason;
    msg = String(msg || '');
    if (/要先登录|需要先登录|not logged in|unauthorized/i.test(msg)) return 'login';
    if (/Cloudflare|人机验证/i.test(msg)) return 'cf';
    if (/拒绝|403|特定地区/i.test(msg)) return 'deny';
    if (/限流|429/i.test(msg)) return 'limit';
    if (/连不上|超时|5xx|源站抽风/i.test(msg)) return 'net';
    return '';
  }

  function setErr(msg, reason) {
    S.errReason = msg ? detectErrReason(msg, reason) : '';
    S.err = msg ? humanErr(msg, S.errReason) : '';
    var box = document.getElementById('onErr');
    if (!box) return;
    if (!S.err) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    var acts = '';
    if (S.errReason === 'login') {
      acts = '<button class="ghost small" type="button" data-err-act="login">去登录</button>'
        + '<button class="ghost small" type="button" data-err-act="switch">切换源</button>';
    } else if (S.errReason === 'cf' || S.errReason === 'deny') {
      acts = '<button class="ghost small" type="button" data-err-act="settings">源设置 / 换分流</button>'
        + '<button class="ghost small" type="button" data-err-act="switch">切换源</button>';
    } else if (S.errReason === 'net' || S.errReason === 'limit') {
      acts = '<button class="ghost small" type="button" data-err-act="retry">重试</button>'
        + '<button class="ghost small" type="button" data-err-act="settings">源设置</button>'
        + '<button class="ghost small" type="button" data-err-act="switch">切换源</button>';
    }
    box.innerHTML = '<span>' + esc0(S.err) + '</span>' + (acts ? '<div class="onerr-acts">' + acts + '</div>' : '');
    box.querySelectorAll('[data-err-act]').forEach(function (btn) {
      btn.onclick = function () {
        var act = btn.getAttribute('data-err-act');
        if (act === 'login' || act === 'settings') sourceMenu();
        else if (act === 'switch') O.pickSourceModal();
        else if (act === 'retry') O.loadExplore(true);
      };
    });
    box.hidden = false;
  }

  var OE = window.ONLINE_ENGINE;
  var makeNetwork = OE.makeNetwork, HtmlDocument = OE.HtmlDocument;
  var Cookie = OE.Cookie, Convert = OE.Convert;
  var sha256 = OE.sha256, sha512 = OE.sha512, hmacSha256 = OE.hmacSha256;
  var md5 = OE.md5, hexOf = OE.hexOf;
  var aesEcbDecrypt = OE.aesEcbDecrypt, aesCbcDecrypt = OE.aesCbcDecrypt;
  var utf8 = OE.utf8, toBytes = OE.toBytes, decodeUtf8 = OE.decodeUtf8;
  var b64encode = OE.b64encode, b64decode = OE.b64decode;

  // ================= 取图 =================
  function refererOf(headers) {
    if (!headers) return '';
    for (var k in headers) {
      if (String(k).toLowerCase() === 'referer') return String(headers[k] || '');
    }
    return '';
  }

  /* i / n 交给后端判"要不要缓存"：一章上百张，全存下来 data/ 迟早爆炸。
     封面走 t=1（永远缓存），正文只存前 35%。
     h = 源在 onImageLoad 里给的额外头（picacg 的 user-agent、漫画柜那套 sec-fetch-*）——
     以前只传 Referer，别的全丢，表现就是"官方能看、这里 403"。 */
  /* 幂等给同源 `/api/online_img` 补/换 `w`；其它 URL 原样返回。 */
  function onlineImgThumbUrl(u, w) {
    var s = String(u == null ? '' : u);
    if (!/^\/api\/online_img(?:[?#]|$)/.test(s)) return s;
    var n = Math.round(Number(w));
    if (!isFinite(n) || n <= 0) return s;
    n = Math.max(48, Math.min(480, n));
    var hash = '';
    var hi = s.indexOf('#');
    if (hi >= 0) { hash = s.slice(hi); s = s.slice(0, hi); }
    var qi = s.indexOf('?');
    var q = qi >= 0 ? s.slice(qi + 1) : '';
    var path = qi >= 0 ? s.slice(0, qi) : s;
    var out = [];
    q.split('&').forEach(function (p) {
      if (!p || p === 'w' || p.indexOf('w=') === 0) return;
      out.push(p);
    });
    out.push('w=' + n);
    return path + '?' + out.join('&') + hash;
  }

  function imgUrl(u, referer, meta, srcKey) {
    var q = '/api/online_img?u=' + encodeURIComponent(u);
    if (referer) q += '&r=' + encodeURIComponent(referer);
 /*：srcKey 让阅读器锁住"打开那一刻的源"，别被中途换源带跑 */
    var sk = srcKey || S.cur;
    if (sk) q += '&s=' + encodeURIComponent(sk);
    if (meta && meta.headers) {
      var h = {};
      Object.keys(meta.headers).forEach(function (k) {
        if (String(k).toLowerCase() === 'referer') return;   // 走 r，不重复
        if (meta.headers[k] == null) return;
        h[k] = String(meta.headers[k]);
      });
      if (Object.keys(h).length) q += '&h=' + encodeURIComponent(JSON.stringify(h));
    }
    if (meta && meta.thumb) q += '&t=1';
    else if (meta && meta.total) q += '&i=' + meta.i + '&n=' + meta.total;
    return q;
  }

  /* 封面：`onThumbnailLoad` 可能是同步对象、也可能是 Promise（Venera 两种都收）。
     统一成 Promise<string>，卡片先画占位、拿到再填 —— 不要在拼 HTML 时等它。 */
  /* 封面的三件套（原始地址 / Referer / 额外头）。`inst` 显式传进来 —— 收藏页要
     跨源取封面，而 S.inst 只有"当前源"那一个，拿它去问别的源必然拼错地址。 */
  function coverSpec(inst, comic, id) {
    var raw = comic && (comic.cover || comic.thumbnail || '');
    if (!raw) return Promise.resolve(null);
    var c = inst && inst.comic;
    var cfg = null;
    try {
      cfg = (c && typeof c.onThumbnailLoad === 'function')
        ? c.onThumbnailLoad(raw, id != null ? id : comic.id, '') : null;
    } catch (e) {
      cfg = null;   // 封面配置写坏了就退回直连，别为一张封面打掉整片结果
    }
    return Promise.resolve(cfg).then(function (v) {
      v = v || {};
      var hd = v.headers || {};
      return { url: v.url || raw, referer: refererOf(hd), headers: hd };
    }).catch(function () { return { url: raw, referer: '', headers: {} }; });
  }

  function coverUrlFor(inst, comic, id, w) {
    return coverSpec(inst, comic, id).then(function (s) {
      if (!s) return '';
      return onlineImgThumbUrl(
        imgUrl(s.url, s.referer, { thumb: 1, headers: s.headers }),
        w == null ? 240 : w);
    });
  }

  function coverUrl(comic, w) {
    return coverUrlFor(S.inst, comic, comic && comic.id, w);
  }

  /* 界面渲染 / 选源面板 / 加载流程 / 详情与阅读 已拆到 online-src/*.js，经共享上下文 O 挂回。 */
  var O = { Convert: Convert, Cookie: Cookie, HtmlDocument: HtmlDocument, OE: OE, S: S,
            aesCbcDecrypt: aesCbcDecrypt, aesEcbDecrypt: aesEcbDecrypt, b64decode: b64decode,
            b64encode: b64encode, bodyEl: bodyEl, coverSpec: coverSpec, coverUrl: coverUrl,
            coverUrlFor: coverUrlFor, decodeUtf8: decodeUtf8, enrichErr: enrichErr,
            headEl: headEl, hexOf: hexOf, hmacSha256: hmacSha256,
            humanErr: humanErr, imgUrl: imgUrl, makeNetwork: makeNetwork, md5: md5,
            onlineImgThumbUrl: onlineImgThumbUrl, pane: pane,
            refererOf: refererOf, renderFail: renderFail, renderLoading: renderLoading,
            setErr: setErr, sha256: sha256, sha512: sha512, storeBtnHtml: storeBtnHtml,
            toBytes: toBytes, uiRow: null, utf8: utf8,
            wireStoreBtn: wireStoreBtn, withTimeout: withTimeout };
  Object.assign(O, window.MHONLINE_CATALOG(O));
  Object.assign(O, window.MHONLINE_RUNTIME(O));
  Object.assign(O, window.MHONLINE_UI(O));
  Object.assign(O, window.MHONLINE_SETTINGS(O));
  Object.assign(O, window.MHONLINE_PICKER(O));
  Object.assign(O, window.MHONLINE_FLOW(O));
  Object.assign(O, window.MHONLINE_DETAIL(O));
  if (typeof window.MHONLINE_DOWNLOAD === 'function') Object.assign(O, window.MHONLINE_DOWNLOAD(O));
  var curSource = O.curSource, esc0 = O.esc0, sourceMenu = O.sourceMenu, enter = O.enter,
      leave = O.leave, renderHome = O.renderHome, flatChapters = O.flatChapters,
      runSearch = O.runSearch, optionsFrom = O.optionsFrom, instantiate = O.instantiate;

  return {
    enter: enter,
    leave: leave,
    isOn: function () { return S.on; },
    state: S,
    render: renderHome,
    downloadRun: function () { return O._RUN || null; },
    cancelDownload: function () { if (typeof O.requestCancel === 'function') O.requestCancel(); },
    resumeDownload: function () { if (typeof O.resumePendingDownload === 'function') O.resumePendingDownload(); },
    focusSearch: function () { if (typeof O.focusSearch === 'function') O.focusSearch(); },
    /* 只给自检用（backend/onlinecheck.py）：在不拉起整套界面的情况下
       验一次「源能不能实例化、能不能搜出东西」。别在业务代码里用它。 */
    _test: { instantiate: instantiate, sha256: sha256, hmacSha256: hmacSha256,
             sha512: sha512,
             chapters: flatChapters,
             fast: OE.setFast,
             search: runSearch,
             crypto: { md5: md5, hex: hexOf, aesDec: aesEcbDecrypt,
                       aesCbc: aesCbcDecrypt, sha512: sha512 },
             options: function (inst) {
               return optionsFrom(inst && inst.search && inst.search.optionList);
             } }
  };
})();
