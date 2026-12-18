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
    quantizePreviewSec: quantizePreviewSec
  };
});
