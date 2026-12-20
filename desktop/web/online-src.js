/* 在线漫画源（VeneraNext 兼容脚本）—— 执行层 + 界面。
 * 源脚本通过 blob: ES Module 动态加载（不依赖 CSP unsafe-eval），网络与图片统一走后端代理。
 */
var ONLINE = (function () {
  'use strict';

  var factoryCache = {};
  var computeCache = {};
  var canBlobImport = (typeof Blob === 'function'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function');

  function evalViaBlob(modCode) {
    var blob = new Blob([modCode], { type: 'text/javascript;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    return import(url).then(function (m) {
      try { URL.revokeObjectURL(url); } catch (e) {}
      return m && m.default;
    }, function (err) {
      try { URL.revokeObjectURL(url); } catch (e) {}
      throw err;
    });
  }

  function compileComputeFn(script) {
    if (computeCache[script]) return Promise.resolve(computeCache[script]);
    var src = String(script || '').trim();
    if (!src) return Promise.reject(new Error('compute() 收到空脚本'));
    var trailing = /^([\s\S]*?)([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(src);
    var bodyExpr;
    if (trailing && /\b(function|const|let|var)\b/.test(trailing[1])) {
      bodyExpr = '(function(){"use strict";\n' + trailing[1] + '\nreturn (' + trailing[2] + ');\n})()';
    } else {
      bodyExpr = '(' + src.replace(/;+\s*$/, '') + ')';
    }
    var job;
    if (canBlobImport) {
      job = evalViaBlob('export default ' + bodyExpr + ';\n');
    } else {
      job = Promise.resolve().then(function () {
        var evaluator = new Function('"use strict"; return ' + bodyExpr + ';');
        return evaluator();
      });
    }
    return job.then(function (fn) {
      if (typeof fn !== 'function') throw new Error('compute() 收到无效脚本');
      var keys = Object.keys(computeCache);
      if (keys.length >= 64) delete computeCache[keys[0]];
      computeCache[script] = fn;
      return fn;
    });
  }

  function extractClsName(js, meta) {
    var cls = (meta && meta.cls) ? String(meta.cls).trim() : '';
    if (cls && /^[A-Za-z_$][\w$]*$/.test(cls)) return cls;
    var m = /class\s+([A-Za-z_$][\w$]*)\s+extends\s+ComicSource\b/.exec(String(js || ''));
    return m ? m[1] : '';
  }

  function compileSourceFactory(key, names, clsName, js) {
    var cacheKey = key + '|' + clsName + '|' + js.length + '|' + js.slice(0, 64) + '|' + js.slice(-64);
    if (factoryCache[cacheKey]) return Promise.resolve(factoryCache[cacheKey]);
    var body = '"use strict";\n' + js + '\n;return (typeof ' + clsName + '!=="undefined")?' + clsName + ':null;\n';
    var job;
    if (canBlobImport) {
      var modCode = 'export default function(' + names.join(',') + '){\n' + body + '}\n';
      job = evalViaBlob(modCode);
    } else {
      job = Promise.resolve().then(function () {
        return new Function(names.join(','), body);
      });
    }
    return job.then(function (fn) {
      if (typeof fn !== 'function') throw new Error('源脚本编译失败');
      var keys = Object.keys(factoryCache);
      if (keys.length >= 48) delete factoryCache[keys[0]];
      factoryCache[cacheKey] = fn;
      return fn;
    });
  }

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
        if (msg.bytes) {
          return net.fetchBytes(msg.http_method || 'GET', msg.url, msg.headers, msg.data)
            .then(function (r) {
              var u8 = toBytes(r.body);
              var ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
              return { status: r.status, headers: r.headers, body: ab };
            });
        }
        return net.sendRequest(msg.http_method || 'GET', msg.url, msg.headers, msg.data);
      }
      return null;
    }
    return {
      sendMessage: sendMessage,
      randomInt: function (a, b) { return sendMessage({ method: 'random', type: 'int', min: a, max: b }); },
      randomDouble: function (a, b) { return sendMessage({ method: 'random', type: 'double', min: a, max: b }); },
      createUuid: function () { return sendMessage({ method: 'uuid' }); },
      compute: function (fnOrScript, arg) {
        if (typeof fnOrScript === 'function') {
          try { return Promise.resolve(fnOrScript(arg)); } catch (e) { return Promise.reject(e); }
        }
        return compileComputeFn(fnOrScript).then(function (fn) { return fn(arg); });
      },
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
    function openModalInput(title, validator, image) {
      return new Promise(function (resolve) {
        var wrap = document.createElement('div');
        wrap.className = 'modal onhub';
        var imgUrlObj = '';
        if (image) {
          try {
            var bytes = toBytes(image);
            imgUrlObj = URL.createObjectURL(new Blob([bytes]));
          } catch (e) { imgUrlObj = ''; }
        }
        wrap.innerHTML = '<div class="modalbox onhub-box onhub-sm">'
          + '<div class="mhead"><b>' + esc0(String(title || '输入')) + '</b>'
          + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="取消">'
          + '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>'
          + '<div class="mbody">'
          + (imgUrlObj ? '<div class="on-captcha"><img src="' + imgUrlObj + '" alt="验证码"></div>' : '')
          + '<input class="onhub-input" type="text" id="onPromptVal" autocomplete="off">'
          + '<p class="on-tip onhub-err" id="onPromptErr" aria-live="polite"></p>'
          + '<div class="onhub-acts">'
          + '<button class="ghost small" type="button" data-v="no">取消</button>'
          + '<button class="primary small" type="button" id="onPromptOk">确定</button>'
          + '</div></div></div>';
        document.body.appendChild(wrap);
        var done = false;
        var escPop = null;
        function close(val) {
          if (done) return;
          done = true;
          if (escPop) { escPop(); escPop = null; }
          if (imgUrlObj) { try { URL.revokeObjectURL(imgUrlObj); } catch (e) {} }
          if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(wrap);
          else if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          resolve(val);
        }
        escPop = window.MHESC ? window.MHESC.push(function () { close(null); }, { modal: true }) : null;
        var inp = wrap.querySelector('#onPromptVal');
        var errEl = wrap.querySelector('#onPromptErr');
        function submit() {
          var v = inp ? inp.value : '';
          if (typeof validator === 'function') {
            var msg = null;
            try { msg = validator(v); } catch (e) { msg = String(e && e.message || e); }
            if (msg) {
              if (errEl) { errEl.textContent = String(msg); errEl.hidden = false; }
              return;
            }
          }
          close(v);
        }
        wrap.querySelectorAll('[data-v="no"]').forEach(function (b) { b.onclick = function () { close(null); }; });
        wrap.querySelector('#onPromptOk').onclick = submit;
        if (inp) {
          inp.onkeydown = function (e) { if (e.key === 'Enter' && !e.isComposing) submit(); };
          setTimeout(function () { if (wrap.parentNode) inp.focus(); }, 20);
        }
        wrap.onclick = function (ev) { if (ev.target === wrap) close(null); };
      });
    }

    function openModalSelect(title, opts) {
      var list = Array.isArray(opts) ? opts : [];
      return new Promise(function (resolve) {
        var wrap = document.createElement('div');
        wrap.className = 'modal onhub';
        wrap.innerHTML = '<div class="modalbox onhub-box onhub-sm">'
          + '<div class="mhead"><b>' + esc0(String(title || '选择')) + '</b>'
          + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="取消">'
          + '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>'
          + '<div class="mbody">'
          + '<div class="onhub-list">' + list.map(function (o, i) {
            return '<button class="onhub-row" type="button" data-idx="' + i + '">'
              + '<span class="onhub-name">' + esc0(String(o)) + '</span></button>';
          }).join('') + '</div></div></div>';
        document.body.appendChild(wrap);
        var done = false;
        var escPop = null;
        function close(val) {
          if (done) return;
          done = true;
          if (escPop) { escPop(); escPop = null; }
          if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(wrap);
          else if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          resolve(val);
        }
        escPop = window.MHESC ? window.MHESC.push(function () { close(null); }, { modal: true }) : null;
        wrap.querySelector('[data-v="no"]').onclick = function () { close(null); };
        wrap.querySelectorAll('[data-idx]').forEach(function (b) {
          b.onclick = function () { close(Number(b.getAttribute('data-idx'))); };
        });
        wrap.onclick = function (ev) { if (ev.target === wrap) close(null); };
      });
    }

    return {
      showMessage: function (m) { toast(String(m), 3200); },
      showDialog: function (t, c) { toast(t + (c ? '：' + c : ''), 5000); },
      launchUrl: function (u) { openExternal(u); },
      showLoading: function () { return 1; },
      cancelLoading: function () {},
      showInputDialog: openModalInput,
      showSelectDialog: openModalSelect
    };
  }

  // ================= 实例化源 =================
  function instantiate(key, js, meta, saved) {
    var srcKey = key;
    var store = saved || {};
    var saveTimer = null;
    function flushStore() {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      return post('/api/online/data', { key: key, data: store }).catch(function () {});
    }
    function scheduleSave() {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(flushStore, 400);
    }
    if (OE.importCookies && Array.isArray(store.__cookies)) {
      OE.importCookies(srcKey, store.__cookies);
    }
    var net = makeNetwork(srcKey, function (cookies) {
      store.__cookies = cookies;
      scheduleSave();
    });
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
    var clsName = extractClsName(js, meta);
    if (!clsName) {
      return Promise.reject(new Error('这份源里找不到 ComicSource 类定义'));
    }

    return compileSourceFactory(srcKey, names, clsName, js).then(function (factory) {
      var Cls = factory.apply(null, args);
      if (!Cls) throw new Error('这份源里没有 ' + clsName + '，装的时候可能认错了');

      var inst = new Cls();
      var schema = inst.settings || {};
      var mine = (store.__settings && typeof store.__settings === 'object') ? store.__settings : {};
      Object.keys(schema).forEach(function (k) {
        if (k in mine) { settings[k] = mine[k]; return; }
        var d = schema[k] || {};
        if ('default' in d) settings[k] = d.default;
        else if (d.options && d.options.length) settings[k] = d.options[0].value;
      });
      if (!('base_url' in settings) && inst.constructor && inst.constructor.defaultApiUrl) {
        settings.base_url = inst.constructor.defaultApiUrl;
      }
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
      inst.__net = net;
      try {
        var Ctor = inst.constructor;
        if (typeof inst.overwriteApiDomains === 'function' && Ctor &&
            !(Ctor.apiDomains && Ctor.apiDomains.length) &&
            Ctor.fallbackServers && Ctor.fallbackServers.length) {
          inst.overwriteApiDomains(Ctor.fallbackServers.slice());
        }
      } catch (e) {}
      if (typeof inst.init === 'function') {
        try {
          inst.__initJob = Promise.resolve(inst.init())
            .catch(function (e) {
              inst.__initErr = (e && e.message) ? e.message : String(e);
            });
        } catch (e) {}
      }
      return inst;
    });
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
            coverUrlFor: coverUrlFor, decodeUtf8: decodeUtf8, enrichErr: enrichErr,
            headEl: headEl, hexOf: hexOf, hmacSha256: hmacSha256,
            humanErr: humanErr, imgUrl: imgUrl, instantiate: instantiate, makeGlobals: makeGlobals,
            makeNetwork: makeNetwork, makeUI: makeUI, md5: md5, pane: pane, refererOf: refererOf,
            renderFail: renderFail, renderLoading: renderLoading, setErr: setErr, sha256: sha256,
            sha512: sha512, storeBtnHtml: storeBtnHtml, toBytes: toBytes, uiRow: null, utf8: utf8,
            wireStoreBtn: wireStoreBtn, withTimeout: withTimeout };
  Object.assign(O, window.MHONLINE_CATALOG(O));
  Object.assign(O, window.MHONLINE_UI(O));
  Object.assign(O, window.MHONLINE_SETTINGS(O));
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
