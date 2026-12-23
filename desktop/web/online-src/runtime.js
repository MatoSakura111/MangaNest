/** 在线源子模块：runtime.js — 宿主侧沙箱桥与 instantiate()。
 * 源脚本与 compute 一律在 `sandbox="allow-scripts"`（无 allow-same-origin）的独立 iframe 内执行，
 * 宿主只通过 MessagePort RPC 提供网络代发、KV 持久化与 UI 弹窗；本文件绝不 eval / Blob import 源脚本。
 */
window.MHONLINE_RUNTIME = function (O) {
  'use strict';

  var LOGIN_CREDS = ['token', 'refreshToken', 'uid', 'apiKey', 'account_token_0'];
  var sandboxPromise = null;
  var sbPort = null;
  var hostRpcSeq = 1;
  var pendingCalls = new Map();
  var hostInstances = new Map();
  var instSeq = 0;

  function syncHostState(st) {
    if (!st || !st.instanceId) return;
    var hc = hostInstances.get(st.instanceId);
    if (!hc) return;
    if (st.settings && typeof st.settings === 'object') {
      var sm = hc.settingsMirror;
      Object.keys(sm).forEach(function (k) { delete sm[k]; });
      Object.keys(st.settings).forEach(function (k) { sm[k] = st.settings[k]; });
    }
    if (hc.proxyRef) {
      if ('isLogged' in st) hc.proxyRef.isLogged = !!st.isLogged;
      if (st.initErr) hc.proxyRef.__initErr = st.initErr;
    }
  }

  function unpackFromSandbox(v) {
    if (v === null || v === undefined) return null;
    if (window.ArrayBuffer.isView(v) || v instanceof window.ArrayBuffer || v instanceof Blob) return v;
    var t = typeof v;
    if (t !== 'object') return v;
    if (typeof v.__mhFn === 'number') {
      var hid = v.__mhFn;
      var f = function () {
        var args = Array.prototype.slice.call(arguments);
        return callSandbox('callFn', { handle: hid, args: args });
      };
      try {
        Object.defineProperty(f, 'length', { value: Number(v.arity) || 0, configurable: true });
      } catch (e) {}
      return f;
    }
    if (typeof v.__mhDate === 'number') return new Date(v.__mhDate);
    if (Array.isArray(v)) return v.map(unpackFromSandbox);
    var out = {};
    Object.keys(v).forEach(function (k) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') return;
      out[k] = unpackFromSandbox(v[k]);
    });
    return out;
  }

  function callSandbox(method, params, timeoutMs) {
    if (!sbPort) return Promise.reject(new Error('源沙箱尚未就绪'));
    var id = hostRpcSeq++;
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        if (!pendingCalls.has(id)) return;
        pendingCalls.delete(id);
        reject(new Error('源沙箱调用超时（' + String(method) + '）'));
      }, timeoutMs || 120000);
      pendingCalls.set(id, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      sbPort.postMessage({ kind: 'call', id: id, method: method, params: params || {} });
    });
  }

  function postToSandbox(params) {
    if (sbPort) sbPort.postMessage({ kind: 'notify', params: params });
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
        function showErr(msg) {
          if (errEl) { errEl.textContent = String(msg); errEl.hidden = false; }
        }
        function submit() {
          var v = inp ? inp.value : '';
          if (typeof validator !== 'function') { close(v); return; }
          Promise.resolve().then(function () { return validator(v); }).then(function (msg) {
            if (done) return;
            if (msg) { showErr(msg); return; }
            close(v);
          }).catch(function (e) {
            if (!done) showErr(String((e && e.message) || e));
          });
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
      showMessage: function (m) { toast(String(m), 3200); return true; },
      showDialog: function (t, c) { toast(String(t || '') + (c ? '：' + c : ''), 5000); return true; },
      launchUrl: function (u) {
        if (!/^https?:\/\//i.test(String(u || ''))) return false;
        openExternal(u);
        return true;
      },
      showInputDialog: openModalInput,
      showSelectDialog: openModalSelect
    };
  }

  var uiImpl = null;

  async function handleHostMethod(method, p) {
    p = p || {};
    if (method === 'netHttp') {
      var hc = hostInstances.get(p.instanceId);
      if (!hc || !hc.netObj) return { ok: false, error: '源实例已释放', onlineReason: 'net' };
      var net = hc.netObj;
      try {
        var r = p.bytes
          ? await net.fetchBytes(p.method, p.url, p.headers, p.data)
          : await net.sendRequest(p.method, p.url, p.headers, p.data);
        return { ok: true, status: r.status, headers: r.headers || {}, body: r.body };
      } catch (err) {
        return {
          ok: false,
          error: String((err && err.message) || err || '请求失败'),
          onlineReason: (err && err.onlineReason) || (net.__lastFail && net.__lastFail.reason) || 'net',
        };
      }
    }
    if (method === 'netCookies') {
      var hc2 = hostInstances.get(p.instanceId);
      if (!hc2 || !hc2.netObj) return { cookies: [] };
      if (p.op === 'get') return { cookies: hc2.netObj.getCookies(p.url) || [] };
      if (p.op === 'set') { hc2.netObj.setCookies(p.url, p.list || []); return { ok: true }; }
      hc2.netObj.deleteCookies();
      return { ok: true };
    }
    if (method === 'persistData') {
      var k = String(p.key || '');
      if (!k) throw new Error('缺少源 key，拒绝写入空键 KV');
      var savedRes = await post('/api/online/data', { key: k, data: (p.data && typeof p.data === 'object') ? p.data : {} });
      if (savedRes && savedRes.ok === false) throw new Error(savedRes.error || '源数据保存失败');
      return { ok: true };
    }
    if (method === 'ui') {
      if (!uiImpl) uiImpl = makeUI();
      if (p.action === 'showMessage') return uiImpl.showMessage(p.text);
      if (p.action === 'showDialog') return uiImpl.showDialog(p.title, p.content);
      if (p.action === 'launchUrl') return uiImpl.launchUrl(p.url);
      if (p.action === 'showInputDialog') {
        return await uiImpl.showInputDialog(p.title, unpackFromSandbox(p.validator), p.image || null);
      }
      if (p.action === 'showSelectDialog') return await uiImpl.showSelectDialog(p.title, p.opts || []);
      return null;
    }
    if (method === 'clipboard') {
      try {
        if (p.op === 'set') { await navigator.clipboard.writeText(String(p.text || '')); return { ok: true }; }
        return { text: await navigator.clipboard.readText() };
      } catch (e) { return { ok: false, text: '' }; }
    }
    throw new Error('未知宿主 RPC：' + String(method));
  }

  function buildSandboxSrcdoc() {
    var engineFactory = String(window.ONLINE_ENGINE_FACTORY || '');
    var cryptoFactory = String(window.ONLINE_ENGINE_CRYPTO || '');
    var mainFn = String(window.MHONLINE_SANDBOX_MAIN || '');
    if (!engineFactory || !mainFn || typeof window.MHONLINE_SANDBOX_MAIN !== 'function') {
      throw new Error('沙箱运行时组件未加载（online-engine.js / online-src/sandbox.js）');
    }
    function safeScript(s) { return s.replace(/<\/script/gi, '<\\/script'); }
    var csp = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; form-action 'none'";
    return '<!doctype html><html><head><meta charset="utf-8">'
      + '<meta http-equiv="Content-Security-Policy" content="' + csp + '">'
      + '</head><body>'
      + '<script>window.ONLINE_ENGINE_CRYPTO=(' + safeScript(cryptoFactory) + ');window.ONLINE_ENGINE=(' + safeScript(engineFactory) + ')();</script>'
      + '<script>(' + safeScript(mainFn) + ')();</script>'
      + '</body></html>';
  }

  function ensureSandbox() {
    if (sandboxPromise) return sandboxPromise;
    sandboxPromise = new Promise(function (resolve, reject) {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;border:0;visibility:hidden;';
      var settled = false;
      var bootTimer = setTimeout(function () {
        if (settled) return;
        settled = true;
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        sandboxPromise = null;
        reject(new Error('源沙箱启动超时'));
      }, 12000);

      iframe.onload = function () {
        if (settled || !iframe.contentWindow) return;
        var channel = new window.MessageChannel();
        var port1 = channel.port1;
        var readyReceived = false;

        port1.onmessage = function (ev) {
          var msg = ev.data || {};
          if (msg.kind === 'ready') {
            if (readyReceived || settled) return;
            readyReceived = true;
            settled = true;
            clearTimeout(bootTimer);
            sbPort = port1;
            resolve(port1);
            return;
          }
          if (msg.kind === 'resp') {
            if (msg.state) syncHostState(msg.state);
            var job = pendingCalls.get(msg.id);
            if (!job) return;
            pendingCalls.delete(msg.id);
            if (msg.ok) job.resolve(msg.result);
            else {
              var err = new Error(msg.error || '沙箱调用失败');
              if (msg.onlineReason) err.onlineReason = msg.onlineReason;
              job.reject(err);
            }
            return;
          }
          if (msg.kind === 'call') {
            handleHostMethod(msg.method, msg.params || {}).then(function (res) {
              port1.postMessage({ kind: 'resp', id: msg.id, ok: true, result: res });
            }).catch(function (err) {
              port1.postMessage({
                kind: 'resp', id: msg.id, ok: false,
                error: String((err && err.message) || err),
              });
            });
          }
        };
        if (port1.start) port1.start();
        iframe.contentWindow.postMessage({ type: '__mhOnlineSandboxInit' }, '*', [channel.port2]);
      };
      iframe.srcdoc = buildSandboxSrcdoc();
      document.body.appendChild(iframe);
    });
    return sandboxPromise;
  }

  // ================= 实例化源（宿主侧 RPC 代理实例） =================
  async function instantiate(key, js, meta, saved) {
    await ensureSandbox();
    var srcKey = String(key || '');

    var instanceId = 'oninst_' + (++instSeq) + '_' + Date.now().toString(36);
    var storeMirror = Object.assign({}, (saved && typeof saved === 'object') ? saved : {});
    if (O.OE.importCookies && Array.isArray(storeMirror.__cookies)) {
      O.OE.importCookies(srcKey, storeMirror.__cookies);
    }
    var settingsMirror = {};
    var netObj = O.makeNetwork(srcKey, function (cookies) {
      postToSandbox({ type: 'cookiesSync', instanceId: instanceId, cookies: cookies });
    });
    var hostCtx = {
      key: srcKey, netObj: netObj, storeMirror: storeMirror,
      settingsMirror: settingsMirror, proxyRef: null,
    };
    hostInstances.set(instanceId, hostCtx);

    var res;
    try {
      res = await callSandbox('createInstance', {
        instanceId: instanceId, key: srcKey, js: String(js || ''), meta: meta || {}, store: storeMirror,
      }, 30000);
    } catch (e) {
      hostInstances.delete(instanceId);
      throw e;
    }

    var proxy = unpackFromSandbox(res.mirror);
    if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy)) proxy = {};
    hostCtx.proxyRef = proxy;

    proxy.loadData = function (k) { return storeMirror[k]; };
    proxy.saveData = function (k, v) {
      storeMirror[k] = v;
      postToSandbox({ type: 'saveData', instanceId: instanceId, key: k, value: v });
    };
    proxy.deleteData = function (k) {
      delete storeMirror[k];
      postToSandbox({ type: 'deleteData', instanceId: instanceId, key: k });
    };
    proxy.loadSetting = function (k) {
      return Object.prototype.hasOwnProperty.call(settingsMirror, k) ? settingsMirror[k] : undefined;
    };
    proxy.saveSetting = function (k, v) {
      settingsMirror[k] = v;
      postToSandbox({ type: 'saveSetting', instanceId: instanceId, key: k, value: v });
    };
    proxy.__flush = function () {
      return callSandbox('flushInstance', { instanceId: instanceId });
    };
    proxy.__net = netObj;
    if (res.state) syncHostState(res.state);
    proxy.__initJob = callSandbox('initInstance', { instanceId: instanceId }, 60000).catch(function () {});

    return proxy;
  }

  return {
    LOGIN_CREDS: LOGIN_CREDS,
    instantiate: instantiate,
    _sandboxForTest: {
      ensureSandbox: ensureSandbox,
      callSandbox: callSandbox,
      closeSandbox: function () {
        try { if (sbPort) sbPort.close(); } catch (e) {}
        sbPort = null;
        sandboxPromise = null;
      }
    }
  };
};
