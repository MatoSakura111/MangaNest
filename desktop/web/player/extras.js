/* ============================================================================
   MangaNest 播放器增强扩展核心（纯逻辑 + 轻量状态记忆）
   ----------------------------------------------------------------------------
   负责四项解耦能力（桌面端与纯网页版共用同一真源）：
     1. 番剧级偏好记忆：字幕轨 / 音轨 / 字幕延迟与样式 / 片头跳过时长（localStorage LRU）
     2. MKV 章节识别与一键跳过 OP/ED（支持章节精准边界 + 无章节固定/记忆时长跳过）
     3. 字幕样式与时间轴调节参数归一化（sub_delay / sub_scale / sub_pos）
     4. 进度条悬停缩略图预览请求节流与时间戳量化（桌面 /api/anime/frame 与网页离屏帧共用）
   ============================================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MHPlayerExtras = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var PREF_KEY = 'mh_anime_player_prefs_v1';
  var MAX_SERIES = 240;
  var DEFAULT_OP_DUR = 85;

  var OP_RE = /(?:^|[\s\-_[\]【(（])(?:op|opening|intro|theme\s*song)(?:[\s\-_\]】)）\d]|$)|(?:片头|片頭|主题曲|主題曲|主題歌|オープニング)/i;
  var ED_RE = /(?:^|[\s\-_[\]【(（])(?:ed|ending|outro|credits|staff\s*roll)(?:[\s\-_\]】)）\d]|$)|(?:片尾|エンディング)/i;

  function loadStore() {
    try {
      if (typeof localStorage === 'undefined') return { global: {}, series: {} };
      var raw = localStorage.getItem(PREF_KEY);
      if (!raw) return { global: {}, series: {} };
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { global: {}, series: {} };
      return {
        global: (parsed.global && typeof parsed.global === 'object') ? parsed.global : {},
        series: (parsed.series && typeof parsed.series === 'object') ? parsed.series : {}
      };
    } catch (e) {
      return { global: {}, series: {} };
    }
  }

  function saveStore(doc) {
    try {
      if (typeof localStorage === 'undefined') return;
      var series = doc.series || {};
      var keys = Object.keys(series);
      if (keys.length > MAX_SERIES) {
        keys.sort(function (a, b) {
          return (Number(series[b] && series[b].at) || 0) - (Number(series[a] && series[a].at) || 0);
        });
        var trimmed = {};
        for (var i = 0; i < MAX_SERIES; i += 1) trimmed[keys[i]] = series[keys[i]];
        doc.series = trimmed;
      }
      localStorage.setItem(PREF_KEY, JSON.stringify(doc));
    } catch (e) { }
  }

  /** 提取稳定的“番剧键”：优先在线源番名，其次从本地路径目录名或标题前缀剥离集号。 */
  function seriesKeyOf(st, onsrc) {
    if (onsrc && onsrc.title) {
      return String(onsrc.title).trim().toLowerCase();
    }
    var media = String((st && (st.media || st.path)) || '').trim();
    if (media && st && st.kind !== 'url') {
      var parts = media.replace(/\\/g, '/').split('/').filter(Boolean);
      if (parts.length >= 2) {
        var dir = parts[parts.length - 2];
        if (/^(?:s\d+|season\s*\d+|第.+季)$/i.test(dir) && parts.length >= 3) {
          dir = parts[parts.length - 3] + '/' + dir;
        }
        return dir.replace(/\s*\[bgm-\d+\]\s*$/i, '').trim().toLowerCase();
      }
    }
    var title = String((st && st.title) || '').trim();
    if (!title) return '';
    return title
      .replace(/\s*[·\-–]\s*(?:S\d+E\d+|第\s*\d+\s*[话話集]|EP?\s*\d+).*$/i, '')
      .trim()
      .toLowerCase();
  }

  function getSeriesPref(key) {
    if (!key) return {};
    var doc = loadStore();
    return Object.assign({}, (doc.series && doc.series[key]) || {});
  }

  function patchSeriesPref(key, patch) {
    if (!key || !patch) return {};
    var doc = loadStore();
    var prev = (doc.series && doc.series[key]) || {};
    var next = Object.assign({}, prev, patch, { at: Date.now() });
    doc.series[key] = next;
    saveStore(doc);
    return next;
  }

  function getGlobalPref() {
    var doc = loadStore();
    return Object.assign({ subScale: 1, subPos: 100 }, doc.global || {});
  }

  function patchGlobalPref(patch) {
    if (!patch) return {};
    var doc = loadStore();
    doc.global = Object.assign({}, doc.global || {}, patch);
    saveStore(doc);
    return doc.global;
  }

  /** 根据记住的轨道签名（title / lang / off）在当前集的轨道列表里找最匹配项。 */
  function matchTrack(list, pref) {
    if (!pref || typeof pref !== 'object') return null;
    if (pref.off) return { id: 'no', off: true };
    if (!Array.isArray(list) || !list.length) return null;
    var pTitle = String(pref.title || '').trim().toLowerCase();
    var pLang = String(pref.lang || '').trim().toLowerCase();
    var best = null;
    var bestScore = 0;
    for (var i = 0; i < list.length; i += 1) {
      var t = list[i];
      if (!t) continue;
      var tTitle = String(t.title || '').trim().toLowerCase();
      var tLang = String(t.lang || '').trim().toLowerCase();
      var score = 0;
      if (pTitle && tTitle) {
        if (tTitle === pTitle) score += 100;
        else if (tTitle.indexOf(pTitle) >= 0 || pTitle.indexOf(tTitle) >= 0) score += 60;
      }
      if (pLang && tLang && tLang === pLang) score += 40;
      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    }
    return bestScore >= 40 ? best : null;
  }

  /** 分类 MKV 章节名称：返回 'op' | 'ed' | ''。 */
  function classifyChapter(title) {
    var s = String(title || '').trim();
    if (!s) return '';
    if (OP_RE.test(s)) return 'op';
    if (ED_RE.test(s)) return 'ed';
    return '';
  }

  /** 计算当前播放位置是否应显示一键跳过 OP/ED 浮标（仅在有效窗口内返回动作）。 */
  function findSkipAction(pos, dur, chapters, pref, hasNextEp) {
    pos = Number(pos) || 0;
    dur = Number(dur) || 0;
    if (dur <= 60 || pos < 0) return null;
    var list = Array.isArray(chapters) ? chapters : [];
    for (var i = 0; i < list.length; i += 1) {
      var cur = list[i];
      if (!cur) continue;
      var kind = classifyChapter(cur.title);
      if (!kind) continue;
      var start = Number(cur.time) || 0;
      var end = (i + 1 < list.length && list[i + 1] && isFinite(Number(list[i + 1].time)))
        ? Number(list[i + 1].time)
        : dur;
      var span = end - start;
      if (span < 25 || span > 210) continue;
      if (pos >= start - 0.5 && pos < end - 4) {
        if (kind === 'op') {
          return {
            kind: 'op',
            label: '跳过片头',
            target: Math.min(dur - 1, end),
            delta: Math.max(0, end - pos),
            source: 'chapter'
          };
        }
        var hasPost = end < dur - 8;
        if (!hasPost && hasNextEp) {
          return { kind: 'ed', label: '跳过片尾 · 下一集', nextEp: true, source: 'chapter' };
        }
        return {
          kind: 'ed',
          label: hasPost ? '跳过片尾' : '跳至结尾',
          target: Math.min(dur - 1, end),
          delta: Math.max(0, end - pos),
          source: 'chapter'
        };
      }
    }

    // 无章节时：如果该番记录过片头起点（或前 20 秒起手），给出轻量浮标
    if (pref && typeof pref.opStart === 'number' && isFinite(pref.opStart) && dur >= 480) {
      var opDur = Math.max(30, Math.min(180, Number(pref.opDur) || DEFAULT_OP_DUR));
      if (pos >= Math.max(0, pref.opStart - 2) && pos <= pref.opStart + 20 && pos + opDur < dur - 30) {
        return {
          kind: 'op',
          label: '跳过片头 (+' + Math.round(opDur) + 's)',
          target: Math.min(dur - 1, pos + opDur),
          delta: opDur,
          source: 'memory'
        };
      }
    }
    return null;
  }

  /** 手动按 S 键（或右键菜单跳过片头）：优先走当前章节边界，否则走本番记忆/默认 85s。 */
  function manualSkipAction(pos, dur, chapters, pref, hasNextEp) {
    var auto = findSkipAction(pos, dur, chapters, pref, hasNextEp);
    if (auto) return auto;
    pos = Number(pos) || 0;
    dur = Number(dur) || 0;
    if (dur <= 30) return null;
    var opDur = Math.max(30, Math.min(180, Number(pref && pref.opDur) || DEFAULT_OP_DUR));
    if (dur - pos <= 135 && hasNextEp) {
      return { kind: 'ed', label: '下一集', nextEp: true, source: 'manual' };
    }
    var target = Math.min(dur - 1, pos + opDur);
    return {
      kind: 'op',
      label: '跳过片头',
      target: target,
      delta: Math.max(0, target - pos),
      source: 'manual',
      rememberStart: pos <= 240 ? Math.round(pos) : null
    };
  }

  var AUTO_SKIP_LEAD = 1.5;    // 允许在区间起点前 1.5s 内触发
  var AUTO_SKIP_WINDOW = 8;    // 起点后 8s 内仍算“刚进入起点附近”
  var AUTO_SKIP_JUMP = 4;      // 单拍位置跳变超过 4s 视为外部 seek / 手动跳过

  /** 自动跳过开关按番记忆：默认关闭，只有明确存了 true 才开启。 */
  function autoSkipEnabled(pref) {
    return !!(pref && typeof pref === 'object' && pref.autoSkip === true);
  }

  function setAutoSkipPref(key, on) {
    var next = !!on;
    if (key) patchSeriesPref(key, { autoSkip: next });
    return next;
  }

  /** 收集本集明确的 OP/ED 区间：章节边界优先，无章节时用按番记忆的 opStart/opDur。 */
  function autoSkipIntervals(dur, chapters, pref) {
    dur = Number(dur) || 0;
    if (dur <= 60) return [];
    var list = Array.isArray(chapters) ? chapters : [];
    var out = [];
    var hasOp = false;
    var hasEd = false;
    for (var i = 0; i < list.length; i += 1) {
      var cur = list[i];
      if (!cur) continue;
      var kind = classifyChapter(cur.title);
      if (!kind) continue;
      var start = Number(cur.time) || 0;
      var end = (i + 1 < list.length && list[i + 1] && isFinite(Number(list[i + 1].time)))
        ? Number(list[i + 1].time)
        : dur;
      var span = end - start;
      if (span < 25 || span > 210) continue;
      if (kind === 'op') {
        hasOp = true;
        out.push({
          kind: 'op', start: start, end: end,
          target: Math.min(dur - 1, end), source: 'chapter'
        });
      } else {
        hasEd = true;
        // 片尾章节若直接顶到片尾（无后续内容），不自动跳过，交给现有片尾连播卡/ended。
        if (end > dur - 8) continue;
        out.push({
          kind: 'ed', start: start, end: end,
          target: Math.min(dur - 1, end), source: 'chapter'
        });
      }
    }
    if (!hasOp && pref && typeof pref.opStart === 'number' && isFinite(pref.opStart) && dur >= 480) {
      var opDur = Math.max(30, Math.min(180, Number(pref.opDur) || DEFAULT_OP_DUR));
      var os = Math.max(0, pref.opStart);
      var oe = Math.min(dur, os + opDur);
      if (os + opDur < dur - 30 && oe - os >= 25) {
        out.push({
          kind: 'op', start: os, end: oe,
          target: Math.min(dur - 1, oe), source: 'memory'
        });
      }
    }
    if (!hasEd && pref && typeof pref.edStart === 'number' && isFinite(pref.edStart)) {
      var edDur = Math.max(25, Math.min(210, Number(pref.edDur) || 0));
      var es = Math.max(0, pref.edStart);
      var ee = Math.min(dur, es + edDur);
      if (edDur >= 25 && ee <= dur - 8 && ee - es >= 25) {
        out.push({
          kind: 'ed', start: es, end: ee,
          target: Math.min(dur - 1, ee), source: 'memory'
        });
      }
    }
    return out;
  }

  /** 自动跳过每集状态机：按 mediaGen/epKey 隔离，每区间只触发一次。 */
  function createAutoSkipState() {
    return { gen: null, epKey: '', fired: {}, undo: null, pending: null, lastPos: -1 };
  }

  function resetAutoSkipState(st, gen, epKey) {
    if (!st) return null;
    st.gen = (gen === undefined) ? null : gen;
    st.epKey = String(epKey || '');
    st.fired = {};
    st.undo = null;
    st.pending = null;
    st.lastPos = -1;
    return st;
  }

  /** 每次 paint 调一次：返回要执行的自动跳过动作，否则 null。 */
  function autoSkipStep(st, opts) {
    if (!st) return null;
    opts = opts || {};
    var gen = (opts.gen === undefined) ? null : opts.gen;
    var epKey = String(opts.epKey || '');
    if (st.gen !== gen || st.epKey !== epKey) resetAutoSkipState(st, gen, epKey);
    if (opts.hidden) return null;
    var pos = Number(opts.pos) || 0;
    var dur = Number(opts.dur) || 0;
    var now = (typeof opts.now === 'number' && isFinite(opts.now)) ? opts.now : Date.now();

    var ownLanding = false;
    if (st.pending) {
      if (Math.abs(pos - st.pending.target) <= 3) {
        st.pending = null;
        st.lastPos = pos;
        ownLanding = true;
      } else if (now < (st.pending.expire || 0)) {
        st.lastPos = pos;
        return null;
      } else {
        st.pending = null;
      }
    }
    if (!ownLanding) {
      var prev = st.lastPos;
      if (prev >= 0 && Math.abs(pos - prev) > AUTO_SKIP_JUMP) {
        /* 外部 seek / 手动 S 跳过：清掉本集已触发与旧撤销，回到新区间可重新触发。 */
        st.fired = {};
        st.undo = null;
      }
      st.lastPos = pos;
    }
    if (!autoSkipEnabled(opts.pref)) return null;
    if (!opts.playing) return null;
    if (dur <= 60) return null;
    var list = autoSkipIntervals(dur, opts.chapters, opts.pref);
    for (var i = 0; i < list.length; i += 1) {
      var it = list[i];
      var key = it.kind + ':' + Math.round(it.start);
      if (st.fired[key]) continue;
      if (pos < it.start - AUTO_SKIP_LEAD || pos > it.start + AUTO_SKIP_WINDOW) continue;
      if (pos >= it.end - 4) continue;
      if (it.target <= pos + 1) continue;
      st.fired[key] = true;
      st.pending = { target: it.target, expire: now + 4000, kind: it.kind };
      st.undo = { from: pos, to: it.target, kind: it.kind, key: key, gen: gen };
      return {
        kind: it.kind,
        label: it.kind === 'op' ? '跳过片头' : '跳过片尾',
        target: it.target,
        delta: Math.max(0, it.target - pos),
        from: pos,
        source: it.source
      };
    }
    return null;
  }

  /** 一次性取出自动跳过撤销信息（同代次有效）；保留 fired 防止撤销回到起点后再次触发。 */
  function takeAutoSkipUndo(st, gen, now) {
    if (!st || !st.undo) return null;
    if (gen !== undefined && st.undo.gen !== gen) return null;
    var u = st.undo;
    st.undo = null;
    st.fired[u.key] = true;
    var t = (typeof now === 'number' && isFinite(now)) ? now : Date.now();
    st.pending = { target: u.from, expire: t + 4000, kind: 'undo' };
    return { from: u.from, to: u.to, kind: u.kind, key: u.key, gen: u.gen };
  }

  /** 进度条悬停预览时间戳量化（2s 一格，既跟手又极大提高帧缓存命中率）。 */
  function quantizePreviewSec(sec, dur) {
    var d = Math.max(0, Number(dur) || 0);
    var s = Math.max(0, Math.min(d > 0 ? Math.max(0, d - 1) : 1e9, Number(sec) || 0));
    var step = d >= 3600 ? 5 : (d >= 1800 ? 3 : 2);
    return Math.round(s / step) * step;
  }

  return {
    DEFAULT_OP_DUR: DEFAULT_OP_DUR,
    seriesKeyOf: seriesKeyOf,
    getSeriesPref: getSeriesPref,
    patchSeriesPref: patchSeriesPref,
    getGlobalPref: getGlobalPref,
    patchGlobalPref: patchGlobalPref,
    matchTrack: matchTrack,
    classifyChapter: classifyChapter,
    findSkipAction: findSkipAction,
    manualSkipAction: manualSkipAction,
    autoSkipEnabled: autoSkipEnabled,
    setAutoSkipPref: setAutoSkipPref,
    autoSkipIntervals: autoSkipIntervals,
    createAutoSkipState: createAutoSkipState,
    resetAutoSkipState: resetAutoSkipState,
    autoSkipStep: autoSkipStep,
    takeAutoSkipUndo: takeAutoSkipUndo,
    quantizePreviewSec: quantizePreviewSec
  };
});
