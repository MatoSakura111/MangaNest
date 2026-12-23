/**
 * 跨端快照合并核心（纯函数，零 DOM/IDB 依赖）。
 * 与 desktop/crates/server/src/sync_snapshot/{part_a,part_b}.rs 的合并代数逐函数同构：
 * - 条目时间归一为 epoch 毫秒，平局按规范化 JSON 字典序做严格全序裁决；
 * - 分区或字段缺失一律视为“未提供，保持不变”；
 * - 域分区满足交换律 merge(A,B)=merge(B,A) 与幂等律 merge(merge(A,B),B)=merge(A,B)；
 * - Rust 单测通过 tools/sync_merge_parity.mjs 对本文件做随机与边界用例逐字段对拍。
 */
(function (root) {
  'use strict';

  var SNAPSHOT_CONFIG_KEYS = [
    'look', 'startTab', 'readingPref', 'archiveMode', 'libView', 'thumbSize',
    'windowShell', 'pdBarAlpha', 'pdBarTone', 'animeQuarters',
    'animeOnsrcSource', 'animeOnsrcOrder', 'animeOnsrcDisabled', 'animeOnsrcEnabled',
    'animeOnsrcSources', 'animeOnsrcSubscription',
    'animeOnsrcBaseGirigiri', 'animeOnsrcBaseAki', 'animeOnsrcBaseAnime7',
    'animeOnsrcBaseMx', 'animeOnsrcBase',
    'animeBlocked', 'hiddenBooks', 'libSets', 'channelRules', 'webdavMounts',
  ];
  var TOMBSTONE_MAX_ENTRIES = 500;

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

  function canonVal(v) {
    if (v === undefined || v === null) return 'null';
    if (typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canonVal).join(',') + ']';
    var keys = Object.keys(v).sort();
    var out = [];
    for (var i = 0; i < keys.length; i += 1) {
      out.push(JSON.stringify(keys[i]) + ':' + canonVal(v[keys[i]]));
    }
    return '{' + out.join(',') + '}';
  }

  function normalizeEpochMs(n) {
    if (typeof n !== 'number' || !isFinite(n) || n <= 0) return 0;
    return n < 1e11 ? n * 1000 : n;
  }

  function parseTimeMs(v) {
    if (typeof v === 'number') return normalizeEpochMs(v);
    if (typeof v !== 'string') return 0;
    var t = v.trim();
    if (!t) return 0;
    if (/^[0-9.]+$/.test(t)) return normalizeEpochMs(Number(t));
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?(.*)$/.exec(t);
    if (!m) return 0;
    var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return 0;
    var ms = 0;
    if (m[4] !== undefined) {
      var frac = m[7] ? Number('0.' + m[7]) : 0;
      ms = Number(m[4]) * 3600000 + Number(m[5]) * 60000 + Number(m[6]) * 1000 + Math.round(frac * 1000);
    }
    var base = Date.UTC(y, mo - 1, d, 0, 0, 0, 0) + ms;
    var tail = (m[8] || '').trim();
    if (tail.charAt(0) === '+' || tail.charAt(0) === '-') {
      var sign = tail.charAt(0) === '-' ? -1 : 1;
      var body = tail.slice(1).replace(':', '');
      var th = Number(body.slice(0, 2) || '0');
      var tm = Number(body.slice(2, 4) || '0');
      if (isFinite(th) && isFinite(tm)) base -= sign * (th * 3600000 + tm * 60000);
    }
    return base;
  }

  function tsOf(v) {
    if (typeof v === 'number' || typeof v === 'string') return parseTimeMs(v);
    if (isObj(v)) {
      var keys = ['ts', 'updatedAt', 'deleted_at', 'at'];
      for (var i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        if (Object.prototype.hasOwnProperty.call(v, k)) {
          var t = parseTimeMs(v[k]);
          if (t > 0) return t;
        }
      }
    }
    return 0;
  }

  function timeLater(a, b) {
    var ta = tsOf(a), tb = tsOf(b);
    if (ta !== tb) return ta > tb;
    return canonVal(a) > canonVal(b);
  }

  function pickPrefVal(lv, rv, lParentTs, rParentTs) {
    var lt = tsOf(lv), rt = tsOf(rv);
    if (!(lt > 0)) lt = lParentTs;
    if (!(rt > 0)) rt = rParentTs;
    if (rt !== lt) return rt > lt ? rv : lv;
    return canonVal(rv) > canonVal(lv) ? rv : lv;
  }

  function mergeKeyedObjByTs(localMap, remoteMap) {
    var out = Object.assign({}, isObj(localMap) ? localMap : {});
    var r = isObj(remoteMap) ? remoteMap : {};
    Object.keys(r).forEach(function (k) {
      if (Object.prototype.hasOwnProperty.call(out, k) && !timeLater(r[k], out[k])) return;
      out[k] = r[k];
    });
    return out;
  }

  function mergeObjSymmetric(a, b) {
    var va = isObj(a) ? a : {}, vb = isObj(b) ? b : {};
    var pickA = canonVal(va) >= canonVal(vb);
    var base = pickA ? va : vb;
    var other = pickA ? vb : va;
    var m = Object.assign({}, base);
    Object.keys(other).forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(m, k) || m[k] === null || m[k] === undefined) {
        m[k] = other[k];
      }
    });
    if (!String(m.password || '').trim() && String(other.password || '').trim()) {
      m.password = other.password;
    }
    return m;
  }

  function mergeWithTombstones(lItems, lTombs, rItems, rTombs) {
    var li = isObj(lItems) ? lItems : {}, lt = isObj(lTombs) ? lTombs : {};
    var ri = isObj(rItems) ? rItems : {}, rt = isObj(rTombs) ? rTombs : {};
    var keySet = {};
    Object.keys(li).concat(Object.keys(lt), Object.keys(ri), Object.keys(rt)).forEach(function (k) { keySet[k] = true; });
    var keys = Object.keys(keySet).sort();
    var outItems = {}, outTombs = {};
    keys.forEach(function (k) {
      var bestItem, bestTomb;
      if (li[k] !== undefined && ri[k] !== undefined) bestItem = timeLater(ri[k], li[k]) ? ri[k] : li[k];
      else if (li[k] !== undefined) bestItem = li[k];
      else bestItem = ri[k];

      if (lt[k] !== undefined && rt[k] !== undefined) bestTomb = timeLater(rt[k], lt[k]) ? rt[k] : lt[k];
      else if (lt[k] !== undefined) bestTomb = lt[k];
      else bestTomb = rt[k];

      if (bestItem !== undefined && bestTomb !== undefined) {
        if (tsOf(bestTomb) >= tsOf(bestItem)) outTombs[k] = bestTomb;
        else outItems[k] = bestItem;
      } else if (bestItem !== undefined) {
        outItems[k] = bestItem;
      } else if (bestTomb !== undefined) {
        outTombs[k] = bestTomb;
      }
    });
    var tKeys = Object.keys(outTombs);
    if (tKeys.length > TOMBSTONE_MAX_ENTRIES) {
      tKeys.sort(function (a, b) {
        var d = tsOf(outTombs[b]) - tsOf(outTombs[a]);
        return d !== 0 ? d : (a < b ? -1 : a > b ? 1 : 0);
      });
      var keep = tKeys.slice(0, TOMBSTONE_MAX_ENTRIES);
      var nextTombs = {};
      keep.sort().forEach(function (k) { nextTombs[k] = outTombs[k]; });
      outTombs = nextTombs;
    }
    return { items: outItems, tombstones: outTombs };
  }

  function isEpDone(pos, dur, done) {
    return !!done || (dur > 60.0 && ((pos / dur) >= 0.90 || (dur - pos) <= 90.0));
  }

  function mergeLocalWatchEntry(a, b) {
    if (!isObj(a) && !isObj(b)) return pickPrefVal(a, b, 0, 0);
    var ao = isObj(a) ? a : {}, bo = isObj(b) ? b : {};
    var posM = Math.max(Number(ao.pos) || 0, Number(bo.pos) || 0);
    var durM = Math.max(Number(ao.duration) || 0, Number(bo.duration) || 0);
    var flagDone = !!ao.done || !!bo.done;
    var out = Object.assign({}, timeLater(ao, bo) ? ao : bo);
    if ('pos' in ao || 'pos' in bo) out.pos = posM;
    if ('duration' in ao || 'duration' in bo) out.duration = durM;
    if ('done' in ao || 'done' in bo) out.done = isEpDone(posM, durM, flagDone);
    if (!Object.prototype.hasOwnProperty.call(out, 'portable')) {
      if (ao.portable !== undefined) out.portable = ao.portable;
      else if (bo.portable !== undefined) out.portable = bo.portable;
    }
    return out;
  }

  function pickProgressWinner(a, b) {
    var ao = isObj(a) ? a : {}, bo = isObj(b) ? b : {};
    var epA = Number(ao.ep) || 0, epB = Number(bo.ep) || 0;
    var posA = Number(ao.pos) || 0, posB = Number(bo.pos) || 0;
    var durA = Number(ao.duration) || 0, durB = Number(bo.duration) || 0;
    var doneA = isEpDone(posA, durA, ao.done), doneB = isEpDone(posB, durB, bo.done);
    var bFurther = epB > epA || (epB === epA && doneB && !doneA) || (epB === epA && doneB === doneA && posB > posA);
    var aFurther = epA > epB || (epA === epB && doneA && !doneB) || (epA === epB && doneA === doneB && posA > posB);
    if (bFurther && !aFurther) return b;
    if (aFurther && !bFurther) return a;
    return timeLater(a, b) ? a : b;
  }

  function mergeOnlineWatchEntry(a, b) {
    if (!isObj(a) && !isObj(b)) return pickPrefVal(a, b, 0, 0);
    var ao = isObj(a) ? a : {}, bo = isObj(b) ? b : {};
    var base = pickProgressWinner(ao, bo);
    var out = Object.assign({}, isObj(base) ? base : {});
    var eps = Object.assign({}, isObj(ao.eps) ? ao.eps : {});
    var rEps = isObj(bo.eps) ? bo.eps : {};
    Object.keys(rEps).forEach(function (ek) {
      eps[ek] = Object.prototype.hasOwnProperty.call(eps, ek) ? mergeLocalWatchEntry(eps[ek], rEps[ek]) : rEps[ek];
    });
    if (Object.keys(eps).length || (out.eps !== undefined && Object.keys(eps).length)) out.eps = eps;
    if ((Number(ao.ep) || 0) === (Number(bo.ep) || 0)) {
      var posM2 = Math.max(Number(ao.pos) || 0, Number(bo.pos) || 0);
      var durM2 = Math.max(Number(ao.duration) || 0, Number(bo.duration) || 0);
      if ('pos' in ao || 'pos' in bo) out.pos = posM2;
      if ('duration' in ao || 'duration' in bo) out.duration = durM2;
      if ('done' in ao || 'done' in bo) out.done = isEpDone(posM2, durM2, !!ao.done || !!bo.done);
    }
    var atSrc = timeLater(ao, bo) ? ao : bo;
    if (atSrc.at !== undefined) out.at = atSrc.at;
    if (!Object.prototype.hasOwnProperty.call(out, 'portable')) {
      if (ao.portable !== undefined) out.portable = ao.portable;
      else if (bo.portable !== undefined) out.portable = bo.portable;
    }
    return out;
  }

  function mergeKeyedWith(lMap, rMap, fn) {
    var out = Object.assign({}, isObj(lMap) ? lMap : {});
    var r = isObj(rMap) ? rMap : {};
    Object.keys(r).forEach(function (k) {
      out[k] = Object.prototype.hasOwnProperty.call(out, k) ? fn(out[k], r[k]) : r[k];
    });
    return out;
  }

  function mergeAnimeSection(local, remote) {
    if (!isObj(local)) return remote;
    if (!isObj(remote)) return local;
    var keys = {};
    Object.keys(local).concat(Object.keys(remote)).forEach(function (k) { keys[k] = true; });
    var out = {};
    Object.keys(keys).sort().forEach(function (k) {
      if (local[k] !== undefined && remote[k] !== undefined) out[k] = pickPrefVal(local[k], remote[k], 0, 0);
      else if (local[k] !== undefined) out[k] = local[k];
      else if (remote[k] !== undefined) out[k] = remote[k];
    });
    if ('onlineWatch' in local || 'onlineWatch' in remote) {
      out.onlineWatch = mergeKeyedWith(local.onlineWatch, remote.onlineWatch, mergeOnlineWatchEntry);
    }
    if ('watch' in local || 'watch' in remote) {
      out.watch = mergeKeyedWith(local.watch, remote.watch, mergeLocalWatchEntry);
    }
    if ('seen' in local || 'seen' in remote) {
      out.seen = mergeKeyedObjByTs(local.seen, remote.seen);
    }
    ['seriesDone', 'resumePinned', 'resumeHidden'].forEach(function (k) {
      if ((k in local) || (k in remote)) out[k] = mergeKeyedObjByTs(local[k], remote[k]);
    });
    return out;
  }

  function mergeWebdavMounts(base, top) {
    var map = {};
    var all = (Array.isArray(base) ? base : []).concat(Array.isArray(top) ? top : []);
    all.forEach(function (it) {
      if (!isObj(it)) return;
      var k = String(it.id || '').trim() || (String(it.kind || '') + ':' + String(it.url || ''));
      if (!k || k === ':') return;
      map[k] = map[k] ? mergeObjSymmetric(map[k], it) : it;
    });
    return Object.keys(map).sort().map(function (k) { return map[k]; });
  }

  function mergeConfigSection(local, remote, lTs, rTs) {
    var l = isObj(local) ? local : {}, r = isObj(remote) ? remote : {};
    var out = {};
    SNAPSHOT_CONFIG_KEYS.forEach(function (k) {
      if (l[k] !== undefined && r[k] !== undefined) {
        if (k === 'webdavMounts') {
          out[k] = mergeWebdavMounts(l[k], r[k]);
        } else {
          out[k] = pickPrefVal(l[k], r[k], lTs, rTs);
        }
      } else if (l[k] !== undefined) {
        out[k] = l[k];
      } else if (r[k] !== undefined) {
        out[k] = r[k];
      }
    });
    return out;
  }

  function mergeProgressSection(local, remote, lTs, rTs) {
    if (!isObj(local)) return remote;
    if (!isObj(remote)) return local;
    var lMap = isObj(local.progress) ? local.progress : {};
    var rMap = isObj(remote.progress) ? remote.progress : {};
    var merged = mergeKeyedObjByTs(lMap, rMap);
    var byRel = {};
    Object.keys(merged).forEach(function (bid) {
      var val = merged[bid];
      var rk = isObj(val) && val.relKey != null ? String(val.relKey) : '';
      if (!rk) return;
      if (!byRel[rk] || timeLater(val, byRel[rk].val)) byRel[rk] = { bid: bid, val: val };
    });
    Object.keys(merged).forEach(function (bid) {
      var val = merged[bid];
      var rk = isObj(val) && val.relKey != null ? String(val.relKey) : '';
      if (rk && byRel[rk]) merged[bid] = byRel[rk].val;
    });
    var lMode = isObj(local) && typeof local.readerMode === 'string' && local.readerMode ? local.readerMode : '';
    var rMode = isObj(remote) && typeof remote.readerMode === 'string' && remote.readerMode ? remote.readerMode : '';
    var mode = 'vertical';
    if (lMode && rMode) mode = String(pickPrefVal(lMode, rMode, lTs, rTs));
    else if (lMode) mode = lMode;
    else if (rMode) mode = rMode;
    return { progress: merged, readerMode: mode };
  }

  function mergeOnlineSection(local, remote) {
    if (!isObj(local)) return remote;
    if (!isObj(remote)) return local;
    var wt = mergeWithTombstones(local.favs, local.favDeleted, remote.favs, remote.favDeleted);
    var kv = mergeKeyedObjByTs(local.kv, remote.kv);
    var repoMap = {};
    [local.repos, remote.repos].forEach(function (arr) {
      (Array.isArray(arr) ? arr : []).forEach(function (rr) {
        var u = isObj(rr) && rr.url != null ? String(rr.url) : '';
        if (!u) return;
        repoMap[u] = repoMap[u] && isObj(repoMap[u]) && isObj(rr) ? mergeObjSymmetric(repoMap[u], rr) : rr;
      });
    });
    var instSet = {};
    [local.installed, remote.installed].forEach(function (arr) {
      (Array.isArray(arr) ? arr : []).forEach(function (x) {
        if (typeof x === 'string') instSet[x] = true;
      });
    });
    return {
      favs: wt.items,
      favDeleted: wt.tombstones,
      kv: kv,
      repos: Object.keys(repoMap).sort().map(function (k) { return repoMap[k]; }),
      installed: Object.keys(instSet).sort(),
    };
  }

  function mergeBookIndexSection(local, remote) {
    if (!isObj(local)) return remote;
    if (!isObj(remote)) return local;
    var out = Object.assign({}, local);
    Object.keys(remote).forEach(function (k) {
      var lv = out[k], rv = remote[k];
      if (isObj(lv) && isObj(rv)) {
        var m = Object.assign({}, timeLater(rv, lv) ? rv : lv);
        var lpf = isObj(lv.pageFiles) ? lv.pageFiles : null;
        var rpf = isObj(rv.pageFiles) ? rv.pageFiles : null;
        var pf = null;
        if (lpf && rpf) {
          pf = (Object.keys(rpf).length > Object.keys(lpf).length
            || (Object.keys(rpf).length === Object.keys(lpf).length
              && canonVal(rpf) > canonVal(lpf))) ? rpf : lpf;
        } else {
          pf = lpf || rpf;
        }
        if (pf) m.pageFiles = pf;
        else delete m.pageFiles;
        out[k] = m;
      } else {
        out[k] = rv;
      }
    });
    return out;
  }

  function mergeSnapshots(localSnap, remoteSnap) {
    var local = isObj(localSnap) ? localSnap : {};
    var remote = isObj(remoteSnap) ? remoteSnap : {};
    var lTs = parseTimeMs(local.updatedAt !== undefined ? local.updatedAt : local.exportedAt);
    var rTs = parseTimeMs(remote.updatedAt !== undefined ? remote.updatedAt : remote.exportedAt);
    var lAo = isObj(local.animeOnline) ? local.animeOnline : {};
    var rAo = isObj(remote.animeOnline) ? remote.animeOnline : {};
    var ao = mergeWithTombstones(lAo.items, lAo.tombstones, rAo.items, rAo.tombstones);

    var revL = Number(local.rev) || 0, revR = Number(remote.rev) || 0;
    var out = {
      version: 2,
      schemaVersion: 2,
      app: 'manganest',
      rev: Math.max(revL, revR) + 1,
      exportedAt: Date.now(),
      updatedAt: Date.now(),
    };
    var has = function (k) { return isObj(local[k]) || isObj(remote[k]); };
    if (has('config')) out.config = mergeConfigSection(local.config, remote.config, lTs, rTs);
    if (has('progress')) out.progress = mergeProgressSection(local.progress, remote.progress, lTs, rTs);
    if (has('anime')) out.anime = mergeAnimeSection(local.anime, remote.anime);
    if (has('animeOnline')) out.animeOnline = { items: ao.items, tombstones: ao.tombstones };
    if (has('online')) out.online = mergeOnlineSection(local.online, remote.online);
    if (has('bookMeta')) out.bookMeta = mergeKeyedObjByTs(local.bookMeta, remote.bookMeta);
    if (has('bookIndex')) out.bookIndex = mergeBookIndexSection(local.bookIndex, remote.bookIndex);
    var pack = remote.tgCoverPack !== undefined ? remote.tgCoverPack : local.tgCoverPack;
    if (pack !== undefined && pack !== null) out.tgCoverPack = pack;
    return out;
  }

  function normalizeIncomingSnapshot(raw) {
    var doc = Object.assign({}, isObj(raw) ? raw : {});
    if (!isObj(doc.anime) && (doc.animeWatch !== undefined || doc.animeLocal !== undefined || doc.animeSeen !== undefined)) {
      var an = {};
      if (doc.animeWatch !== undefined) an.onlineWatch = doc.animeWatch;
      if (doc.animeLocal !== undefined) an.watch = doc.animeLocal;
      if (doc.animeSeen !== undefined) an.seen = doc.animeSeen;
      doc.anime = an;
    }
    if (Array.isArray(doc.animeOnline)) {
      var items = {};
      doc.animeOnline.forEach(function (it) {
        if (!isObj(it)) return;
        var name = String(it.name || '').trim();
        var k = name || String(it.id || '').trim();
        if (k) items[k] = it;
      });
      doc.animeOnline = { items: items, tombstones: {} };
    }
    return doc;
  }

  function semanticCanonical(snap) {
    var clean = Object.assign({}, isObj(snap) ? snap : {});
    ['ok', 'exportedAt', 'updatedAt', 'rev', 'tgCoverPack'].forEach(function (k) { delete clean[k]; });
    return canonVal(clean);
  }

  var api = {
    version: 1,
    SNAPSHOT_CONFIG_KEYS: SNAPSHOT_CONFIG_KEYS,
    canonVal: canonVal,
    semanticCanonical: semanticCanonical,
    parseTimeMs: parseTimeMs,
    tsOf: tsOf,
    mergeSnapshots: mergeSnapshots,
    normalizeIncomingSnapshot: normalizeIncomingSnapshot,
  };
  root.MH_SYNC_SNAPSHOT_CORE = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
