/**
 * 跨端状态同步（网页端唯一快照真源）：
 * - 线格式与桌面 `sync_snapshot` v2 完全一致（version/schemaVersion=2, app:'manganest'）；
 * - 合并算法复用 `sync-snapshot-core.js`（与 Rust `merge_snapshots` 由测试锁定同构）；
 * - 手动备份导出/导入与 WebDAV `/api/sync/cloud` 全部走同一对 export/apply 函数；
 * - 本机目录（mangaRoot 等）与 WebDAV 连接密码留在本设备，绝不写进云端快照。
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var CORE = root.MH_SYNC_SNAPSHOT_CORE || (typeof require === 'function' ? require('./sync-snapshot-core.js') : null);

  /* 云端单对象契约：与桌面端一致的中文用途键名；旧键/旧历史只在迁移成功后清理。 */
  var SYNC_OBJ_KEY = 'MangaNest-云同步备份.json';
  var LEGACY_SYNC_OBJ_KEY = 'manganest-sync/snapshot.json';
  var LEGACY_SYNC_DIR = 'manganest-sync/';
  var LEGACY_SYNC_HISTORY_DIR = 'manganest-sync/history/';
  var LEGACY_PROGRESS_FILE = 'manganest-progress.json';
  var LEGACY_FLAG_KEY = 'sync_legacy_progress_migrated';
  var SYNC_LOCAL_META_KEY = 'sync_local_meta';
  var LOCAL_STATE_KEY = 'sync_local_state';
  var LOCAL_STATE_KEY = 'sync_local_state';

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function isWebPath(p) { return /^(?:local|webdav|online|drop):\//i.test(String(p || '').trim()); }

  async function sha256Hex(text) {
    var bytes = new TextEncoder().encode(String(text || ''));
    var buf = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf), function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  }

  function stripLocalMountsPassword(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (m) {
      var copy = Object.assign({}, m);
      copy.password = '';
      return copy;
    });
  }

  function snapshotEffectiveTs(snap) {
    if (!isObj(snap)) return 0;
    return CORE.parseTimeMs(snap.updatedAt !== undefined ? snap.updatedAt : snap.exportedAt);
  }

  async function collectLocalContent() {
    var cfg = (await MHWEB.idb.get('kv', 'config')) || {};
    var portableCfg = {};
    CORE.SNAPSHOT_CONFIG_KEYS.forEach(function (k) {
      if (k === 'webdavMounts') return; // WebDAV 连接凭据各设备独立，不跨端下发
      if (cfg[k] !== undefined) portableCfg[k] = cfg[k];
    });

    var prog = (await MHWEB.idb.get('kv', 'progress')) || { progress: {}, readerMode: 'scroll' };
    var progMap = Object.assign({}, isObj(prog.progress) ? prog.progress : {});
    var books = (MHWEB.vfs && MHWEB.vfs.booksById) || null;
    Object.keys(progMap).forEach(function (bid) {
      var rec = progMap[bid];
      if (!isObj(rec)) return;
      var row = Object.assign({}, rec);
      // 线格式只保留桌面可识别的进度字段；ts 保留作时间戳来源
      if (books && books.has && books.has(String(bid))) {
        var b = books.get(String(bid));
        if (b && b.title && !row.title) row.title = String(b.title);
      }
      progMap[bid] = row;
    });

    var watch = (await MHWEB.idb.get('kv', 'anime_watch')) || {};
    var ow = (await MHWEB.idb.get('kv', 'anime_online_watch')) || {};
    var seen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
    var seriesDone = (await MHWEB.idb.get('kv', 'anime_series_done')) || {};

    var ao = (await MHWEB.idb.get('kv', 'anime_online')) || {};
    var aoItems = isObj(ao.items) ? ao.items : {};
    var aoTombs = (await MHWEB.idb.get('kv', 'anime_online_tombstones')) || {};

    var dMap = Object.assign({}, (await MHWEB.idb.get('kv', 'online_data')) || {});
    var favs = isObj(dMap.__mh_fav) ? dMap.__mh_fav : {};
    var favDel = isObj(dMap.__mh_fav_deleted) ? dMap.__mh_fav_deleted : {};
    delete dMap.__mh_fav;
    delete dMap.__mh_fav_deleted;
    var repos = (await MHWEB.idb.get('kv', 'online_repos')) || [];
    var bookMeta = (await MHWEB.idb.get('kv', 'book_meta')) || {};

    return {
      config: portableCfg,
      progress: { progress: progMap, readerMode: String(prog.readerMode || 'scroll') },
      anime: { watch: watch, onlineWatch: ow, seen: seen, seriesDone: seriesDone },
      animeOnline: { items: aoItems, tombstones: aoTombs },
      online: { favs: favs, favDeleted: favDel, kv: dMap, repos: Array.isArray(repos) ? repos : [] },
      bookMeta: bookMeta,
      // 不导出 bookIndex：云端书籍清单与 pageFiles 归桌面 index.json 所有，网页不写入。
    };
  }

  function fnvFingerprint(text) {
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b1;
    for (var i = 0; i < text.length; i += 1) {
      var ch = text.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (ch + i);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + ':' + text.length;
  }

  async function localContentFingerprint(content) {
    var canon = CORE.semanticCanonical(content);
    if (root.crypto && root.crypto.subtle && typeof root.crypto.subtle.digest === 'function') {
      return sha256Hex(canon);
    }
    return fnvFingerprint(canon);
  }

  async function writeLocalSyncState(fingerprint, updatedAt) {
    await MHWEB.idb.set('kv', LOCAL_STATE_KEY, {
      fingerprint: String(fingerprint || ''),
      updatedAt: Number(updatedAt) || 0,
    });
  }

  async function rememberLocalContentTs(content, updatedAt) {
    var fp = await localContentFingerprint(content);
    await writeLocalSyncState(fp, updatedAt);
  }

  /* IDB 本地结构 → 桌面 sync_snapshot v2 线格式；updatedAt 沿用本地真实修改时间，未变更时重复导出保持不变。 */
  async function exportSnapshot() {
    var content = await collectLocalContent();
    var fp = await localContentFingerprint(content);
    var state = await MHWEB.idb.get('kv', LOCAL_STATE_KEY);
    var updatedAt;
    if (isObj(state) && state.fingerprint === fp) {
      updatedAt = Number(state.updatedAt) || 0;
    } else {
      // 首次建立基线不把未改动本地盖成“现在”；此后仅在本地内容真正变化时推进时间戳。
      updatedAt = isObj(state) ? Date.now() : 0;
      await writeLocalSyncState(fp, updatedAt);
    }
    return Object.assign({
      version: 2,
      schemaVersion: 2,
      app: 'manganest',
      exportedAt: Date.now(),
      updatedAt: updatedAt,
    }, content);
  }

  /* 兼容旧版网页私有备份键（snake_case）与旧 manganest-progress.json 结构 → 规范线格式。
     只在导入/一次性迁移边界调用，不用于导出。 */
  function legacyDocToWire(doc) {
    if (!isObj(doc)) return {};
    if (doc.app === 'manganest' || Number(doc.schemaVersion) === 2 || isObj(doc.anime) || isObj(doc.config)) {
      return CORE.normalizeIncomingSnapshot(doc);
    }
    if (isObj(doc.progress) && (doc.progress.progress || doc.animeWatch || doc.animeLocal || doc.animeSeen)) {
      var p = doc.progress.progress ? doc.progress : { progress: doc.progress };
      return CORE.normalizeIncomingSnapshot({
        updatedAt: Number(doc.updatedAt) || 0,
        progress: p,
        animeWatch: doc.animeWatch,
        animeLocal: doc.animeLocal,
        animeSeen: doc.animeSeen,
      });
    }
    var dMap = Object.assign({}, doc.online_data || {});
    var favs = isObj(dMap.__mh_fav) ? dMap.__mh_fav : {};
    var favDel = isObj(dMap.__mh_fav_deleted) ? dMap.__mh_fav_deleted : {};
    delete dMap.__mh_fav;
    delete dMap.__mh_fav_deleted;
    var aoItems = (doc.anime_online && isObj(doc.anime_online.items)) ? doc.anime_online.items : {};
    return CORE.normalizeIncomingSnapshot({
      updatedAt: Number(doc.updatedAt) || 0,
      progress: isObj(doc.progress) ? (doc.progress.progress ? doc.progress : { progress: doc.progress }) : { progress: {} },
      anime: {
        watch: doc.anime_watch || {},
        onlineWatch: doc.anime_online_watch || {},
        seen: doc.anime_seen || {},
        seriesDone: doc.anime_series_done || {},
      },
      animeOnline: { items: aoItems, tombstones: {} },
      online: {
        favs: favs,
        favDeleted: favDel,
        kv: dMap,
        repos: Array.isArray(doc.online_repos) ? doc.online_repos : [],
      },
      bookMeta: doc.book_meta || {},
    });
  }

  /* 规范线格式 → IDB 本地结构：合并进本机现有配置，不覆盖本机路径与挂载密码。
     opts.effectiveUpdatedAt 记录合并结果的有效时间（取两侧真实修改时间较大值，不把落盘时刻冒充修改时刻）。 */
  async function applyWireSnapshot(snap, opts) {
    if (!isObj(snap)) throw new Error('无效的同步快照');
    if (isObj(snap.config)) {
      var curCfg = Object.assign({}, (await MHWEB.idb.get('kv', 'config')) || {});
      CORE.SNAPSHOT_CONFIG_KEYS.forEach(function (k) {
        if (k === 'webdavMounts') return; // WebDAV 挂载列表由各设备独立维护
        if (snap.config[k] === undefined) return;
        if (k === 'animeBlocked' || k === 'hiddenBooks') {
          // 网页只处理浏览器/VFS 路径：与本地合并且过滤掉桌面盘符路径，避免两端互染路径。
          var curArr = Array.isArray(curCfg[k]) ? curCfg[k] : [];
          var incArr = Array.isArray(snap.config[k]) ? snap.config[k] : [];
          var mergedArr = curArr.concat(incArr).filter(isWebPath);
          curCfg[k] = Array.from(new Set(mergedArr));
        } else {
          curCfg[k] = snap.config[k];
        }
      });
      await MHWEB.idb.set('kv', 'config', curCfg);
      if (curCfg.look) {
        try {
          localStorage.setItem('mh_web_look', JSON.stringify(curCfg.look));
          localStorage.setItem('look', JSON.stringify(curCfg.look));
        } catch (e) { }
      }
    }

    if (isObj(snap.progress)) {
      var curProg = (await MHWEB.idb.get('kv', 'progress')) || { progress: {}, readerMode: 'scroll' };
      var mergedProgMap = Object.assign({}, isObj(curProg.progress) ? curProg.progress : {},
        isObj(snap.progress.progress) ? snap.progress.progress : {});
      await MHWEB.idb.set('kv', 'progress', {
        progress: mergedProgMap,
        readerMode: snap.progress.readerMode || curProg.readerMode || 'scroll',
      });
    }

    if (isObj(snap.anime)) {
      var map = [
        ['watch', 'anime_watch'],
        ['onlineWatch', 'anime_online_watch'],
        ['seen', 'anime_seen'],
        ['seriesDone', 'anime_series_done'],
      ];
      for (var i = 0; i < map.length; i += 1) {
        var sk = map[i][0], dk = map[i][1];
        if (isObj(snap.anime[sk])) {
          var curSub = Object.assign({}, (await MHWEB.idb.get('kv', dk)) || {}, snap.anime[sk]);
          await MHWEB.idb.set('kv', dk, curSub);
        }
      }
    }

    if (isObj(snap.animeOnline)) {
      // items 是已合并（扣除墓碑）后的全集：直接落盘，否则本地 curItems 会把被墓碑删除的卡片加回来。
      var nextItems = Object.assign({}, isObj(snap.animeOnline.items) ? snap.animeOnline.items : {});
      await MHWEB.idb.set('kv', 'anime_online', { items: nextItems });
      if (isObj(snap.animeOnline.tombstones)) {
        await MHWEB.idb.set('kv', 'anime_online_tombstones', Object.assign({}, snap.animeOnline.tombstones));
      }
    }

    if (isObj(snap.online)) {
      var dMap = Object.assign({}, (await MHWEB.idb.get('kv', 'online_data')) || {});
      if (isObj(snap.online.favs)) dMap.__mh_fav = snap.online.favs;
      if (isObj(snap.online.favDeleted)) dMap.__mh_fav_deleted = snap.online.favDeleted;
      if (isObj(snap.online.kv)) {
        Object.keys(snap.online.kv).forEach(function (k) { dMap[k] = snap.online.kv[k]; });
      }
      await MHWEB.idb.set('kv', 'online_data', dMap);
      if (Array.isArray(snap.online.repos)) {
        await MHWEB.idb.set('kv', 'online_repos', snap.online.repos);
      }
    }

    if (isObj(snap.bookMeta)) {
      var curMeta = Object.assign({}, (await MHWEB.idb.get('kv', 'book_meta')) || {});
      Object.assign(curMeta, snap.bookMeta);
      await MHWEB.idb.set('kv', 'book_meta', curMeta);
    }

    if (MHWEB.virtualApi && typeof MHWEB.virtualApi.invalidateConfigCache === 'function') {
      MHWEB.virtualApi.invalidateConfigCache();
    }

    var effectiveTs = opts && typeof opts.effectiveUpdatedAt === 'number' && isFinite(opts.effectiveUpdatedAt)
      ? opts.effectiveUpdatedAt
      : snapshotEffectiveTs(snap);
    await rememberLocalContentTs(await collectLocalContent(), effectiveTs);
  }

  async function importSnapshot(doc) {
    if (!isObj(doc)) throw new Error('无效的同步快照');
    var isLegacyMounts = Array.isArray(doc.webdav_mounts);
    var looksCanonical = doc.app === 'manganest' || Number(doc.schemaVersion) === 2 || isObj(doc.anime) || isObj(doc.config) || (isObj(doc.progress) && isObj(doc.progress.progress));
    if (!looksCanonical && !isLegacyMounts) {
      throw new Error('备份文件格式不匹配（未找到可识别的快照字段）');
    }
    var wire = legacyDocToWire(doc);
    var local = await exportSnapshot();
    var merged = CORE.mergeSnapshots(local, wire);
    await applyWireSnapshot(merged, {
      effectiveUpdatedAt: Math.max(snapshotEffectiveTs(local), snapshotEffectiveTs(wire)),
    });

    /* 仅手动导入旧版私有备份时：本地合并挂载条目并保留原密码，绝不把密码写进快照。 */
    if (isLegacyMounts) {
      var curMounts = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
      var mergedMounts = stripLocalMountsPassword(doc.webdav_mounts).map(function (m) {
        var old = curMounts.find(function (x) { return x && m && x.id === m.id; });
        return old && old.password ? Object.assign({}, m, { password: old.password }) : m;
      });
      curMounts.forEach(function (cm) {
        if (!mergedMounts.some(function (mm) { return mm.id === cm.id; })) mergedMounts.push(cm);
      });
      await MHWEB.idb.set('kv', 'webdav_mounts', mergedMounts);
      if (MHWEB.vfs && typeof MHWEB.vfs.reloadWebDavMounts === 'function') {
        await MHWEB.vfs.reloadWebDavMounts();
      }
    }
    return { ok: true };
  }

  /* 旧版网页同步文件 manganest-progress.json 一次性只读导入迁移：
     首次成功检查后打本地标记，之后永不读写旧文件（不在云端双写双真源）。 */
  async function migrateLegacyProgressOnce(cli) {
    var done = await MHWEB.idb.get('kv', LEGACY_FLAG_KEY);
    if (done) return;
    var txt = await cli.getText(LEGACY_PROGRESS_FILE);
    if (txt) {
      try {
        var legacy = JSON.parse(txt);
        var wire = legacyDocToWire(legacy);
        var local = await exportSnapshot();
        var merged = CORE.mergeSnapshots(local, wire);
        await applyWireSnapshot(merged, {
          effectiveUpdatedAt: Math.max(snapshotEffectiveTs(local), snapshotEffectiveTs(wire)),
        });
      } catch (e) { /* 旧文件损坏不阻塞新契约同步 */ }
    }
    await MHWEB.idb.set('kv', LEGACY_FLAG_KEY, true);
  }

  function countSummary(merged) {
    var manga = isObj(merged.progress) && isObj(merged.progress.progress) ? Object.keys(merged.progress.progress).length : 0;
    var anime = 0;
    if (isObj(merged.anime)) {
      if (isObj(merged.anime.onlineWatch)) anime += Object.keys(merged.anime.onlineWatch).length;
      if (isObj(merged.anime.watch)) anime += Object.keys(merged.anime.watch).length;
    }
    return { mangaCount: manga, animeCount: anime };
  }

  async function localDomainSnapshot() {
    return {
      config: CORE.canonVal(await MHWEB.idb.get('kv', 'config')),
      progress: CORE.canonVal(await MHWEB.idb.get('kv', 'progress')),
      anime: CORE.canonVal({
        w: await MHWEB.idb.get('kv', 'anime_watch'),
        ow: await MHWEB.idb.get('kv', 'anime_online_watch'),
        s: await MHWEB.idb.get('kv', 'anime_seen'),
      }),
      online: CORE.canonVal(await MHWEB.idb.get('kv', 'online_data')),
    };
  }

  async function deleteRemoteQuiet(cli, relPath, warnings) {
    try {
      var res = await cli.fetchRaw(cli.fileUrl(relPath), { method: 'DELETE', headers: cli.headers() });
      if (res.status === 404 || res.status === 405) return;
      if (!res.ok && res.status !== 200 && res.status !== 204) {
        if (warnings) warnings.push(relPath + ': HTTP ' + res.status);
      }
    } catch (e) {
      if (warnings) warnings.push(relPath + ': ' + String((e && e.message) || e));
    }
  }

  /* 上传新键成功后清理旧键与旧历史目录；PROPFIND/DELETE 失败只记录，不阻塞主同步。 */
  async function cleanupLegacyRemote(cli, warnings) {
    await deleteRemoteQuiet(cli, LEGACY_SYNC_OBJ_KEY, warnings);
    var legacyDirs = [LEGACY_SYNC_DIR, LEGACY_SYNC_HISTORY_DIR];
    for (var d = 0; d < legacyDirs.length; d += 1) {
      var dir = legacyDirs[d];
      try {
        var items = await cli.list(dir);
        for (var i = 0; i < items.length; i += 1) {
          var it = items[i];
          if (!it || it.isDir) continue;
          var nm = String(it.name || '');
          if (!nm) continue;
          await deleteRemoteQuiet(cli, dir + nm, warnings);
        }
      } catch (e) { /* 服务端不支持 PROPFIND 或列表失败：不阻塞主同步 */ }
    }
  }

  async function syncWebDavInner(chosen, opts) {
    var cli = new MHWEB.WebDavClient(chosen);
    var label = 'WebDAV · ' + (chosen.name || 'WebDAV');
    var targetId = 'webdav:' + chosen.id;
    await migrateLegacyProgressOnce(cli);

    var beforeLocal = await localDomainSnapshot();
    var fetched = await cli.getTextWithEtag(SYNC_OBJ_KEY);
    var fromLegacy = false;
    if (!fetched) {
      // 首次升级迁移：新键不存在时回退读一次旧键，写新键成功后删除旧键。
      var legacyFetched = await cli.getTextWithEtag(LEGACY_SYNC_OBJ_KEY);
      if (legacyFetched) {
        fetched = legacyFetched;
        fromLegacy = true;
      }
    }
    var created = !fetched;
    var lastResult = null;
    var cleanupWarnings = [];

    for (var attempt = 0; attempt < 3; attempt += 1) {
      var remoteRaw = null;
      if (fetched && fetched.text) {
        try { remoteRaw = JSON.parse(fetched.text); } catch (e) { remoteRaw = {}; }
      }
      var remoteNorm = remoteRaw ? CORE.normalizeIncomingSnapshot(remoteRaw) : null;
      var local = await exportSnapshot();
      var merged = remoteNorm ? CORE.mergeSnapshots(local, remoteNorm) : local;

      await applyWireSnapshot(merged, {
        effectiveUpdatedAt: Math.max(snapshotEffectiveTs(local), remoteNorm ? snapshotEffectiveTs(remoteNorm) : 0),
      });

      var mergedHash = await sha256Hex(CORE.semanticCanonical(merged));
      var remoteHash = remoteNorm ? await sha256Hex(CORE.semanticCanonical(remoteNorm)) : '';
      var needUpload = fromLegacy || !remoteNorm || mergedHash !== remoteHash;

      if (!needUpload) {
        lastResult = { uploaded: false, merged: merged, etag: (fetched && fetched.etag) || '' };
        break;
      }

      // 迁移时新键尚不存在（If-None-Match: *），不能拿旧键 ETag 做 If-Match。
      var ifMatch = fromLegacy ? '' : ((fetched && fetched.etag) || '');
      var putRes = await cli.putTextConditional(SYNC_OBJ_KEY, JSON.stringify(merged), ifMatch);
      if (putRes && putRes.ok) {
        lastResult = { uploaded: true, merged: merged, etag: putRes.etag || '' };
        break;
      }
      // 乐观锁冲突：拉取最新远端新键后继续下一轮合并重试
      var refetched = await cli.getTextWithEtag(SYNC_OBJ_KEY);
      if (refetched) {
        fetched = refetched;
        fromLegacy = false;
        created = false;
      }
    }

    if (!lastResult) throw new Error('云端快照并发冲突重试次数耗尽，请稍后再试');
    if (lastResult.uploaded) {
      await cleanupLegacyRemote(cli, cleanupWarnings);
    }
    var nowMs = Date.now();
    var cfgNow = Object.assign({}, (await MHWEB.idb.get('kv', 'config')) || {}, { lastCloudSyncAt: nowMs });
    var cfgSetRes = await MHWEB.idb.set('kv', 'config', cfgNow);
    var cfgPersisted = !(cfgSetRes && cfgSetRes.persisted === false);
    if (MHWEB.virtualApi && typeof MHWEB.virtualApi.invalidateConfigCache === 'function') {
      MHWEB.virtualApi.invalidateConfigCache();
    }

    var afterLocal = await localDomainSnapshot();
    var changedDomains = [];
    Object.keys(beforeLocal).forEach(function (d) {
      if (beforeLocal[d] !== afterLocal[d]) changedDomains.push(d);
    });
    var counts = countSummary(lastResult.merged);
    var syncOut = {
      ok: true,
      backend: label,
      target: targetId,
      kind: 'webdav',
      created: created,
      pulled: !created,
      uploaded: lastResult.uploaded,
      changed: changedDomains.length > 0,
      changedDomains: changedDomains,
      etag: lastResult.etag,
      updatedAt: nowMs,
      persisted: cfgPersisted,
      mangaCount: counts.mangaCount,
      animeCount: counts.animeCount,
    };
    if (!cfgPersisted) {
      syncOut.warning = (cfgSetRes && cfgSetRes.warning) || '云端同步完成，但本机浏览器存储不可用，上次同步时间未能持久保存';
    }
    if (cleanupWarnings.length) syncOut.cleanupWarnings = cleanupWarnings;
    return syncOut;
  }

  var syncChain = Promise.resolve();
  function syncWebDav(mountOrBody) {
    var run = syncChain.then(async function () {
      // opt-in 门禁：未显式开启 cloudSyncEnabled 时不发起任何云端请求（手动/自动一致）。
      var localCfg = (await MHWEB.idb.get('kv', 'config')) || {};
      if (localCfg.cloudSyncEnabled !== true) {
        return { ok: false, disabled: true, error: '云同步未开启' };
      }
      var chosen = mountOrBody && mountOrBody.url ? mountOrBody : null;
      if (!chosen) {
        var body = isObj(mountOrBody) ? mountOrBody : {};
        var syncMounts = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
        var wantId = String(body.target || '').replace(/^webdav:/, '');
        chosen = syncMounts.find(function (m) { return wantId && m.id === wantId; }) || syncMounts[0];
      }
      if (!chosen) return { ok: false, unconfigured: true, error: '尚未挂载 WebDAV，请先在上方挂载远程库' };
      try {
        return await syncWebDavInner(chosen, {});
      } catch (e) {
        return { ok: false, code: 'sync_failed', error: '云端同步失败：' + String((e && e.message) || e) };
      }
    });
    syncChain = run.then(function () {}, function () {});
    return run;
  }

  MHWEB.sync = {
    SYNC_OBJ_KEY: SYNC_OBJ_KEY,
    sha256Hex: sha256Hex,
    mergeSnapshots: CORE.mergeSnapshots,
    exportSnapshot: exportSnapshot,
    importSnapshot: importSnapshot,
    applyWireSnapshot: applyWireSnapshot,
    syncWebDav: syncWebDav,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
