/** 播放器子模块：错误条、重试当前源与切换下一个源（从 paint.js 拆分）。 */
window.MHPD_PAINT_ERR = function (C) {
  'use strict';
  var S = C.S, $ = C.$;

  /* 错误条：安全构建 DOM（禁用 innerHTML），用 errSig 避免 300ms tick 吃掉点击。 */
  function clearErrState(dismissVal) {
    if (S.errTimer) { clearTimeout(S.errTimer); S.errTimer = 0; }
    S.errMsg = '';
    S.errDismissed = dismissVal || '';
    S.errSig = '';
    var e = $('pdErr');
    if (e) e.hidden = true;
  }

  function hasNextSource() {
    return !!(S.onsrc && Array.isArray(S.onsrc.sources) && S.onsrc.sources.length > 1
      && typeof S.onsrc.pick === 'function');
  }

  function canRetryCurrent(s) {
    if (S.queue && typeof S.queue.play === 'function' && S.queue.items && S.queue.items.length) return true;
    if (S.onsrc && S.onsrc.title && S.onsrc.source) return true;
    return !!(s && (s.media || s.path));
  }

  function showRetryErr(err) {
    var msg = '重试失败：' + ((err && err.message) || err);
    if (window.MHPLAYER && typeof window.MHPLAYER.showErr === 'function') {
      window.MHPLAYER.showErr(msg);
      return;
    }
    S.errMsg = msg;
    paintErrBar(S.st || {});
  }

  function retryCurrent(s) {
    if (S.srcPending) return;
    clearErrState('');
    S.lastErr = '';
    S.playingAt = 0;
    if (S.queue && typeof S.queue.play === 'function' && S.queue.items && S.queue.items.length) {
      C.say('正在重试当前源…', 2400);
      try { S.queue.play(S.queue.index); } catch (e) { }
      return;
    }
    var curPos = Math.max(0, Number(s && s.pos) || 0);
    if (S.onsrc && S.onsrc.title && S.onsrc.source) {
      C.say('正在重试当前源…', 2400);
      var o = S.onsrc;
      C.postJSON('/api/anime/onsrc/pick', {
        title: o.title || '', ep: o.ep || 1, year: o.year || '',
        source: o.source, subject: o.subject || '', pos: curPos > 0 ? curPos : 0
      }).then(function (r) {
        if (!r || r.ok === false || !r.token) throw new Error((r && r.error) || '重试失败');
        return C.postJSON('/api/anime/onsrc/open', {
          token: r.token, title: (s && s.title) || o.title || '', start: Number(r.pos) || curPos || 0
        });
      }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '重试失败');
        C.tick();
      }).catch(function (err) {
        showRetryErr(err);
      });
      return;
    }
    if (s && (s.media || s.path)) {
      C.say('正在重新打开…', 2400);
      C.postJSON('/api/anime/open', {
        path: s.media || s.path, title: s.title || '', start: curPos
      }).then(function (r) {
        if (!r || r.ok === false) throw new Error((r && r.error) || '重试失败');
        C.tick();
      }).catch(function (err) {
        showRetryErr(err);
      });
    }
  }

  function switchNextSource() {
    if (S.srcPending || !hasNextSource()) return;
    var list = S.onsrc.sources;
    var curId = String(S.onsrc.source || '');
    var idx = -1;
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].id) === curId) { idx = i; break; }
    }
    var next = list[(idx + 1) % list.length];
    if (!next || !next.id) return;
    clearErrState('');
    S.lastErr = '';
    S.playingAt = 0;
    try { S.onsrc.pick(next.id); } catch (e) { }
  }

  function paintErrBar(s) {
    var rawErr = S.errMsg || ((s.alive === false && s.error) ? String(s.error) : '');
    if (!rawErr) S.errDismissed = '';
    var err = (rawErr && rawErr !== S.errDismissed) ? rawErr : '';
    var e = $('pdErr');
    if (!e) return err;
    if (!err) {
      e.hidden = true;
      S.errSig = '';
      return '';
    }
    var nextOk = hasNextSource();
    var retryOk = canRetryCurrent(s);
    var busy = !!S.srcPending;
    var sig = [err, retryOk ? '1' : '0', nextOk ? '1' : '0', busy ? '1' : '0'].join('|');
    e.hidden = false;
    if (sig === S.errSig && e.firstChild) return err;
    S.errSig = sig;
    while (e.firstChild) e.removeChild(e.firstChild);

    var msg = document.createElement('span');
    msg.className = 'pderr-msg';
    msg.textContent = err;
    e.appendChild(msg);

    var acts = document.createElement('span');
    acts.className = 'pderr-acts';
    if (retryOk) {
      var bRetry = document.createElement('button');
      bRetry.type = 'button';
      bRetry.className = 'pderr-btn pderr-retry';
      bRetry.textContent = '重试当前源';
      bRetry.disabled = busy;
      bRetry.onclick = function () { retryCurrent(S.st || s); };
      acts.appendChild(bRetry);
    }
    if (nextOk) {
      var bNext = document.createElement('button');
      bNext.type = 'button';
      bNext.className = 'pderr-btn pderr-next';
      bNext.textContent = '换下一个源';
      bNext.disabled = busy;
      bNext.onclick = function () { switchNextSource(); };
      acts.appendChild(bNext);
    }
    var bClose = document.createElement('button');
    bClose.type = 'button';
    bClose.className = 'pderr-btn pderr-close';
    bClose.textContent = '收起';
    bClose.onclick = function () { clearErrState(rawErr); };
    acts.appendChild(bClose);

    e.appendChild(acts);
    return err;
  }

  return {
    paintErrBar: paintErrBar
  };
};
