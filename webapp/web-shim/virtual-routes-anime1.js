/** 子模块：mhvapi_routes_g3.js（从 virtual-api.js 拆分）：动画列表/扫描/进度/续播/管理/打开。 */
window.MHVAPI_ROUTES_G3 = function (C) {
  'use strict';
  var MHWEB = C.MHWEB, saveConfig = C.saveConfig, jsonResp = C.jsonResp, parseJsonBody = C.parseJsonBody, animeRootsOf = C.animeRootsOf, animeNameKey = C.animeNameKey, animePathKey = C.animePathKey, animeVisibleSeries = C.animeVisibleSeries, animeIsEpDone = C.animeIsEpDone, animeFurthestOnline = C.animeFurthestOnline, animeResumeCmp = C.animeResumeCmp;
  /* PL-12 统一完播阈值（与桌面 is_ep_done 同口径，含 <=60s 短片规则）。 */
  function isEpDone(pos, dur, flag) {
    if (flag) return true;
    if (!(dur > 0) || !(pos >= 0)) return false;
    if (dur > 60) return ((pos / dur) >= 0.90 || (dur - pos) <= 90);
    return pos > 0 && ((pos / dur) >= 0.95 || (dur - pos) <= 3);
  }
  function farOf(rec) {
    var far = animeFurthestOnline(rec);
    far.done = isEpDone(far.pos, far.duration, far.done);
    return far;
  }
  function storageWarning() {
    var st = MHWEB && MHWEB.idb && MHWEB.idb.status;
    if (st && st.message) return st.message;
    return '浏览器存储不可用（可能无痕模式/站点数据被禁用/空间不足）：当前进度与收藏不会保存，刷新即丢';
  }
  function idbPersisted(res) { return !(res && res.persisted === false); }
  function runLocked(key, fn) {
    if (MHWEB && typeof MHWEB.kvLock === 'function') return MHWEB.kvLock(key, fn);
    return Promise.resolve().then(fn);
  }
  function nfkc(s) {
    var str = String(s || '');
    try { return str.normalize('NFKC'); } catch (e) { return str; }
  }
  var CN_DIGITS = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  function cnToInt(s) {
    s = String(s || '').trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) return Number(s);
    var total = 0, current = 0, hasAny = false;
    for (var i = 0; i < s.length; i += 1) {
      var ch = s.charAt(i);
      if (CN_DIGITS[ch] !== undefined) {
        current = CN_DIGITS[ch];
        hasAny = true;
      } else if (ch === '十') {
        if (current === 0) current = 1;
        total += current * 10;
        current = 0;
        hasAny = true;
      } else if (ch === '百') {
        if (current === 0) current = 1;
        total += current * 100;
        current = 0;
        hasAny = true;
      } else {
        return 0;
      }
    }
    total += current;
    return hasAny ? total : 0;
  }
  var ROMAN_VALS = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  var ROMAN_TABLE = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  function toRoman(n) {
    if (!(n > 0) || n > 3999) return '';
    var out = '';
    for (var i = 0; i < ROMAN_TABLE.length; i += 1) {
      while (n >= ROMAN_TABLE[i][0]) { out += ROMAN_TABLE[i][1]; n -= ROMAN_TABLE[i][0]; }
    }
    return out;
  }
  function romanToInt(s) {
    var u = String(s || '').toUpperCase();
    if (!/^[IVXLCDM]+$/.test(u)) return 0;
    var total = 0, prev = 0;
    for (var i = u.length - 1; i >= 0; i -= 1) {
      var v = ROMAN_VALS[u.charAt(i)] || 0;
      if (v < prev) total -= v; else { total += v; prev = v; }
    }
    return toRoman(total) === u ? total : 0;
  }
  function titleKind(kind, name) {
    var k = String(kind || '').toLowerCase();
    var nm = String(name || '');
    if (/(?:movie|剧场版|劇場版|电影|電影)/.test(k)) return 'movie';
    if (/(?:^|[^a-z])(?:ova|oad|sp|special)(?:$|[^a-z])/.test(k)) return 'ovasp';
    if (/(?:剧场版|劇場版)/.test(nm)) return 'movie';
    if (/(?:^|[\s·:：\-_/（(])(?:ova|oad|sp|special)(?:$|[\s·:：\-_/）)]|\d)/i.test(nm)) return 'ovasp';
    return 'tv';
  }
  function normalizeKeyPart(s) {
    return nfkc(s).toLowerCase()
      .replace(/\[bgm-\d+\]/ig, '')
      .replace(/[《》「」『』【】\[\]()（）"'“”‘’\s!！!·・:：\-—_~～、,，.。?？]/g, '');
  }
  function parseSeason(text, rawText) {
    var raw = String(rawText || '');
    var rawHasUnicodeRoman = /[\u2160-\u217f]/.test(raw);
    var m;
    m = /第\s*([0-9]{1,2}|[零〇一二两三四五六七八九十百]+)\s*[季期]/.exec(text);
    if (m) {
      var n = cnToInt(m[1]);
      if (n >= 1 && n <= 99) return { season: n, start: m.index, end: m.index + m[0].length };
    }
    m = /(^|[\s._\-（(\[])(?:season|クール)\s*0*([0-9]{1,2})(?=$|[\s._\-）)\]!！·:：])/i.exec(text);
    if (m) {
      var n2 = Number(m[2]);
      if (n2 >= 1 && n2 <= 99) return { season: n2, start: m.index + m[1].length, end: m.index + m[0].length };
    }
    m = /(^|[\s._\-（(\[])[sS]\s*0*([0-9]{1,2})(?:[eE]\d+)?(?=$|[\s._\-）)\]!！·:：])/.exec(text);
    if (m) {
      var n3 = Number(m[2]);
      if (n3 >= 1 && n3 <= 99) return { season: n3, start: m.index + m[1].length, end: m.index + m[0].length };
    }
    var romanText = text.toUpperCase();
    var re = /(^|[\s._\-·:：/（(\[]|[\u4e00-\u9fff])([IVXLCDM]{1,5})(?=$|[\s._\-·:：/）)\]!！]|[\u4e00-\u9fff])/g;
    var rm;
    while ((rm = re.exec(romanText)) !== null) {
      // 单字母 ASCII 罗马数字（X/V/I 等）极易与作品名冲突，仅当来自 Unicode 罗马码位或紧贴 CJK 时才当季号。
      if (rm[2].length === 1 && !rawHasUnicodeRoman && !/[\u4e00-\u9fff]/.test(rm[1])) continue;
      var rn = romanToInt(rm[2]);
      if (rn >= 1 && rn <= 99) return { season: rn, start: rm.index + rm[1].length, end: rm.index + rm[0].length };
    }
    m = /(^|[\s._\-])0*(\d{1,2})\s*(?=[-–—]\s*\d+\b|\s*$)/.exec(text);
    if (m) {
      var n4 = Number(m[2]);
      var tStart = m.index + m[1].length;
      if (n4 >= 1 && n4 <= 99 && normalizeKeyPart(text.slice(0, tStart)).length >= 2) {
        return { season: n4, start: tStart, end: m.index + m[0].length };
      }
    }
    return null;
  }
  function parseTitle(name, kind) {
    var raw = String(name || '');
    var text = nfkc(raw).trim().replace(/\.(?:mkv|mp4|avi|webm|mov|m4v|ts|flv|rmvb)$/i, '');
    var tk = titleKind(kind, raw);
    var ps = parseSeason(text, raw);
    var baseRaw = ps ? text.slice(0, ps.start) : text;
    var dm = /[～~〜]|\s+[-—–·:：/]\s+/.exec(baseRaw);
    if (dm && dm.index >= 2) baseRaw = baseRaw.slice(0, dm.index);
    var base = normalizeKeyPart(baseRaw);
    if (!base && ps) base = normalizeKeyPart(text.slice(ps.end));
    return { base: base, season: ps ? ps.season : 0, kind: tk };
  }
  var CARD_KEY_DEFAULT_SEASON = 1;
  /* 02 §F 与桌面 core::anime::identity::card_key 对齐：bgmSid>0 优先按 sid 合，
     否则 title:{base}#S{season}（非 TV 带 kind 前缀隔离），无标题才退 dir/legacy。 */
  function cardKey(name, dir, bgmSid, kind) {
    var sid = Math.max(0, Number(bgmSid) || 0);
    if (sid > 0) return 'bgm:' + sid;
    var pt = parseTitle(name, kind);
    if (pt.base) {
      var s = pt.season > 0 ? pt.season : CARD_KEY_DEFAULT_SEASON;
      if (pt.kind === 'tv') return 'title:' + pt.base + '#S' + s;
      return 'title:' + pt.kind + ':' + pt.base + '#S' + s;
    }
    var dk = normalizeKeyPart(dir);
    if (dk) return 'dir:' + dk;
    return 'legacy:' + (resumeNormKey(name) || 'unknown');
  }
  var resumeNormKey = function (name) {
    var raw = String(name || '');
    var k = animeNameKey(raw);
    k = k.replace(/^[《「『【\s"']+/, '').replace(/[》」』】\s"']+$/, '');
    k = k.replace(/\s+/g, '');
    if (!k) k = raw.toLowerCase().replace(/\s+/g, '');
    return k;
  };
  var resumeLegacyStripKey = function (name) {
    return resumeNormKey(name).replace(/^(?:剧场版|劇場版)\s*/i, '');
  };
  var resumeLegacyKey = function (name) {
    return String(name || '').toLowerCase().replace(/\s+/g, '');
  };
  var resumeIsMovie = function (kind, name) {
    return /movie/i.test(String(kind || '')) || /(?:剧场版|劇場版)/.test(String(name || ''));
  };
  /* 分辨率误解析判定：仅当标签本身是纯分辨率串（1080P / 1080 等），
     且不含「第 / 集 / 话 / 季 / EP」等明确集数标记时，才视为 1080P 误解析出的假集号。 */
  var resolutionEpNums = { '240': 1, '360': 1, '480': 1, '540': 1, '576': 1, '720': 1, '1080': 1, '1440': 1, '2160': 1, '4320': 1 };
  var looksResolutionEp = function (ep) { return !!resolutionEpNums[String(Number(ep) || 0)]; };
  var looksResolutionLabel = function (lbl) {
    var s = String(lbl == null ? '' : lbl).trim();
    if (!s) return false;
    if (/第|集|话|話|季|[Ee][Pp]\s*\d/.test(s)) return false;
    return /^(?:2160|1440|1080|720|576|540|480|360|240)\s*[pP]?$/.test(s);
  };
  /* 单集作品（剧场版 / 只有一集的源）判定：电影、count===1，
     或没有 count 的旧记录只有一集且标签明显是纯分辨率（1080P 误解析）。
     绝不再用集号 >500 猜测作品总集数——「第 1150 集」「EP 1080」等明确集号一律原样保留。 */
  var onlineIsSingle = function (rec, far) {
    if (!rec || typeof rec !== 'object') return false;
    if (resumeIsMovie(rec.kind, rec.name)) return true;
    var cnt = Number(rec.count) || 0;
    if (cnt === 1) return true;
    if (cnt > 1) return false;
    var eps = (rec.eps && typeof rec.eps === 'object') ? rec.eps : {};
    var keys = Object.keys(eps).filter(function (k) { return Number(k) > 0; });
    return keys.length <= 1 && looksResolutionLabel(rec.rawLabel != null ? rec.rawLabel : rec.label);
  };
  /* 旧记录里单集作品可能被存成第 1080 集（1080P 标签误解析）。
     统一把集号迁回 1，避免续播卡片/进度继续显示 1080 或凭空出现第 2 集。 */
  var normalizeOnlineRecord = function (rec) {
    if (!rec || typeof rec !== 'object') return false;
    var far = farOf(rec);
    if (!onlineIsSingle(rec, far)) return false;
    var changed = false;
    var hasProgress = far.ep > 0 || Number(rec.ep) > 0 || (rec.eps && Object.keys(rec.eps).length > 0);
    if (hasProgress) {
      if (Number(rec.ep) !== 1) { rec.ep = 1; changed = true; }
      if (String(rec.label || '') !== '第 1 集') { rec.label = '第 1 集'; changed = true; }
    }
    if (Number(rec.count) !== 1) { rec.count = 1; changed = true; }
    var eps = rec.eps;
    if (eps && typeof eps === 'object') {
      var keys = Object.keys(eps);
      var extra = keys.filter(function (k) { return String(k) !== '1'; });
      if (extra.length) {
        var merged = eps['1'] ? Object.assign({}, eps['1']) : null;
        extra.forEach(function (k) {
          var ev = eps[k] || {};
          if (!merged) {
            merged = Object.assign({}, ev);
          } else {
            merged.pos = Math.max(Number(merged.pos) || 0, Number(ev.pos) || 0);
            if (Number(ev.duration) > 0) merged.duration = Number(ev.duration);
            merged.done = !!merged.done || !!ev.done;
            if (String(ev.at || '') > String(merged.at || '')) merged.at = ev.at;
          }
          delete eps[k];
        });
        if (merged) eps['1'] = merged;
        changed = true;
      }
    }
    return changed;
  };
  if (MHWEB) {
    MHWEB.animeIdentity = {
      cardKey: cardKey,
      parseTitle: parseTitle,
      seasonOf: function (name, kind) { return parseTitle(name, kind).season; },
      cnToInt: cnToInt,
      romanToInt: romanToInt,
      isEpDone: isEpDone,
      cardKeyDefaultSeason: CARD_KEY_DEFAULT_SEASON,
      looksResolutionEp: looksResolutionEp,
      looksResolutionLabel: looksResolutionLabel,
      resumeIsMovie: resumeIsMovie,
      onlineIsSingle: onlineIsSingle,
      resumeNormKey: resumeNormKey,
    };
  }
  return async function (m, pathname, q, rawBody, cfg) {
    if (pathname === '/api/anime/list') {
      await MHWEB.vfs.init();
      var seen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
      var watch = (await MHWEB.idb.get('kv', 'anime_watch')) || {};
      var onlineWatch = (await MHWEB.idb.get('kv', 'anime_online_watch')) || {};
      var seriesDone = (await MHWEB.idb.get('kv', 'anime_series_done')) || {};
      var bgmMeta = (await MHWEB.idb.get('kv', 'anime_bgm_meta')) || {};
      Object.keys(onlineWatch).forEach(function (okK) {
        var r = onlineWatch[okK];
        if (!r || typeof r !== 'object') return;
        normalizeOnlineRecord(r);
        var f = farOf(r);
        if (f.ep > 0) {
          r.ep = f.ep; r.label = f.label; r.pos = f.pos; r.duration = f.duration; r.done = f.done;
          if (f.at) r.at = f.at;
        }
      });
      var idxData = MHWEB.vfs.animeIndex || { files: [], series: [], ts: 0, at: '' };
      var aRootsList = animeRootsOf(cfg);
      if ((!idxData.ts || !idxData.files.length || !idxData.series.length)
        && aRootsList.length > 0 && MHWEB.vfs.needsPermRoots.size === 0) {
        idxData = await MHWEB.vfs.scanAnimeRoots(aRootsList, { allowPrompt: false });
      }
      var blocked = Array.isArray(cfg.animeBlocked) ? cfg.animeBlocked : [];
      var allSeries = (await animeVisibleSeries(cfg)).map(function (s) {
        var mk = animeNameKey(s.name);
        var bm = mk ? bgmMeta[mk] : null;
        if (!bm) return s;
        var merged = Object.assign({}, s);
        if (Number(bm.score) > 0 && !(Number(merged.score) > 0)) merged.score = Number(bm.score);
        if (Number(bm.id) > 0) merged.bgmSid = Number(bm.id);
        if (typeof bm.bgmEps === 'number') merged.bgmEps = bm.bgmEps;
        if (typeof bm.bgmAired === 'number') merged.bgmAired = bm.bgmAired;
        if (typeof bm.bgmFinished === 'boolean') merged.bgmFinished = bm.bgmFinished;
        if (Array.isArray(bm.tags) && bm.tags.length && !(Array.isArray(merged.tags) && merged.tags.length)) merged.tags = bm.tags;
        if (bm.summary && !merged.desc) merged.desc = bm.summary;
        if (bm.year && !merged.year) merged.year = bm.year;
        if (bm.kind && !merged.kind) merged.kind = bm.kind;
        return merged;
      });
      var totalEps = allSeries.reduce(function (acc, s) { return acc + (Number(s.count) || 0); }, 0);
      var totalBytes = allSeries.reduce(function (acc, s) { return acc + (Number(s.bytes) || 0); }, 0);
      // 后台增量补全 Bangumi 正片集数与完结态缓存（不阻塞列表返回）
      var nowMs = Date.now();
      var needWarm = allSeries.filter(function (s) {
        var mk = animeNameKey(s.name);
        if (!mk) return false;
        var bm = bgmMeta[mk];
        if (!bm || typeof bm.bgmFinished !== 'boolean') return true;
        var ttl = bm.bgmFinished ? (30 * 86400000) : (12 * 3600000);
        return (nowMs - (Number(bm.at) || 0)) >= ttl;
      });
      if (needWarm.length && !MHWEB._bgmMetaWarming && MHWEB.onlineAnime && typeof MHWEB.onlineAnime.getSubject === 'function') {
        MHWEB._bgmMetaWarming = true;
        (async function () {
          try {
            var cur = (await MHWEB.idb.get('kv', 'anime_bgm_meta')) || {};
            for (var wi = 0; wi < needWarm.length && wi < 12; wi += 1) {
              var ws = needWarm[wi];
              var wk = animeNameKey(ws.name);
              if (!wk) continue;
              try {
                var sub = await MHWEB.onlineAnime.getSubject({ name: ws.name, dir: ws.dir || '' });
                if (sub && sub.ok) {
                  cur[wk] = {
                    id: sub.id || 0, score: sub.score || 0, tags: sub.tags || [],
                    summary: sub.summary || '', year: sub.year || '', kind: sub.kind || '',
                    bgmEps: Number(sub.bgmEps) || 0, bgmAired: Number(sub.bgmAired) || 0,
                    bgmFinished: !!sub.bgmFinished, at: Date.now(),
                  };
                  await MHWEB.idb.set('kv', 'anime_bgm_meta', cur);
                }
              } catch (eW) { }
            }
          } finally {
            MHWEB._bgmMetaWarming = false;
          }
        })();
      }
      return jsonResp({
        ok: true,
        scanning: false,
        progress: { running: false, dirs: 0, files: idxData.files.length, found: idxData.files.length, elapsed: 0, error: '' },
        at: idxData.at || '',
        age: idxData.ts > 0 ? Math.max(0, Math.floor(Date.now() / 1000 - idxData.ts)) : 0,
        drives: [],
        total: allSeries.length,
        pending: 0,
        episodes: totalEps,
        bytes: totalBytes,
        indexed: idxData.files.length,
        series: allSeries,
        seen: seen,
        watch: watch,
        onlineWatch: onlineWatch,
        seriesDone: seriesDone,
        blocked: blocked.slice(),
        root: cfg.animeRoot || '',
        sources: Array.isArray(cfg.animeSources) ? cfg.animeSources : [],
        cover: { busy: false, done: 0, miss: 0, t0: 0, last: 0 },
        scores: { busy: !!MHWEB._bgmMetaWarming, pending: needWarm.length },
      });
    }

    if (pathname === '/api/anime/scan') {
      var scBody = await parseJsonBody(rawBody);
      var aRoots = (Array.isArray(scBody.roots) && scBody.roots.length) ? scBody.roots : animeRootsOf(cfg);
      var scanned = await MHWEB.vfs.scanAnimeRoots(aRoots, { allowPrompt: true });
      // 若扫描到了番剧但全部被历史 animeBlocked 压住（可见为 0 部），用户主动点扫描时自动解除该根下屏蔽
      if (scanned.series.length > 0 && Array.isArray(cfg.animeBlocked) && cfg.animeBlocked.length > 0) {
        var visAfter = await animeVisibleSeries(cfg);
        if (visAfter.length === 0) {
          var scanRootKeys = aRoots.map(animePathKey).filter(Boolean);
          var cleanedBl = cfg.animeBlocked.filter(function (b) {
            var bk = animePathKey(b);
            if (!bk) return false;
            return !scanRootKeys.some(function (rk) { return bk === rk || bk.indexOf(rk + '/') === 0; });
          });
          if (cleanedBl.length !== cfg.animeBlocked.length) {
            await saveConfig({ animeBlocked: cleanedBl });
          }
        }
      }
      return jsonResp({
        ok: true,
        progress: { running: false, dirs: aRoots.length, files: scanned.files.length, found: scanned.files.length, elapsed: 0.1, error: '' },
      });
    }

    if (pathname === '/api/anime/progress') {
      var pBody = await parseJsonBody(rawBody);
      return runLocked('anime_progress', async function () {
        var pPos = Math.max(0, Number(pBody.pos) || 0);
        var pDur = Math.max(0, Number(pBody.duration) || 0);
        var pDone = isEpDone(pPos, pDur, !!pBody.done);
        var pAt = new Date().toISOString();
        var pPath = String(pBody.path || '').trim();
        if (pPath) {
          var wSeen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
          wSeen[pPath] = pAt;
          var rSeen = await MHWEB.idb.set('kv', 'anime_seen', wSeen);
          var wMap = (await MHWEB.idb.get('kv', 'anime_watch')) || {};
          var prevW = wMap[pPath] || {};
          var prevPos = Math.max(0, Number(prevW.pos) || 0);
          var prevDur = Math.max(0, Number(prevW.duration) || 0);
          var finalDur = pDur > 0 ? pDur : prevDur;
          var inSeqL = Number(pBody.sessionSeq) || 0;
          var storedSeqL = Number(prevW.sessionSeq) || 0;
          var finalPos, finalDone;
          if (storedSeqL > 0 && inSeqL < storedSeqL) {
            finalPos = prevPos;
            finalDur = prevDur > 0 ? prevDur : finalDur;
            finalDone = !!prevW.done || isEpDone(prevPos, finalDur, pDone);
          } else if (inSeqL > 0 && storedSeqL > 0 && inSeqL === storedSeqL) {
            finalPos = pBody.seek ? pPos : Math.max(prevPos, pPos);
            finalDone = isEpDone(finalPos, finalDur, !!prevW.done || pDone);
          } else if (inSeqL > 0 && storedSeqL > 0 && inSeqL > storedSeqL) {
            finalPos = pPos;
            finalDone = isEpDone(finalPos, finalDur, !!prevW.done || pDone);
          } else {
            finalPos = Math.max(prevPos, pPos);
            finalDone = isEpDone(finalPos, finalDur, !!prevW.done || pDone);
          }
          var nextW = Object.assign({}, prevW, { pos: finalPos, duration: finalDur, done: finalDone, at: pAt });
          if (inSeqL > 0) {
            nextW.sessionSeq = Math.max(inSeqL, storedSeqL);
            if (pBody.seek) nextW.seekSeq = Number(pBody.seekSeq) || ((Number(prevW.seekSeq) || 0) + 1);
            if (pBody.clientUpdatedAt !== undefined) nextW.clientUpdatedAt = Number(pBody.clientUpdatedAt) || 0;
          }
          wMap[pPath] = nextW;
          var rWatch = await MHWEB.idb.set('kv', 'anime_watch', wMap);
          var persistedL = idbPersisted(rSeen) && idbPersisted(rWatch);
          var respL = { ok: true, path: pPath, pos: finalPos, duration: finalDur, done: finalDone, at: pAt, persisted: persistedL };
          if (!persistedL) respL.warning = storageWarning();
          return jsonResp(respL);
        }
        var pName = String(pBody.name || '').trim();
        var pEpIn = Number(pBody.ep) || 0;
        if (pName && pEpIn > 0) {
          var owMap = (await MHWEB.idb.get('kv', 'anime_online_watch')) || {};
          var oKey = pName.toLowerCase().replace(/\s+/g, '');
          var pBgmL = Number(pBody.bgmSid) || 0;
          var pDirL = String(pBody.dir || '').trim();
          var pKindL = String(pBody.kind || '').trim();
          if (!owMap[oKey]) {
            var wantCard = cardKey(pName, pDirL, pBgmL, pKindL);
            var foundK = Object.keys(owMap).find(function (k) {
              var r = owMap[k];
              if (!r || typeof r !== 'object') return false;
              var rsid = Number(r.bgmSid) > 0 ? Number(r.bgmSid) : 0;
              return cardKey(r.name || '', r.dir || '', rsid, r.kind || '') === wantCard;
            });
            if (foundK) oKey = foundK;
          }
          var oRec = owMap[oKey] || { eps: {} };
          oRec.eps = oRec.eps || {};
          var pInCount = Number(pBody.count) || 0;
          var pKindIn = pKindL;
          var pIsMovie = resumeIsMovie(pKindIn || oRec.kind, pName || oRec.name);
          /* 单集/电影只由本次明确上报决定：电影元数据，或本次 count===1 且集号确为第 1 集/纯分辨率误解析。
             去掉旧的 Number(oRec.count)===1 自锁：明确第 N 集（ep>1 且非分辨率误解析）不会被 count=1 压回第 1 集。 */
          var pInSingle = pInCount === 1;
          var pResMis = looksResolutionEp(pEpIn) || looksResolutionLabel(pBody.label);
          var pSingle = pIsMovie || (pInSingle && (pEpIn <= 1 || pResMis));
          var pEp = pEpIn;
          var oLbl = String(pBody.label || '').trim() || ('第 ' + pEp + ' 集');
          if (pSingle) {
            /* 单集作品统一收口到第 1 集，并清掉旧解析留下的 1080 键。 */
            var prevSingle = oRec.eps[String(pEp)] || oRec.eps['1080'] || oRec.eps['1'] || {};
            if (pEp !== 1) { pEp = 1; oLbl = '第 1 集'; }
            Object.keys(oRec.eps).forEach(function (ek) {
              if (Number(ek) !== 1) delete oRec.eps[ek];
            });
            if (!oRec.eps['1'] && prevSingle && Object.keys(prevSingle).length) oRec.eps['1'] = prevSingle;
            oRec.ep = 1;
            oRec.label = '第 1 集';
          }
          var prevEp = oRec.eps[String(pEp)] || {};
          var outDur = pDur > 0 ? pDur : Math.max(0, Number(prevEp.duration) || 0);
          var outPos = Math.max(Math.max(0, Number(prevEp.pos) || 0), pPos);
          var inSeq = Number(pBody.sessionSeq) || 0;
          var prevSeq = Number(prevEp.sessionSeq) || 0;
          var outDone = isEpDone(outPos, outDur, !!prevEp.done || pDone);
          var sameSession = false;
          if (inSeq > 0) {
            if (prevSeq > 0 && inSeq < prevSeq) {
              outPos = Math.max(0, Number(prevEp.pos) || 0);
              outDur = Math.max(0, Number(prevEp.duration) || 0);
              outDone = !!prevEp.done || isEpDone(outPos, outDur, pDone);
            } else if (prevSeq > 0 && inSeq === prevSeq) {
              sameSession = true;
              outPos = pBody.seek ? pPos : Math.max(Math.max(0, Number(prevEp.pos) || 0), pPos);
              outDone = isEpDone(outPos, outDur, !!prevEp.done || pDone);
            } else {
              var cap = null;
              if (pBody.playedWallMs !== undefined || pBody.seekTargetSec !== undefined) {
                cap = (Number(pBody.playedWallMs) || 0) / 1000 + (Number(pBody.seekTargetSec) || 0) + 2;
              }
              outPos = cap !== null ? Math.min(pPos, cap) : pPos;
              if (outDur > 0 && outPos > outDur + 1) outPos = 0;
              outDone = isEpDone(outPos, outDur, !!prevEp.done || pDone);
            }
          }
          var epRec = Object.assign({}, sameSession ? prevEp : {}, {
            pos: outPos, duration: outDur, done: outDone, at: pAt,
          });
          if (inSeq > 0) {
            epRec.sessionSeq = Math.max(inSeq, prevSeq);
            if (pBody.seek) epRec.seekSeq = Number(pBody.seekSeq) || ((Number(prevEp.seekSeq) || 0) + 1);
            if (pBody.clientUpdatedAt !== undefined) epRec.clientUpdatedAt = Number(pBody.clientUpdatedAt) || 0;
            if (pBody.rewatch) epRec.rewatch = true;
          }
          oRec.eps[String(pEp)] = epRec;
          var far = farOf(oRec);
          var maxEp = Math.max(far.ep, pEp);
          var maxLabel = (maxEp === pEp) ? oLbl : far.label;
          oRec.name = pName;
          oRec.ep = maxEp;
          oRec.label = maxLabel;
          oRec.pos = far.pos;
          oRec.duration = far.duration;
          oRec.done = far.done;
          oRec.at = pAt;
          if (pSingle) {
            oRec.count = 1;
          } else if (pInCount > 1) {
            if (pIsMovie && pInCount > 6) pInCount = 1;
            var pOldCount = Number(oRec.count) || 0;
            if (!(pIsMovie && pOldCount > 0 && pOldCount <= 6 && pInCount > 6)) oRec.count = pInCount;
          }
          if (pBgmL > 0) oRec.bgmSid = pBgmL;
          ['cover', 'sid', 'source', 'year', 'subject', 'kind', 'status', 'desc', 'dir'].forEach(function (fk) {
            var fv = String(pBody[fk] || '').trim();
            if (fv) oRec[fk] = fv;
          });
          owMap[oKey] = oRec;
          var rOw = await MHWEB.idb.set('kv', 'anime_online_watch', owMap);
          var persistedO = idbPersisted(rOw);
          var respO = {
            ok: true, key: oKey, ep: pEp, label: oLbl,
            pos: outPos, duration: outDur, done: outDone,
            maxEp: maxEp, maxLabel: maxLabel, maxPos: far.pos, maxDuration: far.duration, maxDone: far.done,
            count: oRec.count || 0, at: pAt, persisted: persistedO,
          };
          if (!persistedO) respO.warning = storageWarning();
          return jsonResp(respO);
        }
        return jsonResp({ ok: false, error: '缺少 path 或 name/ep' });
      });
    }

    if (pathname === '/api/anime/resume') {
      var aSeen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
      var aWatch = (await MHWEB.idb.get('kv', 'anime_watch')) || {};
      var aOnlineWatch = (await MHWEB.idb.get('kv', 'anime_online_watch')) || {};
      var aBgmMeta = (await MHWEB.idb.get('kv', 'anime_bgm_meta')) || {};
      var aSeries = (await animeVisibleSeries(cfg)).filter(function (s) { return !s.online; });
      var epLblOf = function (ep) {
        return ep.s > 0 && ep.e > 0
          ? ('S' + String(ep.s).padStart(2, '0') + 'E' + String(ep.e).padStart(2, '0'))
          : (ep.e > 0 ? ('第 ' + ep.e + ' 集') : '—');
      };
      /* 02 §F：按桌面同源 card_key 分桶，卡内每源保留独立 target；主目标按 at(updatedAt) 取最新，
         绝不跨源比较 ep 数值（14 与 3 不换算）。 */
      var bgmSidOfName = function (name) {
        var mk = animeNameKey(name);
        var bm = mk ? aBgmMeta[mk] : null;
        return (bm && Number(bm.id) > 0) ? Number(bm.id) : 0;
      };
      var buckets = {};
      var getBucket = function (key) {
        var b = buckets[key];
        if (!b) b = buckets[key] = { key: key, targets: [], compat: [] };
        return b;
      };
      var addCompatKeys = function (bucket, keys) {
        for (var ci = 0; ci < keys.length; ci += 1) {
          var ck = String(keys[ci] || '');
          if (ck && ck !== bucket.key && bucket.compat.indexOf(ck) < 0) bucket.compat.push(ck);
        }
      };
      var targetSig = function (t) {
        return t.sourceKind === 'local'
          ? ('local|' + String(t.dir || t.path || ''))
          : ('online|' + String(t.source || '') + '|' + String(t.sid || '') + '|' + resumeNormKey(t.name || ''));
      };
      var addTarget = function (key, target, compatKeys) {
        var b = getBucket(key);
        addCompatKeys(b, compatKeys || []);
        var sig = targetSig(target);
        var existing = null;
        for (var ti = 0; ti < b.targets.length; ti += 1) {
          if (targetSig(b.targets[ti]) === sig) { existing = b.targets[ti]; break; }
        }
        if (!existing) { b.targets.push(target); return; }
        var newer = String(target.updatedAt || target.at || '') >= String(existing.updatedAt || existing.at || '');
        var merged = newer ? Object.assign({}, existing, target) : Object.assign({}, existing);
        merged.pos = Math.max(Number(existing.pos) || 0, Number(target.pos) || 0);
        merged.duration = Math.max(Number(existing.duration) || 0, Number(target.duration) || 0);
        merged.done = !!existing.done || !!target.done;
        b.targets[b.targets.indexOf(existing)] = merged;
      };
      for (var si = 0; si < aSeries.length; si += 1) {
        var ser = aSeries[si];
        var furthestIdx = -1;
        var latestAt = '';
        var eps = ser.eps || [];
        for (var ei = 0; ei < eps.length; ei += 1) {
          var ep = eps[ei];
          var wAt = aWatch[ep.path] && aWatch[ep.path].at;
          var sAt = aSeen[ep.path];
          var at = (wAt && sAt) ? (wAt >= sAt ? wAt : sAt) : (wAt || sAt || '');
          if (at) {
            if (furthestIdx < 0 || Number(ep.e) > 0 || !(Number(eps[furthestIdx].e) > 0)) {
              furthestIdx = ei;
            }
            if (!latestAt || at > latestAt) latestAt = at;
          }
        }
        if (furthestIdx >= 0 && latestAt) {
          var curEp = eps[furthestIdx];
          var wRec = aWatch[curEp.path] || {};
          var wPos = Math.max(0, Number(wRec.pos) || 0);
          var wDur = Math.max(0, Number(wRec.duration) || 0);
          var isDone = isEpDone(wPos, wDur, !!wRec.done);
          var sidLocal = Number(ser.bgmSid) > 0 ? Number(ser.bgmSid) : bgmSidOfName(ser.name);
          var rk = cardKey(ser.name || ser.dir || '', ser.dir || '', sidLocal, ser.kind || '');
          var compatLocal = [
            resumeNormKey(ser.name || ser.dir), resumeLegacyKey(ser.name || ser.dir),
            resumeLegacyKey(ser.name), resumeLegacyKey(ser.dir), resumeLegacyStripKey(ser.name || ''),
          ];
          var nextEp = (isDone && furthestIdx + 1 < eps.length && (Number(curEp.e) === 0 || Number(eps[furthestIdx + 1].e) > 0))
            ? eps[furthestIdx + 1] : null;
          if (nextEp) {
            addTarget(rk, {
              sourceKind: 'local', online: false, dir: ser.dir, name: ser.name, path: nextEp.path,
              ep: nextEp.e, s: nextEp.s, label: epLblOf(nextEp), count: ser.count,
              at: latestAt, updatedAt: latestAt, pos: 0, duration: 0, done: false,
              nextUp: true, fromLabel: epLblOf(curEp),
            }, compatLocal);
          } else {
            addTarget(rk, {
              sourceKind: 'local', online: false, dir: ser.dir, name: ser.name, path: curEp.path,
              ep: curEp.e, s: curEp.s, label: epLblOf(curEp), count: ser.count,
              at: latestAt, updatedAt: latestAt, pos: wPos, duration: wDur,
              done: isDone, nextUp: false,
            }, compatLocal);
          }
        }
      }
      Object.keys(aOnlineWatch).forEach(function (okKey) {
        var rec = aOnlineWatch[okKey];
        if (!rec || !rec.name) return;
        normalizeOnlineRecord(rec);
        var far = farOf(rec);
        if (!(far.ep > 0) || !far.at) return;
        var isMovie = resumeIsMovie(rec.kind, rec.name);
        var cnt = Number(rec.count) || 0;
        if (isMovie && (cnt <= 0 || cnt > 6)) cnt = 1;
        else if (!isMovie && cnt > 500 && far.ep <= 2) cnt = 0;
        var epNo = far.ep;
        var done = far.done;
        var adv = done && (cnt === 0 || epNo < cnt);
        var lbl = far.label || ('第 ' + epNo + ' 集');
        var sidBgm = Number(rec.bgmSid) > 0 ? Number(rec.bgmSid) : bgmSidOfName(rec.name);
        var key = cardKey(rec.name, rec.dir || '', sidBgm, rec.kind || '');
        var compatOnline = [
          String(okKey || ''), resumeLegacyKey(rec.name), resumeLegacyKey(okKey),
          resumeNormKey(rec.name), resumeLegacyStripKey(rec.name),
        ];
        addTarget(key, {
          sourceKind: 'online', online: true, dir: rec.dir || '', name: rec.name, path: '',
          cover: rec.cover || '', sid: rec.sid || '', source: rec.source || '',
          subject: rec.subject || '', year: rec.year || '', kind: rec.kind || '',
          status: rec.status || '', desc: rec.desc || '', bgmSid: sidBgm,
          onlineEp: adv ? (epNo + 1) : epNo,
          ep: adv ? (epNo + 1) : epNo, s: 0,
          label: adv ? ('第 ' + (epNo + 1) + ' 集') : lbl,
          count: cnt, at: far.at, updatedAt: far.at,
          pos: adv ? 0 : far.pos,
          duration: adv ? 0 : far.duration,
          done: adv ? false : done,
          nextUp: adv, fromLabel: adv ? lbl : '',
        }, compatOnline);
      });
      var aHidden = (await MHWEB.idb.get('kv', 'anime_resume_hidden')) || {};
      var aPinned = (await MHWEB.idb.get('kv', 'anime_resume_pinned')) || {};
      var items = Object.keys(buckets).reduce(function (acc, k) {
        var b = buckets[k];
        if (!b.targets.length) return acc;
        var sorted = b.targets.slice().sort(function (x, y) {
          var ax = String(x.updatedAt || x.at || ''), ay = String(y.updatedAt || y.at || '');
          if (ax !== ay) return ax < ay ? 1 : -1;
          if (!!x.online !== !!y.online) return x.online ? 1 : -1;
          return 0;
        });
        var primary = sorted[0];
        var latestAt = String(primary.updatedAt || primary.at || '');
        var lookupKeys = [k].concat(b.compat || []);
        var hat = '', pat = '';
        for (var li = 0; li < lookupKeys.length; li += 1) {
          var lk = lookupKeys[li];
          var hv = aHidden[lk];
          if (hv && (!hat || String(hv) > String(hat))) hat = hv;
          var pv = aPinned[lk];
          if (pv && (!pat || String(pv) > String(pat))) pat = pv;
        }
        if (hat && String(hat) >= latestAt) return acc;
        var item = Object.assign({}, primary);
        item.key = k;
        item.at = latestAt;
        item.online = sorted.some(function (t) { return !!t.online; });
        item.targets = sorted;
        item.primaryTarget = primary;
        item.alternates = sorted.slice(1);
        if (primary.online) {
          var localT = null;
          for (var lt = 0; lt < sorted.length; lt += 1) {
            if (!sorted[lt].online) { localT = sorted[lt]; break; }
          }
          if (localT && Number(localT.count) > 0) {
            var lc = Number(localT.count), oc = Number(primary.count) || 0;
            if (oc > lc && (resumeIsMovie(primary.kind, primary.name) || oc > 500)) item.count = lc;
          }
        }
        item.pinned = !!pat;
        item.pinAt = pat || '';
        acc.push(item);
        return acc;
      }, []);
      items.sort(function (a, b) {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        return String(b.at).localeCompare(String(a.at));
      });
      return jsonResp({ ok: true, items: items.slice(0, 10) });
    }

    if (pathname === '/api/anime/progress/manage') {
      var mBody = await parseJsonBody(rawBody);
      return runLocked('anime_manage', async function () {
      var mAct = String(mBody.action || '').trim();
      var nowIso = new Date().toISOString();
      if (mAct === 'set_finished_many') {
        var mItems = Array.isArray(mBody.items) ? mBody.items : null;
        if (!mItems) return jsonResp({ ok: false, error: '缺少 items' });
        var aDoneMany = (await MHWEB.idb.get('kv', 'anime_series_done')) || {};
        var updatedN = 0;
        mItems.forEach(function (it) {
          if (!it || typeof it !== 'object') return;
          var iname = String(it.name || '').trim();
          var idir = String(it.dir || '').trim();
          var ikey = animeNameKey(iname) || String(iname || idir).toLowerCase().replace(/\s+/g, '');
          if (!ikey) return;
          var iv = (typeof it.value === 'boolean') ? it.value : null;
          if (iv === null) delete aDoneMany[ikey];
          else aDoneMany[ikey] = iv;
          updatedN++;
        });
        await MHWEB.idb.set('kv', 'anime_series_done', aDoneMany);
        return jsonResp({ ok: true, updated: updatedN, at: nowIso });
      }
      var mName = String(mBody.name || '').trim();
      var mDir = String(mBody.dir || '').trim();
      var mKey = String(mName || mDir).toLowerCase().replace(/\s+/g, '');
      if (!mKey) return jsonResp({ ok: false, error: '缺少番剧标识' });
      var aHidden = (await MHWEB.idb.get('kv', 'anime_resume_hidden')) || {};
      var aPinned = (await MHWEB.idb.get('kv', 'anime_resume_pinned')) || {};
      var aDone = (await MHWEB.idb.get('kv', 'anime_series_done')) || {};
      var dKey = animeNameKey(mName) || mKey;
      if (mAct === 'set_finished') {
        var finVal = (typeof mBody.value === 'boolean') ? mBody.value : null;
        if (finVal === null) delete aDone[dKey];
        else aDone[dKey] = finVal;
        await MHWEB.idb.set('kv', 'anime_series_done', aDone);
        return jsonResp({ ok: true, finished: finVal, at: nowIso });
      }
      if (mAct === 'pin') {
        if (aPinned[mKey]) delete aPinned[mKey];
        else aPinned[mKey] = nowIso;
        await MHWEB.idb.set('kv', 'anime_resume_pinned', aPinned);
        return jsonResp({ ok: true, pinned: !!aPinned[mKey] });
      }
      if (mAct === 'hide') {
        aHidden[mKey] = nowIso;
        delete aPinned[mKey];
        await MHWEB.idb.set('kv', 'anime_resume_hidden', aHidden);
        await MHWEB.idb.set('kv', 'anime_resume_pinned', aPinned);
        return jsonResp({ ok: true, hidden: true });
      }
      if (mAct === 'unhide') {
        delete aHidden[mKey];
        await MHWEB.idb.set('kv', 'anime_resume_hidden', aHidden);
        return jsonResp({ ok: true, hidden: false });
      }
      var mSeen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
      var mWatch = (await MHWEB.idb.get('kv', 'anime_watch')) || {};
      var mOw = (await MHWEB.idb.get('kv', 'anime_online_watch')) || {};
      var mIdx = (await MHWEB.idb.get('kv', 'anime_index')) || { series: [] };
      var localSer = (mIdx.series || []).find(function (s) {
        return (mDir && s.dir === mDir) || (mName && String(s.name || '').toLowerCase().replace(/\s+/g, '') === mKey);
      });
      if (mAct === 'reset') {
        if (localSer && Array.isArray(localSer.eps)) {
          localSer.eps.forEach(function (ep) { delete mSeen[ep.path]; delete mWatch[ep.path]; });
        }
        delete mOw[mKey];
        delete aHidden[mKey];
        delete aPinned[mKey];
        delete aDone[dKey];
        await MHWEB.idb.set('kv', 'anime_seen', mSeen);
        await MHWEB.idb.set('kv', 'anime_watch', mWatch);
        await MHWEB.idb.set('kv', 'anime_online_watch', mOw);
        await MHWEB.idb.set('kv', 'anime_resume_hidden', aHidden);
        await MHWEB.idb.set('kv', 'anime_resume_pinned', aPinned);
        await MHWEB.idb.set('kv', 'anime_series_done', aDone);
        return jsonResp({ ok: true, reset: true });
      }
      if (mAct === 'set_ep' || mAct === 'mark_all') {
        var wantEp = Math.max(0, Number(mBody.ep) || 0);
        var wantDone = mAct === 'mark_all' ? true : (mBody.done !== false);
        var cntHint = Math.max(0, Number(mBody.count) || 0);
        if (mAct === 'mark_all') {
          if (localSer && Array.isArray(localSer.eps) && localSer.eps.length) {
            wantEp = localSer.eps.reduce(function (mx, e) { return Math.max(mx, Number(e.e) || 0); }, localSer.eps.length);
          } else {
            wantEp = Math.max(cntHint, wantEp);
          }
        }
        delete aHidden[mKey];
        if (wantEp === 0) {
          if (localSer && Array.isArray(localSer.eps)) {
            localSer.eps.forEach(function (ep) { delete mSeen[ep.path]; delete mWatch[ep.path]; });
          }
          delete mOw[mKey];
        } else if (localSer && Array.isArray(localSer.eps) && localSer.eps.length) {
          var tIdx = localSer.eps.findIndex(function (e) { return Number(e.e) === wantEp; });
          if (tIdx < 0) tIdx = Math.min(localSer.eps.length - 1, Math.max(0, wantEp - 1));
          localSer.eps.forEach(function (ep, idx) {
            if (idx < tIdx || (idx === tIdx && wantDone)) {
              mSeen[ep.path] = nowIso;
              var pd = (mWatch[ep.path] && Number(mWatch[ep.path].duration)) || 0;
              mWatch[ep.path] = { pos: pd, duration: pd, done: true, at: nowIso };
            } else if (idx === tIdx) {
              mSeen[ep.path] = nowIso;
              var pd2 = (mWatch[ep.path] && Number(mWatch[ep.path].duration)) || 0;
              mWatch[ep.path] = { pos: 0, duration: pd2, done: false, at: nowIso };
            } else {
              delete mSeen[ep.path];
              delete mWatch[ep.path];
            }
          });
          delete mOw[mKey];
        } else {
          var epsObj = {};
          for (var ei2 = 1; ei2 <= wantEp; ei2 += 1) {
            epsObj[String(ei2)] = { pos: 0, duration: 0, done: ei2 < wantEp || wantDone, at: nowIso };
          }
          var prevR = mOw[mKey] || {};
          mOw[mKey] = Object.assign({}, prevR, {
            name: mName || prevR.name || mKey,
            ep: wantEp, label: '第 ' + wantEp + ' 集',
            pos: 0, duration: 0, done: wantDone, at: nowIso,
            count: cntHint || prevR.count || 0,
            eps: epsObj,
          });
          ['cover', 'sid', 'source', 'year', 'subject', 'kind', 'status', 'desc', 'dir'].forEach(function (fk) {
            if (mBody[fk]) mOw[mKey][fk] = String(mBody[fk]);
          });
        }
        await MHWEB.idb.set('kv', 'anime_seen', mSeen);
        await MHWEB.idb.set('kv', 'anime_watch', mWatch);
        await MHWEB.idb.set('kv', 'anime_online_watch', mOw);
        await MHWEB.idb.set('kv', 'anime_resume_hidden', aHidden);
        return jsonResp({ ok: true, ep: wantEp, done: wantDone, at: nowIso });
      }
      return jsonResp({ ok: false, error: '不支持的操作类型' });
      });
    }

    if (pathname === '/api/anime/open') {
      var opBody = await parseJsonBody(rawBody);
      var vp = String(opBody.path || '');
      var vStart = Math.max(0, Number(opBody.start) || 0);
      if (!vp) return jsonResp({ ok: false, error: '没给文件路径' });
      var title = vp.split('/').pop() || '播放器';
      var openRes = await MHWEB.playerSurface.open({ path: vp, title: title, kind: 'file', start: vStart });
      if (openRes && openRes.ok) {
        var curSeen = (await MHWEB.idb.get('kv', 'anime_seen')) || {};
        curSeen[vp] = new Date().toISOString();
        await MHWEB.idb.set('kv', 'anime_seen', curSeen);
      }
      return jsonResp(openRes);
    }

    if (pathname === '/api/anime/player') {
      return jsonResp({ ok: true, embedded: true, name: 'HTML5 Video + ASS', path: 'browser' });
    }
  };
};
