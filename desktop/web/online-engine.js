/* 在线源执行引擎：同步哈希 / Cookie / 宿主网络 / DOM 适配。
 * 从 online-src.js 拆出；这里只做纯计算与协议适配，不碰界面状态。
 * 全局名保持 ONLINE_ENGINE，online-src.js 用别名接回，下游无需改调用。
 */
window.ONLINE_ENGINE_FACTORY = function () {
  'use strict';

  // ================= 编码小工具 =================
  function utf8(str) { return new TextEncoder().encode(str); }

  /* 源的入参三种都见过：Uint8Array / ArrayBuffer / 字符串。
     ccc 的 `onResponse(buffer)` 给的是 **ArrayBuffer** —— 直接丢进 AES 里，
     `data.length` 是 undefined，报"密文长度不是 16 的倍数"，看起来像密钥错了。 */
  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (v && v.buffer instanceof ArrayBuffer) {
      return new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength || 0);
    }
    return utf8(String(v == null ? '' : v));
  }

  function decodeUtf8(u8) { return new TextDecoder('utf-8').decode(u8); }

  function hexOf(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) s += ('0' + u8[i].toString(16)).slice(-2);
    return s;
  }

  function b64encode(u8) {
    var s = '';
    for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }

  function b64decode(str) {
    /* 别假设源给的一定是纯 base64：jm 的接口回文里带 BOM / 换行，
       atob 一看到非 Latin1 字符就整个炸掉。URL-safe 的 -_ 也顺手换成 +/。 */
    var s = String(str).replace(/[\r\n\t\f\v \uFEFF]/g, '')
      .replace(/[^\x00-\x7F]/g, '')
      .replace(/-/g, '+').replace(/_/g, '/');
    var bin = atob(s);
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  // ================= Cookie（按源分开存） =================
  var fast = false;      // 排查模式：每次请求 5 秒就掐，别让墙掉的站拖死整轮扫描
  var jar = {};

  function jarOf(key) { return jar[key] || (jar[key] = []); }

  function exportCookies(key) {
    return jarOf(key).map(function (c) {
      return { name: c.name, value: c.value, domain: c.domain || '' };
    });
  }

  function importCookies(key, list) {
    if (!Array.isArray(list)) return;
    jar[key] = list.filter(function (c) { return c && c.name; }).map(function (c) {
      return { name: String(c.name), value: String(c.value == null ? '' : c.value), domain: String(c.domain || '') };
    });
  }

  function cookieHeader(key, url) {
    var rows = jarOf(key);
    if (!rows.length) return '';
    var host;
    try { host = new URL(url).hostname; } catch (e) { return ''; }
    return rows.filter(function (c) {
      return !c.domain || host === c.domain || host.endsWith('.' + c.domain);
    }).map(function (c) { return c.name + '=' + c.value; }).join('; ');
  }

  /* 源站拦人的几类原因。后端 online._why() 判，这里只负责说人话。 */
  var WHY = {
    cf: '这个源要过 Cloudflare 人机验证 —— 官方 App 内置浏览器能过，桌面这版过不去',
    login: '这个源要先登录才有内容',
    deny: '源站拒绝了这次请求（可能要登录，或者只对特定地区的 IP 开放）',
    limit: '被源站限流了，过一会儿再试',
    server: '源站抽风了（5xx）—— 已经自动重试过一次，过一会儿再点',
    net: '连不上源站（已经自动重试过一次）'
  };

  function parseSetCookies(srcKey, url, rawHdr, onCookiesChange) {
    if (!rawHdr) return;
    var rows = jarOf(srcKey);
    var host = '';
    try { host = new URL(url).hostname; } catch (e) {}
    var lines = String(rawHdr).split('\n');
    var changed = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var parts = line.split(';');
      var kv = parts[0].trim();
      var eq = kv.indexOf('=');
      if (eq <= 0) continue;
      var name = kv.slice(0, eq).trim();
      var val = kv.slice(eq + 1).trim();
      if (!name || /^(path|expires|domain|max-age)$/i.test(name)) continue;
      var dom = host;
      var remove = !val;
      for (var j = 1; j < parts.length; j++) {
        var p = parts[j].trim();
        var peq = p.indexOf('=');
        if (peq <= 0) continue;
        var ak = p.slice(0, peq).trim().toLowerCase();
        var av = p.slice(peq + 1).trim();
        if (ak === 'domain' && av) dom = av.replace(/^\./, '').toLowerCase();
        else if (ak === 'max-age' && Number(av) <= 0) remove = true;
      }
      var idx = rows.findIndex(function (r) { return r.name === name && r.domain === dom; });
      if (remove) {
        if (idx >= 0) { rows.splice(idx, 1); changed = true; }
      } else {
        var item = { name: name, value: val, domain: dom };
        if (idx >= 0) rows[idx] = item;
        else rows.push(item);
        changed = true;
      }
    }
    if (changed && typeof onCookiesChange === 'function') onCookiesChange(exportCookies(srcKey));
  }

  // ================= 宿主 API（注入给源脚本） =================
  function makeNetwork(srcKey, onCookiesChange) {
    var netObj = null;
    function send(method, url, headers, data, opts) {
      opts = opts || {};
      var h = {};
      Object.keys(headers || {}).forEach(function (k) {
        if (headers[k] != null) h[k] = String(headers[k]);
      });
      var ck = cookieHeader(srcKey, url);
      if (ck && !h.Cookie && !h.cookie) h.Cookie = ck;
      var body = data;
      if (body !== undefined && body !== null && typeof body !== 'string') {
        if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
          body = decodeUtf8(body instanceof ArrayBuffer ? new Uint8Array(body) : body);
        } else {
          body = JSON.stringify(body);
          if (!Object.keys(h).some(function (k) { return k.toLowerCase() === 'content-type'; })) {
            h['Content-Type'] = 'application/json';
          }
        }
      }
      return post('/api/online/fetch', {
        url: url, method: method, headers: h, src: srcKey,
        timeout: fast ? 5 : null,
        bytes: !!opts.bytes,
        body: (body === undefined || body === null) ? null : body
      }).then(function (r) {
        if (!r || r.ok === false) {
          var netErr = new Error((r && r.error) || '请求失败');
          netErr.onlineReason = 'net';
          if (netObj) netObj.__lastFail = { status: 0, reason: 'net', url: url, at: Date.now() };
          throw netErr;
        }
        var respHeaders = r.headers || {};
        if (respHeaders['set-cookie']) {
          parseSetCookies(srcKey, r.final || url, respHeaders['set-cookie'], onCookiesChange);
        }
        if (r.reason && netObj) {
          netObj.__lastFail = { status: r.status, reason: r.reason, url: url, at: Date.now() };
        }
        if (opts.bytes) {
          var rawBytes = r.body_b64 ? b64decode(r.body_b64) : utf8(r.body || '');
          return { status: r.status, headers: respHeaders, body: rawBytes };
        }
        return { status: r.status, headers: respHeaders, body: r.body || '' };
      });
    }
    netObj = {
      __lastFail: null,
      get: function (u, h) { return send('GET', u, h); },
      post: function (u, h, d) { return send('POST', u, h, d); },
      put: function (u, h, d) { return send('PUT', u, h, d); },
      patch: function (u, h, d) { return send('PATCH', u, h, d); },
      delete: function (u, h) { return send('DELETE', u, h); },
      sendRequest: function (m, u, h, d) { return send(String(m).toUpperCase(), u, h, d); },
      fetchBytes: function (m, u, h, d) {
        return send(String(m || 'GET').toUpperCase(), u, h, d, { bytes: true });
      },
      setCookies: function (url, list) {
        var rows = jarOf(srcKey);
        var host = '';
        try { host = new URL(url).hostname; } catch (e) {}
        (list || []).forEach(function (c) {
          if (!c || !c.name) return;
          var dom = String(c.domain || host || '').replace(/^\./, '').toLowerCase();
          var name = String(c.name);
          var existing = rows.findIndex(function (r) { return r.name === name && r.domain === dom; });
          var item = { name: name, value: String(c.value == null ? '' : c.value), domain: dom };
          if (existing >= 0) rows[existing] = item;
          else rows.push(item);
        });
        if (typeof onCookiesChange === 'function') onCookiesChange(exportCookies(srcKey));
      },
      getCookies: function (url) {
        var ck = cookieHeader(srcKey, url);
        if (!ck) return [];
        return ck.split('; ').map(function (kv) {
          var i = kv.indexOf('=');
          return { name: kv.slice(0, i), value: kv.slice(i + 1) };
        });
      },
      deleteCookies: function () {
        jar[srcKey] = [];
        if (typeof onCookiesChange === 'function') onCookiesChange([]);
        if (typeof post === 'function') {
          post('/api/online/cookies/clear', { key: srcKey }).catch(function () {});
        }
      }
    };
    return netObj;
  }

  /* HtmlDocument：拿浏览器原生 DOMParser 实现 VeneraNext 那一套口径。
     ⚠ 口径差异（照文档抄的，别"改成更顺手的"）：
        .text 不是 textContent、.attributes["href"] 不是 getAttribute、
        querySelectorAll 返回**数组**（源脚本直接 .map）。 */
  function hdElement(node) {
    if (!node) return null;
    return {
      get text() { return node.textContent || ''; },
      get innerHTML() { return node.innerHTML || ''; },
      get attributes() {
        var o = {};
        for (var i = 0; i < node.attributes.length; i++) {
          o[node.attributes[i].name] = node.attributes[i].value;
        }
        return o;
      },
      get classNames() { return (node.getAttribute('class') || '').split(/\s+/).filter(Boolean); },
      get id() { return node.id || ''; },
      get localName() { return node.localName || node.tagName.toLowerCase(); },
      get children() { return Array.prototype.map.call(node.children, hdElement); },
      get nodes() { return Array.prototype.map.call(node.childNodes, hdNode); },
      get parent() { return node.parentElement ? hdElement(node.parentElement) : null; },
      get previousElementSibling() {
        var p = node.previousElementSibling; return p ? hdElement(p) : null;
      },
      get nextElementSibling() {
        var n = node.nextElementSibling; return n ? hdElement(n) : null;
      },
      querySelector: function (sel) { return hdElement(node.querySelector(sel)); },
      querySelectorAll: function (sel) {
        return Array.prototype.map.call(node.querySelectorAll(sel), hdElement);
      }
    };
  }

  function hdNode(node) {
    if (!node) return null;
    if (node.nodeType === 1) {
      var e = hdElement(node);
      e.type = 'element';
      e.toElement = function () { return hdElement(node); };
      return e;
    }
    return {
      text: node.textContent || '',
      type: 'text',
      toElement: function () { return null; }
    };
  }

  function HtmlDocument(html) {
    this.doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  }
  HtmlDocument.prototype.querySelector = function (sel) {
    return this.doc ? hdElement(this.doc.querySelector(sel)) : null;
  };
  HtmlDocument.prototype.querySelectorAll = function (sel) {
    if (!this.doc) return [];
    return Array.prototype.map.call(this.doc.querySelectorAll(sel), hdElement);
  };
  HtmlDocument.prototype.getElementById = function (id) {
    return this.doc ? hdElement(this.doc.getElementById(id)) : null;
  };
  HtmlDocument.prototype.dispose = function () { this.doc = null; };

  function Cookie(o) {
    o = o || {};
    this.name = o.name || '';
    this.value = o.value || '';
    this.domain = o.domain || '';
  }

  /* 同步哈希 / AES 已拆到 online-engine-crypto.js。 */
  var CRYPTO = window.ONLINE_ENGINE_CRYPTO(toBytes);
  var sha256 = CRYPTO.sha256, hmacSha256 = CRYPTO.hmacSha256, sha512 = CRYPTO.sha512;
  var md5 = CRYPTO.md5, aesEcbDecrypt = CRYPTO.aesEcbDecrypt, aesCbcDecrypt = CRYPTO.aesCbcDecrypt;

  var Convert = {
    encodeUtf8: function (s) { return utf8(String(s)); },
    decodeUtf8: function (b) { return decodeUtf8(toBytes(b)); },
    encodeBase64: function (b) { return b64encode(toBytes(b)); },
    decodeBase64: function (s) { return b64decode(String(s)); },
    encodeHexString: function (b) { return hexOf(toBytes(b)); },
    hexEncode: function (b) { return hexOf(toBytes(b)); },
    md5: function (v) { return md5(toBytes(v)); },
    sha256: function (v) { return sha256(toBytes(v)); },
    sha512: function (v) { return sha512(toBytes(v)); },
    decryptAesEcb: function (data, key) { return aesEcbDecrypt(data, key); },
    decryptAesCbc: function (data, key, iv) { return aesCbcDecrypt(data, key, iv); },
    encryptAesEcb: function () { throw new Error('这个源要 AES 加密，本版没实现'); },
    encryptAesCbc: function () { throw new Error('这个源要 AES-CBC 加密，本版没实现'); },
    /* 官方实现里 `isString: true` 走的是 `Digest.toString()` —— 那是**十六进制**，
       不是 base64。picacg 的签名一直 400 就是因为这个（服务端按 hex 校验）。 */
    hmacString: function (key, data, alg) {
      var a = String(alg || 'sha256').toLowerCase();
      if (a !== 'sha256') throw new Error('这个源要 hmac-' + alg + '，本版只带了 sha256');
      var k = toBytes(key);
      var d = toBytes(data);
      return hexOf(hmacSha256(k, d));
    },
    hmac: function (key, data) {
      return hmacSha256(toBytes(key), toBytes(data));
    }
  };

  function setFast(v) { fast = !!v; }

  return {
    WHY: WHY,
    makeNetwork: makeNetwork, HtmlDocument: HtmlDocument, Cookie: Cookie,
    Convert: Convert, sha256: sha256, sha512: sha512, hmacSha256: hmacSha256,
    md5: md5, hexOf: hexOf, aesEcbDecrypt: aesEcbDecrypt,
    aesCbcDecrypt: aesCbcDecrypt, utf8: utf8, toBytes: toBytes,
    decodeUtf8: decodeUtf8, b64encode: b64encode, b64decode: b64decode,
    setFast: setFast, exportCookies: exportCookies, importCookies: importCookies
  };
};
window.ONLINE_ENGINE = window.ONLINE_ENGINE_FACTORY();
