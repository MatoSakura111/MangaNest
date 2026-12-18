/** 动画库子模块：watch.js（从 anime.js 拆分）。 */
window.MHANIME_WATCH = function (C) {
  'use strict';

  var EXTRA_EP_RE = /(?:^|[\s._\-[【(（])(?:sp\d*|ova\d*|oad\d*|ncop\d*|nced\d*|op\d*|ed\d*|pv\d*|cm\d*|menu\d*|preview|trailer|bonus|extra|特典|番外|预告|总集篇)(?=[\s._\-\]】)）.]|$)/i;

  function isExtraEp(ep) {
    if (!ep) return false;
    var nm = String(ep.name || '');
    if (Number(ep.s) === 0 && Number(ep.e) === 0 && EXTRA_EP_RE.test(nm)) return true;
    return EXTRA_EP_RE.test(nm);
  }

  function seriesDoneKey(s) {
    if (!s) return '';
    return onlineKeyOf(s.name) || C.normPath(s.dir);
  }

  function getManualFinished(s) {
    var map = (C.data() && C.data().seriesDone) || null;
    if (!map || !s) return null;
    var k1 = onlineKeyOf(s.name);
    var k2 = C.normPath(s.dir);
    if (k1 && typeof map[k1] === 'boolean') return map[k1];
    if (k2 && typeof map[k2] === 'boolean') return map[k2];
    var keys = Object.keys(map);
    for (var i = 0; i < keys.length; i++) {
      var rk = keys[i];
      if (typeof map[rk] !== 'boolean') continue;
      if ((k1 && onlineKeyOf(rk) === k1) || (k2 && C.normPath(rk) === k2)) return map[rk];
    }
    return null;
  }

  function isLocalEpFinished(ep, watchMap) {
    if (!ep || !ep.path) return false;
    var w = watchMap && watchMap[ep.path];
    if (!w) return false;
    return !!w.done || isEpDoneClient(Number(w.pos) || 0, Number(w.duration) || 0);
  }

  /** 按 Bangumi 正片（type=0）完结态 + 观看完成度 + 手动覆盖计算「已看完」状态。 */
  function completionInfo(s) {
    if (!s) {
      return { done: false, manual: null, autoDone: false, bgmFinished: false, bgmEps: 0, bgmAired: 0, watchedMain: 0, reason: '' };
    }
    var manual = getManualFinished(s);
    var hasBgmFin = typeof s.bgmFinished === 'boolean';
    var bgmEps = Math.max(0, Number(s.bgmEps) || 0);
    var bgmAired = Math.max(0, Number(s.bgmAired) || 0);
    var statusTxt = String(s.status || '');
    var statusAiring = /连载|更新|未播|即将|每周|放送中/.test(statusTxt);
    var statusEnded = /完结|全\s*\d+\s*集/.test(statusTxt) && !statusAiring;
    var bgmFinished = hasBgmFin ? s.bgmFinished : statusEnded;

    var mainTotal = bgmEps > 0 ? bgmEps : (bgmFinished ? Math.max(0, Number(s.count) || 0) : 0);
    var watchMap = (C.data() && C.data().watch) || {};
    var ow = getOnlineWatch(s.name);
    var mainEps = (s.eps || []).filter(function (ep) { return !isExtraEp(ep); });
    var doneSet = {};
    var doneMainCount = 0;
    var maxDoneEp = 0;
    var anyLocalDone = false;
    for (var i = 0; i < mainEps.length; i++) {
      var ep = mainEps[i];
      if (!isLocalEpFinished(ep, watchMap)) continue;
      anyLocalDone = true;
      var en = Number(ep.e) || 0;
      if (en > 0 && (mainTotal === 0 || en <= mainTotal)) {
        if (!doneSet[en]) { doneSet[en] = 1; doneMainCount++; }
        if (en > maxDoneEp) maxDoneEp = en;
      } else if (mainTotal === 1) {
        doneMainCount = Math.max(doneMainCount, 1);
        maxDoneEp = Math.max(maxDoneEp, 1);
      }
    }
    var onlineEp = (ow && Number(ow.ep) > 0) ? Number(ow.ep) : 0;
    var onlineDone = !!(ow && ow.done);
    var watchedMain = Math.max(
      maxDoneEp,
      doneMainCount,
      onlineDone ? onlineEp : Math.max(0, onlineEp - 1)
    );

    var autoDone = false;
    if (bgmFinished && mainTotal > 0) {
      if (mainTotal === 1) {
        autoDone = anyLocalDone || (onlineEp >= 1 && onlineDone);
      } else {
        autoDone = (maxDoneEp >= mainTotal)
          || (doneMainCount >= mainTotal)
          || (onlineEp >= mainTotal && onlineDone);
      }
    }

    var done = manual === true ? true : (manual === false ? false : autoDone);
    var reason = '';
    if (manual === true) {
      reason = '已手动标为已看完（点击可取消）';
    } else if (manual === false) {
      reason = '已手动标为未看完（点击可标为已看完）';
    } else if (autoDone) {
      reason = '已完结 · 看完全部 ' + mainTotal + ' 集正片（点击可取消）';
    } else if (!bgmFinished) {
      reason = bgmEps > 0
        ? ('未完结 · Bangumi 正片 ' + (bgmAired || '?') + '/' + bgmEps + ' 集（点击可手动标为已看完）')
        : '连载中或待核对 Bangumi 正片状态（点击可手动标为已看完）';
    } else if (mainTotal > 0) {
      reason = '已完结 · 正片进度 ' + Math.min(watchedMain, mainTotal) + '/' + mainTotal + ' 集（点击可标为已看完）';
    } else {
      reason = '点击可手动标为已看完';
    }
    return {
      done: done,
      manual: manual,
      autoDone: autoDone,
      bgmFinished: bgmFinished,
      bgmEps: mainTotal,
      bgmAired: bgmAired,
      watchedMain: watchedMain,
      reason: reason
    };
  }

  /** 看完没有：默认仅当 Bangumi 标注已完结且看完全部正片（type=0）才算已看完；支持手动覆盖。 */
  function isDone(s) {
    return completionInfo(s).done;
  }

  function applySeriesDoneLocal(key, sendVal) {
    if (!C.data()) return;
    C.data().seriesDone = C.data().seriesDone || {};
    if (sendVal === null || sendVal === undefined) {
      delete C.data().seriesDone[key];
      Object.keys(C.data().seriesDone).forEach(function (rk) {
        if (onlineKeyOf(rk) === key) delete C.data().seriesDone[rk];
      });
    } else {
      C.data().seriesDone[key] = sendVal;
    }
  }

  function toggleSeriesFinished(s) {
    if (!s) return Promise.resolve(false);
    var info = completionInfo(s);
    var targetDone = !info.done;
    var prevVal = (typeof info.manual === 'boolean') ? info.manual : null;
    // 若切换后的目标状态与自动判定一致，则清除手动覆盖恢复自动
    var sendVal = (targetDone === info.autoDone) ? null : targetDone;
    var key = seriesDoneKey(s);
    applySeriesDoneLocal(key, sendVal);
    C.render();
    try {
      window.dispatchEvent(new CustomEvent('mh:anime-finished', {
        detail: { dir: s.dir || '', name: s.name || '', done: targetDone, manual: sendVal }
      }));
    } catch (e) { }
    return post('/api/anime/progress/manage', {
      action: 'set_finished',
      name: s.name || '',
      dir: s.dir || '',
      value: sendVal
    }).then(function (r) {
      if (!r || r.ok === false) throw new Error((r && r.error) || '保存失败');
      var label = targetDone ? ('已将《' + (s.name || '') + '》标为已看完') : ('已将《' + (s.name || '') + '》标为未看完');
      if (window.MHUNDO) {
        MHUNDO.push({
          label: label,
          group: targetDone ? 'ani-finish' : 'ani-unfinish',
          mergeLabel: function (c) { return '已将 ' + c + ' 部标为' + (targetDone ? '已看完' : '未看完'); },
          undo: function () {
            applySeriesDoneLocal(key, prevVal);
            C.render();
            return post('/api/anime/progress/manage', {
              action: 'set_finished',
              name: s.name || '',
              dir: s.dir || '',
              value: prevVal
            }).then(function () {
              try {
                window.dispatchEvent(new CustomEvent('mh:anime-finished', {
                  detail: { dir: s.dir || '', name: s.name || '', done: info.done, manual: prevVal }
                }));
              } catch (e) { }
            });
          }
        });
      } else {
        toast(label, 2600);
      }
      return targetDone;
    }).catch(function (e) {
      applySeriesDoneLocal(key, prevVal);
      C.render();
      toast('更新已看完状态失败：' + ((e && e.message) || e), 3800);
      C.load();
      return info.done;
    });
  }

  function setSeriesFinishedBatch(dirs, targetDone) {
    var list = (dirs || []).map(C.byDir).filter(Boolean);
    if (!list.length) return Promise.resolve();
    var snapshots = list.map(function (s) {
      var info = completionInfo(s);
      var key = seriesDoneKey(s);
      var prevVal = (typeof info.manual === 'boolean') ? info.manual : null;
      var sendVal = (targetDone === info.autoDone) ? null : targetDone;
      return { s: s, key: key, prevVal: prevVal, sendVal: sendVal, prevDone: info.done };
    });
    snapshots.forEach(function (it) { applySeriesDoneLocal(it.key, it.sendVal); });
    C.render();
    var payloadItems = snapshots.map(function (it) {
      return { name: it.s.name || '', dir: it.s.dir || '', value: it.sendVal };
    });
    return post('/api/anime/progress/manage', {
      action: 'set_finished_many',
      items: payloadItems
    }).then(function (r) {
      if (!r || r.ok === false) throw new Error((r && r.error) || '批量保存失败');
      var label = '已将 ' + snapshots.length + ' 部标为' + (targetDone ? '已看完' : '未看完');
      if (window.MHUNDO) {
        MHUNDO.push({
          label: label,
          group: targetDone ? 'ani-finish' : 'ani-unfinish',
          count: snapshots.length,
          mergeLabel: function (c) { return '已将 ' + c + ' 部标为' + (targetDone ? '已看完' : '未看完'); },
          undo: function () {
            snapshots.forEach(function (it) { applySeriesDoneLocal(it.key, it.prevVal); });
            C.render();
            return post('/api/anime/progress/manage', {
              action: 'set_finished_many',
              items: snapshots.map(function (it) {
                return { name: it.s.name || '', dir: it.s.dir || '', value: it.prevVal };
              })
            });
          }
        });
      } else {
        toast(label, 2600);
      }
    }).catch(function (e) {
      snapshots.forEach(function (it) { applySeriesDoneLocal(it.key, it.prevVal); });
      C.render();
      toast('批量更新失败：' + ((e && e.message) || e), 3800);
      C.load();
    });
  }


  var EP_PLAY_SVG = ICON.svg('play', 14);

  function fmtWatchClock(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    var mm = (h && m < 10 ? '0' : '') + m;
    var ss = (s < 10 ? '0' : '') + s;
    return h ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
  }

  function onlineKeyOf(name) {
    return String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[\s\u3000·•:：;；/／\\\-—–_()（）【】\[\]「」『』《》<>!?！？,.，。'"‘’“”~～+]+/g, '');
  }

  function isEpDoneClient(pos, dur) {
    return dur > 60 && pos >= 0 && ((pos / dur) >= 0.90 || (dur - pos) <= 90);
  }

  function normalizeOnlineWatch(rec) {
    if (!rec || typeof rec !== 'object') return rec;
    var bestEp = Number(rec.ep) || 0;
    var bestPos = Math.max(0, Number(rec.pos) || 0);
    var bestDur = Math.max(0, Number(rec.duration) || 0);
    var bestDone = !!rec.done || isEpDoneClient(bestPos, bestDur);
    var bestLabel = String(rec.label || '').trim();
    var eps = rec.eps || {};
    var keys = Object.keys(eps);
    for (var i = 0; i < keys.length; i++) {
      var n = Number(keys[i]) || 0;
      if (!(n > 0)) continue;
      var ev = eps[keys[i]] || {};
      var ePos = Math.max(0, Number(ev.pos) || 0);
      var eDur = Math.max(0, Number(ev.duration) || 0);
      var eDone = !!ev.done || isEpDoneClient(ePos, eDur);
      if (n > bestEp) {
        bestEp = n; bestPos = ePos; bestDur = eDur; bestDone = eDone;
        bestLabel = '第 ' + n + ' 集';
      } else if (n === bestEp) {
        bestPos = Math.max(bestPos, ePos);
        if (eDur > 0) bestDur = eDur;
        bestDone = bestDone || eDone;
      }
    }
    bestDone = bestDone || isEpDoneClient(bestPos, bestDur);
    if (bestEp > 0) {
      rec.ep = bestEp;
      rec.label = bestLabel || ('第 ' + bestEp + ' 集');
      rec.pos = bestPos;
      rec.duration = bestDur;
      rec.done = bestDone;
    }
    return rec;
  }

  function getOnlineWatch(title) {
    var ow = (C.data() && C.data().onlineWatch) || {};
    var raw = String(title || '').trim().toLowerCase().replace(/\s+/g, '');
    if (raw && ow[raw]) return normalizeOnlineWatch(ow[raw]);
    var nk = onlineKeyOf(title);
    if (!nk) return null;
    if (ow[nk]) return normalizeOnlineWatch(ow[nk]);
    var keys = Object.keys(ow);
    for (var i = 0; i < keys.length; i++) {
      var rec = ow[keys[i]];
      if (rec && (onlineKeyOf(keys[i]) === nk || onlineKeyOf(rec.name) === nk)) {
        return normalizeOnlineWatch(rec);
      }
    }
    return null;
  }
  window.MH_ANIME_ONLINE_WATCH = getOnlineWatch;

  /** 汇总某部番的观看状态：最远看过哪集、是否看完、下一集、详情事实表文案与主按钮文案。 */
  function seriesWatchInfo(s) {
    var eps = (s && s.eps) || [];
    var seen = (C.data() && C.data().seen) || {};
    var watch = (C.data() && C.data().watch) || {};
    if (s && s.online && !eps.length) {
      var ow = getOnlineWatch(s.name);
      if (ow && ow.ep > 0) {
        var oLbl = ow.label || ('第 ' + ow.ep + ' 集');
        var oCnt = Number(ow.count || s.count) || 0;
        var oHasNext = !!(ow.done && (oCnt === 0 || ow.ep < oCnt));
        var oSum = oHasNext
          ? ('已看完 ' + oLbl + ' · 下一集 第 ' + (ow.ep + 1) + ' 集')
          : ow.done
            ? ('已看完 ' + oLbl + (oCnt > 0 && ow.ep >= oCnt ? ('（全 ' + oCnt + ' 集）') : ''))
            : (ow.pos > 5 ? ('看到 ' + oLbl + ' · ' + fmtWatchClock(ow.pos)) : ('看到 ' + oLbl));
        return {
          online: true, lastEp: null, lastIdx: -1, lastWatch: ow, nextEp: null,
          resumeEp: null, resumeStart: 0, seenCount: Object.keys(ow.eps || {}).length || 1,
          summary: oSum,
          playLabel: oHasNext
            ? ('继续看 第 ' + (ow.ep + 1) + ' 集')
            : (ow.done ? ('重看 ' + oLbl) : ('继续看 ' + oLbl))
        };
      }
      var fallbackLbl = s.seenLabel ? ('看到 ' + s.seenLabel) : '还没播过';
      return {
        online: true, lastEp: null, lastIdx: -1, lastWatch: null, nextEp: null,
        resumeEp: null, resumeStart: 0, seenCount: s.seenLabel ? 1 : 0,
        summary: fallbackLbl, playLabel: '播放第一集'
      };
    }
    var lastIdx = -1, seenCount = 0;
    for (var i = 0; i < eps.length; i++) {
      var ep = eps[i];
      var w = watch[ep.path];
      var st = seen[ep.path];
      if (w || st) {
        seenCount++;
        if (lastIdx < 0 || Number(ep.e) > 0 || !(Number(eps[lastIdx].e) > 0)) {
          lastIdx = i;
        }
      }
    }
    if (lastIdx < 0) {
      return {
        online: false, lastEp: null, lastIdx: -1, lastWatch: null, nextEp: null,
        resumeEp: eps[0] || null, resumeStart: 0, seenCount: 0,
        summary: '还没播过', playLabel: '播放第一集'
      };
    }
    var lastEp = eps[lastIdx];
    var lw = watch[lastEp.path] || {};
    var pos = Math.max(0, Number(lw.pos) || 0);
    var dur = Math.max(0, Number(lw.duration) || 0);
    var done = !!lw.done || isEpDoneClient(pos, dur);
    var nextEp = (done && lastIdx + 1 < eps.length && (Number(lastEp.e) === 0 || Number(eps[lastIdx + 1].e) > 0))
      ? eps[lastIdx + 1] : null;
    var resumeEp = nextEp || lastEp;
    var resumeStart = (nextEp || done) ? 0 : Math.floor(pos);
    var lbl = C.labelOf(lastEp);
    var summary = nextEp
      ? ('已看完 ' + lbl + ' · 下一集 ' + C.labelOf(nextEp))
      : done
        ? ('已看完 ' + lbl + (lastIdx === eps.length - 1 ? '（全 ' + eps.length + ' 集）' : ''))
        : (pos > 5 ? ('看到 ' + lbl + ' · ' + fmtWatchClock(pos)) : ('看到 ' + lbl));
    var playLabel = nextEp
      ? ('继续看 ' + C.labelOf(nextEp))
      : done
        ? ('重看 ' + lbl)
        : (pos > 5 ? ('继续看 ' + lbl + ' · ' + fmtWatchClock(pos)) : ('继续看 ' + lbl));
    return {
      online: false, lastEp: lastEp, lastIdx: lastIdx, lastWatch: lw, nextEp: nextEp,
      resumeEp: resumeEp, resumeStart: resumeStart, seenCount: seenCount,
      summary: summary, playLabel: playLabel
    };
  }

  function epHtml(s, ep, info) {
    var watch = ((C.data() && C.data().watch) || {})[ep.path];
    var seen = ((C.data() && C.data().seen) || {})[ep.path];
    var wi = info || seriesWatchInfo(s);
    var isLast = !!(wi && wi.lastEp && wi.lastEp.path === ep.path);
    var isNext = !!(wi && wi.nextEp && wi.nextEp.path === ep.path);
    var pos = Number(watch && watch.pos) || 0;
    var dur = Number(watch && watch.duration) || 0;
    var done = !!(watch && watch.done) || isEpDoneClient(pos, dur);
    var cls = 'eprow';
    var badge = '';
    if (isNext) {
      cls += ' nextup';
      badge = '<span class="epst next">下一集</span>';
    } else if (isLast && !done) {
      cls += ' last';
      badge = '<span class="epst cur">' + (pos > 5 ? ('看到 ' + fmtWatchClock(pos)) : '上次看到') + '</span>';
    } else if (done) {
      cls += ' seen done';
      badge = '<span class="epst done">已看到</span>';
    } else if (seen) {
      cls += ' seen';
      badge = '<span class="epst seen">看过</span>';
    }
    return '<button class="' + cls + '" type="button"'
      + ' data-path="' + escAttr(ep.path) + '"'
      + ' title="' + escAttr(fmtBytes(ep.size)) + '">'
      + '<span class="epchk" aria-hidden="true"></span>'
      + '<span class="eplab">' + esc(C.labelOf(ep)) + '</span>'
      + '<span class="epname">' + esc(ep.name) + '</span>'
      + badge
      + '<span class="epplay" title="播放" aria-label="播放">' + EP_PLAY_SVG + '</span></button>';
  }


  return {
    isExtraEp: isExtraEp,
    seriesDoneKey: seriesDoneKey,
    getManualFinished: getManualFinished,
    isLocalEpFinished: isLocalEpFinished,
    completionInfo: completionInfo,
    isDone: isDone,
    applySeriesDoneLocal: applySeriesDoneLocal,
    toggleSeriesFinished: toggleSeriesFinished,
    setSeriesFinishedBatch: setSeriesFinishedBatch,
    fmtWatchClock: fmtWatchClock,
    onlineKeyOf: onlineKeyOf,
    isEpDoneClient: isEpDoneClient,
    normalizeOnlineWatch: normalizeOnlineWatch,
    getOnlineWatch: getOnlineWatch,
    seriesWatchInfo: seriesWatchInfo,
    epHtml: epHtml
  };
};
