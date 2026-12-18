/* 在线漫画源（VeneraNext 兼容脚本）—— 执行层 + 界面。
 *
 * 为什么源脚本在前端跑：
 *   VeneraNext 的源是 `class X extends ComicSource`，它要的是 JS 引擎 + DOM 解析。
 *   WebView2 两样都现成（DOMParser 比那边用的 Dart html 包还全），后端一个依赖都不用加。
 *
 * 为什么网络必须走后端：
 *   ① 浏览器禁止脚本设置 Referer / Cookie 这类头，而源站基本都校验；
 *   ② 源站没有 CORS 头，前端直连一律被挡；
 *   ③ 系统代理只有后端和 WebView2 认，源站被墙时得靠后端那条路。
 *
 * ⚠ 源是**第三方代码**：这里用 new Function 把它关在函数作用域里，只注入下面
 *   这几个对象。它碰不到 window / document / api，也不许它碰。
 */
var ONLINE = (function () {
  'use strict';

  var S = {
    on: false,          // 是否在「在线源」这一层
    loaded: false,
    sources: [],        // 已装的源（后端来源）
    repo: null,         // 刚导入的仓库（未装条目）
    cur: null,          // 当前选中的源 key
    inst: null,         // 当前源的实例（懒加载）
    q: '',
    busy: false,
    err: '',
    loading: false,
    tab: 0,             // 当前是第几个探索页（explore[i]）
    view: null,         // {kind:'grid'|'sections'|'none', ...} 当前主区域
    cache: {},          // "源key#探索页序号" -> view，切回来不用重拉
    covers: {},         // 漫画 id -> Promise<封面地址>（异步封面后填）
    expand: {},         // 哪个分区点了「更多」
    catOpen: false,     // 分类面板开着没
    countText: '',      // 工具条上那句「共 N 本」
    detail: null,
    images: [],
    ep: null,           // 当前读的话（单卷本是 null）
    readToken: 0,       // 关掉阅读器就作废上一轮的取图任务
    readTitle: '',
    favOpen: false      // 收藏页开着没
  };

  function pane() { return document.getElementById('onlinePane'); }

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
    var b = bodyEl();
    if (!b) return;
    b.innerHTML = '<div class="onbar onloadbar">'
      + storeBtnHtml()
      + '<span class="sp"></span></div>'
      + '<div class="on-load">' + dotsHtml()
      + '<em>' + esc0(text || '正在读取源列表…') + '</em></div>';
    wireStoreBtn();
  }

  /** 失败态：原因 + 重试，顶栏复用统一的「库」切换入口。 */
  function renderFail(title, detail, retry) {
    var b = bodyEl();
    if (!b) return;
    b.innerHTML = '<div class="onbar onloadbar">'
      + storeBtnHtml()
      + '<span class="sp"></span></div>'
      + '<div class="on-fail">'
      + '<b>' + esc0(title || '没读出来') + '</b>'
      + (detail ? '<p>' + esc0(detail) + '</p>' : '')
      + '<div class="on-failacts">'
      + '<button class="primary small" type="button" id="onRetry">重试</button>'
      + '</div></div>';
    wireStoreBtn();
    var r = document.getElementById('onRetry');
    if (r) r.onclick = function () { enter(); };
  }

  /* 源自己抛的 "Not logged in"（picacg / komga 这类要账号的）直接显示英文太生硬，
     而且不告诉人下一步做什么 —— 截图问的就是这句。
     统一在这里翻成人话 + 指路（账号入口在左上角源名 → 账号）。 */
  function humanErr(msg) {
    msg = String(msg || '');
    if (/not logged in|not login|unauthorized|please login|请先登录|需要登录/i.test(msg)) {
      var nm = '';
      try { nm = (curSource() || {}).name || ''; } catch (e) { nm = ''; }
      return (nm ? '「' + nm + '」' : '这个源')
        + '要先登录才能浏览推荐页。点右上角「去登录」；没账号的话，'
        + '上面的搜索框一般还能直接搜。';
    }
    return msg;
  }

  function setErr(msg) {
    S.err = humanErr(msg);
    var box = document.getElementById('onErr');
    if (!box) return;
    /* 要登录的错，直接在错误条上给一颗「去登录」——
       哔咔（picacg）的探索页是**源自己硬性要求登录**（`if (!this.isLogged) throw`），
       不登录它三条探索页全抛 Not logged in。以前只在文字里说"点左上角源名 →
       账号"，入口太深，用户根本找不到。 */
    var needLogin = /要先登录/.test(S.err);
    if (needLogin) {
      box.innerHTML = '<span>' + esc0(S.err) + '</span>'
        + '<button class="ghost small" type="button" id="onErrLogin">去登录</button>';
      var b = document.getElementById('onErrLogin');
      if (b) b.onclick = function () { sourceMenu(); };
    } else {
      box.textContent = S.err;
    }
    box.hidden = !S.err;
  }

  var OE = window.ONLINE_ENGINE;
  var makeNetwork = OE.makeNetwork, HtmlDocument = OE.HtmlDocument;
  var Cookie = OE.Cookie, Convert = OE.Convert;
  var sha256 = OE.sha256, sha512 = OE.sha512, hmacSha256 = OE.hmacSha256;
  var md5 = OE.md5, hexOf = OE.hexOf;
  var aesEcbDecrypt = OE.aesEcbDecrypt, aesCbcDecrypt = OE.aesCbcDecrypt;
  var utf8 = OE.utf8, toBytes = OE.toBytes, decodeUtf8 = OE.decodeUtf8;
  var b64encode = OE.b64encode, b64decode = OE.b64decode;

  /* 源脚本里会 `new Comic({...})` —— 只要把字段留住，宿主自己读 */
  function Comic(o) { Object.assign(this, o || {}); }
  function ComicDetails(o) { Object.assign(this, o || {}); }
  function Comment(o) { Object.assign(this, o || {}); }
  function ImageLoadingConfig(o) { Object.assign(this, o || {}); }

  /* ComicSource 基类。上游（venera-app/venera 的 doc/js_api.md）这个类是有实现的：

       get isLogged() { return sendMessage({ method: 'isLogged', key: this.key }) }
       loadData / saveData / deleteData / loadSetting / saveSetting …

     本宿主的读写是**同步**的（直接操作内存里那份 store），所以那些方法由
     instantiate() 逐个挂到实例上；但 `isLogged` 是 **getter**，只能挂原型 ——
     这里一直是 `function ComicSource() {}` 空壳，于是每个源里的
     `if (!this.isLogged)` 拿到的都是 undefined。

     ⚠ 2026-11-02：哔咔登录成功、token 也确实写进了 data.json（实测 335 字节），
       界面还是「未登录 + 列表全空」。前五版都在猜网络 / 猜写盘，真凶就是这一行：
       探索页第一句 `if (!this.isLogged) throw 'Not logged in'` 永远过不去。

     判据 = **源自己存过登录凭据**：登录成功的源一定会 saveData 一个 token /
     refreshToken / uid / apiKey（退出登录会 deleteData）。上游是"登录成功就记一笔"，
     这里用凭据等价表达；`__loggedIn` 由宿主在登录成功那一刻写，给那些
     只塞 cookie、不存 token 的源兜底。
     ⚠ 别改成"能出网就算登录"之类 —— 那会让所有未登录的源都以为自己是会员。 */
  var LOGIN_CREDS = ['token', 'refreshToken', 'uid', 'apiKey', 'account_token_0'];

  function ComicSource() {}
  Object.defineProperty(ComicSource.prototype, 'isLogged', {
    configurable: true,
    get: function () {
      if (typeof this.loadData !== 'function') return false;
      if (this.loadData('__loggedIn')) return true;
      for (var i = 0; i < LOGIN_CREDS.length; i++) {
        var v = this.loadData(LOGIN_CREDS[i]);
        if (v !== undefined && v !== null && v !== '') return true;
      }
      return false;
    }
  });

  /* 宿主预置函数（上游是 assets/init.js 里的同名函数）。
     ⚠ randomInt 必须是**同步返回数字**的：源里直接写在模板串里
       （`${randomInt(1000000,9999999)}V-...`），回 Promise 会拼出 "[object Promise]"。 */
  function makeGlobals(net) {
    function sendMessage(msg) {
      msg = msg || {};
      var m = msg.method;
      if (m === 'random') {
        var lo = Number(msg.min) || 0, hi = Number(msg.max) || 0;
        if (String(msg.type) === 'double') return lo + Math.random() * (hi - lo);
        return Math.floor(lo + Math.random() * (hi - lo + 1));
      }
      if (m === 'uuid') {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
          var r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
      }
      if (m === 'http') {
        return net.sendRequest(msg.http_method || 'GET', msg.url, msg.headers, msg.data)
          .then(function (r) {
            if (msg.bytes) {
              return { status: r.status, headers: r.headers, body: utf8(r.body).buffer };
            }
            return r;
          });
      }
      /* compute / image 这几类要原生图像处理，本版没做。
         不假装成功 —— 源会拿到 null 然后自己抛错，比静默错位好。 */
      return null;
    }
    return {
      sendMessage: sendMessage,
      randomInt: function (a, b) { return sendMessage({ method: 'random', type: 'int', min: a, max: b }); },
      randomDouble: function (a, b) { return sendMessage({ method: 'random', type: 'double', min: a, max: b }); },
      createUuid: function () { return sendMessage({ method: 'uuid' }); },
      compute: function () { throw new Error('这个源用了 compute()，本版不支持'); },
      log: function () {},
      setClipboard: function (t) {
        try { navigator.clipboard.writeText(String(t)); } catch (e) {}
        return Promise.resolve();
      },
      getClipboard: function () {
        try { return navigator.clipboard.readText(); } catch (e) { return Promise.resolve(null); }
      }
    };
  }

  function makeUI() {
    return {
      showMessage: function (m) { toast(String(m), 3200); },
      showDialog: function (t, c) { toast(t + (c ? '：' + c : ''), 5000); },
      launchUrl: function (u) { openExternal(u); },
      showLoading: function () { return 1; },
      cancelLoading: function () {},
      showInputDialog: function (t) {
        var v = window.prompt(t);
        return Promise.resolve(v === null ? null : v);
      },
      showSelectDialog: function (t, opts) {
        var v = window.prompt(t + '\n' + (opts || []).join('\n'), '0');
        return Promise.resolve(v === null ? null : Number(v) || 0);
      }
    };
  }

  // ================= 实例化源 =================
  function instantiate(key, js, meta, saved) {
    var srcKey = key;
    var net = makeNetwork(srcKey);
    /* `this.loadData/saveData` 的落点：**存后端**，不是 localStorage。
       桌面壳的 WebView 使用 private_mode，localStorage 每次启动都是空的，
       登录 token / 域名选择存那儿等于没存。 */
    var store = saved || {};
    var saveTimer = null;
    function flushStore() {
      /* 先掐掉还没触发的防抖计时器，再发真正这一次 POST —— 否则它 400ms 后
         还会再发一遍同样的数据（虽然不致命，但两份请求会互相追尾）。 */
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      /* ⚠ 必须把 Promise 交出去：调用方经常要「先落盘、再重建实例」，
         不返回的话它只能靠 setTimeout 猜 —— 赌输就是读到旧数据（见 flushAndReload）。 */
      return post('/api/online/data', { key: key, data: store }).catch(function () {
        /* 存不下就只留在内存里：这一轮还能用，下次启动要重来 —— 不挡流程 */
      });
    }
    function scheduleSave() {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(flushStore, 400);
    }
    var settings = {};

    var api = {
      Network: net,
      HtmlDocument: HtmlDocument,
      Cookie: Cookie,
      Convert: Convert,
      Comic: Comic,
      ComicDetails: ComicDetails,
      Comment: Comment,
      ImageLoadingConfig: ImageLoadingConfig,
      ComicSource: ComicSource,
      APP: { version: '2.5.15', locale: 'zh_CN', platform: 'windows' },
      UI: makeUI(),
      console: { log: function () {}, warn: function () {}, error: function () {} },
      fetch: function (u, o) {
        o = o || {};
        return net.sendRequest(o.method || 'GET', u, o.headers, o.body).then(function (r) {
          return {
            ok: r.status >= 200 && r.status < 300, status: r.status, statusText: '',
            headers: r.headers,
            text: function () { return Promise.resolve(r.body); },
            json: function () { return Promise.resolve(JSON.parse(r.body)); },
            arrayBuffer: function () { return Promise.resolve(utf8(r.body).buffer); }
          };
        });
      }
    };
    // 宿主预置的那批全局（sendMessage / randomInt / uuid / compute …）
    Object.assign(api, makeGlobals(net));

    var names = Object.keys(api);
    var args = names.map(function (n) { return api[n]; });
    // 源脚本末尾追加 return：把 class 从函数作用域里取出来
    var factory = new Function(names.join(','),
      '"use strict";' + js + '\n;return (typeof ' + meta.cls + '!=="undefined")?' + meta.cls + ':null;');
    var Cls = factory.apply(null, args);
    if (!Cls) throw new Error('这份源里没有 ' + meta.cls + '，装的时候可能认错了');

    var inst = new Cls();
    /* 源的设置项是**带默认值**的（`settings = {base_url: {default: 'api.copy-manga.com'}}`），
       宿主必须把默认值铺进去 —— 否则 this.loadSetting('base_url') 回 undefined，
       源拼出来的地址就是 `https://undefined`（拷贝漫画第一版就是这么挂的）。 */
    var schema = inst.settings || {};
    /* 用户改过的设置（wnacg 的域名、拷贝漫画的分流）也要活过重启：
       存在 store.__settings 里，跟着 data.json 一起走。 */
    var mine = (store.__settings && typeof store.__settings === 'object') ? store.__settings : {};
    Object.keys(schema).forEach(function (k) {
      if (k in mine) { settings[k] = mine[k]; return; }
      var d = schema[k] || {};
      if ('default' in d) settings[k] = d.default;
      else if (d.options && d.options.length) settings[k] = d.options[0].value;
    });
 /*：源自己没声明 `settings`，但类上写了 `static defaultApiUrl`
       （picacg 就是这种）。不补这一下，`loadSetting('base_url')` 是 undefined，
       登录请求会打到 `undefined/auth/sign-in` —— 界面上就是一直「正在登录…」，
       用户还以为账号密码错了。 */
    if (!('base_url' in settings) && inst.constructor && inst.constructor.defaultApiUrl) {
      settings.base_url = inst.constructor.defaultApiUrl;
    }
    // 宿主要给的能力（源里 this.loadData / this.loadSetting 是实例方法）
    inst.loadData = function (k) { return store[k]; };
    inst.saveData = function (k, v) { store[k] = v; scheduleSave(); };
    inst.deleteData = function (k) { delete store[k]; scheduleSave(); };
    inst.loadSetting = function (k) {
      return (k in settings) ? settings[k] : undefined;
    };
    inst.saveSetting = function (k, v) {
      settings[k] = v; store.__settings = settings; flushStore();
    };
    inst.__flush = flushStore;
    /* 必须调 init()：一批源把辅助方法建在这里（`this.fetchJson = async ...`），
       不调就是 "this.fetchJson is not a function"。上游也是 new 完立刻 init。
       ⚠ init 里可能做**网络**（jm 靠它拉 API 域名表，拉不到就用内置兜底域名），
       不等它完成就去搜索，地址还是 undefined —— 所以把 promise 挂在实例上，
       loadInst 会 await 它（带超时兜底，别让一个慢 init 卡死整个源）。 */
 /* ★ init 之前先拿源自己写死的兜底域名顶上。
       jm 的 `baseUrl` 是 `https://${JM.apiDomains[index]}`，而 `apiDomains`
       只有 `refreshApiDomains()` 跑完（要联网拉一份加密域名表）才会被赋值。
       init 一慢（源站抽风时很常见），loadInst 12 秒就放行，放行后第一个请求
       必然崩在 "Cannot read properties of undefined" —— 界面看到的就是
       "这个源时好时坏，官方 App 也一样"。fallbackServers 是源里写死的，
       先用它把地址填上，init 回来再覆盖成最新的。 */
    try {
      var Ctor = inst.constructor;
      if (typeof inst.overwriteApiDomains === 'function' && Ctor &&
          !(Ctor.apiDomains && Ctor.apiDomains.length) &&
          Ctor.fallbackServers && Ctor.fallbackServers.length) {
        inst.overwriteApiDomains(Ctor.fallbackServers.slice());
      }
    } catch (e) { /* 没有这套字段的源直接跳过 */ }
    if (typeof inst.init === 'function') {
      try {
        inst.__initJob = Promise.resolve(inst.init())
          .catch(function (e) {
            // init 失败不连坐（源自己在用时再报），但**要留个案底**：
            // 不然像 jm 这种"init 拉域名表失败 → 地址还是 undefined"的，
            // 到搜索时才崩，中间那条线就断了，排查根本对不上。
            inst.__initErr = (e && e.message) ? e.message : String(e);
          });
      } catch (e) { /* 同步抛错也一样不连坐 */ }
    }
    return inst;
  }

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

  function coverUrlFor(inst, comic, id) {
    return coverSpec(inst, comic, id).then(function (s) {
      if (!s) return '';
      return imgUrl(s.url, s.referer, { thumb: 1, headers: s.headers });
    });
  }

  function coverUrl(comic) {
    return coverUrlFor(S.inst, comic, comic && comic.id);
  }

  /* 界面渲染 / 选源面板 / 加载流程 / 详情与阅读 已拆到 online-src/*.js，经共享上下文 O 挂回。 */
  var O = { Comic: Comic, ComicDetails: ComicDetails, ComicSource: ComicSource, Comment: Comment,
            Convert: Convert, Cookie: Cookie, HtmlDocument: HtmlDocument,
            ImageLoadingConfig: ImageLoadingConfig, LOGIN_CREDS: LOGIN_CREDS, OE: OE, S: S,
            aesCbcDecrypt: aesCbcDecrypt, aesEcbDecrypt: aesEcbDecrypt, b64decode: b64decode,
            b64encode: b64encode, bodyEl: bodyEl, coverSpec: coverSpec, coverUrl: coverUrl,
            coverUrlFor: coverUrlFor, decodeUtf8: decodeUtf8, hexOf: hexOf, hmacSha256: hmacSha256,
            humanErr: humanErr, imgUrl: imgUrl, instantiate: instantiate, makeGlobals: makeGlobals,
            makeNetwork: makeNetwork, makeUI: makeUI, md5: md5, pane: pane, refererOf: refererOf,
            renderFail: renderFail, renderLoading: renderLoading, setErr: setErr, sha256: sha256,
            sha512: sha512, storeBtnHtml: storeBtnHtml, toBytes: toBytes, utf8: utf8,
            wireStoreBtn: wireStoreBtn, withTimeout: withTimeout };
  Object.assign(O, window.MHONLINE_UI(O));
  Object.assign(O, window.MHONLINE_PICKER(O));
  Object.assign(O, window.MHONLINE_FLOW(O));
  Object.assign(O, window.MHONLINE_DETAIL(O));
  var curSource = O.curSource, esc0 = O.esc0, sourceMenu = O.sourceMenu, enter = O.enter,
      leave = O.leave, renderHome = O.renderHome, flatChapters = O.flatChapters,
      runSearch = O.runSearch, optionsFrom = O.optionsFrom;

  return {
    enter: enter,
    leave: leave,
    isOn: function () { return S.on; },
    state: S,
    render: renderHome,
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
