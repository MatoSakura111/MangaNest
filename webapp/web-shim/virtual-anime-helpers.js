/** 子模块：mhvapi_anime_helpers.js（从 virtual-api.js 拆分）：动画进度判定 / 最远观看 / 续播比较辅助函数。 */
window.MHVAPI_ANIME_HELPERS = function (C) {
  'use strict';
    var _animeIsEpDoneFallback = function (pos, dur, flag) {
      if (flag) return true;
      if (!(dur > 0) || !(pos >= 0)) return false;
      if (dur > 60) return ((pos / dur) >= 0.90 || (dur - pos) <= 90);
      return pos > 0 && ((pos / dur) >= 0.95 || (dur - pos) <= 3);
    };
    /* PL-12 / SRC-02：与 virtual-routes-anime1.js 的 isEpDone（MHWEB.animeIdentity.isEpDone）同源，
       运行期优先薄代理调用它，避免 helper 侧再维护一套阈值；未装配 MHWEB 的孤立测试走同式回退。 */
    var animeIsEpDone = function (pos, dur, flag) {
      var mh = (C && C.MHWEB) || (typeof window !== 'undefined' ? window.MHWEB : null);
      var id = mh && mh.animeIdentity;
      if (id && typeof id.isEpDone === 'function' && id.isEpDone !== animeIsEpDone) {
        return id.isEpDone(pos, dur, flag);
      }
      return _animeIsEpDoneFallback(pos, dur, flag);
    };
    var animeFurthestOnline = function (rec) {
      var bestEp = Number(rec && rec.ep) || 0;
      var bestPos = Math.max(0, Number(rec && rec.pos) || 0);
      var bestDur = Math.max(0, Number(rec && rec.duration) || 0);
      var bestDone = animeIsEpDone(bestPos, bestDur, !!(rec && rec.done));
      var bestLabel = String((rec && rec.label) || '').trim();
      var latestAt = String((rec && rec.at) || '');
      var epsMap = (rec && rec.eps && typeof rec.eps === 'object') ? rec.eps : {};
      Object.keys(epsMap).forEach(function (ek) {
        var n = Number(ek) || 0;
        if (!(n > 0)) return;
        var ev = epsMap[ek] || {};
        var ePos = Math.max(0, Number(ev.pos) || 0);
        var eDur = Math.max(0, Number(ev.duration) || 0);
        var eDone = animeIsEpDone(ePos, eDur, !!ev.done);
        var eAt = String(ev.at || '');
        if (eAt > latestAt) latestAt = eAt;
        if (n > bestEp) {
          bestEp = n; bestPos = ePos; bestDur = eDur; bestDone = eDone;
          bestLabel = '第 ' + n + ' 集';
        } else if (n === bestEp) {
          bestPos = Math.max(bestPos, ePos);
          if (eDur > 0) bestDur = eDur;
          bestDone = bestDone || eDone;
        }
      });
      bestDone = animeIsEpDone(bestPos, bestDur, bestDone);
      if (!bestLabel && bestEp > 0) bestLabel = '第 ' + bestEp + ' 集';
      return { ep: bestEp, label: bestLabel, pos: bestPos, duration: bestDur, done: bestDone, at: latestAt };
    };
    var animeResumeCmp = function (a, b) {
      var aS = Number(a.s) || 0, bS = Number(b.s) || 0;
      if (aS > 0 && bS > 0 && aS !== bS) return aS - bS;
      var aE = Number(a.ep) || 0, bE = Number(b.ep) || 0;
      if (aE !== bE) return aE - bE;
      var aD = a.done ? 1 : 0, bD = b.done ? 1 : 0;
      if (aD !== bD) return aD - bD;
      return (Number(a.pos) || 0) - (Number(b.pos) || 0);
    };
  return { animeIsEpDone: animeIsEpDone, animeFurthestOnline: animeFurthestOnline, animeResumeCmp: animeResumeCmp };
};
