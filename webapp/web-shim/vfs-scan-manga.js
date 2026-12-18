/** 子模块：vfs-scan-manga.js（从 vfs.js 拆分）：漫画根目录扫描与书目索引。 */
window.MHVFS_SCAN_MANGA = function (C) {
  'use strict';
  var VFS = C.VFS, MHWEB = C.MHWEB, stripExt = C.stripExt, extOf = C.extOf, shouldSkipDir = C.shouldSkipDir, IMG_RE = C.IMG_RE, ARCH_RE = C.ARCH_RE, UNSUP_ARCH_RE = C.UNSUP_ARCH_RE, joinVPath = C.joinVPath, natCmp = C.natCmp;
  /**
   * Scans a manga root (local handle, fallback tree, webdav mount, or drop files)
   * and produces Book records matching Rust `mh_core::library::Book` field-for-field.
   */
  VFS.prototype.scanMangaRoots = async function (roots) {
    await this.init();
    var allBooks = [];
    var cats = new Set();
    var ignored = [];
    var seenIds = new Set();
    var self = this;
    var scan = this.scanState || (this.scanState = {});
    scan.running = true;
    scan.cancelled = false;
    scan.phase = '读取目录';
    scan.dirs = 0;
    scan.books = 0;
    scan.current = '';
    scan.startedAt = Date.now();
    scan.finishedAt = 0;
    this.scanCancel = false;
    function isCancelled() { return self.scanCancel === true; }
    function noteScan(phase, cur) {
      if (phase) scan.phase = phase;
      if (cur !== undefined) scan.current = cur;
      scan.books = allBooks.length;
    }

    function registerBook(book, locator) {
      if (seenIds.has(book.id)) return;
      seenIds.add(book.id);
      allBooks.push(book);
      self.booksById.set(String(book.id), book);
      self.booksByPath.set(MHWEB.util.normPath(book.path), book);
      self.bookLocators.set(MHWEB.util.normPath(book.path), locator);
      if (book.category) cats.add(book.category);
    }

    async function inspectArchive(vpath, fileObj, category) {
      var baseName = stripExt(fileObj.name);
      var ext = extOf(fileObj.name);
      noteScan('解析压缩包', vpath);
      try {
        if (ext === '.pdf') {
          var pdfMetaKey = 'pdf_pages:' + MHWEB.util.normPath(vpath) + ':' + (fileObj.size || 0) + ':' + (fileObj.lastModified || 0);
          var numPages = 0;
          try {
            numPages = Number(await MHWEB.idb.get('kv', pdfMetaKey)) || 0;
          } catch (e) { }
          if (!numPages) {
            var doc = await self.getPdfDoc(vpath, fileObj);
            numPages = Number(doc && doc.numPages) || 0;
            if (numPages > 0) MHWEB.idb.set('kv', pdfMetaKey, numPages).catch(function () { });
          }
          if (!numPages) return;
          var pdfBook = {
            id: MHWEB.util.hashBookId(vpath),
            title: baseName,
            path: vpath,
            archiveSrc: '',
            archiveRange: [],
            category: category,
            count: numPages,
            totalImages: numPages,
            pages: [],
            uploaded: 0,
            localExists: true,
            diskOnly: true,
            cloudOnly: false,
            archiveFile: true,
            archiveKind: 'pdf',
            archiveExt: ext,
            archiveCount: 1,
            archiveImages: numPages,
            thumbSource: 'arch',
            bytes: fileObj.size || 0,
            mtime: Math.floor((fileObj.lastModified || Date.now()) / 1000),
          };
          registerBook(pdfBook, { kind: 'pdf', archivePath: vpath, numPages: numPages });
          return;
        }

        if (ext === '.rar' || ext === '.cbr') {
          var rarMetaKey = 'rar_meta:' + MHWEB.util.normPath(vpath);
          var fSize = Number(fileObj.size) || 0;
          var fMtime = Number(fileObj.lastModified) || 0;
          var rImgs = null;
          try {
            var cachedRar = await MHWEB.idb.get('kv', rarMetaKey);
            if (cachedRar && cachedRar.size === fSize && cachedRar.mtime === fMtime && Array.isArray(cachedRar.imgs)) {
              rImgs = cachedRar.imgs;
            }
          } catch (e) { }
          if (!rImgs) {
            var rr = await self.getRarReader(vpath, fileObj);
            rImgs = rr.listImages();
            MHWEB.idb.set('kv', rarMetaKey, { size: fSize, mtime: fMtime, imgs: rImgs }).catch(function () { });
          }
          if (!rImgs.length) return;
          var rParts = MHWEB.zipSplitParts(rImgs);
          if (rParts.length >= 2) {
            for (var rpi = 0; rpi < rParts.length; rpi += 1) {
              var rpt = rParts[rpi];
              var rPartPath = vpath + '#' + rpt.rawDir;
              var rCnt = rpt.to - rpt.from;
              registerBook({
                id: MHWEB.util.hashBookId(rPartPath),
                title: baseName + ' ' + rpt.label,
                path: rPartPath,
                archiveSrc: vpath,
                archiveRange: [rpt.from, rpt.to],
                category: category,
                count: rCnt,
                totalImages: rCnt,
                pages: [],
                uploaded: 0,
                localExists: true,
                diskOnly: true,
                cloudOnly: false,
                archiveFile: true,
                archiveKind: 'rar',
                archiveExt: ext,
                archiveCount: 1,
                archiveImages: rCnt,
                thumbSource: 'arch',
                bytes: Math.round((fileObj.size || 0) * (rCnt / rImgs.length)),
                mtime: Math.floor((fileObj.lastModified || Date.now()) / 1000),
              }, { kind: 'rar', archivePath: vpath, range: [rpt.from, rpt.to] });
            }
          } else {
            registerBook({
              id: MHWEB.util.hashBookId(vpath),
              title: baseName,
              path: vpath,
              archiveSrc: '',
              archiveRange: [],
              category: category,
              count: rImgs.length,
              totalImages: rImgs.length,
              pages: [],
              uploaded: 0,
              localExists: true,
              diskOnly: true,
              cloudOnly: false,
              archiveFile: true,
              archiveKind: 'rar',
              archiveExt: ext,
              archiveCount: 1,
              archiveImages: rImgs.length,
              thumbSource: 'arch',
              bytes: fileObj.size || 0,
              mtime: Math.floor((fileObj.lastModified || Date.now()) / 1000),
            }, { kind: 'rar', archivePath: vpath, range: [0, rImgs.length] });
          }
          return;
        }

        var zr = await MHWEB.ZipStreamReader.open(fileObj);
        self.setZipCache(MHWEB.util.normPath(vpath), Promise.resolve(zr));
        var imgs = zr.listImages();
        if (!imgs.length) return;
        var parts = MHWEB.zipSplitParts(imgs.map(function (e) { return e.name; }));
        if (parts.length >= 2) {
          for (var pi = 0; pi < parts.length; pi += 1) {
            var pt = parts[pi];
            var partPath = vpath + '#' + pt.rawDir;
            var cnt = pt.to - pt.from;
            var book = {
              id: MHWEB.util.hashBookId(partPath),
              title: baseName + ' ' + pt.label,
              path: partPath,
              archiveSrc: vpath,
              archiveRange: [pt.from, pt.to],
              category: category,
              count: cnt,
              totalImages: cnt,
              pages: [],
              uploaded: 0,
              localExists: true,
              diskOnly: true,
              cloudOnly: false,
              archiveFile: true,
              archiveKind: 'zip',
              archiveExt: ext,
              archiveCount: 1,
              archiveImages: cnt,
              thumbSource: 'arch',
              bytes: Math.round((fileObj.size || 0) * (cnt / imgs.length)),
              mtime: Math.floor((fileObj.lastModified || Date.now()) / 1000),
            };
            registerBook(book, { kind: 'zip', archivePath: vpath, range: [pt.from, pt.to] });
          }
        } else {
          var single = {
            id: MHWEB.util.hashBookId(vpath),
            title: baseName,
            path: vpath,
            archiveSrc: '',
            archiveRange: [],
            category: category,
            count: imgs.length,
            totalImages: imgs.length,
            pages: [],
            uploaded: 0,
            localExists: true,
            diskOnly: true,
            cloudOnly: false,
            archiveFile: true,
            archiveKind: 'zip',
            archiveExt: ext,
            archiveCount: 1,
            archiveImages: imgs.length,
            thumbSource: 'arch',
            bytes: fileObj.size || 0,
            mtime: Math.floor((fileObj.lastModified || Date.now()) / 1000),
          };
          registerBook(single, { kind: 'zip', archivePath: vpath, range: [0, imgs.length] });
        }
      } catch (e) {
        ignored.push({ path: vpath, name: fileObj.name, ext: ext, bytes: fileObj.size || 0 });
      }
    }

    async function walkHandle(dirHandle, vpath, depth, topCat) {
      if (depth > 6 || allBooks.length >= 8000 || isCancelled()) return;
      var imgEntries = [];
      var subDirs = [];
      var archives = [];
      scan.dirs += 1;
      noteScan('读取目录', vpath);

      for await (var pair of dirHandle.entries()) {
        if (isCancelled()) return;
        var name = pair[0], h = pair[1];
        if (h.kind === 'directory') {
          if (shouldSkipDir(name)) continue;
          subDirs.push({ name: name, handle: h });
        } else {
          if (IMG_RE.test(name)) imgEntries.push({ name: name, handle: h });
          else if (ARCH_RE.test(name)) archives.push({ name: name, handle: h });
          else if (UNSUP_ARCH_RE.test(name) && ignored.length < 200) {
            ignored.push({ path: joinVPath(vpath, name), name: name, ext: extOf(name), bytes: 0 });
          }
        }
      }

      imgEntries.sort(function (a, b) { return natCmp(a.name, b.name); });
      subDirs.sort(function (a, b) { return natCmp(a.name, b.name); });
      archives.sort(function (a, b) { return natCmp(a.name, b.name); });

      for (var ai = 0; ai < archives.length; ai += 1) {
        if (isCancelled()) return;
        var af = await archives[ai].handle.getFile();
        await inspectArchive(joinVPath(vpath, archives[ai].name), af, depth >= 1 ? topCat : '');
        noteScan('读取目录', vpath);
      }
      if (isCancelled()) return;

      // Rule from Rust library.rs: if directory directly contains images, treat as a book and stop recursing.
      if (imgEntries.length > 0 && (depth > 0 || (subDirs.length === 0 && archives.length === 0))) {
        var bytes = 0;
        var mtime = 0;
        try {
          var firstFile = await imgEntries[0].handle.getFile();
          mtime = Math.floor((firstFile.lastModified || Date.now()) / 1000);
          bytes = (firstFile.size || 0) * imgEntries.length;
        } catch (e) { }
        var title = vpath.split('/').pop() || '未命名';
        var cat = depth >= 2 ? topCat : '';
        var book = {
          id: MHWEB.util.hashBookId(vpath),
          title: title,
          path: vpath,
          archiveSrc: '',
          archiveRange: [],
          category: cat,
          count: imgEntries.length,
          totalImages: imgEntries.length,
          pages: [],
          uploaded: 0,
          localExists: true,
          diskOnly: true,
          cloudOnly: false,
          archiveFile: false,
          archiveKind: '',
          archiveExt: '',
          archiveCount: 0,
          archiveImages: 0,
          thumbSource: 'local',
          bytes: bytes,
          mtime: mtime || Math.floor(Date.now() / 1000),
        };
        registerBook(book, {
          kind: 'dir',
          dirHandle: dirHandle,
          vpath: vpath,
          imgNames: imgEntries.map(function (e) { return e.name; }),
          imgHandles: imgEntries.map(function (e) { return e.handle; }),
        });
        return;
      }

      for (var di = 0; di < subDirs.length; di += 1) {
        if (isCancelled()) return;
        var sd = subDirs[di];
        var nextCat = depth === 0 ? sd.name : topCat;
        await walkHandle(sd.handle, joinVPath(vpath, sd.name), depth + 1, nextCat);
      }
    }

    async function scanFallbackTree(mountPath, relPrefix) {
      var tree = self.fallbackTrees.get(mountPath);
      if (!tree) return;
      var normPref = String(relPrefix || '').replace(/^\/+|\/+$/g, '');
      var byDir = new Map();
      tree.forEach(function (file, rel) {
        if (normPref && rel !== normPref && rel.indexOf(normPref + '/') !== 0) return;
        var subRel = normPref ? rel.slice(normPref.length + 1) : rel;
        var segs = subRel.split('/').filter(Boolean);
        if (!segs.length) return;
        var fname = segs.pop();
        if (segs.some(function (sg) { return shouldSkipDir(sg); })) return;
        var dirRel = segs.join('/');
        if (ARCH_RE.test(fname)) {
          var cat = segs.length ? segs[0] : '';
          byDir.set('__arch__:' + rel, { isArch: true, file: file, vpath: joinVPath(mountPath, rel), cat: cat });
          return;
        }
        if (!IMG_RE.test(fname)) return;
        var fullDirRel = normPref ? (dirRel ? (normPref + '/' + dirRel) : normPref) : dirRel;
        if (!byDir.has(fullDirRel)) byDir.set(fullDirRel, { isArch: false, files: [], segs: segs });
        byDir.get(fullDirRel).files.push({ name: fname, file: file });
      });

      var entries = Array.from(byDir.entries());
      noteScan('读取目录', mountPath);
      for (var i = 0; i < entries.length; i += 1) {
        if (isCancelled()) return;
        var rec = entries[i][1];
        if (rec.isArch) {
          await inspectArchive(rec.vpath, rec.file, rec.cat);
          noteScan('读取目录', mountPath);
          continue;
        }
        rec.files.sort(function (a, b) { return natCmp(a.name, b.name); });
        var dirRel = entries[i][0];
        var vpath = dirRel ? joinVPath(mountPath, dirRel) : mountPath;
        var title = rec.segs.length ? rec.segs[rec.segs.length - 1] : mountPath.replace('local:/', '');
        var cat = rec.segs.length >= 2 ? rec.segs[0] : '';
        var bytes = rec.files.reduce(function (s, x) { return s + (x.file.size || 0); }, 0);
        var book = {
          id: MHWEB.util.hashBookId(vpath),
          title: title,
          path: vpath,
          archiveSrc: '',
          archiveRange: [],
          category: cat,
          count: rec.files.length,
          totalImages: rec.files.length,
          pages: [],
          uploaded: 0,
          localExists: true,
          diskOnly: true,
          cloudOnly: false,
          archiveFile: false,
          archiveKind: '',
          archiveExt: '',
          archiveCount: 0,
          archiveImages: 0,
          thumbSource: 'local',
          bytes: bytes,
          mtime: Math.floor(((rec.files[0] && rec.files[0].file.lastModified) || Date.now()) / 1000),
        };
        registerBook(book, { kind: 'memdir', vpath: vpath, files: rec.files });
      }
    }

    async function walkWebDav(wd, relPath, vpath, depth, topCat) {
      if (depth > 3 || allBooks.length >= 2000 || isCancelled()) return;
      scan.dirs += 1;
      noteScan('读取目录', vpath);
      var items;
      try { items = await wd.client.list(relPath); } catch (e) { return; }
      var imgs = items.filter(function (x) { return !x.isDir && IMG_RE.test(x.name); });
      var archs = items.filter(function (x) { return !x.isDir && ARCH_RE.test(x.name); });
      var dirs = items.filter(function (x) { return x.isDir && !shouldSkipDir(x.name); });
      imgs.sort(function (a, b) { return natCmp(a.name, b.name); });
      archs.sort(function (a, b) { return natCmp(a.name, b.name); });
      for (var ai = 0; ai < archs.length; ai += 1) {
        if (isCancelled()) return;
        var ar = archs[ai];
        var ext = extOf(ar.name);
        var archRel = relPath ? (relPath + '/' + ar.name) : ar.name;
        var archVp = joinVPath(vpath, ar.name);
        var archCat = depth >= 1 ? topCat : '';
        var archTitle = ar.name.replace(/\.[^.]+$/, '');
        var akind = ext === '.pdf' ? 'pdf' : ((ext === '.cbr' || ext === '.rar') ? 'rar' : 'zip');
        var abook = {
          id: MHWEB.util.hashBookId(archVp),
          title: archTitle,
          path: archVp,
          archiveSrc: archVp,
          archiveRange: [],
          category: archCat,
          count: 0,
          totalImages: 0,
          pages: [],
          uploaded: 0,
          localExists: true,
          diskOnly: true,
          cloudOnly: false,
          archiveFile: true,
          archiveKind: akind,
          archiveExt: ext,
          archiveCount: 0,
          archiveImages: 0,
          thumbSource: 'local',
          bytes: ar.size || 0,
          mtime: Math.floor((ar.mtime || Date.now()) / 1000),
        };
        registerBook(abook, {
          kind: akind,
          archivePath: archVp,
          webdavClient: wd.client,
          relPath: archRel,
          size: ar.size || 0,
        });
      }
      if (imgs.length > 0 && depth > 0) {
        var title = vpath.split('/').pop() || 'WebDAV';
        var book = {
          id: MHWEB.util.hashBookId(vpath),
          title: title,
          path: vpath,
          archiveSrc: '',
          archiveRange: [],
          category: depth >= 2 ? topCat : '',
          count: imgs.length,
          totalImages: imgs.length,
          pages: [],
          uploaded: 0,
          localExists: true,
          diskOnly: true,
          cloudOnly: false,
          archiveFile: false,
          archiveKind: '',
          archiveExt: '',
          archiveCount: 0,
          archiveImages: 0,
          thumbSource: 'local',
          bytes: imgs.reduce(function (s, x) { return s + (x.size || 0); }, 0),
          mtime: Math.floor(((imgs[0] && imgs[0].mtime) || Date.now()) / 1000),
        };
        registerBook(book, {
          kind: 'webdav',
          wd: wd,
          relPath: relPath,
          vpath: vpath,
          imgNames: imgs.map(function (x) { return x.name; }),
        });
        return;
      }
      for (var i = 0; i < dirs.length; i += 1) {
        if (isCancelled()) return;
        var d = dirs[i];
        var nextRel = relPath ? (relPath + '/' + d.name) : d.name;
        var nextCat = depth === 0 ? d.name : topCat;
        await walkWebDav(wd, nextRel, joinVPath(vpath, d.name), depth + 1, nextCat);
      }
    }

    var prevById = new Map(this.booksById);
    var prevByPath = new Map(this.booksByPath);
    var prevLoc = new Map(this.bookLocators);
    var prevRoots = this.lastMangaRoots;
    function restorePrevMaps() {
      self.booksById.clear(); prevById.forEach(function (v, k) { self.booksById.set(k, v); });
      self.booksByPath.clear(); prevByPath.forEach(function (v, k) { self.booksByPath.set(k, v); });
      self.bookLocators.clear(); prevLoc.forEach(function (v, k) { self.bookLocators.set(k, v); });
      self.lastMangaRoots = prevRoots;
    }
    try {
    var scanList = (roots || []).filter(Boolean);
    var activeMounts = new Set();
    for (var mi = 0; mi < scanList.length; mi += 1) {
      var msp = this.splitMount(scanList[mi]);
      if (msp) activeMounts.add(msp.mount);
    }
    this.needsPermRoots.forEach(function (mp) {
      if (!activeMounts.has(mp) || !self.localHandles.has(mp)) self.needsPermRoots.delete(mp);
    });
    this.booksById.clear();
    this.booksByPath.clear();
    this.bookLocators.clear();
    this.lastMangaRoots = scanList.slice();
    for (var ri = 0; ri < scanList.length; ri += 1) {
      if (isCancelled()) break;
      var rpath = String(scanList[ri]).replace(/\\/g, '/').replace(/\/+$/, '');
      var sp = this.splitMount(rpath);
      if (!sp) continue;
      if (this.localHandles.has(sp.mount)) {
        var dh = await this.resolveHandleDir(rpath, false);
        if (dh) await walkHandle(dh, rpath, 0, '');
      } else if (this.fallbackTrees.has(sp.mount)) {
        await scanFallbackTree(sp.mount, sp.rel);
      } else if (this.webdavClients.has(sp.mount)) {
        await walkWebDav(this.webdavClients.get(sp.mount), sp.rel, rpath, 0, '');
      }
    }
    if (isCancelled()) {
      restorePrevMaps();
      return { books: [], cats: [], ignored: [], needsPerm: this.needsPermRoots.size > 0, cancelled: true };
    }
    noteScan('整理书目', '');
    // Also include any dragged-and-dropped / single-imported archives and loose images
    var dropEntries = Array.from(this.dropFiles.entries());
    var dropImages = [];
    for (var di = 0; di < dropEntries.length; di += 1) {
      if (isCancelled()) {
        restorePrevMaps();
        return { books: [], cats: [], ignored: [], needsPerm: this.needsPermRoots.size > 0, cancelled: true };
      }
      var dvp = dropEntries[di][0], df = dropEntries[di][1];
      if (ARCH_RE.test(df.name)) {
        await inspectArchive(dvp, df, '');
      } else if (IMG_RE.test(df.name)) {
        dropImages.push({ name: df.name, file: df });
      }
    }
    if (dropImages.length) {
      dropImages.sort(function (a, b) { return natCmp(a.name, b.name); });
      var imgVp = 'drop:/__imported_images__';
      var imgId = MHWEB.util.bookId(imgVp);
      var imgTotalBytes = dropImages.reduce(function (s, x) { return s + (x.file.size || 0); }, 0);
      var imgBook = {
        id: imgId, title: '本地导入图片 (' + dropImages.length + ' 页)',
        path: imgVp, dir: imgVp, cat: '', kind: 'dir',
        pages: dropImages.length, bytes: imgTotalBytes, mtime: Date.now() / 1000,
      };
      allBooks.push(imgBook);
      this.booksById.set(imgId, imgBook);
      this.booksByPath.set(MHWEB.util.normPath(imgVp), imgBook);
      this.bookLocators.set(MHWEB.util.normPath(imgVp), {
        kind: 'files',
        files: dropImages.map(function (x) { return x.file; }),
      });
    }

    var sortedCats = Array.from(cats).sort(natCmp);
    if (allBooks.length > 0) {
      MHWEB.idb.set('kv', 'manga_library_cache', {
        books: allBooks,
        cats: sortedCats,
        ignored: ignored,
        ts: Date.now(),
      }).catch(function () { });
    } else if (this.needsPermRoots.size > 0) {
      try {
        var cached = await MHWEB.idb.get('kv', 'manga_library_cache');
        if (cached && Array.isArray(cached.books) && cached.books.length) {
          for (var ci = 0; ci < cached.books.length; ci += 1) {
            var cb = cached.books[ci];
            if (!cb || !cb.id) continue;
            this.booksById.set(String(cb.id), cb);
            this.booksByPath.set(MHWEB.util.normPath(cb.path), cb);
          }
          allBooks = cached.books;
          sortedCats = Array.isArray(cached.cats) ? cached.cats : [];
          ignored = Array.isArray(cached.ignored) ? cached.ignored : [];
        }
      } catch (e) { }
    }

    return {
      books: allBooks,
      cats: sortedCats,
      ignored: ignored,
      needsPerm: this.needsPermRoots.size > 0,
      cancelled: false,
    };
    } catch (err) {
      scan.phase = '扫描失败';
      scan.failed = true;
      throw err;
    } finally {
      var wasCancelled = isCancelled();
      scan.running = false;
      scan.cancelled = wasCancelled;
      scan.books = allBooks.length;
      scan.finishedAt = Date.now();
      if (wasCancelled) scan.phase = '已停止';
      else if (!scan.failed) scan.phase = '完成';
      scan.failed = false;
      self.scanCancel = false;
    }
  };

};
