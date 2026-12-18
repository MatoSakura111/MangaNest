/** 子模块：mhvapi_routes_g1.js（从 virtual-api.js 拆分）：核心/配置/WebDAV/状态/背景/路径。 */
window.MHVAPI_ROUTES_G1 = function (C) {
  'use strict';
  var MHWEB = C.MHWEB, APP_VERSION = C.APP_VERSION, queueState = C.queueState, fetchSiteDefaults = C.fetchSiteDefaults, siteWall = C.siteWall, getConfig = C.getConfig, getEffectiveConfig = C.getEffectiveConfig, saveConfig = C.saveConfig, getProgress = C.getProgress, jsonResp = C.jsonResp, parseJsonBody = C.parseJsonBody, animeRootsOf = C.animeRootsOf, animePathKey = C.animePathKey, animeIsEpDone = C.animeIsEpDone;
  return async function (m, pathname, q, rawBody, cfg) {
    // ---------------- Core / Version / Status / Config ----------------
    if (pathname === '/api/sync/status') {
      var syncMounts = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
      return jsonResp({
        ok: true,
        ready: syncMounts.length > 0,
        targets: syncMounts.map(function (m) {
          return { id: 'webdav:' + m.id, kind: 'webdav', label: 'WebDAV · ' + (m.name || 'WebDAV') };
        }),
        lastSyncAt: Number(cfg.lastCloudSyncAt) || 0,
      });
    }
    if (pathname === '/api/sync/cloud') {
      var scBody = await parseJsonBody(rawBody);
      var syncMounts2 = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
      var wantId = String(scBody.target || '').replace(/^webdav:/, '');
      var chosen = syncMounts2.find(function (m) { return wantId && m.id === wantId; }) || syncMounts2[0];
      if (!chosen) return jsonResp({ ok: false, error: '尚未挂载 WebDAV，请先在上方挂载远程库' });
      try {
        var wdSyncCli = new MHWEB.WebDavClient(chosen);
        var remoteTxt = await wdSyncCli.getText('manganest-progress.json');
        var remoteDoc = remoteTxt ? JSON.parse(remoteTxt) : {};
        var localProg = await getProgress();
        var localSeen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
        /* 追番进度实际存在 `anime_online_watch` / `anime_watch`（/api/anime/progress 写入，
           /api/anime/list、/api/anime/resume 读取）；`anime_online` 是在线番卡片清单。
           老版本这里错读了 `anime_online.onlineWatch/watch`，云同步的追番进度一直是空对空。 */
        var localOnline = (await MHWEB.idb.get('kv', 'anime_online')) || {};
        var realWatch = (await MHWEB.idb.get('kv', 'anime_online_watch')) || {};
        var realEpWatch = (await MHWEB.idb.get('kv', 'anime_watch')) || {};
        /* 真键为空时把老版本误写进 anime_online 的那份借来兜底，避免已有数据丢失。 */
        var localWatch = Object.keys(realWatch).length ? realWatch : ((localOnline && localOnline.onlineWatch) || {});
        var localEpWatch = Object.keys(realEpWatch).length ? realEpWatch : ((localOnline && localOnline.watch) || {});

        var mergedProg = MHWEB.sync.mergeSnapshots(
          { updatedAt: Date.now(), progress: localProg },
          { updatedAt: Number(remoteDoc.updatedAt) || 0, progress: remoteDoc.progress || {} }
        ).progress;

        /* 记录里的 at 是 ISO 字符串（new Date().toISOString()），不能直接 Number() ——
           Number(ISO) 是 NaN，会把同步后的时间戳清零、打乱续看排序。按解析后的时间取较新的那条原值。 */
        var laterAt = function (a, b) {
          var ta = Date.parse(String(a == null ? '' : a)) || Number(a) || 0;
          var tb = Date.parse(String(b == null ? '' : b)) || Number(b) || 0;
          if (tb >= ta) return (b != null && b !== '') ? b : a;
          return (a != null && a !== '') ? a : b;
        };
        var mergedWatch = Object.assign({}, localWatch);
        var remWatch = (remoteDoc && remoteDoc.animeWatch) || {};
        Object.keys(remWatch).forEach(function (k) {
          var lv = mergedWatch[k];
          var rv = remWatch[k];
          if (!lv) { mergedWatch[k] = rv; return; }
          var lEp = Number(lv.ep) || 0, rEp = Number(rv.ep) || 0;
          var lDone = animeIsEpDone(Number(lv.pos) || 0, Number(lv.duration) || 0, !!lv.done);
          var rDone = animeIsEpDone(Number(rv.pos) || 0, Number(rv.duration) || 0, !!rv.done);
          var rFurther = rEp > lEp || (rEp === lEp && ((rDone && !lDone) || (rDone === lDone && (Number(rv.pos) || 0) > (Number(lv.pos) || 0))));
          mergedWatch[k] = Object.assign({}, rFurther ? rv : lv, {
            at: laterAt(lv.at, rv.at),
          });
        });

        var mergedLocal = Object.assign({}, localEpWatch);
        var remLocal = (remoteDoc && remoteDoc.animeLocal) || {};
        Object.keys(remLocal).forEach(function (k) {
          var lv = mergedLocal[k];
          var rv = remLocal[k];
          if (!lv) { mergedLocal[k] = rv; return; }
          mergedLocal[k] = Object.assign({}, lv, rv, {
            pos: Math.max(Number(lv.pos) || 0, Number(rv.pos) || 0),
            duration: Math.max(Number(lv.duration) || 0, Number(rv.duration) || 0),
            done: !!(lv.done || rv.done),
            at: laterAt(lv.at, rv.at),
          });
        });

        /* anime_seen 是「路径 → 最后观看时间」：逐条取更新的时间戳，不能整表用远端覆盖本地。 */
        var mergedSeen = Object.assign({}, localSeen);
        var remSeen = (remoteDoc && remoteDoc.animeSeen) || {};
        Object.keys(remSeen).forEach(function (k) {
          var lt = Date.parse(String(localSeen[k] || '')) || 0;
          var rt = Date.parse(String(remSeen[k] || '')) || 0;
          if (!mergedSeen[k] || rt > lt) mergedSeen[k] = remSeen[k];
        });
        var nowMs = Date.now();
        var mergedOut = {
          schemaVersion: 2,
          updatedAt: nowMs,
          progress: mergedProg,
          animeWatch: mergedWatch,
          animeLocal: mergedLocal,
          animeSeen: mergedSeen,
        };
        await wdSyncCli.putText('manganest-progress.json', JSON.stringify(mergedOut));
        await MHWEB.idb.set('kv', 'progress', mergedProg);
        await MHWEB.idb.set('kv', 'anime_seen', mergedSeen);
        await MHWEB.idb.set('kv', 'anime_online_watch', mergedWatch);
        await MHWEB.idb.set('kv', 'anime_watch', mergedLocal);
        await saveConfig({ lastCloudSyncAt: nowMs });
        return jsonResp({
          ok: true,
          backend: 'WebDAV · ' + (chosen.name || 'WebDAV'),
          updatedAt: nowMs,
          mangaCount: Object.keys((mergedProg && mergedProg.progress) || {}).length,
          animeCount: Object.keys(mergedWatch).length + Object.keys(mergedLocal).length,
        });
      } catch (e) {
        return jsonResp({ ok: false, error: '云端同步失败：' + String((e && e.message) || e) });
      }
    }
    if (pathname === '/api/snapshot/export') {
      var snap = await MHWEB.sync.exportSnapshot();
      return jsonResp(Object.assign({ ok: true }, snap));
    }
    if (pathname === '/api/snapshot/import') {
      var snapDoc = await parseJsonBody(rawBody);
      await MHWEB.sync.importSnapshot(snapDoc);
      C.cfgCache = null;
      return jsonResp({ ok: true });
    }
    if (pathname === '/api/webdav/list') {
      var wdMounts = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
      return jsonResp({ ok: true, mounts: wdMounts });
    }
    if (pathname === '/api/webdav/add') {
      var wdBody = await parseJsonBody(rawBody);
      var wdName = String(wdBody.name || '').trim() || 'WebDAV';
      var wdUrl = String(wdBody.url || '').trim();
      var wdUser = String(wdBody.username || '').trim();
      var wdPass = String(wdBody.password || '');
      var wdKind = wdBody.kind === 'anime' ? 'anime' : 'manga';
      if (!wdUrl) return jsonResp({ ok: false, error: '请填写 WebDAV 地址' }, 400);
      try {
        var wdCli = new MHWEB.WebDavClient({ name: wdName, url: wdUrl, username: wdUser, password: wdPass });
        await wdCli.test();
        var curWd = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
        var lbl = wdName.replace(/[\\/]+/g, '_');
        if (curWd.some(function (x) { return String(x.name || 'WebDAV').replace(/[\\/]+/g, '_') === lbl; })) {
          wdName = wdName + '_' + (curWd.length + 1);
        }
        curWd.push({ id: 'wd_' + Date.now(), name: wdName, url: wdUrl, username: wdUser, password: wdPass, kind: wdKind });
        await MHWEB.idb.set('kv', 'webdav_mounts', curWd);
        await MHWEB.vfs.reloadWebDavMounts();
        if (wdKind === 'anime') {
          await MHWEB.vfs.scanAnimeRoots(animeRootsOf(await getConfig()));
        }
        return jsonResp({ ok: true, mounts: curWd });
      } catch (e) {
        return jsonResp({ ok: false, error: String((e && e.message) || e) }, 400);
      }
    }
    if (pathname === '/api/webdav/remove') {
      var rmBody = await parseJsonBody(rawBody);
      var rmId = String(rmBody.id || '');
      var curRm = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
      var nextRm = curRm.filter(function (x) { return String(x.id || '') !== rmId; });
      await MHWEB.idb.set('kv', 'webdav_mounts', nextRm);
      await MHWEB.vfs.reloadWebDavMounts();
      return jsonResp({ ok: true, mounts: nextRm });
    }

    if (pathname === '/api/version') {
      return jsonResp({
        version: APP_VERSION,
        dataDir: '浏览器本地存储（IndexedDB）',
        webDir: 'Cloudflare Pages',
        platform: 'web',
        backend: APP_VERSION,
      });
    }

    if (pathname === '/api/status') {
      return jsonResp({
        platform: 'windows', // Keep full desktop UI controls enabled
        web: false,          // Use native-parity docked MHPLAYER instead of bare window.open
        running: queueState.running,
        done: queueState.done,
        total: queueState.total,
        error: '',
        message: queueState.message,
        download: { running: false, items: [], message: '' },
        mem: { rssMB: 0, pool: MHWEB.vfs.coverPool.stats() },
      });
    }

    if (pathname === '/api/config') {
      if (m === 'GET') return jsonResp({ config: await getEffectiveConfig() });
      var patch = await parseJsonBody(rawBody);
      var nextCfg = await saveConfig(patch);
      if (patch && (patch.animeRoot !== undefined || patch.animeSources !== undefined)) {
        var aRoots0 = animeRootsOf(nextCfg);
        if (aRoots0.length) {
          // 用户显式重选动画目录时，解除该目录下旧的屏蔽记录，与漫画重新入库自动移出忽略名单一致
          var rootKeys0 = aRoots0.map(animePathKey).filter(Boolean);
          var prevBl0 = Array.isArray(nextCfg.animeBlocked) ? nextCfg.animeBlocked : [];
          var keptBl0 = prevBl0.filter(function (b) {
            var bk = animePathKey(b);
            if (!bk) return false;
            return !rootKeys0.some(function (rk) { return bk === rk || bk.indexOf(rk + '/') === 0; });
          });
          if (keptBl0.length !== prevBl0.length) {
            nextCfg = await saveConfig({ animeBlocked: keptBl0 });
          }
          await MHWEB.vfs.scanAnimeRoots(aRoots0, { allowPrompt: true });
        }
      }
      return jsonResp({ ok: true, config: nextCfg });
    }

    if (pathname === '/api/ui_pref') {
      if (m === 'POST') {
        var prefPatch = await parseJsonBody(rawBody);
        var clean = {};
        ['folder', 'libView', 'thumbSize'].forEach(function (k) {
          if (prefPatch[k] !== undefined) clean[k] = prefPatch[k];
        });
        if (prefPatch.folder !== undefined) clean.lastFolder = prefPatch.folder || '';
        cfg = await saveConfig(clean);
      }
      return jsonResp({
        ok: true,
        folder: cfg.lastFolder || cfg.folder || null,
        libView: cfg.libView === 'card' ? 'card' : 'thumb',
        thumbSize: (typeof cfg.thumbSize === 'number' && cfg.thumbSize >= 0 && cfg.thumbSize <= 5) ? cfg.thumbSize : null,
      });
    }

    if (pathname === '/api/bg') {
      if (m === 'GET') {
        var userSetBg = await MHWEB.idb.get('kv', 'bg_user_set');
        var dataUrl = (await MHWEB.idb.get('kv', 'bg_data_url')) || '';
        if (!userSetBg && !dataUrl) {
          var sdBg = await fetchSiteDefaults();
          var wBg = siteWall(sdBg);
          if (wBg && wBg.hasBg) {
            dataUrl = '/api/site-defaults/bg?v=' + encodeURIComponent(String(wBg.bgVersion || 1))
              + (wBg.mobileBlob ? '&profile=mobile' : '');
          }
        }
        return jsonResp({ dataUrl: dataUrl });
      }
      var bgBody = await parseJsonBody(rawBody);
      var du = String(bgBody.dataUrl || '');
      await MHWEB.idb.set('kv', 'bg_data_url', du);
      await MHWEB.idb.set('kv', 'bg_user_set', true);
      var b64Idx = du.indexOf(',');
      var bgBytes = b64Idx >= 0 ? Math.floor((du.length - b64Idx - 1) * 3 / 4) : du.length;
      return jsonResp({ ok: true, dataUrl: du, bytes: bgBytes });
    }

    if (pathname === '/api/paths/defaults') {
      return jsonResp({ ok: true, mangaRoot: cfg.mangaRoot || '', downloadRoot: '', animeRoot: cfg.animeRoot || '', cacheRoot: '' });
    }

    if (pathname === '/api/openurl') {
      var uBody = await parseJsonBody(rawBody);
      var url = String(uBody.url || '').trim();
      if (/^https?:\/\//i.test(url)) {
        try { window.open(url, '_blank', 'noopener'); } catch (e) { }
        return jsonResp({ ok: true });
      }
      return jsonResp({ ok: false, error: '无效链接' });
    }

    if (pathname === '/api/reveal') {
      return jsonResp({ ok: false, error: '浏览器安全沙箱不支持直接打开系统资源管理器' });
    }
  };
};
