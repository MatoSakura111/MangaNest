/* 在线源执行引擎：同步哈希 / Cookie / 宿主网络 / DOM 适配。
 * 从 online-src.js 拆出；这里只做纯计算与协议适配，不碰界面状态。
 * 全局名保持 ONLINE_ENGINE，online-src.js 用别名接回，下游无需改调用。
 */
window.ONLINE_ENGINE = (function () {
  'use strict';

  // ================= 同步 SHA-256 / HMAC =================
  /* 源的 `Convert.hmacString` 是**同步**调用的（有的写在 getter 里），
     WebCrypto 只有异步版，所以这里必须自己带一份。拷贝漫画的签名就靠它。 */
  var K256 = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function ror(x, n) { return (x >>> n) | (x << (32 - n)); }

  function sha256(u8) {
    var l = u8.length;
    var withPad = new Uint8Array((((l + 9) >> 6) + 1) << 6);
    withPad.set(u8);
    withPad[l] = 0x80;
    var bits = l * 8;
    var dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 4, bits >>> 0, false);
    dv.setUint32(withPad.length - 8, Math.floor(bits / 4294967296), false);

    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
             0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var W = new Array(64);
    for (var off = 0; off < withPad.length; off += 64) {
      for (var i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
      for (i = 16; i < 64; i++) {
        var s0 = ror(W[i - 15], 7) ^ ror(W[i - 15], 18) ^ (W[i - 15] >>> 3);
        var s1 = ror(W[i - 2], 17) ^ ror(W[i - 2], 19) ^ (W[i - 2] >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3],
          e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
        var S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var out = new Uint8Array(32);
    var odv = new DataView(out.buffer);
    for (i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
    return out;
  }

  function hmacSha256(key, msg) {
    var k = key.length > 64 ? sha256(key) : key;
    var ipad = new Uint8Array(64), opad = new Uint8Array(64);
    for (var i = 0; i < 64; i++) {
      var b = i < k.length ? k[i] : 0;
      ipad[i] = b ^ 0x36;
      opad[i] = b ^ 0x5c;
    }
    var inner = new Uint8Array(64 + msg.length);
    inner.set(ipad); inner.set(msg, 64);
    var ih = sha256(inner);
    var outer = new Uint8Array(64 + 32);
    outer.set(opad); outer.set(ih, 64);
    return sha256(outer);
  }

  /* ---- SHA-512（ccc 拿它派生分页密钥，源的调用是同步的）----
     用 BigInt 写，代码短、可读；输入只有几十字节，慢不到哪去。
     ⚠ 填充长度按 `ceil((len+17)/128)*128` 算 —— 少算/多算一个块，
       哈希值完全不同，而且看起来就像"站方拒绝"。 */
  var K512 = [
    0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
    0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
    0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
    0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
    0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
    0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
    0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
    0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
    0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
    0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
    0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
    0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
    0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
    0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
    0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
    0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
    0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
    0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
    0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
    0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n
  ];
  var MASK64 = (1n << 64n) - 1n;

  function rotr64(x, n) { return ((x >> n) | (x << (64n - n))) & MASK64; }

  function sha512(u8) {
    var l = u8.length;
    var total = Math.ceil((l + 17) / 128) * 128;
    var buf = new Uint8Array(total);
    buf.set(u8);
    buf[l] = 0x80;
    var dv = new DataView(buf.buffer);
    var bits = BigInt(l) * 8n;
    dv.setBigUint64(total - 16, bits >> 64n, false);
    dv.setBigUint64(total - 8, bits & MASK64, false);

    var H = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn,
             0xa54ff53a5f1d36f1n, 0x510e527fade682d1n, 0x9b05688c2b3e6c1fn,
             0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n];
    var W = new Array(80);
    for (var off = 0; off < total; off += 128) {
      for (var i = 0; i < 16; i++) W[i] = dv.getBigUint64(off + i * 8, false);
      for (i = 16; i < 80; i++) {
        var s0 = rotr64(W[i - 15], 1n) ^ rotr64(W[i - 15], 8n) ^ (W[i - 15] >> 7n);
        var s1 = rotr64(W[i - 2], 19n) ^ rotr64(W[i - 2], 61n) ^ (W[i - 2] >> 6n);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) & MASK64;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3],
          e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 80; i++) {
        var S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
        var ch = (e & f) ^ ((~e & MASK64) & g);
        var t1 = (h + S1 + ch + K512[i] + W[i]) & MASK64;
        var S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) & MASK64;
        h = g; g = f; f = e; e = (d + t1) & MASK64;
        d = c; c = b; b = a; a = (t1 + t2) & MASK64;
      }
      H[0] = (H[0] + a) & MASK64; H[1] = (H[1] + b) & MASK64;
      H[2] = (H[2] + c) & MASK64; H[3] = (H[3] + d) & MASK64;
      H[4] = (H[4] + e) & MASK64; H[5] = (H[5] + f) & MASK64;
      H[6] = (H[6] + g) & MASK64; H[7] = (H[7] + h) & MASK64;
    }
    var out = new Uint8Array(64);
    var odv = new DataView(out.buffer);
    for (i = 0; i < 8; i++) odv.setBigUint64(i * 8, H[i], false);
    return out;
  }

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

  // ---- MD5（同步；源的 Convert.md5 返回**字节**，不是十六进制串）----
  var MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
    0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
    0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
    0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
    0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
    0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
  ];
  var MD5_S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
               5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
               4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
               6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];

  function md5(u8) {
    var len = u8.length;
    var padded = new Uint8Array((((len + 8) >>> 6) + 1) << 6);
    padded.set(u8);
    padded[len] = 0x80;
    var dv = new DataView(padded.buffer);
    var bits = len * 8;
    dv.setUint32(padded.length - 8, bits >>> 0, true);
    dv.setUint32(padded.length - 4, Math.floor(bits / 4294967296), true);

    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (var off = 0; off < padded.length; off += 64) {
      var M = [];
      for (var i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
      var A = a0, B = b0, C = c0, D = d0;
      for (i = 0; i < 64; i++) {
        var F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        var tmp = D;
        D = C;
        C = B;
        var sum = (A + F + MD5_K[i] + M[g]) >>> 0;
        var sh = MD5_S[i];
        B = (B + ((sum << sh) | (sum >>> (32 - sh)))) >>> 0;
        A = tmp;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    var out = new Uint8Array(16);
    var odv = new DataView(out.buffer);
    odv.setUint32(0, a0, true); odv.setUint32(4, b0, true);
    odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
    return out;
  }

  // ---- AES-ECB 解密（jm 的接口把整段 JSON 加密了，源里是同步调用）----
  /* S 盒用生成法算出来，不手抄 256 个字节 —— 抄错一个就全崩，而且看不出来。 */
  var AES_SBOX = new Uint8Array(256), AES_INV = new Uint8Array(256);
  (function () {
    var p = 1, q = 1;
    var box = new Uint8Array(256), inv = new Uint8Array(256);
    do {
      p = (p ^ (p << 1) ^ ((p & 0x80) ? 0x1B : 0)) & 0xFF;
      q = (q ^ (q << 1)) & 0xFF; q = (q ^ (q << 2)) & 0xFF;
      q = (q ^ (q << 4)) & 0xFF;
      if (q & 0x80) q ^= 0x09;
      var x = (q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^
               ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4))) & 0xFF;
      box[p] = x ^ 0x63;
    } while (p !== 1);
    box[0] = 0x63;
    for (var i = 0; i < 256; i++) inv[box[i]] = i;
    AES_SBOX = box; AES_INV = inv;
  })();

  function xtime(b) { return ((b << 1) ^ ((b & 0x80) ? 0x1B : 0)) & 0xFF; }

  function gmul(a, b) {
    var r = 0;
    while (b) {
      if (b & 1) r ^= a;
      a = xtime(a);
      b >>= 1;
    }
    return r;
  }

  function aesKeySchedule(key) {
    var nk = key.length / 4, nr = nk + 6;
    var w = [];
    for (var i = 0; i < nk; i++) w.push(key.slice(i * 4, i * 4 + 4));
    var rcon = 1;
    for (i = nk; i < 4 * (nr + 1); i++) {
      var t = w[i - 1].slice();
      if (i % nk === 0) {
        t = [AES_SBOX[t[1]] ^ rcon, AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]];
        rcon = xtime(rcon);
      } else if (nk > 6 && i % nk === 4) {
        t = [AES_SBOX[t[0]], AES_SBOX[t[1]], AES_SBOX[t[2]], AES_SBOX[t[3]]];
      }
      var prev = w[i - nk];
      w.push([prev[0] ^ t[0], prev[1] ^ t[1], prev[2] ^ t[2], prev[3] ^ t[3]]);
    }
    return { w: w, nr: nr };
  }

  function aesDecryptBlock(block, ks) {
    var s = new Uint8Array(16);
    for (var i = 0; i < 16; i++) s[i] = block[i];
    var w = ks.w, nr = ks.nr;

    function addKey(r) {
      for (var c = 0; c < 4; c++) {
        for (var row = 0; row < 4; row++) s[c * 4 + row] ^= w[r * 4 + c][row];
      }
    }
    function invShift() {
      var t = s.slice();
      for (var c = 0; c < 4; c++) {
        for (var row = 1; row < 4; row++) {
          s[c * 4 + row] = t[((c - row + 4) % 4) * 4 + row];
        }
      }
    }
    function invSub() { for (var i = 0; i < 16; i++) s[i] = AES_INV[s[i]]; }
    function invMix() {
      for (var c = 0; c < 4; c++) {
        var a0 = s[c * 4], a1 = s[c * 4 + 1], a2 = s[c * 4 + 2], a3 = s[c * 4 + 3];
        s[c * 4]     = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
        s[c * 4 + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
        s[c * 4 + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
        s[c * 4 + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
      }
    }

    addKey(nr);
    for (var round = nr - 1; round >= 1; round--) {
      invShift(); invSub(); addKey(round); invMix();
    }
    invShift(); invSub(); addKey(0);
    return s;
  }

  function aesEcbDecrypt(data, key) {
    data = toBytes(data); key = toBytes(key);
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
      throw new Error('AES 密钥长度必须是 16/24/32 字节，收到 ' + key.length);
    }
    if (data.length % 16 !== 0) {
      throw new Error('AES-ECB 密文长度不是 16 的倍数');
    }
    var ks = aesKeySchedule(key);
    var out = new Uint8Array(data.length);
    for (var off = 0; off < data.length; off += 16) {
      out.set(aesDecryptBlock(data.subarray(off, off + 16), ks), off);
    }
    return out;
  }

  /* CBC：ccc 拿它解分页密钥。**不剥 PKCS7** —— 源自己会按 padLen 截
     （它解密后自己读最后一位再 slice），这里再剥一次就会少一截。 */
  function aesCbcDecrypt(data, key, iv) {
    data = toBytes(data); key = toBytes(key); iv = toBytes(iv);
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
      throw new Error('AES 密钥长度必须是 16/24/32 字节，收到 ' + key.length);
    }
    if (!iv || iv.length !== 16) {
      throw new Error('AES-CBC 的 IV 必须是 16 字节');
    }
    if (data.length % 16 !== 0) {
      throw new Error('AES-CBC 密文长度不是 16 的倍数');
    }
    var ks = aesKeySchedule(key);
    var out = new Uint8Array(data.length);
    var prev = iv;
    for (var off = 0; off < data.length; off += 16) {
      var blk = data.subarray(off, off + 16);
      var dec = aesDecryptBlock(blk, ks);
      for (var i = 0; i < 16; i++) out[off + i] = dec[i] ^ prev[i];
      prev = blk;
    }
    return out;
  }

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
})();
