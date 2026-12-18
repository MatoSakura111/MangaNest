/** 子模块：vfs-archive.js（从 vfs.js 拆分）：VFS 压缩包/PDF 读取、目录列举与书页封面读取。 */
window.MHVFS_ARCHIVE = function (C) {
  'use strict';
  var MHWEB = C.MHWEB, extOf = C.extOf, VFS = C.VFS, natCmp = C.natCmp, shouldSkipDir = C.shouldSkipDir, joinVPath = C.joinVPath, ARCH_RE = C.ARCH_RE, VID_RE = C.VID_RE;
  var pdfJsPromise = null;
  function loadPdfJs() {
    if (pdfJsPromise) return pdfJsPromise;
    pdfJsPromise = import('/web-shim/vendor/pdfjs/pdf.min.mjs').then(function (mod) {
      if (mod && mod.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = '/web-shim/vendor/pdfjs/pdf.worker.min.mjs';
      }
      return mod;
    }).catch(function (err) {
      pdfJsPromise = null;
      throw err;
    });
    return pdfJsPromise;
  }

  var unrarPromise = null;
  function loadUnrar() {
    if (unrarPromise) return unrarPromise;
    var fn = MHWEB.origFetch || fetch;
    unrarPromise = Promise.all([
      import('/web-shim/vendor/unrar/index.esm.js'),
      fn('/web-shim/vendor/unrar/js/unrar.wasm').then(function (r) {
        if (!r.ok) throw new Error('加载 unrar.wasm 失败 HTTP ' + r.status);
        return r.arrayBuffer();
      }),
    ]).then(function (pair) {
      return { createExtractorFromData: pair[0].createExtractorFromData, wasmBinary: pair[1] };
    }).catch(function (err) {
      unrarPromise = null;
      throw err;
    });
    return unrarPromise;
  }

  function guessImageMime(name) {
    var e = extOf(name);
    if (e === '.png') return 'image/png';
    if (e === '.webp') return 'image/webp';
    if (e === '.gif') return 'image/gif';
    if (e === '.avif') return 'image/avif';
    if (e === '.bmp') return 'image/bmp';
    return 'image/jpeg';
  }

  VFS.prototype.getPdfDoc = function (vpath, optFile) {
    var key = MHWEB.util.normPath(vpath);
    if (this.pdfCache.has(key)) {
      var hit = this.pdfCache.get(key);
      this.pdfCache.delete(key);
      this.pdfCache.set(key, hit);
      return hit;
    }
    var self = this;
    if (this.pdfCache.size >= 6) {
      var oldest = this.pdfCache.keys().next().value;
      var oldP = this.pdfCache.get(oldest);
      this.pdfCache.delete(oldest);
      if (oldP) oldP.then(function (d) { setTimeout(function () { if (d && d.destroy) d.destroy(); }, 3000); }).catch(function () { });
    }
    var p = (async function () {
      var pdfjs = await loadPdfJs();
      var file = optFile || (await self.resolveFile(vpath));
      if (!file) throw new Error('找不到 PDF 文件：' + vpath);
      var buf = new Uint8Array(await file.arrayBuffer());
      return pdfjs.getDocument({ data: buf }).promise;
    })().catch(function (err) {
      self.pdfCache.delete(key);
      throw err;
    });
    this.pdfCache.set(key, p);
    return p;
  };

  VFS.prototype.renderPdfPageBlob = async function (vpath, pageIdx, maxWidth) {
    var doc = await this.getPdfDoc(vpath);
    var pno = Number(pageIdx) + 1;
    if (!isFinite(pno) || pno < 1 || pno > doc.numPages) return null;
    var page = await doc.getPage(pno);
    var baseVp = page.getViewport({ scale: 1 });
    var targetW = maxWidth || 1600;
    var scale = Math.min(2.0, Math.max(0.4, targetW / Math.max(1, baseVp.width)));
    if (maxWidth && maxWidth <= 400) scale = Math.min(1.0, targetW / Math.max(1, baseVp.width));
    var vp = page.getViewport({ scale: scale });
    var w = Math.max(1, Math.round(vp.width));
    var h = Math.max(1, Math.round(vp.height));

    var canvas;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(w, h);
    } else {
      canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
    }
    var ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    if (typeof page.cleanup === 'function') page.cleanup();

    var quality = (maxWidth && maxWidth <= 400) ? 0.78 : 0.88;
    if (typeof canvas.convertToBlob === 'function') {
      return canvas.convertToBlob({ type: 'image/webp', quality: quality }).catch(function () {
        return canvas.convertToBlob({ type: 'image/jpeg', quality: quality });
      });
    }
    return new Promise(function (resolve) {
      canvas.toBlob(function (b) { resolve(b); }, 'image/jpeg', quality);
    });
  };

  VFS.prototype.getRarReader = function (vpath, optFile) {
    var key = MHWEB.util.normPath(vpath);
    if (this.rarCache.has(key)) return this.rarCache.get(key);
    var self = this;
    if (this.rarCache.size >= 4) {
      var oldest = this.rarCache.keys().next().value;
      this.rarCache.delete(oldest);
    }
    var p = (async function () {
      var mod = await loadUnrar();
      var file = optFile || (await self.resolveFile(vpath));
      if (!file) throw new Error('找不到 RAR 文件：' + vpath);
      var data = await file.arrayBuffer();
      var ext = await mod.createExtractorFromData({ wasmBinary: mod.wasmBinary, data: data });
      var list = ext.getFileList();
      var headers = Array.from(list.fileHeaders || []);
      var imgs = headers
        .filter(function (h) { return h && !h.flags.directory && MHWEB.isImageName(h.name); })
        .map(function (h) { return h.name; })
        .sort(natCmp);
      return {
        listImages: function () { return imgs; },
        extractBlob: function (name) {
          var ex = ext.extract({ files: [name] });
          var files = Array.from(ex.files || []);
          var hit = files.find(function (f) { return f && f.fileHeader && f.fileHeader.name === name && f.extraction; });
          if (!hit) return null;
          return new Blob([hit.extraction], { type: guessImageMime(name) });
        },
      };
    })().catch(function (err) {
      self.rarCache.delete(key);
      throw err;
    });
    this.rarCache.set(key, p);
    return p;
  };

  /**
   * Directory listing for `#dirPicker` (`/api/list_dir`).
   */
  VFS.prototype.listDir = async function (pathStr, allowFiles) {
    await this.init();
    var p = String(pathStr || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var drives = [];
    this.localHandles.forEach(function (_h, mp) {
      drives.push({ name: mp.replace('local:/', '📁 '), path: mp });
    });
    this.fallbackTrees.forEach(function (_m, mp) {
      drives.push({ name: mp.replace('local:/', '📁 '), path: mp });
    });
    this.webdavClients.forEach(function (_w, mp) {
      drives.push({ name: mp.replace('webdav:/', '☁️ '), path: mp });
    });
    if (this.dropFiles.size > 0) {
      drives.push({ name: '📥 拖入文件', path: 'drop:/' });
    }

    if (!p) {
      return {
        ok: true,
        path: '',
        parent: '',
        drives: drives,
        shortcuts: drives.slice(0, 6),
        dirs: drives.map(function (d) { return { name: d.name, path: d.path, count: 0 }; }),
        files: [],
      };
    }

    var sp = this.splitMount(p);
    var dirs = [];
    var files = [];
    if (sp && this.localHandles.has(sp.mount)) {
      var dh = await this.resolveHandleDir(p, false);
      if (dh) {
        for await (var pair of dh.entries()) {
          var name = pair[0], handle = pair[1];
          if (handle.kind === 'directory') {
            if (shouldSkipDir(name)) continue;
            dirs.push({ name: name, path: joinVPath(p, name), count: 0 });
          } else if (allowFiles && (ARCH_RE.test(name) || VID_RE.test(name))) {
            files.push({ name: name, path: joinVPath(p, name), kind: extOf(name).replace('.', '') });
          }
        }
      }
    } else if (sp && this.webdavClients.has(sp.mount)) {
      var wd = this.webdavClients.get(sp.mount);
      var rows = await wd.client.list(sp.rel);
      for (var i = 0; i < rows.length; i += 1) {
        var r = rows[i];
        if (r.isDir) dirs.push({ name: r.name, path: joinVPath(p, r.name), count: 0 });
        else if (allowFiles && (ARCH_RE.test(r.name) || VID_RE.test(r.name))) {
          files.push({ name: r.name, path: joinVPath(p, r.name), kind: extOf(r.name).replace('.', '') });
        }
      }
    } else if (p === 'drop:/' || p === 'drop:') {
      this.dropFiles.forEach(function (f, vp) {
        files.push({ name: f.name, path: vp, kind: extOf(f.name).replace('.', '') });
      });
    }

    dirs.sort(function (a, b) { return natCmp(a.name, b.name); });
    files.sort(function (a, b) { return natCmp(a.name, b.name); });
    var parent = '';
    if (sp && sp.rel) {
      var parts = sp.rel.split('/').filter(Boolean);
      parts.pop();
      parent = parts.length ? (sp.mount + '/' + parts.join('/')) : sp.mount;
    }
    return {
      ok: true,
      path: p,
      parent: parent,
      drives: drives,
      shortcuts: drives.slice(0, 6),
      dirs: dirs,
      files: files,
    };
  };

  VFS.prototype.mkdir = async function (parentPath, name) {
    var cleanName = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '');
    if (!cleanName) return { ok: false, error: '文件夹名不能为空' };
    var dh = await this.resolveHandleDir(parentPath, true, true);
    if (!dh) return { ok: false, error: '当前目录不支持新建文件夹（请先授予读写权限）' };
    try {
      await dh.getDirectoryHandle(cleanName, { create: true });
      return { ok: true, name: cleanName, path: joinVPath(parentPath, cleanName) };
    } catch (e) {
      return { ok: false, error: '新建文件夹失败：' + String((e && e.message) || e) };
    }
  };
  /**
   * Reads a book's page descriptors (with header-parsed w/h for local dir books).
   */
  VFS.prototype.getBookPages = async function (bookId) {
    var book = this.booksById.get(String(bookId));
    if (!book) return null;
    var loc = this.bookLocators.get(MHWEB.util.normPath(book.path));
    if (!loc && this.needsPermRoots.size > 0) {
      var granted = await this.ensurePathPermission(book.path, true, false);
      if (!granted) {
        granted = (await this.reauthorizeAll()) > 0;
      }
      if (granted) {
        await this.scanMangaRoots(this.lastMangaRoots || []);
        book = this.booksById.get(String(bookId)) || book;
        loc = this.bookLocators.get(MHWEB.util.normPath(book.path));
      }
    }
    if (!loc) return null;

    var pages = [];
    if (loc.kind === 'pdf') {
      var totalPdf = loc.numPages || (await this.getPdfDoc(loc.archivePath)).numPages;
      for (var pi = 0; pi < totalPdf; pi += 1) {
        pages.push({ arch: loc.archivePath, idx: pi });
      }
    } else if (loc.kind === 'rar') {
      var rr = await this.getRarReader(loc.archivePath);
      var rImgs = rr.listImages();
      var rFrom = loc.range ? loc.range[0] : 0;
      var rTo = loc.range ? Math.min(loc.range[1], rImgs.length) : rImgs.length;
      for (var ri2 = rFrom; ri2 < rTo; ri2 += 1) {
        pages.push({ arch: loc.archivePath, idx: ri2 });
      }
    } else if (loc.kind === 'zip') {
      var zr = await this.getZipReader(loc.archivePath);
      var imgs = zr.listImages();
      var from = loc.range ? loc.range[0] : 0;
      var to = loc.range ? Math.min(loc.range[1], imgs.length) : imgs.length;
      for (var i = from; i < to; i += 1) {
        pages.push({ arch: loc.archivePath, idx: i });
      }
    } else if (loc.kind === 'dir') {
      for (var j = 0; j < loc.imgNames.length; j += 1) {
        var ppath = joinVPath(loc.vpath, loc.imgNames[j]);
        var item = { local: ppath };
        // Parse header size for first 24 pages immediately so double-page spread layout never jumps
        if (j < 24 && loc.imgHandles[j]) {
          try {
            var f = await loc.imgHandles[j].getFile();
            var head = new Uint8Array(await f.slice(0, 65536).arrayBuffer());
            var dim = MHWEB.util.parseImageSize(head);
            if (dim && dim.w > 0 && dim.h > 0) { item.w = dim.w; item.h = dim.h; }
          } catch (e) { }
        }
        pages.push(item);
      }
    } else if (loc.kind === 'memdir') {
      for (var k = 0; k < loc.files.length; k += 1) {
        var mf = loc.files[k];
        var mitem = { local: joinVPath(loc.vpath, mf.name) };
        if (k < 24) {
          try {
            var mhead = new Uint8Array(await mf.file.slice(0, 65536).arrayBuffer());
            var mdim = MHWEB.util.parseImageSize(mhead);
            if (mdim && mdim.w > 0 && mdim.h > 0) { mitem.w = mdim.w; mitem.h = mdim.h; }
          } catch (e) { }
        }
        pages.push(mitem);
      }
    } else if (loc.kind === 'webdav') {
      for (var w = 0; w < loc.imgNames.length; w += 1) {
        pages.push({ local: joinVPath(loc.vpath, loc.imgNames[w]) });
      }
    }

    return {
      id: book.id,
      title: book.title,
      pages: pages,
      total: pages.length,
      note: '',
    };
  };

  VFS.prototype.getArchivePageBlob = async function (archivePath, idx) {
    var ext = extOf(archivePath);
    if (ext === '.pdf') {
      return this.renderPdfPageBlob(archivePath, idx, 1600);
    }
    if (ext === '.rar' || ext === '.cbr') {
      var rr = await this.getRarReader(archivePath);
      var rImgs = rr.listImages();
      var ri = Number(idx);
      if (!isFinite(ri) || ri < 0 || ri >= rImgs.length) return null;
      return rr.extractBlob(rImgs[ri]);
    }
    var zr = await this.getZipReader(archivePath);
    var imgs = zr.listImages();
    var i = Number(idx);
    if (!isFinite(i) || i < 0 || i >= imgs.length) return null;
    return zr.extractBlob(imgs[i]);
  };

  VFS.prototype.getCoverThumbBlob = async function (bookOrPath) {
    var book = typeof bookOrPath === 'object' ? bookOrPath
      : (this.booksById.get(String(bookOrPath)) || this.booksByPath.get(MHWEB.util.normPath(bookOrPath)));
    if (!book) return null;
    var cacheKey = 'thumb:' + book.id;
    var loc = this.bookLocators.get(MHWEB.util.normPath(book.path));
    if (!loc) {
      try {
        var cached = await MHWEB.idb.get('thumbs', cacheKey);
        if (cached && cached.blob) return cached.blob;
      } catch (e) { }
      return null;
    }

    var self = this;
    if (loc.kind === 'pdf') {
      try {
        var pdfCached = await MHWEB.idb.get('thumbs', cacheKey);
        if (pdfCached && pdfCached.blob && (!book.mtime || pdfCached.mtime === book.mtime)) {
          return pdfCached.blob;
        }
      } catch (e) { }
      var pdfBlob = await self.renderPdfPageBlob(loc.archivePath, 0, 360);
      if (pdfBlob) {
        MHWEB.idb.set('thumbs', cacheKey, { blob: pdfBlob, mtime: book.mtime || 0, at: Date.now() }).catch(function () { });
      }
      return pdfBlob;
    }
    return this.thumbQueue.getOrBuild(cacheKey, book.mtime || 0, async function () {
      if (loc.kind === 'rar') {
        var rIdx = loc.range ? loc.range[0] : 0;
        return self.getArchivePageBlob(loc.archivePath, rIdx);
      }
      if (loc.kind === 'zip') {
        var idx = loc.range ? loc.range[0] : 0;
        return self.getArchivePageBlob(loc.archivePath, idx);
      }
      if (loc.kind === 'dir' && loc.imgHandles && loc.imgHandles[0]) {
        return loc.imgHandles[0].getFile();
      }
      if (loc.kind === 'memdir' && loc.files && loc.files[0]) {
        return loc.files[0].file;
      }
      if (loc.kind === 'webdav' && loc.imgNames && loc.imgNames[0]) {
        var rel = loc.relPath ? (loc.relPath + '/' + loc.imgNames[0]) : loc.imgNames[0];
        return loc.wd.client.getBlob(rel);
      }
      return null;
    });
  };
  return { pdfJsPromise: pdfJsPromise, loadPdfJs: loadPdfJs, unrarPromise: unrarPromise, loadUnrar: loadUnrar, guessImageMime: guessImageMime };
};
