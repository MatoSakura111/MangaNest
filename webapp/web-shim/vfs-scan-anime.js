/** 子模块：vfs-scan-anime.js（从 vfs.js 拆分）：动画根目录扫描、剧集分组与字幕旁路读取。 */
window.MHVFS_SCAN_ANIME = function (C) {
  'use strict';
  var VFS = C.VFS, MHWEB = C.MHWEB, SUB_RE = C.SUB_RE, shouldSkipAnimeDir = C.shouldSkipAnimeDir, VID_RE = C.VID_RE, joinVPath = C.joinVPath, parseEpisode = C.parseEpisode, stripBgmTag = C.stripBgmTag, extractBgmId = C.extractBgmId, natCmp = C.natCmp, ANIME_RULES_VER = C.ANIME_RULES_VER;
  /**
   * Scans anime roots for videos and sidecar subtitles; groups episodes into series
   * matching Rust `anime_service.rs` shape.
   */
  VFS.prototype.scanAnimeRoots = async function (roots, opts) {
    await this.init();
    var allowPrompt = !!(opts && opts.allowPrompt);
    var files = [];
    var seenPaths = new Set();
    var self = this;

    function pushAnimeFile(rec) {
      var k = MHWEB.util.normPath(rec.path);
      if (!k || seenPaths.has(k)) return;
      seenPaths.add(k);
      files.push(rec);
    }

    function parseSeasonDir(seg) {
      var s = String(seg || '').trim();
      var m = s.match(/^(?:season\s*|s)(\d{1,2})$/i) || s.match(/^第\s*(\d{1,2})\s*[季期部]$/);
      return m ? Number(m[1]) : 0;
    }

    async function collectZipSubs(file, zipVpath, subs) {
      if (!file || !MHWEB.ZipStreamReader || typeof MHWEB.ZipStreamReader.open !== 'function') return;
      try {
        var zr = await MHWEB.ZipStreamReader.open(file);
        var entries = (zr && Array.isArray(zr.entries)) ? zr.entries : [];
        for (var zi = 0; zi < entries.length; zi += 1) {
          var en = entries[zi];
          if (!en || !en.name || en.name.endsWith('/') || !SUB_RE.test(en.name)) continue;
          if (en.name.indexOf('__MACOSX/') >= 0) continue;
          var base = en.name.split('/').pop() || en.name;
          subs.push({ name: base, path: 'zipsub::' + zipVpath + '::' + en.name });
        }
      } catch (e) { }
    }

    async function walkAnimeDir(dh, vpath, depth) {
      if (depth > 5) return;
      var vids = [];
      var subs = [];
      var subZips = [];
      var dirs = [];
      for await (var pair of dh.entries()) {
        var name = pair[0], h = pair[1];
        if (h.kind === 'directory') {
          if (shouldSkipAnimeDir(name)) continue;
          dirs.push({ name: name, handle: h });
        } else if (depth > 0) {
          if (VID_RE.test(name)) vids.push({ name: name, handle: h });
          else if (SUB_RE.test(name)) subs.push({ name: name, path: joinVPath(vpath, name) });
          else if (/\.zip$/i.test(name)) subZips.push({ name: name, handle: h });
        }
      }
      if (vids.length > 0 && subZips.length > 0) {
        for (var szi = 0; szi < subZips.length; szi += 1) {
          try {
            var zf = await subZips[szi].handle.getFile();
            await collectZipSubs(zf, joinVPath(vpath, subZips[szi].name), subs);
          } catch (e) { }
        }
      }
      for (var i = 0; i < vids.length; i += 1) {
        var vf = await vids[i].handle.getFile();
        var ep = parseEpisode(vf.name);
        pushAnimeFile({
          path: joinVPath(vpath, vf.name),
          dir: vpath,
          name: vf.name,
          s: ep.s,
          e: ep.e,
          bytes: vf.size || 0,
          mtime: Math.floor((vf.lastModified || Date.now()) / 1000),
          subs: subs.slice(),
        });
      }
      for (var j = 0; j < dirs.length; j += 1) {
        await walkAnimeDir(dirs[j].handle, joinVPath(vpath, dirs[j].name), depth + 1);
      }
    }

    async function walkAnimeWebDav(wd, relPath, vpath, depth) {
      if (depth > 4 || files.length >= 4000) return;
      var items;
      try { items = await wd.client.list(relPath); } catch (e) { return; }
      var subs = items
        .filter(function (x) { return !x.isDir && SUB_RE.test(x.name); })
        .map(function (x) { return { name: x.name, path: joinVPath(vpath, x.name) }; });
      for (var i = 0; i < items.length; i += 1) {
        var it = items[i];
        if (it.isDir) {
          if (shouldSkipAnimeDir(it.name)) continue;
          var nextRel = relPath ? (relPath + '/' + it.name) : it.name;
          await walkAnimeWebDav(wd, nextRel, joinVPath(vpath, it.name), depth + 1);
        } else if (depth > 0 && VID_RE.test(it.name)) {
          var ep = parseEpisode(it.name);
          pushAnimeFile({
            path: joinVPath(vpath, it.name),
            dir: vpath,
            name: it.name,
            s: ep.s,
            e: ep.e,
            bytes: it.size || 0,
            mtime: Math.floor((it.mtime || Date.now()) / 1000),
            subs: subs.slice(),
          });
        }
      }
    }

    var scanList = (roots || []).filter(Boolean);
    for (var ri = 0; ri < scanList.length; ri += 1) {
      var rpath = String(scanList[ri]).replace(/\\/g, '/').replace(/\/+$/, '');
      var sp = this.splitMount(rpath);
      if (!sp) continue;
      if (this.localHandles.has(sp.mount)) {
        var dh = await this.resolveHandleDir(rpath, allowPrompt);
        if (dh) await walkAnimeDir(dh, rpath, 0);
      } else if (this.fallbackTrees.has(sp.mount)) {
        var tree = this.fallbackTrees.get(sp.mount);
        var pref = String(sp.rel || '').replace(/^\/+|\/+$/g, '');
        var subsByDir = new Map();
        tree.forEach(function (f, rel) {
          if (pref && rel !== pref && rel.indexOf(pref + '/') !== 0) return;
          if (!SUB_RE.test(f.name)) return;
          var full = joinVPath(sp.mount, rel);
          var dir = full.slice(0, full.lastIndexOf('/'));
          if (!subsByDir.has(dir)) subsByDir.set(dir, []);
          subsByDir.get(dir).push({ name: f.name, path: full });
        });
        tree.forEach(function (f, rel) {
          if (pref && rel !== pref && rel.indexOf(pref + '/') !== 0) return;
          var segs = rel.split('/');
          segs.pop();
          if (segs.some(function (sg) { return shouldSkipAnimeDir(sg); })) return;
          if (!VID_RE.test(f.name)) return;
          var full = joinVPath(sp.mount, rel);
          var dir = full.slice(0, full.lastIndexOf('/'));
          if (dir === rpath) return;
          var ep = parseEpisode(f.name);
          pushAnimeFile({
            path: full, dir: dir, name: f.name, s: ep.s, e: ep.e,
            bytes: f.size || 0, mtime: Math.floor((f.lastModified || Date.now()) / 1000),
            subs: (subsByDir.get(dir) || []).slice(),
          });
        });
      } else if (this.webdavClients.has(sp.mount)) {
        await walkAnimeWebDav(this.webdavClients.get(sp.mount), sp.rel, rpath, 0);
      }
    }

    // Include dropped video files (and sidecar subtitles)
    var dropSubs = [];
    this.dropFiles.forEach(function (f, vp) {
      if (SUB_RE.test(f.name)) dropSubs.push({ name: f.name, path: vp });
    });
    this.dropFiles.forEach(function (f, vp) {
      if (!VID_RE.test(f.name)) return;
      var ep = parseEpisode(f.name);
      pushAnimeFile({
        path: vp, dir: 'drop:/', name: f.name, s: ep.s, e: ep.e,
        bytes: f.size || 0, mtime: Math.floor((f.lastModified || Date.now()) / 1000), subs: dropSubs.slice(),
      });
    });

    // Preserve cached animeIndex if local permission expired and scan returned nothing
    if (files.length === 0 && this.needsPermRoots.size > 0
      && this.animeIndex && Array.isArray(this.animeIndex.files) && this.animeIndex.files.length > 0) {
      return this.animeIndex;
    }

    // Group by series directory (lifting Season XX / S02 / 第2季 subfolders to parent series)
    var map = new Map();
    for (var fi = 0; fi < files.length; fi += 1) {
      var f = files[fi];
      var key = f.dir;
      var epSeason = f.s;
      var parts = key.split('/');
      var lastSeg = parts[parts.length - 1] || '';
      var dirSeason = parseSeasonDir(lastSeg);
      if (dirSeason > 0 && parts.length > 2) {
        parts.pop();
        key = parts.join('/');
        if (!epSeason) epSeason = dirSeason;
      }
      if (!map.has(key)) {
        var rawDirName = key.split('/').pop() || '未分类番剧';
        map.set(key, {
          dir: key,
          name: stripBgmTag(rawDirName) || rawDirName,
          bgmId: extractBgmId(rawDirName),
          count: 0,
          bytes: 0,
          latest: 0,
          eps: [],
          sites: [],
          score: 0,
          online: false,
        });
      }
      var ser = map.get(key);
      ser.eps.push({
        path: f.path,
        name: f.name,
        s: epSeason,
        e: f.e,
        bytes: f.bytes,
        mtime: f.mtime,
        subs: f.subs || [],
      });
      ser.count += 1;
      ser.bytes += f.bytes;
      if (f.mtime > ser.latest) ser.latest = f.mtime;
    }

    var series = Array.from(map.values());
    if (series.length > 1) {
      var dirSet = series.map(function (s) { return String(s.dir || '').replace(/\/+$/, '').toLowerCase(); });
      var containers = new Set();
      for (var ci = 0; ci < dirSet.length; ci += 1) {
        var pre = dirSet[ci] + '/';
        for (var cj = 0; cj < dirSet.length; cj += 1) {
          if (ci !== cj && dirSet[cj].indexOf(pre) === 0) {
            containers.add(dirSet[ci]);
            break;
          }
        }
      }
      if (containers.size > 0) {
        series = series.filter(function (s) {
          return !containers.has(String(s.dir || '').replace(/\/+$/, '').toLowerCase());
        });
      }
    }
    series.forEach(function (s) {
      var hasMultiSeason = s.eps.some(function (ep) { return ep.s >= 2; });
      s.eps.sort(function (a, b) {
        var sa = a.s || (hasMultiSeason ? 99 : 1);
        var sb = b.s || (hasMultiSeason ? 99 : 1);
        var ea = a.e || 9999;
        var eb = b.e || 9999;
        return (sa - sb) || (ea - eb) || natCmp(a.name, b.name);
      });
    });
    series.sort(function (a, b) { return (b.latest - a.latest) || natCmp(a.name, b.name); });

    this.animeIndex = {
      ver: ANIME_RULES_VER,
      files: files,
      series: series,
      ts: Date.now() / 1000,
      at: new Date().toISOString(),
    };
    await MHWEB.idb.set('kv', 'anime_index', this.animeIndex);
    return this.animeIndex;
  };

  VFS.prototype.findAnimeSidecarSubs = function (videoPath) {
    var list = (this.animeIndex && this.animeIndex.files) || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].path === videoPath) return list[i].subs || [];
    }
    return [];
  };

  VFS.prototype.readAnimeSubtitle = async function (subPath) {
    var sp = String(subPath || '');
    if (sp.indexOf('zipsub::') === 0) {
      var rest = sp.slice('zipsub::'.length);
      var sep = rest.indexOf('::');
      if (sep < 0) return '';
      var zipPath = rest.slice(0, sep);
      var entryName = rest.slice(sep + 2);
      var zf = await this.resolveFile(zipPath);
      if (!zf || !MHWEB.ZipStreamReader || typeof MHWEB.ZipStreamReader.open !== 'function') return '';
      var zr = await MHWEB.ZipStreamReader.open(zf);
      var target = null;
      var entries = (zr && Array.isArray(zr.entries)) ? zr.entries : [];
      for (var ei = 0; ei < entries.length; ei += 1) {
        if (entries[ei] && entries[ei].name === entryName) { target = entries[ei]; break; }
      }
      if (!target) return '';
      var bytes = await zr.extractBytes(target);
      if (!bytes) return '';
      return MHWEB.util.decodeSubtitleBytes(bytes);
    }
    var sf = await this.resolveFile(sp);
    if (!sf) return '';
    return MHWEB.util.decodeSubtitleBytes(await sf.arrayBuffer());
  };
};
