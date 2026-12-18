/**
 * WebDAV / Alist client for remote manga & anime libraries and optional sync storage.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});

  function trimSlash(s) {
    return String(s || '').replace(/\/+$/, '');
  }

  function joinUrl(base, rel) {
    var b = trimSlash(base);
    var r = String(rel || '').replace(/^\/+/, '');
    if (!r) return b + '/';
    var encoded = r.split('/').map(function (seg) { return encodeURIComponent(seg); }).join('/');
    return b + '/' + encoded;
  }

  function authHeader(user, pass) {
    if (!user && !pass) return null;
    try {
      var bytes = new TextEncoder().encode((user || '') + ':' + (pass || ''));
      var bin = '';
      for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
      return 'Basic ' + btoa(bin);
    } catch (e) {
      return 'Basic ' + btoa((user || '') + ':' + (pass || ''));
    }
  }

  function WebDavClient(cfg) {
    cfg = cfg || {};
    this.id = cfg.id || ('wd_' + Date.now());
    this.name = cfg.name || 'WebDAV';
    this.baseUrl = trimSlash(cfg.url || '');
    this.username = cfg.username || '';
    this.password = cfg.password || '';
    this.auth = authHeader(this.username, this.password);
  }

  WebDavClient.prototype.headers = function (extra) {
    var h = Object.assign({}, extra || {});
    if (this.auth) h.Authorization = this.auth;
    return h;
  };

  WebDavClient.prototype.fileUrl = function (relPath) {
    return joinUrl(this.baseUrl, relPath || '');
  };

  WebDavClient.prototype.fetchRaw = async function (url, init) {
    var fn = MHWEB.origFetch || fetch;
    try {
      return await fn(url, init);
    } catch (err) {
      if (err && err.name === 'TypeError') {
        throw new Error('WebDAV 跨域或网络请求失败：请检查服务端是否开启 CORS（Access-Control-Allow-Origin、允许方法 PROPFIND/GET/PUT/OPTIONS、允许请求头 Authorization/Depth/Range/Content-Type），或切换扩展/代理模式。');
      }
      throw err;
    }
  };

  WebDavClient.prototype.test = async function () {
    var res = await this.fetchRaw(this.baseUrl + '/', {
      method: 'PROPFIND',
      headers: this.headers({ Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' }),
      body: '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>',
    });
    if (res.status !== 207) throw new Error('非 WebDAV 响应：HTTP ' + res.status);
    var txt = await res.text();
    if (!/multistatus/i.test(txt)) throw new Error('返回内容不是有效的 WebDAV XML');
    return true;
  };

  WebDavClient.prototype.list = async function (relPath) {
    var target = joinUrl(this.baseUrl, relPath || '');
    if (target.charAt(target.length - 1) !== '/') target += '/';
    var res = await this.fetchRaw(target, {
      method: 'PROPFIND',
      headers: this.headers({ Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }),
      body: '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/><D:getlastmodified/><D:displayname/></D:prop></D:propfind>',
    });
    if (res.status !== 207 && !res.ok) throw new Error('WebDAV PROPFIND failed: HTTP ' + res.status);
    var xmlText = await res.text();
    return parsePropfind(xmlText, target);
  };

  function parsePropfind(xmlText, requestUrl) {
    var parser = new DOMParser();
    var doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error('WebDAV XML 解析失败');
    }
    var nodes = doc.getElementsByTagNameNS('*', 'response');
    var reqPath = '';
    try { reqPath = decodeURIComponent(new URL(requestUrl).pathname).replace(/\/+$/, ''); } catch (e) { }

    var out = [];
    for (var i = 0; i < nodes.length; i += 1) {
      var n = nodes[i];
      var hrefEl = n.getElementsByTagNameNS('*', 'href')[0];
      if (!hrefEl) continue;
      var href = (hrefEl.textContent || '').trim();
      var pathname = href;
      try { pathname = new URL(href, requestUrl).pathname; } catch (e) { }
      var decoded = pathname;
      try { decoded = decodeURIComponent(pathname); } catch (e) { }
      var clean = decoded.replace(/\/+$/, '');
      if (clean === reqPath || (reqPath && clean.length <= reqPath.length)) continue;

      var isDir = n.getElementsByTagNameNS('*', 'collection').length > 0 || decoded.endsWith('/');
      var sizeEl = n.getElementsByTagNameNS('*', 'getcontentlength')[0];
      var modEl = n.getElementsByTagNameNS('*', 'getlastmodified')[0];
      var name = clean.split('/').pop() || '';
      if (!name) continue;
      out.push({
        name: name,
        isDir: isDir,
        size: sizeEl ? (Number(sizeEl.textContent) || 0) : 0,
        mtime: modEl ? (Date.parse(modEl.textContent) || 0) : 0,
        href: new URL(href, requestUrl).toString(),
      });
    }
    return out;
  }

  WebDavClient.prototype.getRange = async function (relPath, start, end) {
    var url = joinUrl(this.baseUrl, relPath);
    var s = Math.max(0, Math.floor(Number(start) || 0));
    var e = Math.max(s, Math.floor(Number(end) || s));
    var res = await this.fetchRaw(url, {
      method: 'GET',
      headers: this.headers({ Range: 'bytes=' + s + '-' + e }),
    });
    if (res.status !== 206 && !res.ok) throw new Error('WebDAV Range GET failed: HTTP ' + res.status);
    var buf = await res.arrayBuffer();
    if (res.status === 200 && buf.byteLength > (e - s + 1)) {
      return buf.slice(s, e + 1);
    }
    return buf;
  };

  WebDavClient.prototype.createSliceReader = function (relPath, size) {
    var self = this;
    return {
      size: Number(size) || 0,
      slice: function (start, end) {
        if (end <= start) return Promise.resolve(new ArrayBuffer(0));
        return self.getRange(relPath, start, end - 1);
      },
    };
  };

  WebDavClient.prototype.getBlob = async function (relPath) {
    var url = joinUrl(this.baseUrl, relPath);
    var res = await this.fetchRaw(url, { method: 'GET', headers: this.headers() });
    if (!res.ok) throw new Error('WebDAV GET failed: HTTP ' + res.status);
    return res.blob();
  };

  WebDavClient.prototype.getText = async function (relPath) {
    var url = joinUrl(this.baseUrl, relPath);
    var res = await this.fetchRaw(url, { method: 'GET', headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('WebDAV GET failed: HTTP ' + res.status);
    return res.text();
  };

  WebDavClient.prototype.putText = async function (relPath, text, contentType) {
    var url = joinUrl(this.baseUrl, relPath);
    var res = await this.fetchRaw(url, {
      method: 'PUT',
      headers: this.headers({ 'Content-Type': contentType || 'application/json; charset=utf-8' }),
      body: text,
    });
    if (!res.ok && res.status !== 201 && res.status !== 204) {
      throw new Error('WebDAV PUT failed: HTTP ' + res.status);
    }
    return true;
  };

  MHWEB.WebDavClient = WebDavClient;
})(typeof globalThis !== 'undefined' ? globalThis : window);
