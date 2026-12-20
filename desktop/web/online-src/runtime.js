/** 在线源子模块：runtime.js — blob ES Module 编译、ComicSource 基类、宿主 globals/UI 与 instantiate()。 */
window.MHONLINE_RUNTIME = function (O) {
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
        var evaluator = new window.Function('"use strict"; return ' + bodyExpr + ';');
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
        return new window.Function(names.join(','), body);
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

  /* 源脚本里会 `new Comic({...})` —— 只要把字段留住，宿主自己读 */
  function Comic(o) { Object.assign(this, o || {}); }
  function ComicDetails(o) { Object.assign(this, o || {}); }
  function Comment(o) { Object.assign(this, o || {}); }
  function ImageLoadingConfig(o) { Object.assign(this, o || {}); }

  /* ComicSource 基类：isLogged 判据 = 源自己存过登录凭据或宿主写入 __loggedIn。 */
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

  /* 宿主预置函数；randomInt 必须同步返回数字（源脚本直接拼进模板串）。 */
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
              var u8 = O.toBytes(r.body);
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
            var bytes = O.toBytes(image);
            imgUrlObj = URL.createObjectURL(new Blob([bytes]));
          } catch (e) { imgUrlObj = ''; }
        }
        wrap.innerHTML = '<div class="modalbox onhub-box onhub-sm">'
          + '<div class="mhead"><b>' + O.esc0(String(title || '输入')) + '</b>'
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
          if (window.MHMOTION && window.MHMOTION.leave) window.MHMOTION.leave(wrap);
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
          + '<div class="mhead"><b>' + O.esc0(String(title || '选择')) + '</b>'
          + '<button class="ghost iconbtn" type="button" data-v="no" aria-label="取消">'
          + '<svg class="ico" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>'
          + '<div class="mbody">'
          + '<div class="onhub-list">' + list.map(function (o, i) {
            return '<button class="onhub-row" type="button" data-idx="' + i + '">'
              + '<span class="onhub-name">' + O.esc0(String(o)) + '</span></button>';
          }).join('') + '</div></div></div>';
        document.body.appendChild(wrap);
        var done = false;
        var escPop = null;
        function close(val) {
          if (done) return;
          done = true;
          if (escPop) { escPop(); escPop = null; }
          if (window.MHMOTION && window.MHMOTION.leave) window.MHMOTION.leave(wrap);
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
    if (O.OE.importCookies && Array.isArray(store.__cookies)) {
      O.OE.importCookies(srcKey, store.__cookies);
    }
    var net = O.makeNetwork(srcKey, function (cookies) {
      store.__cookies = cookies;
      scheduleSave();
    });
    var settings = {};

    var api = {
      Network: net,
      HtmlDocument: O.HtmlDocument,
      Cookie: O.Cookie,
      Convert: O.Convert,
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
            arrayBuffer: function () { return Promise.resolve(O.utf8(r.body).buffer); }
          };
        });
      }
    };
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

  return {
    LOGIN_CREDS: LOGIN_CREDS,
    Comic: Comic,
    ComicDetails: ComicDetails,
    Comment: Comment,
    ImageLoadingConfig: ImageLoadingConfig,
    ComicSource: ComicSource,
    makeGlobals: makeGlobals,
    makeUI: makeUI,
    instantiate: instantiate
  };
};
