/** 播放器章节跳过、字幕微调记忆、片尾连播卡与进度条悬停预览（从 player-dock.js 拆分）。 */
window.MHPD_CHAPTERS = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$;

  function currentSeriesKey() {
    return window.MHPlayerExtras ? window.MHPlayerExtras.seriesKeyOf(S.st, S.onsrc) : '';
  }

  function rememberTrackChoice(kind, prefObj) {
    if (!window.MHPlayerExtras) return;
    var key = currentSeriesKey();
    if (!key) return;
    var patch = {};
    patch[kind] = prefObj;
    window.MHPlayerExtras.patchSeriesPref(key, patch);
  }

  function applySubTune(kind, val) {
    var cmd = kind === 'delay' ? 'sub_delay' : (kind === 'scale' ? 'sub_scale' : 'sub_pos');
    C.sendCmd(cmd, val, {
      sync: true,
      onOk: function () {
        if (S.st) {
          if (kind === 'delay') S.st.subDelay = val;
          else if (kind === 'scale') S.st.subScale = val;
          else S.st.subPos = val;
        }
        if (window.MHPlayerExtras) {
          if (kind === 'delay') {
            var k = currentSeriesKey();
            if (k) window.MHPlayerExtras.patchSeriesPref(k, { subDelay: val });
          } else {
            var gp = {};
            gp[kind === 'scale' ? 'subScale' : 'subPos'] = val;
            window.MHPlayerExtras.patchGlobalPref(gp);
          }
        }
        if (S.menu === 'sub') { S.menuSig = C.menuSig(); C.renderMenu(); }
      }
    });
  }

  function renderSubTuning(box) {
    var st = S.st || {};
    var delay = Math.round((Number(st.subDelay) || 0) * 100) / 100;
    var scale = Math.round((Number(st.subScale) || 1) * 100) / 100;
    var pos = Math.round(Number(st.subPos) || 100);
    var s = C.card(box, '字幕微调', '自动记忆');

    function addStepRow(label, valText, modified, buttons) {
      var r = document.createElement('div');
      r.className = 'pdtune-row';
      var lb = document.createElement('label');
      lb.textContent = label;
      var seg = document.createElement('div');
      seg.className = 'pdseg pdseg3';
      buttons.forEach(function (it) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = it[0];
        b.onclick = it[1];
        seg.appendChild(b);
      });
      var v = document.createElement('span');
      v.className = 'pdtune-v' + (modified ? ' on' : '');
      v.textContent = valText;
      r.append(lb, seg, v);
      s.appendChild(r);
    }

    addStepRow('时间轴', (delay >= 0 ? '+' : '') + delay.toFixed(1) + 's', Math.abs(delay) > 0.01, [
      ['-0.1s', function () { applySubTune('delay', Math.round((delay - 0.1) * 10) / 10); }],
      ['归零', function () { applySubTune('delay', 0); }],
      ['+0.1s', function () { applySubTune('delay', Math.round((delay + 0.1) * 10) / 10); }]
    ]);
    addStepRow('字号', Math.round(scale * 100) + '%', Math.abs(scale - 1) > 0.01, [
      ['小', function () { applySubTune('scale', Math.max(0.5, Math.round((scale - 0.1) * 10) / 10)); }],
      ['默认', function () { applySubTune('scale', 1.0); }],
      ['大', function () { applySubTune('scale', Math.min(2.0, Math.round((scale + 0.1) * 10) / 10)); }]
    ]);
    addStepRow('位置', pos + '%', pos !== 100, [
      ['上移', function () { applySubTune('pos', Math.max(60, pos - 4)); }],
      ['默认', function () { applySubTune('pos', 100); }],
      ['下移', function () { applySubTune('pos', Math.min(100, pos + 4)); }]
    ]);
  }

  function maybeRestoreSeriesPrefs(s) {
    if (!window.MHPlayerExtras || !s) return;
    var mediaKey = String(s.media || s.path || s.title || '');
    if (!mediaKey || mediaKey === S.prefAppliedKey) return;
    var tr = Array.isArray(s.tracks) ? s.tracks : [];
    if (!tr.length && s.phase !== 'playing' && s.phase !== 'paused') return;
    S.prefAppliedKey = mediaKey;

    var key = currentSeriesKey();
    var pref = key ? window.MHPlayerExtras.getSeriesPref(key) : {};
    var gpref = window.MHPlayerExtras.getGlobalPref();

    if (pref.sub) {
      var mSub = window.MHPlayerExtras.matchTrack(C.tracks('sub'), pref.sub);
      if (mSub && String(mSub.id) !== String(s.sid || '')) {
        C.host('mh_player_cmd', 'sid', mSub.id).catch(function (e) {
          C.say('恢复播放设置失败：' + ((e && e.message) || e), 3600);
        });
      }
    }
    if (pref.audio) {
      var mAud = window.MHPlayerExtras.matchTrack(C.tracks('audio'), pref.audio);
      if (mAud && String(mAud.id) !== String(s.aid || '')) {
        C.host('mh_player_cmd', 'aid', mAud.id).catch(function (e) {
          if (window.console && console.warn) console.warn('[player] 恢复音轨失败：' + ((e && e.message) || e));
        });
      }
    }
    if (typeof pref.subDelay === 'number' && Math.abs(pref.subDelay) > 0.01) {
      C.host('mh_player_cmd', 'sub_delay', pref.subDelay).catch(function () { });
    }
    if (typeof gpref.subScale === 'number' && Math.abs(gpref.subScale - 1) > 0.01) {
      C.host('mh_player_cmd', 'sub_scale', gpref.subScale).catch(function () { });
    }
    if (typeof gpref.subPos === 'number' && gpref.subPos !== 100) {
      C.host('mh_player_cmd', 'sub_pos', gpref.subPos).catch(function () { });
    }
  }

  function paintChaptersAndSkip(s, pos, dur) {
    var chaps = Array.isArray(s.chapters) ? s.chapters : [];
    var sig = Math.round(dur) + '|' + chaps.map(function (c) { return c.time + ':' + (c.title || ''); }).join(',');
    if (sig !== S.chapSig) {
      S.chapSig = sig;
      var box = $('pdChaps');
      if (box) {
        box.innerHTML = '';
        if (dur > 10 && chaps.length > 1) {
          chaps.forEach(function (c) {
            var t = Number(c.time) || 0;
            if (t <= 1 || t >= dur - 1) return;
            var tickEl = document.createElement('i');
            var kind = window.MHPlayerExtras ? window.MHPlayerExtras.classifyChapter(c.title) : '';
            tickEl.className = 'pdchap-tick' + (kind ? ' oped' : '');
            tickEl.style.left = ((t / dur) * 100).toFixed(3) + '%';
            box.appendChild(tickEl);
          });
        }
      }
    }
    var hasNext = C.queueHas() && S.queue.index < S.queue.items.length - 1;
    var pref = window.MHPlayerExtras ? window.MHPlayerExtras.getSeriesPref(currentSeriesKey()) : null;
    var act = window.MHPlayerExtras
      ? window.MHPlayerExtras.findSkipAction(pos, dur, chaps, pref, hasNext)
      : null;
    S.skipAct = act;
    var btn = $('pdSkip');
    if (btn) {
      btn.hidden = !act;
      if (act && btn.textContent !== act.label) btn.textContent = act.label;
    }
  }

  function runSkipAction(act) {
    if (!act) return;
    if (act.nextEp) {
      C.stepQueue(1);
      return;
    }
    if (typeof act.rememberStart === 'number' && window.MHPlayerExtras) {
      var k = currentSeriesKey();
      if (k) window.MHPlayerExtras.patchSeriesPref(k, { opStart: act.rememberStart });
    }
    var target = Number(act.target) || 0;
    C.optimisticSeek(target);
    C.osd(ICON.ff, act.label + (act.delta ? (' ' + C.fmtSeekDelta(act.delta)) : ''));
    C.sendCmd('seek', target, { sync: true });
  }

  /** 片尾连播卡。
   *  触发：队列里确实有下一集、dur>120、剩 ≤15 秒、没 ended、没在拖进度、菜单没开。
   *  状态机 hidden → showing → dismissed，同一集只弹一次；用户 seek 回退到「剩 >25 秒」才重置。
   *  倒计时跟播放位置走 —— 暂停时位置不动，卡片自然不倒计时。 */
  function nextCardTitle() {
    var it = (S.queue && S.queue.items[S.queue.index + 1]) || null;
    var lab = String((it && it.label) || '').trim();
    return lab ? ('下一集 · ' + lab) : ('下一集 · 第 ' + (S.queue.index + 2) + ' 集');
  }

  function hideNextCard() {
    var card = $('pdNextCard');
    if (card) card.hidden = true;
  }

  /** 「立即播放」/ 倒计时到 0：直接切下一集。 */
  function nextCardPlayNow() {
    if (S.nextCard !== 'showing') return;
    S.nextCard = 'dismissed';
    hideNextCard();
    S.lastEnded = true;
    S.advancePending = true;
    var q = S.queue;
    var cur = (q && q.items && q.items[q.index]) || null;
    if (q && q.items && cur) S.currentEpIdentity = String(cur.identity || '');
    if (typeof C.requestAdvance === 'function') C.requestAdvance('card');
    else C.stepQueue(1);
  }

  /** 「留在本集」/ Esc：本集不再弹，并取消 ended 时的自动下一集。 */
  function nextCardStay() {
    if (S.nextCard !== 'showing') return;
    S.nextCard = 'dismissed';
    S.stayOnEp = true;
    hideNextCard();
    C.say('本集不再连播', 2200);
  }

  function paintNextCard(s, pos, dur) {
    var card = $('pdNextCard');
    if (!card) return;
    var remain = dur - pos;
    var hasNext = C.queueHas() && S.queue.index < S.queue.items.length - 1;
    if (!hasNext || remain > 25) {
      S.nextCard = 'hidden';
      S.nextCardKey = '';
    }
    var key = String((s && (s.media || s.path || s.title)) || '') + '#' + (S.queue ? S.queue.index : 0);
    var ready = hasNext && S.nextCardCfg && dur > 120 && remain > 0 && remain <= 15
      && !s.ended && !S.dragSeek && !S.menu && !C.ctxOpen();
    if (ready && S.nextCard === 'hidden' && key !== S.nextCardKey) {
      S.nextCard = 'showing';
      S.nextCardKey = key;
    }
    var on = ready && S.nextCard === 'showing';
    if (on) {
      var t = $('pdNextTitle');
      if (t) t.textContent = nextCardTitle();
      var bar = $('pdNextBar');
      if (bar) bar.style.transform = 'scaleX(' + Math.max(0, Math.min(1, remain / 15)).toFixed(4) + ')';
      var sec = $('pdNextSec');
      if (sec) sec.textContent = Math.ceil(remain) + ' 秒';
    }
    card.hidden = !on;
    /* 与「跳过片尾」同位：卡片出来时收起那颗按钮，不并排叠两个。 */
    var sk = $('pdSkip');
    if (on && sk && !sk.hidden) sk.hidden = true;
  }

  /** 设置项「片尾连播卡」（默认开）。读不到 config 就按默认，绝不卡住播放。 */
  function nextCardCfgLoad() {
    S.nextCardCfg = true;
    (window.MHCFG ? MHCFG.get() : C.getJSON('/api/config')).then(function (r) {
      var c = (r && r.config) || {};
      S.nextCardCfg = c.pdNextCard !== false;
    }).catch(function () { });
  }


  function hideSeekPreview() {
    clearTimeout(S.prevT);
    S.prevT = 0;
    S.prevLastSec = -1;
    var pop = $('pdPrevPop');
    if (pop) { pop.hidden = true; pop.classList.remove('has-img'); }
    var img = $('pdPrevImg');
    if (img) img.hidden = true;
  }

  function clampSeekPop(pop, rect, ratio) {
    var popW = pop.offsetWidth || (pop.classList.contains('has-img') ? 192 : 68);
    var half = popW / 2;
    var px = Math.max(half + 4, Math.min(rect.width - half - 4, ratio * rect.width));
    pop.style.left = px + 'px';
  }

  function updateSeekPreview(clientX) {
    var seek = $('pdSeek');
    var pop = $('pdPrevPop');
    if (!seek || !pop || !S.st) return;
    var dur = Number(S.st.duration) || 0;
    if (dur <= 0) { hideSeekPreview(); return; }
    var rect = seek.getBoundingClientRect();
    if (!rect.width) return;
    var ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    var sec = ratio * dur;
    if ($('pdPrevTime')) $('pdPrevTime').textContent = C.fmt(sec);

    var chapLabel = '';
    var chaps = Array.isArray(S.st.chapters) ? S.st.chapters : [];
    for (var i = chaps.length - 1; i >= 0; i -= 1) {
      if (chaps[i] && Number(chaps[i].time) <= sec) { chapLabel = String(chaps[i].title || ''); break; }
    }
    var chapEl = $('pdPrevChap');
    if (chapEl) {
      chapEl.textContent = chapLabel;
      chapEl.hidden = !chapLabel;
    }

    var img = $('pdPrevImg');
    var isLocal = S.st.kind !== 'url';
    if (!isLocal && img) {
      img.hidden = true;
      pop.classList.remove('has-img');
    }
    pop.hidden = false;
    clampSeekPop(pop, rect, ratio);
    if (!img || !isLocal) return;

    var qSec = window.MHPlayerExtras ? window.MHPlayerExtras.quantizePreviewSec(sec, dur) : Math.round(sec);
    if (qSec === S.prevLastSec) return;
    S.prevLastSec = qSec;
    clearTimeout(S.prevT);
    S.prevT = setTimeout(function () {
      S.prevT = 0;
      var seq = ++S.prevReqSeq;
      if (window.MHWEB && MHWEB.playerSurface && typeof MHWEB.playerSurface.captureThumb === 'function') {
        MHWEB.playerSurface.captureThumb(qSec).then(function (dataUrl) {
          if (seq !== S.prevReqSeq || !S.open) return;
          if (dataUrl) {
            img.src = dataUrl;
            img.hidden = false;
            pop.classList.add('has-img');
            clampSeekPop(pop, seek.getBoundingClientRect(), ratio);
          }
        }).catch(function () { });
        return;
      }
      var mediaPath = String(S.st && (S.st.media || S.st.path) || '');
      if (!mediaPath) return;
      var src = '/api/anime/frame?path=' + encodeURIComponent(mediaPath) + '&t=' + qSec;
      img.onload = function () {
        if (seq !== S.prevReqSeq) return;
        img.hidden = false;
        pop.classList.add('has-img');
        clampSeekPop(pop, seek.getBoundingClientRect(), ratio);
      };
      img.onerror = function () {
        if (seq !== S.prevReqSeq) return;
        img.hidden = true;
        pop.classList.remove('has-img');
        clampSeekPop(pop, seek.getBoundingClientRect(), ratio);
      };
      img.src = src;
    }, 80);
  }


  return {
    currentSeriesKey: currentSeriesKey,
    rememberTrackChoice: rememberTrackChoice,
    renderSubTuning: renderSubTuning,
    maybeRestoreSeriesPrefs: maybeRestoreSeriesPrefs,
    paintChaptersAndSkip: paintChaptersAndSkip,
    runSkipAction: runSkipAction,
    hideNextCard: hideNextCard,
    nextCardPlayNow: nextCardPlayNow,
    nextCardStay: nextCardStay,
    paintNextCard: paintNextCard,
    nextCardCfgLoad: nextCardCfgLoad,
    hideSeekPreview: hideSeekPreview,
    updateSeekPreview: updateSeekPreview
  };
};
