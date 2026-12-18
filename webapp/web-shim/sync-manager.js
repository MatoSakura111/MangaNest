/**
 * Zero-cost cross-device state synchronization.
 * Syncs all lightweight MangaNest state (config, look, progress, animeSeen, bookMeta,
 * libSets, hiddenBooks, onlineFavs, onlineData, webdavMounts) via manual JSON
 * backup export/import or optional WebDAV JSON file.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var SYNC_KEYS = [
    'config', 'progress', 'book_meta', 'anime_seen', 'anime_online', 'anime_online_watch',
    'anime_watch', 'anime_online_hide',
    'online_data', 'online_favs', 'online_removed', 'webdav_mounts',
  ];

  function isWebPath(p) {
    return /^(?:local|webdav|online|drop):\//i.test(String(p || '').trim());
  }

  function sanitizeWebConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return cfg;
    var out = Object.assign({}, cfg);
    ['mangaRoot', 'animeRoot', 'downloadRoot', 'cacheRoot'].forEach(function (k) {
      if (out[k] && !isWebPath(out[k])) out[k] = '';
    });
    ['mangaSources', 'animeSources', 'animeBlocked', 'hiddenBooks'].forEach(function (k) {
      if (Array.isArray(out[k])) {
        out[k] = out[k].filter(isWebPath);
      }
    });
    return out;
  }

  async function sha256Hex(text) {
    var bytes = new TextEncoder().encode(String(text || ''));
    if (typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest) {
      var buf = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(buf), function (b) {
        return b.toString(16).padStart(2, '0');
      }).join('');
    }
    throw new Error('Web Crypto API unavailable');
  }

  function mergeTimestampMaps(localMap, remoteMap) {
    var out = Object.assign({}, localMap || {});
    var rem = remoteMap || {};
    Object.keys(rem).forEach(function (k) {
      var lv = out[k];
      var rv = rem[k];
      if (!lv) { out[k] = rv; return; }
      var lt = (typeof lv === 'object' && lv) ? (Number(lv.ts || lv.updatedAt || 0) || Date.parse(lv.at || '') || 0) : (Date.parse(String(lv)) || 0);
      var rt = (typeof rv === 'object' && rv) ? (Number(rv.ts || rv.updatedAt || 0) || Date.parse(rv.at || '') || 0) : (Date.parse(String(rv)) || 0);
      if (rt >= lt) out[k] = rv;
    });
    return out;
  }

  function mergeKeyedArrays(localArr, remoteArr, keyFn) {
    var map = new Map();
    [].concat(localArr || []).forEach(function (it) {
      if (!it) return;
      var k = keyFn(it);
      if (k) map.set(k, it);
    });
    [].concat(remoteArr || []).forEach(function (it) {
      if (!it) return;
      var k = keyFn(it);
      if (!k) return;
      var prev = map.get(k);
      if (!prev) { map.set(k, it); return; }
      var pt = Number(prev.ts || prev.updatedAt || prev.at || 0) || 0;
      var rt = Number(it.ts || it.updatedAt || it.at || 0) || 0;
      if (rt >= pt) map.set(k, Object.assign({}, prev, it));
    });
    return Array.from(map.values());
  }

  function mergeSnapshots(localSnap, remoteSnap) {
    if (!remoteSnap || typeof remoteSnap !== 'object') return localSnap;
    var l = localSnap || {};
    var r = remoteSnap || {};
    var lTs = Number(l.updatedAt) || 0;
    var rTs = Number(r.updatedAt) || 0;
    var baseCfg = rTs >= lTs
      ? Object.assign({}, l.config || {}, r.config || {})
      : Object.assign({}, r.config || {}, l.config || {});
    // Keep machine-local root paths if remote doesn't overwrite them with webdav
    if (l.config && l.config.mangaRoot && String(l.config.mangaRoot).startsWith('local:/')
      && (!r.config || !String(r.config.mangaRoot || '').startsWith('webdav:/'))) {
      baseCfg.mangaRoot = l.config.mangaRoot;
    }
    if (l.config && l.config.animeRoot && String(l.config.animeRoot).startsWith('local:/')
      && (!r.config || !String(r.config.animeRoot || '').startsWith('webdav:/'))) {
      baseCfg.animeRoot = l.config.animeRoot;
    }

    var lProg = (l.progress && l.progress.progress) || {};
    var rProg = (r.progress && r.progress.progress) || {};
    var mergedProg = {
      progress: mergeTimestampMaps(lProg, rProg),
      readerMode: (rTs >= lTs ? (r.progress && r.progress.readerMode) : (l.progress && l.progress.readerMode))
        || (l.progress && l.progress.readerMode) || 'scroll',
    };

    var lOnline = (l.anime_online && l.anime_online.items) ? l.anime_online.items : (l.anime_online || {});
    var rOnline = (r.anime_online && r.anime_online.items) ? r.anime_online.items : (r.anime_online || {});
    var mergedOnlineItems = mergeTimestampMaps(lOnline, rOnline);
    var mergedAnimeOnline = (l.anime_online && l.anime_online.items) || (r.anime_online && r.anime_online.items)
      ? { items: mergedOnlineItems }
      : mergedOnlineItems;

    var merged = {
      schemaVersion: 2,
      updatedAt: Math.max(Date.now(), lTs, rTs),
      config: baseCfg,
      progress: mergedProg,
      book_meta: mergeTimestampMaps(l.book_meta || {}, r.book_meta || {}),
      anime_seen: mergeTimestampMaps(l.anime_seen || {}, r.anime_seen || {}),
      anime_online: mergedAnimeOnline,
      anime_online_hide: Array.from(new Set([].concat(l.anime_online_hide || [], r.anime_online_hide || []))),
      online_data: mergeTimestampMaps(l.online_data || {}, r.online_data || {}),
      online_favs: mergeKeyedArrays(l.online_favs, r.online_favs, function (it) {
        return it.id || it.url || (it.source ? (it.source + ':' + (it.sid || it.title || '')) : '');
      }),
      online_removed: Array.from(new Set([].concat(l.online_removed || [], r.online_removed || []))),
      webdav_mounts: mergeKeyedArrays(l.webdav_mounts, r.webdav_mounts, function (it) {
        return it.id || (it.url ? (String(it.kind || 'manga') + ':' + it.url) : '');
      }),
    };
    return merged;
  }

  async function exportSnapshot(opts) {
    var includePasswords = !!(opts && opts.includePasswords);
    var snap = { schemaVersion: 2, updatedAt: Date.now() };
    for (var i = 0; i < SYNC_KEYS.length; i += 1) {
      var k = SYNC_KEYS[i];
      var v = await MHWEB.idb.get('kv', k);
      if (k === 'webdav_mounts' && !includePasswords && Array.isArray(v)) {
        v = v.map(function (m) {
          if (!m || typeof m !== 'object') return m;
          var copy = Object.assign({}, m);
          if (copy.password) copy.password = '';
          return copy;
        });
      }
      snap[k] = v;
    }
    return snap;
  }

  async function importSnapshot(snap) {
    if (!snap || typeof snap !== 'object') throw new Error('无效的同步快照');
    var matched = 0;
    for (var i = 0; i < SYNC_KEYS.length; i += 1) {
      var k = SYNC_KEYS[i];
      if (snap[k] !== undefined) {
        matched += 1;
        var val = k === 'config' ? sanitizeWebConfig(snap[k]) : snap[k];
        /* 备份默认导出不含密码（password 为空）：导入时同 id 的挂载保留本机已有密码，
           否则一次导入就把 WebDAV 密码全清空，同步立刻失效。 */
        if (k === 'webdav_mounts' && Array.isArray(val)) {
          var curMounts = (await MHWEB.idb.get('kv', 'webdav_mounts')) || [];
          val = val.map(function (m) {
            if (!m || typeof m !== 'object' || m.password) return m;
            var old = curMounts.find(function (x) { return x && x.id === m.id; });
            return old && old.password ? Object.assign({}, m, { password: old.password }) : m;
          });
        }
        await MHWEB.idb.set('kv', k, val);
      }
    }
    if (!matched) {
      throw new Error('备份文件格式不匹配（未找到网页版配置字段）');
    }
    if (MHWEB.virtualApi && typeof MHWEB.virtualApi.invalidateConfigCache === 'function') {
      MHWEB.virtualApi.invalidateConfigCache();
    }
    // Mirror look into localStorage so /veil.js applies on next boot frame 0
    if (snap.config && snap.config.look) {
      try {
        localStorage.setItem('mh_web_look', JSON.stringify(snap.config.look));
        localStorage.setItem('look', JSON.stringify(snap.config.look));
      } catch (e) { }
    }
    if (MHWEB.vfs && typeof MHWEB.vfs.reloadWebDavMounts === 'function') {
      await MHWEB.vfs.reloadWebDavMounts();
    }
  }

  MHWEB.sync = {
    sha256Hex: sha256Hex,
    mergeSnapshots: mergeSnapshots,
    exportSnapshot: exportSnapshot,
    importSnapshot: importSnapshot,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
