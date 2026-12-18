/**
 * Same-origin CORS/Referer proxy bridge for online manga & anime sources.
 * Routes third-party requests through Cloudflare Pages Function (/api/proxy),
 * so online sources work out of the box without any browser extension.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var ORIG_FETCH = typeof root.fetch === 'function' ? root.fetch.bind(root) : null;

  // Public hosts that are directly reachable without CORS/GFW blocks.
  // api.bgm.tv and api.mangadex.org are blocked in mainland China without VPN,
  // so they must route through same-origin /api/proxy rather than hanging on direct fetch.
  var DIRECT_CORS_HOSTS = {};

  function canDirectFetch(url, headers) {
    try {
      var u = new URL(url);
      if (!DIRECT_CORS_HOSTS[u.hostname.toLowerCase()]) return false;
      var keys = Object.keys(headers || {});
      for (var i = 0; i < keys.length; i += 1) {
        var lk = keys[i].toLowerCase();
        if (lk === 'referer' || lk === 'cookie' || lk === 'user-agent' || lk === 'origin') return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  var EXT_PING = 'MANGANEST_EXT_PING';
  var EXT_PONG = 'MANGANEST_EXT_PONG';
  var EXT_REQ = 'MANGANEST_EXT_FETCH_REQ';
  var EXT_RES = 'MANGANEST_EXT_FETCH_RES';

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function OnlineBridge() {
    this.available = true;
    this.extAvailable = false;
    this.version = 'proxy';
    this.seq = 0;
    this.pending = new Map();
    this.inflight = new Map();
    this.resCache = new Map();
    var self = this;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', function (ev) {
        if (ev.source !== window || !ev.data || typeof ev.data !== 'object') return;
        if (ev.data.type === EXT_PONG) {
          self.extAvailable = true;
          self.version = 'ext-' + String(ev.data.version || '1.0');
          return;
        }
        if (ev.data.type === EXT_RES && ev.data.id) {
          var job = self.pending.get(ev.data.id);
          if (!job) return;
          self.pending.delete(ev.data.id);
          clearTimeout(job.timer);
          if (ev.data.error) job.reject(new Error(ev.data.error));
          else job.resolve(ev.data.payload);
        }
      });
      try { window.postMessage({ type: EXT_PING }, window.location.origin); } catch (e) { }
    }
  }

  OnlineBridge.prototype.onChange = function () { };
  OnlineBridge.prototype.probe = function () { return Promise.resolve(true); };

  OnlineBridge.prototype.extFetch = function (req, timeoutMs) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var id = 'mn_' + (++self.seq) + '_' + Date.now();
      var timer = setTimeout(function () {
        self.pending.delete(id);
        reject(new Error('扩展请求超时'));
      }, timeoutMs || 20000);
      self.pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      window.postMessage({ type: EXT_REQ, id: id, request: req }, window.location.origin);
    });
  };

  /**
   * Executes an HTTP request on behalf of an online source.
   * Returns `{ ok, status, headers, text, url, bytes? }`.
   */
  OnlineBridge.prototype.request = async function (spec) {
    var url = String((spec && spec.url) || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, status: 0, error: '无效的请求地址：' + url, text: '', headers: {} };
    }
    if (!ORIG_FETCH) {
      return { ok: false, status: 0, error: '当前环境不支持网络请求', text: '', headers: {} };
    }
    var method = String((spec && spec.method) || 'GET').toUpperCase();
    var headers = Object.assign({}, (spec && spec.headers) || {});
    var body = spec && spec.body !== undefined ? spec.body : undefined;
    var responseType = (spec && spec.responseType) || 'text';

    /* 只缓存“公开安全头”的 GET：带自定义鉴权/会话头（x-*、token、source、
       deviceinfo、cookie、authorization 等）的请求绝不进内存缓存，避免串用户。 */
    var SAFE_HDR = { accept: 1, 'accept-language': 1, referer: 1, 'user-agent': 1, 'content-type': 1 };
    var hdrNames = Object.keys(headers).map(function (k) { return k.toLowerCase(); }).sort();
    var safeHdr = hdrNames.every(function (k) { return !!SAFE_HDR[k]; });
    var canCacheGet = method === 'GET' && responseType === 'text' && spec && spec.cache !== false && safeHdr;
    var reqKey = '';
    if (canCacheGet) {
      var hdrSig = hdrNames.map(function (k) {
        var rawK = Object.keys(headers).find(function (x) { return x.toLowerCase() === k; });
        return k + '=' + String(headers[rawK] || '').trim();
      }).join('&');
      reqKey = url + '|' + hdrSig;
    }
    if (reqKey) {
      var hit = this.resCache.get(reqKey);
      if (hit && (Date.now() - hit.ts) < 90000) {
        return Object.assign({}, hit.val);
      }
      if (hit) this.resCache.delete(reqKey);
      if (this.inflight.has(reqKey)) {
        return this.inflight.get(reqKey).then(function (r) { return Object.assign({}, r); });
      }
    }

    var self = this;
    var execPromise = (async function () {

    // Direct fetch for CORS-native public APIs (e.g. api.bgm.tv, api.mangadex.org)
    if (canDirectFetch(url, headers)) {
      try {
        var directInit = { method: method, headers: headers };
        if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
          directInit.body = typeof body === 'string' ? body : JSON.stringify(body);
        }
        var dres = await ORIG_FETCH(url, directInit);
        var dHeaders = {};
        dres.headers.forEach(function (v, k) { dHeaders[k] = v; });
        if (responseType === 'binary') {
          return {
            ok: dres.ok,
            status: dres.status,
            headers: dHeaders,
            contentType: dres.headers.get('content-type') || 'application/octet-stream',
            bytes: new Uint8Array(await dres.arrayBuffer()),
            url: dres.url || url,
          };
        }
        var dText = await dres.text();
        return {
          ok: dres.ok,
          status: dres.status,
          headers: dHeaders,
          text: dText,
          body: dText,
          url: dres.url || url,
        };
      } catch (e) {
        // Fall through to same-origin /api/proxy
      }
    }

    // Prefer local browser extension when installed (zero proxy quota, user's own IP)
    if (self.extAvailable) {
      try {
        var payload = await self.extFetch({
          url: url,
          method: method,
          headers: headers,
          body: body,
          responseType: responseType === 'binary' ? 'base64' : 'text',
        }, Number(spec && spec.timeoutMs) || 20000);
        if (!payload || typeof payload.status !== 'number') {
          throw new Error('扩展响应格式无效');
        }
        if (responseType === 'binary') {
          var eb = payload.base64 ? b64ToBytes(payload.base64) : new Uint8Array(0);
          return {
            ok: !!payload.ok,
            status: payload.status,
            headers: payload.headers || {},
            contentType: payload.contentType || 'application/octet-stream',
            bytes: eb,
            url: payload.url || url,
          };
        }
        return {
          ok: !!payload.ok,
          status: payload.status,
          headers: payload.headers || {},
          text: payload.text || '',
          body: payload.text || '',
          url: payload.url || url,
        };
      } catch (e) {
        // Fall back to same-origin /api/proxy
      }
    }

    // Same-origin Cloudflare Pages Function proxy (/api/proxy) with fail-fast timeout
    var timeoutMs = Number(spec && spec.timeoutMs) || 12000;
    var ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ac ? setTimeout(function () { try { ac.abort(); } catch (e) { } }, timeoutMs) : 0;
    try {
      var res = await ORIG_FETCH('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        signal: ac ? ac.signal : undefined,
        body: JSON.stringify({
          url: url,
          method: method,
          headers: headers,
          body: body,
          responseType: responseType === 'binary' ? 'binary' : 'text',
        }),
      });

      if (responseType === 'binary') {
        var okFlag = res.headers.get('x-proxy-ok') !== '0' && res.ok;
        var st = Number(res.headers.get('x-proxy-status')) || res.status;
        var bytes = new Uint8Array(await res.arrayBuffer());
        return {
          ok: okFlag,
          status: st,
          headers: {},
          contentType: res.headers.get('content-type') || 'application/octet-stream',
          bytes: bytes,
          url: res.headers.get('x-proxy-url') || url,
        };
      }

      var data = await res.json();
      return {
        ok: !!(data && data.ok),
        status: (data && data.status) || res.status,
        headers: (data && data.headers) || {},
        text: (data && data.text) || '',
        body: (data && data.text) || '',
        url: (data && data.url) || url,
        error: data && data.error ? data.error : undefined,
      };
    } catch (e) {
      return {
        ok: false,
        status: 0,
        error: '在线源请求失败：' + String((e && e.message) || e),
        text: '',
        headers: {},
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
    })();

    if (!reqKey) return execPromise;
    this.inflight.set(reqKey, execPromise);
    try {
      var result = await execPromise;
      if (result && result.ok && result.status >= 200 && result.status < 300) {
        if (self.resCache.size >= 80) {
          var firstKey = self.resCache.keys().next().value;
          if (firstKey !== undefined) self.resCache.delete(firstKey);
        }
        self.resCache.set(reqKey, { ts: Date.now(), val: Object.assign({}, result) });
      }
      return result;
    } finally {
      this.inflight.delete(reqKey);
    }
  };

  OnlineBridge.prototype.fetchBlob = async function (url, headers) {
    var r = await this.request({ url: url, method: 'GET', headers: headers || {}, responseType: 'binary' });
    if (!r.ok || !r.bytes || !r.bytes.byteLength) {
      throw new Error(r.error || ('HTTP ' + r.status));
    }
    return new Blob([r.bytes], { type: r.contentType || 'image/jpeg' });
  };

  MHWEB.onlineBridge = new OnlineBridge();
  MHWEB.origFetch = ORIG_FETCH;
})(typeof globalThis !== 'undefined' ? globalThis : window);
