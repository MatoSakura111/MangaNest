/**
 * 在线源沙箱侧运行时（只运行在 `sandbox="allow-scripts"` 的独立 iframe 内）。
 * 安全边界：
 * - 本文件通过宿主序列化 `MHONLINE_SANDBOX_MAIN.toString()` 内联进沙箱 srcdoc，
 *   在宿主 window 里只定义函数、不执行任何代码。
 * - 源脚本、`compute()` 脚本片段在沙箱内用内联 `<script>` 注入编译（不依赖 unsafe-eval / new Function，宿主 window 零执行）。
 * - 沙箱 CSP 由宿主注入：`connect-src 'none'`，源脚本直接 fetch/XHR/WebSocket 外连全部失败；
 *   网络只能经 MessagePort 请宿主代发，KV 只操作本实例 `store`，UI 弹窗只在宿主渲染。
 * - 沙箱内部 RPC port、句柄表、实例表全部为本闭包私有变量，不挂到沙箱 window 上。
 */
window.MHONLINE_SANDBOX_MAIN = function () {
  'use strict';

  var OE = window.ONLINE_ENGINE;
  var LOGIN_CREDS = ['token', 'refreshToken', 'uid', 'apiKey', 'account_token_0'];
  var MAX_HANDLES = 8000;
  var MAX_MIRROR_DEPTH = 24;
  var HOST_SKIP_METHODS = { loadData: 1, saveData: 1, deleteData: 1, loadSetting: 1, saveSetting: 1 };

  var fnHandles = new Map();
  var nextHandle = 1;
  var instances = new Map();
  var factoryCache = new Map();
  var computeCache = new Map();
  var port = null;
  var rpcSeq = 1;
  var pendingHostCalls = new Map();

  function Comic(o) { Object.assign(this, o || {}); }
  function ComicDetails(o) { Object.assign(this, o || {}); }
  function Comment(o) { Object.assign(this, o || {}); }
  function ImageLoadingConfig(o) { Object.assign(this, o || {}); }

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

  function safeIsLogged(inst) {
    try { return !!inst.isLogged; } catch (e) { return false; }
  }

  function callHost(method, params) {
    return new Promise(function (resolve, reject) {
      var id = rpcSeq++;
      pendingHostCalls.set(id, { resolve: resolve, reject: reject });
      port.postMessage({ kind: 'call', id: id, method: method, params: params });
    });
  }

  function pack(v, instanceId, thisArg, rootInst, depth, seen) {
    if (v === null || v === undefined) return null;
    var t = typeof v;
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'number') return isFinite(v) ? v : 0;
    if (t === 'function') {
      var hid = nextHandle++;
      fnHandles.set(hid, { fn: v, thisArg: thisArg, instanceId: instanceId });
      if (fnHandles.size > MAX_HANDLES) {
        var oldest = fnHandles.keys().next().value;
        fnHandles.delete(oldest);
      }
      return { __mhFn: hid, arity: (v.length || 0) };
    }
    if (t !== 'object') return null;
    if (depth > MAX_MIRROR_DEPTH) return null;
    if (v instanceof Uint8Array || v instanceof ArrayBuffer || v instanceof Blob) return v;
    if (typeof Node !== 'undefined' && v instanceof Node) return null;
    if (seen.has(v)) return null;
    seen.add(v);
    try {
      if (v instanceof Date) return { __mhDate: v.getTime() };
      if (Array.isArray(v)) {
        var arr = [];
        for (var i = 0; i < v.length; i++) arr.push(pack(v[i], instanceId, undefined, false, depth + 1, seen));
        return arr;
      }
      var keys = Object.keys(v);
      var proto = Object.getPrototypeOf(v);
      var guard = 0;
      while (proto && proto !== Object.prototype && guard < 4) {
        var pnames = Object.getOwnPropertyNames(proto);
        for (var pi = 0; pi < pnames.length; pi++) {
          if (keys.indexOf(pnames[pi]) < 0) keys.push(pnames[pi]);
        }
        proto = Object.getPrototypeOf(proto);
        guard++;
      }
      var out = {};
      for (var ki = 0; ki < keys.length; ki++) {
        var k = keys[ki];
        if (k === 'constructor' || k.indexOf('__') === 0) continue;
        if (rootInst && HOST_SKIP_METHODS[k]) continue;
        var val;
        try { val = v[k]; } catch (e) { continue; }
        if (typeof Node !== 'undefined' && val instanceof Node) continue;
        out[k] = pack(val, instanceId, v, false, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(v);
    }
  }

  function extractClsName(js, meta) {
    var cls = (meta && meta.cls) ? String(meta.cls).trim() : '';
    if (cls && /^[A-Za-z_$][\w$]*$/.test(cls)) return cls;
    var m = /class\s+([A-Za-z_$][\w$]*)\s+extends\s+ComicSource\b/.exec(String(js || ''));
    return m ? m[1] : '';
  }

  var evalSeq = 0;

  /* 通过沙箱内联 <script> 同步执行表达式并回传结果：不使用 eval/new Function，
     因此即使 srcdoc 继承宿主不含 unsafe-eval 的 CSP 也能正常运行。 */
  function evalInline(exprSrc) {
    var key = '__mhSbRet_' + (++evalSeq);
    var errKey = key + '_err';
    var el = document.createElement('script');
    el.textContent = 'try{window[' + JSON.stringify(key) + ']=(' + exprSrc + ');}'
      + 'catch(e){window[' + JSON.stringify(errKey) + ']=String((e&&e.stack)||e);}';
    (document.head || document.documentElement || document.body).appendChild(el);
    var val = window[key];
    var err = window[errKey];
    try { delete window[key]; delete window[errKey]; } catch (e) { window[key] = undefined; window[errKey] = undefined; }
    if (el.parentNode) el.parentNode.removeChild(el);
    if (err) throw new Error(String(err));
    return val;
  }

  function compileComputeFn(script) {
    var src = String(script || '').trim();
    if (!src) return Promise.reject(new Error('compute() 收到空脚本'));
    if (computeCache.has(src)) return Promise.resolve(computeCache.get(src));
    var trailing = /^([\s\S]*?)([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(src);
    var bodyExpr = (trailing && /\b(function|const|let|var)\b/.test(trailing[1]))
      ? '(function(){"use strict";\n' + trailing[1] + '\nreturn (' + trailing[2] + ');\n})()'
      : '(' + src.replace(/;+\s*$/, '') + ')';
    var fn = evalInline(bodyExpr);
    if (typeof fn !== 'function') throw new Error('compute() 收到无效脚本');
    if (computeCache.size >= 64) computeCache.delete(computeCache.keys().next().value);
    computeCache.set(src, fn);
    return Promise.resolve(fn);
  }

  function compileSourceFactory(key, names, clsName, js) {
    // 缓存键用完整源文本：改任意一个字符都不会误命中旧 factory。
    var cacheKey = key + '\n' + js;
    if (factoryCache.has(cacheKey)) return factoryCache.get(cacheKey);
    // 用临时 window 参数槽传数组参数，避免把参数对象拼进脚本字符串。
    var callable = function () {
      var args = Array.prototype.slice.call(arguments);
      var argKey = '__mhSbArgs_' + (++evalSeq);
      window[argKey] = args;
      try {
        var el = document.createElement('script');
        var retKey = '__mhSbOut_' + evalSeq;
        var errKey = retKey + '_err';
        el.textContent = 'try{window[' + JSON.stringify(retKey) + ']=(function(' + names.join(',')
          + '){\n' + js + '\n;return (typeof ' + clsName + '!=="undefined")?' + clsName + ':null;}).apply(null, window['
          + JSON.stringify(argKey) + ']);}catch(e){window[' + JSON.stringify(errKey) + ']=String((e&&e.stack)||e);}';
        (document.head || document.documentElement || document.body).appendChild(el);
        var out = window[retKey];
        var err = window[errKey];
        try { delete window[retKey]; delete window[errKey]; } catch (e2) { window[retKey] = undefined; window[errKey] = undefined; }
        if (el.parentNode) el.parentNode.removeChild(el);
        if (err) throw new Error(String(err));
        return out;
      } finally {
        window[argKey] = undefined;
        try { delete window[argKey]; } catch (e3) { }
      }
    };
    if (factoryCache.size >= 48) factoryCache.delete(factoryCache.keys().next().value);
    factoryCache.set(cacheKey, callable);
    return callable;
  }

  function persistNow(ctx) {
    return callHost('persistData', { key: ctx.key, data: ctx.store });
  }

  function scheduleSave(ctx) {
    if (ctx.saveTimer) clearTimeout(ctx.saveTimer);
    ctx.saveTimer = setTimeout(function () {
      ctx.saveTimer = null;
      persistNow(ctx).catch(function () {});
    }, 400);
  }

  function makeNetBridge(instanceId) {
    function req(method, url, headers, data, bytes) {
      if (!/^https?:\/\//i.test(String(url || ''))) return Promise.reject(new Error('源网络桥只接受 http/https 绝对地址'));
      var body = data;
      if (body !== undefined && body !== null && typeof body !== 'string'
          && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)) {
        body = JSON.stringify(body);
      }
      return callHost('netHttp', {
        instanceId: instanceId, bytes: !!bytes,
        method: String(method || 'GET').toUpperCase(), url: String(url || ''),
        headers: headers || {}, data: body === undefined ? null : body,
      }).then(function (r) {
        if (!r || r.ok === false) {
          var e = new Error((r && r.error) || '请求失败');
          e.onlineReason = (r && r.onlineReason) || 'net';
          throw e;
        }
        return { status: r.status, headers: r.headers || {}, body: r.body || '' };
      });
    }
    return {
      get: function (u, h) { return req('GET', u, h); },
      post: function (u, h, d) { return req('POST', u, h, d); },
      put: function (u, h, d) { return req('PUT', u, h, d); },
      patch: function (u, h, d) { return req('PATCH', u, h, d); },
      delete: function (u, h) { return req('DELETE', u, h); },
      sendRequest: function (m, u, h, d) { return req(String(m || 'GET').toUpperCase(), u, h, d); },
      fetchBytes: function (m, u, h, d) { return req(String(m || 'GET').toUpperCase(), u, h, d, true); },
      setCookies: function (url, list) {
        return callHost('netCookies', { instanceId: instanceId, op: 'set', url: url, list: list || [] });
      },
      getCookies: function (url) {
        return callHost('netCookies', { instanceId: instanceId, op: 'get', url: url }).then(function (r) { return (r && r.cookies) || []; });
      },
      deleteCookies: function () {
        return callHost('netCookies', { instanceId: instanceId, op: 'delete' });
      }
    };
  }

  function makeGlobals(net) {
    function sendMessage(msg) {
      msg = msg || {};
      if (msg.method === 'random') {
        var lo = Number(msg.min) || 0, hi = Number(msg.max) || 0;
        if (String(msg.type) === 'double') return lo + Math.random() * (hi - lo);
        return Math.floor(lo + Math.random() * (hi - lo + 1));
      }
      if (msg.method === 'uuid') {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
          var r = Math.random() * 16 | 0;
          return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
        });
      }
      if (msg.method === 'http') {
        if (msg.bytes) {
          return net.fetchBytes(msg.http_method || 'GET', msg.url, msg.headers, msg.data).then(function (r) {
            var u8 = r.body instanceof Uint8Array ? r.body : OE.toBytes(r.body);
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
        return callHost('clipboard', { op: 'set', text: String(t || '') }).catch(function () {});
      },
      getClipboard: function () {
        return callHost('clipboard', { op: 'get' }).then(function (r) { return (r && r.text) || ''; }).catch(function () { return ''; });
      }
    };
  }

  function makeUiBridge() {
    return {
      showMessage: function (m) { return callHost('ui', { action: 'showMessage', text: String(m || '') }).catch(function () {}); },
      showDialog: function (t, c) { return callHost('ui', { action: 'showDialog', title: String(t || ''), content: String(c || '') }).catch(function () {}); },
      launchUrl: function (u) { return callHost('ui', { action: 'launchUrl', url: String(u || '') }).catch(function () {}); },
      showLoading: function () { return 1; },
      cancelLoading: function () {},
      showInputDialog: function (title, validator, image) {
        return callHost('ui', {
          action: 'showInputDialog', title: String(title || '输入'),
          validator: pack(validator, 0, null, false, 0, new Set()),
          image: image ? pack(image, 0, null, false, 0, new Set()) : null,
        });
      },
      showSelectDialog: function (title, opts) {
        var list = Array.isArray(opts) ? opts.map(function (x) { return String(x); }) : [];
        return callHost('ui', { action: 'showSelectDialog', title: String(title || '选择'), opts: list });
      }
    };
  }

  function stateOf(ctx) {
    return { instanceId: ctx.instanceId, isLogged: safeIsLogged(ctx.inst), settings: ctx.settings, initErr: ctx.initErr || '' };
  }

  function replyHost(id, ok, result, err, state, onlineReason) {
    port.postMessage({
      kind: 'resp', id: id, ok: ok, result: result,
      error: err || '', onlineReason: onlineReason || '',
      state: state || null,
    });
  }

  function handleCreateInstance(msg) {
    var params = msg.params || {};
    var instanceId = params.instanceId;
    var key = String(params.key || '');
    var js = String(params.js || '');
    var meta = params.meta || {};
    var store = params.store || {};
    var ctx = {
      instanceId: instanceId, key: key, store: store, settings: {},
      inst: null, saveTimer: null, initErr: '',
    };
    try {
      var net = makeNetBridge(instanceId);
      var api = {
        Network: net,
        HtmlDocument: OE.HtmlDocument,
        Cookie: OE.Cookie,
        Convert: OE.Convert,
        Comic: Comic,
        ComicDetails: ComicDetails,
        Comment: Comment,
        ImageLoadingConfig: ImageLoadingConfig,
        ComicSource: ComicSource,
        APP: { version: '2.5.15', locale: 'zh_CN', platform: 'windows' },
        UI: makeUiBridge(),
        console: { log: function () {}, warn: function () {}, error: function () {} },
        fetch: function (u, o) {
          o = o || {};
          return net.sendRequest(o.method || 'GET', u, o.headers, o.body).then(function (r) {
            return {
              ok: r.status >= 200 && r.status < 300, status: r.status, statusText: '',
              headers: r.headers,
              text: function () { return Promise.resolve(r.body); },
              json: function () { return Promise.resolve(JSON.parse(r.body)); },
              arrayBuffer: function () {
                var u8 = OE.toBytes(r.body);
                return Promise.resolve(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
              },
            };
          });
        },
      };
      var g = makeGlobals(net);
      Object.keys(g).forEach(function (k) { api[k] = g[k]; });
      var names = Object.keys(api);
      var args = names.map(function (n) { return api[n]; });
      var clsName = extractClsName(js, meta);
      if (!clsName) throw new Error('这份源里找不到 ComicSource 类定义');

      var factory = compileSourceFactory(key, names, clsName, js);
      var Cls = factory.apply(null, args);
      if (!Cls) throw new Error('这份源里没有 ' + clsName + '，装的时候可能认错了');
      var inst = new Cls();
      ctx.inst = inst;

      var schema = inst.settings || {};
      var mine = (store.__settings && typeof store.__settings === 'object') ? store.__settings : {};
      Object.keys(schema).forEach(function (k) {
        if (k in mine) { ctx.settings[k] = mine[k]; return; }
        var d = schema[k] || {};
        if ('default' in d) ctx.settings[k] = d.default;
        else if (d.options && d.options.length) ctx.settings[k] = (d.options[0] && typeof d.options[0] === 'object') ? d.options[0].value : d.options[0];
      });
      if (!('base_url' in ctx.settings) && inst.constructor && inst.constructor.defaultApiUrl) {
        ctx.settings.base_url = inst.constructor.defaultApiUrl;
      }

      inst.loadData = function (k) { return ctx.store[k]; };
      inst.saveData = function (k, v) { ctx.store[k] = v; scheduleSave(ctx); };
      inst.deleteData = function (k) { delete ctx.store[k]; scheduleSave(ctx); };
      inst.loadSetting = function (k) { return (k in ctx.settings) ? ctx.settings[k] : undefined; };
      inst.saveSetting = function (k, v) {
        ctx.settings[k] = v; ctx.store.__settings = ctx.settings; scheduleSave(ctx);
      };

      try {
        var Ctor = inst.constructor;
        if (typeof inst.overwriteApiDomains === 'function' && Ctor &&
            !(Ctor.apiDomains && Ctor.apiDomains.length) &&
            Ctor.fallbackServers && Ctor.fallbackServers.length) {
          inst.overwriteApiDomains(Ctor.fallbackServers.slice());
        }
      } catch (e) {}

      instances.set(instanceId, ctx);
      while (instances.size > 16) {
        var oldestId = instances.keys().next().value;
        dropInstance(oldestId);
      }
      var mirror = pack(inst, instanceId, null, true, 0, new Set());
      replyHost(msg.id, true, { mirror: mirror }, '', stateOf(ctx));
    } catch (e) {
      instances.delete(instanceId);
      replyHost(msg.id, false, null, (e && e.message) ? e.message : String(e));
    }
  }

  function dropInstance(instanceId) {
    var oldCtx = instances.get(instanceId);
    if (oldCtx && oldCtx.saveTimer) clearTimeout(oldCtx.saveTimer);
    instances.delete(instanceId);
    fnHandles.forEach(function (entry, hid) {
      if (entry.instanceId === instanceId) fnHandles.delete(hid);
    });
  }

  function handleCall(msg) {
    var method = msg.method;
    var params = msg.params || {};
    if (method === 'createInstance') { handleCreateInstance(msg); return; }

    if (method === 'callFn') {
      var entry = fnHandles.get(params.handle);
      if (!entry) { replyHost(msg.id, false, null, '源方法句柄已失效'); return; }
      var ctxFn = instances.get(entry.instanceId) || null;
      var args = Array.isArray(params.args) ? params.args : [];
      Promise.resolve()
        .then(function () { return entry.fn.apply(entry.thisArg, args); })
        .then(function (result) {
          var packed = pack(result, entry.instanceId, undefined, false, 0, new Set());
          replyHost(msg.id, true, packed, '', ctxFn ? stateOf(ctxFn) : null);
        })
        .catch(function (err) {
          replyHost(msg.id, false, null, (err && err.message) ? err.message : String(err), ctxFn ? stateOf(ctxFn) : null, (err && err.onlineReason) || '');
        });
      return;
    }

    var ctx = instances.get(params.instanceId);
    if (method === 'initInstance') {
      if (!ctx) { replyHost(msg.id, false, null, '实例不存在'); return; }
      var job = Promise.resolve();
      if (typeof ctx.inst.init === 'function') {
        try { job = Promise.resolve(ctx.inst.init()).catch(function (e) { ctx.initErr = (e && e.message) ? e.message : String(e); }); }
        catch (e) { ctx.initErr = (e && e.message) ? e.message : String(e); }
      }
      job.then(function () { replyHost(msg.id, true, true, '', stateOf(ctx)); });
      return;
    }
    if (method === 'flushInstance') {
      if (!ctx) { replyHost(msg.id, true, true, ''); return; }
      if (ctx.saveTimer) { clearTimeout(ctx.saveTimer); ctx.saveTimer = null; }
      persistNow(ctx).then(function () { replyHost(msg.id, true, true, '', stateOf(ctx)); })
        .catch(function (e) { replyHost(msg.id, false, null, String(e && e.message || e), stateOf(ctx)); });
      return;
    }
    if (method === 'disposeInstance') {
      dropInstance(params.instanceId);
      replyHost(msg.id, true, true, '');
      return;
    }
    replyHost(msg.id, false, null, '未知沙箱调用：' + String(method));
  }

  function handleNotify(params) {
    var p = params || {};
    var ctx = instances.get(p.instanceId);
    if (!ctx) return;
    if (p.type === 'cookiesSync') {
      ctx.store.__cookies = Array.isArray(p.cookies) ? p.cookies : [];
      scheduleSave(ctx);
    } else if (p.type === 'saveData') {
      ctx.store[p.key] = p.value;
      scheduleSave(ctx);
    } else if (p.type === 'deleteData') {
      delete ctx.store[p.key];
      scheduleSave(ctx);
    } else if (p.type === 'saveSetting') {
      ctx.settings[p.key] = p.value;
      ctx.store.__settings = ctx.settings;
      scheduleSave(ctx);
    }
  }

  window.addEventListener('message', function (ev) {
    if (port) return;
    if (ev.source !== window.parent) return;
    if (!ev.data || ev.data.type !== '__mhOnlineSandboxInit') return;
    if (!ev.ports || !ev.ports[0]) return;
    port = ev.ports[0];
    port.onmessage = function (mev) {
      var msg = mev.data || {};
      if (msg.kind === 'call') { handleCall(msg); return; }
      if (msg.kind === 'notify') { handleNotify(msg.params); return; }
      if (msg.kind === 'resp' && pendingHostCalls.has(msg.id)) {
        var job = pendingHostCalls.get(msg.id);
        pendingHostCalls.delete(msg.id);
        if (msg.ok) job.resolve(msg.result);
        else job.reject(new Error(msg.error || '宿主请求失败'));
      }
    };
    if (port.start) port.start();
    port.postMessage({ kind: 'ready' });
  });
};
