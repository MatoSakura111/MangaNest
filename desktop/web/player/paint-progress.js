/** 播放器子模块：播放进度上报（从 paint.js 拆分）。 */
window.MHPD_PAINT_PROGRESS = function (C) {
  'use strict';
  var S = C.S;

  var lastProgKey = '';
  var lastProgPos = -1;
  var lastProgAt = 0;

  /** 上报当前播放进度（本地/在线统一走 /api/anime/progress），并广播 mh:anime-progress 实时刷新左栏与详情页。 */
  function reportProgress(force, doneOverride) {
    var s = S.st;
    if (!s) return;
    var pos = Number(s.pos) || 0;
    var dur = Number(s.duration) || 0;
    var ended = !!s.ended || !!doneOverride;
    var done = ended || (dur > 60 && ((pos / dur) >= 0.90 || (dur - pos) <= 90));
    var payload = null;
    var key = '';
    if (S.onsrc && S.onsrc.title && S.onsrc.ep) {
      key = 'on:' + S.onsrc.title + '#' + S.onsrc.ep;
      payload = {
        name: String(S.onsrc.title),
        ep: Number(S.onsrc.ep) || 0,
        label: '第 ' + S.onsrc.ep + ' 集',
        pos: pos,
        duration: dur,
        done: done,
        count: Number(S.onsrc.count) || 0,
        cover: String(S.onsrc.cover || ''),
        sid: String(S.onsrc.sid || ''),
        source: String(S.onsrc.source || ''),
        year: String(S.onsrc.year || ''),
        subject: String(S.onsrc.subject || ''),
        kind: String(S.onsrc.kind || ''),
        status: String(S.onsrc.status || ''),
        desc: String(S.onsrc.desc || ''),
        dir: String(S.onsrc.dir || '')
      };
    } else {
      var p = String(s.media || s.path || '').trim();
      if (!p || s.kind === 'url') return;
      key = 'loc:' + p;
      payload = { path: p, pos: pos, duration: dur, done: done };
    }
    var now = Date.now();
    if (!force) {
      if (dur <= 0 && pos <= 0) return;
      if (key === lastProgKey && Math.abs(pos - lastProgPos) < 5 && (now - lastProgAt) < 10000) return;
    }
    lastProgKey = key;
    lastProgPos = pos;
    lastProgAt = now;
    if (typeof post === 'function') {
      post('/api/anime/progress', payload).then(function (res) {
        var detail = Object.assign({}, payload, res || {});
        try { window.dispatchEvent(new CustomEvent('mh:anime-progress', { detail: detail })); } catch (e) { }
        if (window.MHRESUME && typeof MHRESUME.reload === 'function') MHRESUME.reload();
      }).catch(function () { });
    }
  }

  return {
    reportProgress: reportProgress
  };
};
