/** 子模块：mhvapi_routes_g2.js（从 virtual-api.js 拆分）：目录浏览/书库/元数据/缩略图/阅读进度/在线漫画源。 */
window.MHVAPI_ROUTES_G2 = function (C) {
  'use strict';
  var MHWEB = C.MHWEB, onlineJsCache = C.onlineJsCache, queueState = C.queueState, saveConfig = C.saveConfig, getProgress = C.getProgress, saveProgress = C.saveProgress, getBookMetaMap = C.getBookMetaMap, saveBookMetaMap = C.saveBookMetaMap, guessAuthorFromPath = C.guessAuthorFromPath, getOnlineSourcesList = C.getOnlineSourcesList, parseSourceHeader = C.parseSourceHeader, getOnlineSourceJs = C.getOnlineSourceJs, jsonResp = C.jsonResp, blobResp = C.blobResp, parseJsonBody = C.parseJsonBody, mangaRootsOf = C.mangaRootsOf, parseTagList = C.parseTagList;
  return async function (m, pathname, q, rawBody, cfg) {
    // ---------------- Directory Picking & VFS ----------------
    if (pathname === '/api/browse') {
      try {
        var picked = await MHWEB.vfs.pickDirectoryNative();
        if (!picked) return jsonResp({ ok: true, path: '' });
        return jsonResp({ ok: true, path: picked });
      } catch (e) {
        return jsonResp({ ok: false, needInternal: true, error: String((e && e.message) || e) });
      }
    }

    if (pathname === '/api/browse_files') {
      try {
        var addedFiles = await MHWEB.vfs.pickLocalFiles({ persist: true });
        return jsonResp({ ok: true, paths: addedFiles, persisted: MHWEB.vfs.supportsOPFS() });
      } catch (e) {
        return jsonResp({ ok: false, error: String((e && e.message) || e) });
      }
    }

    if (pathname === '/api/list_dir') {
      var dirPath = q.get('path') || '';
      var allowFiles = q.get('files') === '1' || q.get('files') === 'true';
      return jsonResp(await MHWEB.vfs.listDir(dirPath, allowFiles));
    }

    if (pathname === '/api/mkdir') {
      var mkBody = await parseJsonBody(rawBody);
      return jsonResp(await MHWEB.vfs.mkdir(mkBody.path || '', mkBody.name || ''));
    }

    // ---------------- Manga Library ----------------
    if (pathname === '/api/library/scan') {
      var sc = MHWEB.vfs.scanState || {};
      return jsonResp({
        ok: true,
        running: !!sc.running,
        phase: sc.phase || '',
        dirs: Number(sc.dirs) || 0,
        books: Number(sc.books) || 0,
        current: sc.current || '',
        startedAt: Number(sc.startedAt) || 0,
        finishedAt: Number(sc.finishedAt) || 0,
      });
    }

    if (pathname === '/api/library/scan/cancel') {
      MHWEB.vfs.scanCancel = true;
      return jsonResp({ ok: true, cancelling: true });
    }

    if (pathname === '/api/library') {
      var roots = mangaRootsOf(cfg);
      var scan = await MHWEB.vfs.scanMangaRoots(roots);
      if (scan.cancelled) {
        return jsonResp({
          books: [],
          root: cfg.mangaRoot || (roots[0] || ''),
          cats: [],
          stale: false,
          cancelled: true,
          refreshError: '',
          rootWarn: null,
          ignoredArchives: [],
        });
      }
      var metaMap = await getBookMetaMap();
      var enriched = scan.books.map(function (b) {
        var mrec = metaMap[MHWEB.util.normPath(b.path)];
        var copy = Object.assign({}, b);
        if (mrec) {
          if (mrec.author) copy.author = mrec.author;
          if (mrec.tags) copy.tags = mrec.tags;
          if (mrec.summary) copy.summary = mrec.summary;
        }
        return copy;
      });
      return jsonResp({
        books: enriched,
        root: cfg.mangaRoot || (roots[0] || ''),
        cats: scan.cats,
        stale: false,
        refreshError: scan.needsPerm ? '检测到已保存的本地目录需要重新点击授权访问' : '',
        rootWarn: null,
        ignoredArchives: scan.ignored,
      });
    }

    if (pathname === '/api/library/stale') {
      return jsonResp({ ok: true, stale: false });
    }

    if (pathname === '/api/mh/sources') {
      var mRoots = mangaRootsOf(cfg);
      return jsonResp({
        ok: true,
        sources: mRoots.map(function (r) {
          return { path: r, name: r.split('/').pop() || r, exists: true };
        }),
      });
    }

    if (pathname === '/api/manga' || pathname === '/api/scan-one') {
      var rArg = q.get('root') || cfg.mangaRoot || '';
      var mScan = await MHWEB.vfs.scanMangaRoots(rArg ? [rArg] : mangaRootsOf(cfg));
      return jsonResp({
        ok: true,
        books: mScan.books,
        root: rArg,
        rootWarn: mScan.books.length ? '' : (rArg ? '' : '请先点击「浏览」或「选择」授权本地漫画目录'),
      });
    }

    if (pathname === '/api/library/category') {
      var cBody = await parseJsonBody(rawBody);
      if (cBody.name && cfg.mangaRoot) {
        var created = await MHWEB.vfs.mkdir(cfg.mangaRoot, cBody.name);
        return jsonResp(created);
      }
      return jsonResp({ ok: true });
    }

    if (pathname === '/api/library/category/rename' || pathname === '/api/library/category/delete') {
      return jsonResp({ ok: false, error: '浏览器端暂不支持直接重命名/删除本地磁盘分类目录' });
    }

    if (pathname === '/api/library/delete') {
      var delBody = await parseJsonBody(rawBody);
      var hidden = new Set(Array.isArray(cfg.hiddenBooks) ? cfg.hiddenBooks : []);
      // 忽略名单只认路径（前端 MHIDDEN 按路径过滤书架）：前端传 id 时先换成路径，不让裸 id 混进名单。
      var ids = [].concat(delBody.id == null ? [] : [delBody.id], delBody.ids || [])
        .map(function (x) {
          var b = MHWEB.vfs.booksById.get(String(x));
          return b ? b.path : '';
        })
        .concat(delBody.paths || []);
      var hiddenNow = 0;
      for (var di = 0; di < ids.length; di += 1) {
        if (ids[di]) { hidden.add(MHWEB.util.normPath(String(ids[di]))); hiddenNow += 1; }
      }
      await saveConfig({ hiddenBooks: Array.from(hidden) });
      return jsonResp({ ok: true, hidden: hiddenNow, deleted: 0 });
    }

    if (pathname === '/api/library/claim' || pathname === '/api/library/relocate'
      || pathname === '/api/library/gen_missing' || pathname === '/api/library/move_store') {
      return jsonResp({ ok: true, added: 0, skipped: [], queue: queueState });
    }

    // ---------------- Book Metadata ----------------
    if (pathname === '/api/book/meta') {
      var bmMap = await getBookMetaMap();
      if (m === 'GET') {
        var bp = q.get('path') || '';
        var key = MHWEB.util.normPath(bp);
        var rec = bmMap[key] || null;
        var guessed = guessAuthorFromPath(bp);
        var metaObj = {
          author: (rec && rec.author) || guessed || '',
          tags: rec ? parseTagList(rec.tags) : [],
          summary: (rec && rec.summary) || '',
        };
        return jsonResp({
          ok: true,
          path: bp,
          source: rec ? 'manual' : (guessed ? 'filename' : ''),
          meta: metaObj,
          author: metaObj.author,
          tags: metaObj.tags,
          summary: metaObj.summary,
          manual: !!rec,
        });
      }
      var mpBody = await parseJsonBody(rawBody);
      var pKey = MHWEB.util.normPath(mpBody.path || '');
      if (!pKey) return jsonResp({ ok: false, error: '缺少 path' });
      var patchMeta = Object.assign({}, mpBody.meta || {});
      if (patchMeta.tags !== undefined) patchMeta.tags = parseTagList(patchMeta.tags);
      bmMap[pKey] = Object.assign({}, bmMap[pKey] || {}, patchMeta);
      await saveBookMetaMap(bmMap);
      return jsonResp({ ok: true, meta: bmMap[pKey] });
    }

    if (pathname === '/api/book/meta/batch') {
      var batchBody = await parseJsonBody(rawBody);
      var bMap = await getBookMetaMap();
      var overwrite = !!batchBody.overwrite;
      var items = Array.isArray(batchBody.items) ? batchBody.items
        : (Array.isArray(batchBody.paths) ? batchBody.paths.map(function (p) {
          return { path: p, meta: batchBody.set || {}, addTags: batchBody.addTags };
        }) : []);
      var saved = 0;
      var skipped = 0;
      for (var bi = 0; bi < items.length; bi += 1) {
        var it = items[bi];
        var bk = MHWEB.util.normPath(it.path || '');
        if (!bk) { skipped += 1; continue; }
        var prev = bMap[bk] || {};
        var next = Object.assign({}, prev);
        var metaPatch = Object.assign({}, it.meta || {});
        if (metaPatch.tags !== undefined) metaPatch.tags = parseTagList(metaPatch.tags);
        var changed = false;
        Object.keys(metaPatch).forEach(function (f) {
          var v = metaPatch[f];
          var hasPrev = Array.isArray(next[f]) ? next[f].length > 0 : !!next[f];
          if (overwrite || !hasPrev) {
            next[f] = v;
            changed = true;
          }
        });
        var extraTags = parseTagList(it.addTags);
        if (extraTags.length) {
          next.tags = parseTagList([].concat(parseTagList(next.tags), extraTags));
          changed = true;
        }
        if (changed) {
          bMap[bk] = next;
          saved += 1;
        } else {
          skipped += 1;
        }
      }
      await saveBookMetaMap(bMap);
      return jsonResp({ ok: true, saved: saved, skipped: skipped, updated: saved });
    }

    if (pathname === '/api/book/meta/plan') {
      var planBody = await parseJsonBody(rawBody);
      var pMap = await getBookMetaMap();
      var paths = Array.isArray(planBody.paths) ? planBody.paths : [];
      var blockedCount = 0;
      var rows = paths.map(function (p) {
        var existing = pMap[MHWEB.util.normPath(p)];
        var curAuthor = (existing && existing.author) || '';
        var isBlocked = !!curAuthor;
        if (isBlocked) blockedCount += 1;
        var title = String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
        return {
          path: p,
          title: title,
          author: guessAuthorFromPath(p),
          current: curAuthor,
          blocked: isBlocked,
        };
      });
      var matched = rows.filter(function (r) { return !!r.author; }).length;
      return jsonResp({
        ok: true,
        total: paths.length,
        matched: matched,
        blocked: blockedCount,
        rows: rows,
      });
    }

    // ---------------- Thumbnails & Reader ----------------
    if (pathname.indexOf('/api/thumb/') === 0) {
      var tid = decodeURIComponent(pathname.slice('/api/thumb/'.length));
      var tblob = await MHWEB.vfs.getCoverThumbBlob(tid);
      return blobResp(tblob);
    }

    if (pathname === '/api/thumbdir' || pathname === '/api/thumbfile') {
      var tp = q.get('path') || '';
      var tb = await MHWEB.vfs.getCoverThumbBlob(tp);
      return blobResp(tb);
    }

    if (pathname === '/api/reader/book') {
      var bid = q.get('id') || '';
      if (!bid) return jsonResp({ error: '缺 id 参数' }, 400);
      var bookData = await MHWEB.vfs.getBookPages(bid);
      if (!bookData) return jsonResp({ error: '找不到这本书（id=' + bid + '）' }, 404);
      return jsonResp(bookData);
    }

    if (pathname === '/api/reader/page') {
      var pagePath = q.get('path') || '';
      var pf = await MHWEB.vfs.resolveFile(pagePath);
      return blobResp(pf, MHWEB.util.guessMime(pagePath));
    }

    if (pathname === '/api/reader/arch') {
      var archPath = q.get('path') || '';
      var idx = Number(q.get('idx') || 0);
      var ab = await MHWEB.vfs.getArchivePageBlob(archPath, idx);
      return blobResp(ab);
    }

    if (pathname === '/api/progress') {
      if (m === 'GET') return jsonResp(await getProgress());
      var progBody = await parseJsonBody(rawBody);
      return jsonResp({ ok: await saveProgress(progBody) });
    }

    if (pathname === '/api/reading/resume') {
      if (MHWEB.vfs.booksById.size === 0) {
        var cachedLib = await MHWEB.idb.get('kv', 'manga_library_cache');
        if (cachedLib && Array.isArray(cachedLib.books)) {
          for (var ci = 0; ci < cachedLib.books.length; ci += 1) {
            var cb = cachedLib.books[ci];
            if (cb && cb.id != null) MHWEB.vfs.booksById.set(String(cb.id), cb);
          }
        }
      }
      var prog = await getProgress();
      var pmap = prog.progress || {};
      var resItems = [];
      Object.keys(pmap).forEach(function (id) {
        var r = pmap[id];
        var book = MHWEB.vfs.booksById.get(String(id));
        if (!book || !r) return;
        resItems.push({
          id: book.id,
          title: book.title,
          path: book.path,
          page: Number(r.page) || 0,
          total: Number(r.total) || book.totalImages || 0,
          ts: Number(r.ts) || 0,
          thumbSource: book.thumbSource,
        });
      });
      resItems.sort(function (a, b) { return b.ts - a.ts; });
      return jsonResp({ ok: true, items: resItems.slice(0, 12) });
    }

    if (pathname === '/api/mem/reader') {
      return jsonResp({ ok: true, pool: MHWEB.vfs.pagePool.stats() });
    }

    // ---------------- Online Manga Sources ----------------
    if (pathname === '/api/online/sources') {
      return jsonResp(await getOnlineSourcesList());
    }

    if (pathname === '/api/online/seed') {
      var seedDoc = await C.loadSeedIndex();
      var seedArr = Array.isArray(seedDoc) ? seedDoc : ((seedDoc && seedDoc.sources) || []);
      var rmSet = new Set((await MHWEB.idb.get('kv', 'online_removed')) || []);
      var customMap0 = (await MHWEB.idb.get('kv', 'online_sources')) || {};
      var seedItems = seedArr.filter(function (s) { return s && s.key && s.fileName; }).map(function (s) {
        var cRec = customMap0[s.key];
        var installed = !!cRec || !rmSet.has(s.key);
        var haveVer = cRec ? (cRec.version || '') : (installed ? (s.version || '') : '');
        return {
          key: s.key,
          name: s.name || s.key,
          version: s.version || '',
          fileName: s.fileName,
          description: s.description || '',
          installed: installed,
          installedVersion: haveVer,
          updatable: installed && C.verGt(s.version || '', haveVer),
        };
      });
      return jsonResp({ ok: true, items: seedItems });
    }

    if (pathname === '/api/online/install_seed') {
      var isBody = await parseJsonBody(rawBody);
      var seedDoc2 = await C.loadSeedIndex();
      var seedArr2 = Array.isArray(seedDoc2) ? seedDoc2 : ((seedDoc2 && seedDoc2.sources) || []);
      var wantAll = !!isBody.all;
      var wantKeys = new Set(Array.isArray(isBody.keys) ? isBody.keys.map(String) : []);
      var remCur = new Set((await MHWEB.idb.get('kv', 'online_removed')) || []);
      var customCur = (await MHWEB.idb.get('kv', 'online_sources')) || {};
      var added = [];
      for (var si = 0; si < seedArr2.length; si += 1) {
        var sItem = seedArr2[si];
        if (!sItem || !sItem.key) continue;
        if (!wantAll && !wantKeys.has(String(sItem.key))) continue;
        remCur.delete(sItem.key);
        if (customCur[sItem.key]) {
          delete customCur[sItem.key];
          onlineJsCache.delete(sItem.key);
        }
        added.push({
          key: sItem.key,
          name: sItem.name || sItem.key,
          version: sItem.version || '',
          description: sItem.description || '',
          builtin: true,
        });
      }
      await MHWEB.idb.set('kv', 'online_removed', Array.from(remCur));
      await MHWEB.idb.set('kv', 'online_sources', customCur);
      return jsonResp({ ok: true, installed: added.length, items: added });
    }

    if (pathname === '/api/online/src') {
      var sk = q.get('key') || '';
      var js = await getOnlineSourceJs(sk);
      if (!js) return jsonResp({ ok: false, error: '没有这个源的脚本' }, 404);
      return jsonResp({ ok: true, key: sk, js: js });
    }

    if (pathname === '/api/online/install') {
      var instBody = await parseJsonBody(rawBody);
      var instUrl = String(instBody.url || '').trim();
      var jsText = String(instBody.text || '');
      if (!jsText && instUrl) {
        var fetched = await MHWEB.onlineBridge.request({ url: instUrl, method: 'GET' });
        if (!fetched.ok) return jsonResp({ ok: false, error: fetched.error || '下载源脚本失败' });
        jsText = fetched.text || '';
      }
      if (!jsText.trim()) return jsonResp({ ok: false, error: '没有内容：给一个地址，或者把 .js 贴进来' });
      if (jsText.trimStart().charAt(0) === '[') {
        var rows;
        try { rows = JSON.parse(jsText); } catch (e) {
          return jsonResp({ ok: false, error: '这看着像 JSON 但解析失败：' + ((e && e.message) || e) });
        }
        if (!Array.isArray(rows) || !rows.length) {
          return jsonResp({ ok: false, error: '源仓库索引应该是一个非空数组' });
        }
        var prefix = instUrl.lastIndexOf('/') >= 0 ? instUrl.slice(0, instUrl.lastIndexOf('/')) : '';
        var repoItems = [];
        for (var ri = 0; ri < rows.length; ri += 1) {
          var row = rows[ri];
          if (!row || !row.key) continue;
          var one = String(row.url || '').trim();
          var fName = String(row.fileName || '').trim();
          if (!one && fName && prefix) {
            one = prefix + '/' + fName.replace(/^\/+/, '');
          }
          repoItems.push({
            name: row.name || row.key,
            key: String(row.key),
            version: String(row.version || ''),
            url: one,
            description: String(row.description || ''),
          });
        }
        if (!repoItems.length) return jsonResp({ ok: false, error: '索引里没有能用的条目（缺 key）' });
        if (instUrl) {
          var savedRepos = (await MHWEB.idb.get('kv', 'online_repos')) || [];
          if (!savedRepos.some(function (r) { return r && r.url === instUrl; })) {
            savedRepos.push({ url: instUrl, at: Math.floor(Date.now() / 1000), count: repoItems.length });
            await MHWEB.idb.set('kv', 'online_repos', savedRepos);
          }
        }
        return jsonResp({ ok: true, repo: true, items: repoItems, count: repoItems.length, url: instUrl });
      }
      var meta = parseSourceHeader(jsText);
      if (!meta.key || !/^[A-Za-z0-9_.-]{1,64}$/.test(meta.key)) {
        return jsonResp({ ok: false, error: '这份脚本里找不到合法的 key（VeneraNext 的源都有 key = "..."）' });
      }
      if (!meta.cls) {
        return jsonResp({ ok: false, error: '这份脚本里没有 class X extends ComicSource，可能不是漫画源' });
      }
      var customMap = (await MHWEB.idb.get('kv', 'online_sources')) || {};
      customMap[meta.key] = Object.assign({}, meta, {
        description: String(instBody.description || ''),
        url: instUrl || meta.url || '',
        js: jsText,
      });
      await MHWEB.idb.set('kv', 'online_sources', customMap);
      onlineJsCache.set(meta.key, jsText);
      var remList = ((await MHWEB.idb.get('kv', 'online_removed')) || []).filter(function (x) { return x !== meta.key; });
      await MHWEB.idb.set('kv', 'online_removed', remList);
      return jsonResp({ ok: true, item: meta, source: meta });
    }

    if (pathname === '/api/online/remove' || pathname === '/api/online/remove_many') {
      var rmBody = await parseJsonBody(rawBody);
      var keys = Array.isArray(rmBody.keys) ? rmBody.keys : (rmBody.key ? [rmBody.key] : []);
      var cMap = (await MHWEB.idb.get('kv', 'online_sources')) || {};
      var rSet = new Set((await MHWEB.idb.get('kv', 'online_removed')) || []);
      for (var rk = 0; rk < keys.length; rk += 1) {
        delete cMap[keys[rk]];
        onlineJsCache.delete(keys[rk]);
        rSet.add(keys[rk]);
      }
      await MHWEB.idb.set('kv', 'online_sources', cMap);
      await MHWEB.idb.set('kv', 'online_removed', Array.from(rSet));
      return jsonResp({ ok: true, removed: keys.length });
    }

    if (pathname === '/api/online/fetch') {
      var fBody = await parseJsonBody(rawBody);
      var reqSpec = Object.assign({}, fBody);
      if (reqSpec.timeout && !reqSpec.timeoutMs) {
        var sec = Number(reqSpec.timeout);
        if (Number.isFinite(sec) && sec > 0) reqSpec.timeoutMs = Math.min(60000, Math.round(sec * 1000));
      }
      if (reqSpec.bytes && typeof MHWEB.onlineBridge.fetchBlob === 'function') {
        try {
          var bl = await MHWEB.onlineBridge.fetchBlob(reqSpec.url, reqSpec.headers || {});
          var ab = await bl.arrayBuffer();
          var u8 = new Uint8Array(ab);
          var bin = '';
          for (var bi = 0; bi < u8.length; bi += 1) bin += String.fromCharCode(u8[bi]);
          return jsonResp({ ok: true, status: 200, headers: {}, body: '', body_b64: btoa(bin), bytes: u8.length, url: reqSpec.url || '' });
        } catch (be) {
          return jsonResp({ ok: false, error: String((be && be.message) || be) });
        }
      }
      var res = await MHWEB.onlineBridge.request(reqSpec);
      if (res && Number(res.status) > 0) {
        return jsonResp({
          ok: true,
          status: res.status,
          headers: res.headers || {},
          body: res.body != null ? res.body : (res.text || ''),
          text: res.text != null ? res.text : (res.body || ''),
          url: res.url || reqSpec.url || '',
        });
      }
      return jsonResp(res);
    }

    if (pathname === '/api/online/cookies/clear') {
      return jsonResp({ ok: true });
    }

    if (pathname === '/api/online/probe') {
      var prBody = await parseJsonBody(rawBody);
      var pItems = Array.isArray(prBody.items) ? prBody.items.slice(0, 40) : [];
      var pRes = {};
      await Promise.all(pItems.map(async function (it) {
        if (!it || !it.key || !it.url) return;
        var t0 = Date.now();
        try {
          var r = await MHWEB.onlineBridge.request({ url: it.url, method: 'GET', timeoutMs: 6000 });
          var st = Number(r && r.status) || 0;
          pRes[it.key] = { ok: st > 0 && st < 500 && st !== 403, status: st, ms: Date.now() - t0, via: 'web', reason: st === 401 ? 'login' : (st === 403 ? 'deny' : '') };
        } catch (e) {
          pRes[it.key] = { ok: false, ms: Date.now() - t0, reason: 'net', error: String((e && e.message) || e) };
        }
      }));
      return jsonResp({ ok: true, results: pRes });
    }

    if (pathname === '/api/online/data') {
      var dMap = (await MHWEB.idb.get('kv', 'online_data')) || {};
      if (m === 'GET') {
        var dk = q.get('key') || '';
        return jsonResp({ ok: true, data: dMap[dk] || {} });
      }
      var dpBody = await parseJsonBody(rawBody);
      var pdk = String(dpBody.key || '');
      dMap[pdk] = dpBody.data || {};
      await MHWEB.idb.set('kv', 'online_data', dMap);
      return jsonResp({ ok: true });
    }

    if (pathname === '/api/online/favcover') {
      if (m === 'GET') {
        var fk = q.get('key') || '';
        var fb = await MHWEB.idb.get('blobs', 'favcover:' + fk);
        return blobResp(fb);
      }
      var fcBody = await parseJsonBody(rawBody);
      var fcHeaders = Object.assign({}, fcBody.headers || {});
      if (fcBody.referer && !fcHeaders.Referer && !fcHeaders.referer) {
        fcHeaders.Referer = String(fcBody.referer);
      }
      try {
        var fBlob = await MHWEB.onlineBridge.fetchBlob(fcBody.url, fcHeaders);
        var fcKey = String(fcBody.key || '');
        await MHWEB.idb.set('blobs', 'favcover:' + fcKey, fBlob);
        return jsonResp({ ok: true, url: '/api/online/favcover?key=' + encodeURIComponent(fcKey) });
      } catch (e) {
        return jsonResp({ ok: false, error: String((e && e.message) || e) });
      }
    }

    if (pathname === '/api/online_img') {
      var imgUrl = q.get('u') || q.get('url') || '';
      var hdrRaw = q.get('h') || '';
      var imgRef = q.get('r') || '';
      if (!hdrRaw && imgUrl && typeof origFetch === 'function') {
        try {
          var proxyU = '/api/proxy?u=' + encodeURIComponent(imgUrl) + (imgRef ? ('&r=' + encodeURIComponent(imgRef)) : '');
          var pres = await origFetch(proxyU);
          if (pres && pres.ok) return pres;
        } catch (e) { }
      }
      var hdrs = {};
      if (hdrRaw) { try { hdrs = JSON.parse(hdrRaw); } catch (e) { } }
      if (imgRef && !hdrs.Referer && !hdrs.referer) hdrs.Referer = imgRef;
      try {
        var ib = await MHWEB.onlineBridge.fetchBlob(imgUrl, hdrs);
        return blobResp(ib);
      } catch (e) {
        return jsonResp({ ok: false, error: String((e && e.message) || e) }, 404);
      }
    }
  };
};
