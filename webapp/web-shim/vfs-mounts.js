/** 子模块：vfs-mounts.js（从 vfs.js 拆分）：VFS 挂载 / 权限 / 目录选择 / 文件解析与 ZIP 缓存。 */
window.MHVFS_MOUNTS = function (C) {
  'use strict';
  var VFS = C.VFS, MHWEB = C.MHWEB, ANIME_RULES_VER = C.ANIME_RULES_VER;
  VFS.prototype.init = function () {
    if (this.readyPromise) return this.readyPromise;
    var self = this;
    this.readyPromise = (async function () {
      try {
        var handles = await MHWEB.idb.entries('handles');
        for (var i = 0; i < handles.length; i += 1) {
          var key = handles[i][0];
          var handle = handles[i][1];
          if (typeof key === 'string' && handle && typeof handle.getDirectoryHandle === 'function') {
            self.localHandles.set(key, handle);
          }
        }
      } catch (e) { }
      await self.reloadWebDavMounts();
      try {
        if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
          var opfsRoot = await navigator.storage.getDirectory();
          var impDir = await opfsRoot.getDirectoryHandle('manganest_imports', { create: false }).catch(function () { return null; });
          if (impDir && typeof impDir.entries === 'function') {
            for await (var pair of impDir.entries()) {
              var ename = pair[0], ehandle = pair[1];
              if (ehandle && ehandle.kind === 'file') {
                var efile = await ehandle.getFile();
                self.dropFiles.set('drop:/' + ename, efile);
              }
            }
          }
        }
      } catch (e) { }
      try {
        var cachedAnime = await MHWEB.idb.get('kv', 'anime_index');
        if (cachedAnime && cachedAnime.ver === ANIME_RULES_VER && Array.isArray(cachedAnime.files)) {
          self.animeIndex = cachedAnime;
        }
      } catch (e) { }
    })();
    return this.readyPromise;
  };

  VFS.prototype.reloadWebDavMounts = async function () {
    this.webdavClients.clear();
    var mounts = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
    if (!Array.isArray(mounts)) return;
    for (var i = 0; i < mounts.length; i += 1) {
      var m = mounts[i];
      if (!m || !m.url) continue;
      var label = String(m.name || 'WebDAV').replace(/[\\/]+/g, '_');
      var mp = 'webdav:/' + label;
      this.webdavClients.set(mp, { cfg: m, client: new MHWEB.WebDavClient(m) });
    }
  };

  function isUnrecoverableHandleError(err) {
    if (!err) return false;
    var n = String(err.name || '');
    return n === 'NotFoundError' || n === 'InvalidStateError';
  }

  VFS.prototype.unbindMount = async function (mount) {
    if (!mount) return;
    this.localHandles.delete(mount);
    this.needsPermRoots.delete(mount);
    try {
      await MHWEB.idb.del('handles', mount);
    } catch (e) { }
    if (typeof MHWEB.syncPermBanner === 'function') {
      try { MHWEB.syncPermBanner(); } catch (e) { }
    }
  };

  VFS.prototype.hasPendingPermissionFor = function (vpath) {
    var sp = this.splitMount(vpath);
    return !!(sp && this.needsPermRoots.has(sp.mount));
  };

  VFS.prototype.ensurePermission = async function (handle, allowPrompt, write) {
    if (!handle || typeof handle.queryPermission !== 'function') return true;
    var mode = write ? 'readwrite' : 'read';
    try {
      var st = await handle.queryPermission({ mode: mode });
      if (st === 'granted') return true;
      if (!allowPrompt) return false;
      if (typeof handle.requestPermission !== 'function') return false;
      var req = await handle.requestPermission({ mode: mode });
      return req === 'granted';
    } catch (e) {
      return false;
    }
  };

  VFS.prototype.ensurePathPermission = async function (vpath, allowPrompt, write) {
    var sp = this.splitMount(vpath);
    if (!sp || !this.localHandles.has(sp.mount)) return true;
    var h = this.localHandles.get(sp.mount);
    if (typeof h.queryPermission === 'function' && typeof h.requestPermission !== 'function') {
      var qst = await h.queryPermission({ mode: write ? 'readwrite' : 'read' }).catch(function () { return 'denied'; });
      if (qst !== 'granted') {
        await this.unbindMount(sp.mount);
        return false;
      }
      this.needsPermRoots.delete(sp.mount);
      return true;
    }
    var ok = await this.ensurePermission(h, !!allowPrompt, !!write);
    if (ok) {
      this.needsPermRoots.delete(sp.mount);
      if (typeof MHWEB.syncPermBanner === 'function') {
        try { MHWEB.syncPermBanner(); } catch (e) { }
      }
      return true;
    }
    if (!write) this.needsPermRoots.add(sp.mount);
    return false;
  };

  VFS.prototype.reauthorizeAll = async function () {
    var ok = 0;
    var entries = Array.from(this.localHandles.entries());
    for (var i = 0; i < entries.length; i += 1) {
      var mp = entries[i][0];
      var h = entries[i][1];
      if (!this.needsPermRoots.has(mp) && await this.ensurePermission(h, false, false)) {
        continue;
      }
      if (typeof h.queryPermission === 'function' && typeof h.requestPermission !== 'function') {
        await this.unbindMount(mp);
        continue;
      }
      if (await this.ensurePermission(h, true, false)) {
        this.needsPermRoots.delete(mp);
        ok += 1;
      }
    }
    if (typeof MHWEB.syncPermBanner === 'function') {
      try { MHWEB.syncPermBanner(); } catch (e) { }
    }
    return ok;
  };

  VFS.prototype.pickDirectoryNative = async function () {
    if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') {
      try {
        // Default to read-only permission to avoid stricter browser re-prompt policies;
        // write operations (e.g. mkdir) upgrade to readwrite on demand.
        var handle = await window.showDirectoryPicker({ mode: 'read' });
        var mp = 'local:/' + handle.name;
        this.localHandles.set(mp, handle);
        this.needsPermRoots.delete(mp);
        await MHWEB.idb.set('handles', mp, handle);
        if (typeof MHWEB.syncPermBanner === 'function') {
          try { MHWEB.syncPermBanner(); } catch (e) { }
        }
        return mp;
      } catch (err) {
        if (err && err.name === 'AbortError') return '';
        throw err;
      }
    }
    // Fallback for Firefox / Safari / Mobile via <input type="file" webkitdirectory>
    return this.pickDirectoryFallbackInput();
  };

  VFS.prototype.supportsDirectoryPicker = function () {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  };

  VFS.prototype.supportsOPFS = function () {
    return typeof navigator !== 'undefined' && !!navigator.storage && typeof navigator.storage.getDirectory === 'function';
  };

  VFS.prototype.pickLocalFiles = function (opts) {
    var self = this;
    var persist = !opts || opts.persist !== false;
    return new Promise(function (resolve) {
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.multiple = true;
      inp.accept = '.cbz,.zip,.cbr,.rar,.pdf,video/*,image/*';
      inp.style.display = 'none';
      document.body.appendChild(inp);
      var settled = false;
      var cancelTimer = 0;
      function done(paths) {
        if (settled) return;
        settled = true;
        if (cancelTimer) clearTimeout(cancelTimer);
        window.removeEventListener('focus', onFocus);
        if (inp.parentNode) inp.parentNode.removeChild(inp);
        resolve(paths || []);
      }
      function onFocus() {
        if (cancelTimer) clearTimeout(cancelTimer);
        cancelTimer = setTimeout(function () {
          if (!settled && (!inp.files || !inp.files.length)) done([]);
        }, 2500);
      }
      inp.addEventListener('cancel', function () { done([]); });
      inp.onchange = async function () {
        if (cancelTimer) clearTimeout(cancelTimer);
        var list = Array.prototype.slice.call(inp.files || []);
        if (!list.length) { done([]); return; }
        var added = [];
        var impDir = null;
        if (persist && self.supportsOPFS()) {
          try {
            if (navigator.storage && typeof navigator.storage.persist === 'function') {
              navigator.storage.persist().catch(function () { });
            }
            var opfsRoot = await navigator.storage.getDirectory();
            impDir = await opfsRoot.getDirectoryHandle('manganest_imports', { create: true });
          } catch (e) { impDir = null; }
        }
        for (var i = 0; i < list.length; i += 1) {
          var f = list[i];
          var vp = 'drop:/' + f.name;
          var k = MHWEB.util.normPath(vp);
          self.zipCache.delete(k);
          self.pdfCache.delete(k);
          self.rarCache.delete(k);
          self.dropFiles.set(vp, f);
          added.push(vp);
          if (impDir) {
            try {
              var fh = await impDir.getFileHandle(f.name, { create: true });
              var wr = await fh.createWritable();
              await wr.write(f);
              await wr.close();
            } catch (e) { }
          }
        }
        done(added);
      };
      window.addEventListener('focus', onFocus);
      inp.click();
    });
  };

  VFS.prototype.pickDirectoryFallbackInput = function () {
    var self = this;
    return new Promise(function (resolve) {
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.multiple = true;
      inp.setAttribute('webkitdirectory', '');
      inp.setAttribute('directory', '');
      inp.style.display = 'none';
      document.body.appendChild(inp);
      var settled = false;
      var cancelTimer = 0;
      function done(val) {
        if (settled) return;
        settled = true;
        if (cancelTimer) clearTimeout(cancelTimer);
        window.removeEventListener('focus', onFocus);
        if (inp.parentNode) inp.parentNode.removeChild(inp);
        resolve(val);
      }
      function onFocus() {
        if (cancelTimer) clearTimeout(cancelTimer);
        cancelTimer = setTimeout(function () {
          if (!settled && (!inp.files || !inp.files.length)) done('');
        }, 2500);
      }
      inp.addEventListener('cancel', function () { done(''); });
      inp.onchange = function () {
        if (cancelTimer) clearTimeout(cancelTimer);
        var list = Array.prototype.slice.call(inp.files || []);
        if (!list.length) { done(''); return; }
        // 浏览器忽略 webkitdirectory（iOS Safari 等）时只会拿到散文件：不能伪装成目录挂载。
        var hasDirStructure = false;
        for (var di = 0; di < list.length; di += 1) {
          if (String(list[di].webkitRelativePath || '').indexOf('/') > 0) { hasDirStructure = true; break; }
        }
        if (!hasDirStructure) {
          done('');
          if (typeof window !== 'undefined' && typeof window.toast === 'function') {
            window.toast('当前浏览器不支持选择文件夹，请到「设置」用「导入本地漫画 / 视频」选择文件', 4500);
          }
          return;
        }
        var firstRel = String(list[0].webkitRelativePath || list[0].name);
        var rootName = firstRel.split('/')[0] || ('目录_' + Date.now());
        var mp = 'local:/' + rootName;
        var map = new Map();
        for (var i = 0; i < list.length; i += 1) {
          var f = list[i];
          var rel = String(f.webkitRelativePath || (rootName + '/' + f.name));
          var sub = rel.indexOf(rootName + '/') === 0 ? rel.slice(rootName.length + 1) : rel;
          map.set(sub.replace(/\\/g, '/'), f);
        }
        self.fallbackTrees.set(mp, map);
        done(mp);
      };
      window.addEventListener('focus', onFocus);
      inp.click();
    });
  };

  VFS.prototype.ingestDroppedFiles = async function (dataTransfer) {
    // Synchronously capture all handles/files before any `await`, because browsers clear
    // DataTransferItemList as soon as the drop event turn yields.
    var rawItems = dataTransfer && dataTransfer.items ? Array.prototype.slice.call(dataTransfer.items) : [];
    var fallbackFiles = dataTransfer && dataTransfer.files ? Array.prototype.slice.call(dataTransfer.files) : [];
    var pending = [];
    for (var i = 0; i < rawItems.length; i += 1) {
      var it = rawItems[i];
      if (!it || it.kind !== 'file') continue;
      if (typeof it.getAsFileSystemHandle === 'function') {
        try {
          pending.push({ handlePromise: it.getAsFileSystemHandle(), rawFile: it.getAsFile ? it.getAsFile() : null });
          continue;
        } catch (e) { }
      }
      var rf = it.getAsFile ? it.getAsFile() : null;
      if (rf) pending.push({ handlePromise: null, rawFile: rf });
    }

    var addedPaths = [];
    var mountCount = 0;
    var self = this;

    function putDropFile(file) {
      var vp = 'drop:/' + file.name;
      var k = MHWEB.util.normPath(vp);
      self.zipCache.delete(k);
      self.pdfCache.delete(k);
      self.rarCache.delete(k);
      self.dropFiles.set(vp, file);
      addedPaths.push(vp);
    }

    for (var pi = 0; pi < pending.length; pi += 1) {
      var entry = pending[pi];
      if (entry.handlePromise) {
        try {
          var h = await entry.handlePromise;
          if (h && h.kind === 'directory') {
            var mp = 'local:/' + h.name;
            this.localHandles.set(mp, h);
            this.needsPermRoots.delete(mp);
            await MHWEB.idb.set('handles', mp, h);
            addedPaths.push(mp);
            mountCount += 1;
            continue;
          }
          if (h && h.kind === 'file') {
            var f = await h.getFile();
            putDropFile(f);
            continue;
          }
        } catch (e) { }
      }
      if (entry.rawFile) putDropFile(entry.rawFile);
    }

    if (!addedPaths.length && fallbackFiles.length) {
      for (var j = 0; j < fallbackFiles.length; j += 1) {
        putDropFile(fallbackFiles[j]);
      }
    }

    if (addedPaths.length) {
      this.dropVer += 1;
      this.pendingDrop = {
        ver: this.dropVer,
        paths: addedPaths,
        result: {
          ok: true,
          added: addedPaths.length,
          mounts: mountCount,
          message: '已导入 ' + addedPaths.length + ' 项到本地网页库',
        },
      };
    }
    return addedPaths;
  };

  VFS.prototype.splitMount = function (vpath) {
    var s = String(vpath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var m = s.match(/^(local:\/[^/]+|webdav:\/[^/]+|drop:\/[^/]+)(?:\/(.*))?$/);
    if (!m) return null;
    return { mount: m[1], rel: m[2] || '' };
  };

  VFS.prototype.resolveHandleDir = async function (vpath, allowPrompt, write) {
    var sp = this.splitMount(vpath);
    if (!sp) return null;
    var rootHandle = this.localHandles.get(sp.mount);
    if (!rootHandle) return null;
    var ok = await this.ensurePermission(rootHandle, allowPrompt, !!write);
    if (!ok) {
      if (!write) {
        if (typeof rootHandle.queryPermission === 'function' && typeof rootHandle.requestPermission !== 'function') {
          await this.unbindMount(sp.mount);
        } else {
          this.needsPermRoots.add(sp.mount);
        }
      }
      return null;
    }
    this.needsPermRoots.delete(sp.mount);
    if (!sp.rel) return rootHandle;
    var segs = sp.rel.split('/').filter(Boolean);
    var cur = rootHandle;
    try {
      for (var i = 0; i < segs.length; i += 1) {
        cur = await cur.getDirectoryHandle(segs[i]);
      }
    } catch (e) {
      if (!sp.rel && isUnrecoverableHandleError(e)) await this.unbindMount(sp.mount);
      return null;
    }
    return cur;
  };

  VFS.prototype.resolveFile = async function (vpath, allowPrompt) {
    var clean = String(vpath || '').replace(/\\/g, '/');
    if (this.dropFiles.has(clean)) return this.dropFiles.get(clean);
    var sp = this.splitMount(clean);
    if (!sp) return null;

    if (this.fallbackTrees.has(sp.mount)) {
      return this.fallbackTrees.get(sp.mount).get(sp.rel) || null;
    }
    if (this.localHandles.has(sp.mount)) {
      var rootHandle = this.localHandles.get(sp.mount);
      if (!(await this.ensurePermission(rootHandle, !!allowPrompt, false))) {
        this.needsPermRoots.add(sp.mount);
        return null;
      }
      this.needsPermRoots.delete(sp.mount);
      if (typeof MHWEB.syncPermBanner === 'function') {
        try { MHWEB.syncPermBanner(); } catch (e) { }
      }
      var segs = sp.rel.split('/').filter(Boolean);
      if (!segs.length) return null;
      var cur = rootHandle;
      try {
        for (var i = 0; i < segs.length - 1; i += 1) {
          cur = await cur.getDirectoryHandle(segs[i]);
        }
        var fh = await cur.getFileHandle(segs[segs.length - 1]);
        return fh.getFile();
      } catch (e) {
        return null;
      }
    }
    if (this.webdavClients.has(sp.mount)) {
      var wd = this.webdavClients.get(sp.mount);
      return wd.client.getBlob(sp.rel);
    }
    return null;
  };

  VFS.prototype.setZipCache = function (key, val) {
    if (this.zipCache.has(key)) this.zipCache.delete(key);
    while (this.zipCache.size >= 24) {
      var oldest = this.zipCache.keys().next().value;
      this.zipCache.delete(oldest);
    }
    this.zipCache.set(key, val);
  };

  VFS.prototype.resolveWebDavUrl = function (vpath) {
    var sp = this.splitMount(vpath);
    if (!sp || !this.webdavClients.has(sp.mount)) return '';
    var wd = this.webdavClients.get(sp.mount);
    if (!wd || !wd.client || wd.client.auth) return '';
    return wd.client.fileUrl(sp.rel);
  };

  VFS.prototype.getZipReader = function (vpath) {
    var key = MHWEB.util.normPath(vpath);
    if (this.zipCache.has(key)) {
      var hit = this.zipCache.get(key);
      this.zipCache.delete(key);
      this.zipCache.set(key, hit);
      return hit;
    }
    var self = this;
    var p = (async function () {
      var loc = self.bookLocators.get(key);
      if (loc && loc.webdavClient && loc.relPath && loc.size > 0) {
        return MHWEB.ZipStreamReader.open(loc.webdavClient.createSliceReader(loc.relPath, loc.size));
      }
      var sp = self.splitMount(vpath);
      if (sp && self.webdavClients.has(sp.mount)) {
        var wd = self.webdavClients.get(sp.mount);
        var b = self.booksByPath.get(key);
        var sz = (b && b.bytes) || 0;
        if (sz > 0) {
          return MHWEB.ZipStreamReader.open(wd.client.createSliceReader(sp.rel, sz));
        }
      }
      var file = await self.resolveFile(vpath);
      if (!file) throw new Error('找不到压缩包：' + vpath);
      return MHWEB.ZipStreamReader.open(file);
    })().catch(function (err) {
      self.zipCache.delete(key);
      throw err;
    });
    this.setZipCache(key, p);
    return p;
  };
  return { isUnrecoverableHandleError: isUnrecoverableHandleError };
};
