/** 播放器子模块：播放进度上报（从 paint.js 拆分）。
 *  PL-02/05/09/11：同代次快照 + 单飞序号队列 + 最新位置/optPos + pagehide/close beacon。 */
window.MHPD_PAINT_PROGRESS = function (C) {
  'use strict';
  var S = C.S;
  var A = (window.manganest && window.manganest.api) || null;

  var lastProgKey = '';
  var lastProgPos = -1;
  var lastProgAt = 0;
  var lastProgGen = -1;
  var lastProgSession = -1;

  var lastOnsrcKey = '';
  var lastStateMedia = '';

  var progressSeq = 0;
  var lastAppliedSeq = 0;
  var inFlight = false;
  var pendingSnap = null;
  var resetToken = 0;
  var seqInMs = 0;

  function errText(e) {
    return String((e && e.message) || e || '');
  }

  function onsrcKeyOf(s) {
    var o = (s && s.__onsrc) || S.onsrc;
    if (o && o.title && o.ep) return 'on:' + o.title + '#' + o.ep;
    return '';
  }

  function mediaIdOf(s) {
    return String((s && (s.media || s.path || s.url)) || '');
  }

  /** 每个播放会话一个单调 sessionSeq（同毫秒内用计数防重）。 */
  function nextSessionSeq() {
    var nowSeed = Date.now() * 100 + (seqInMs++ % 100);
    var next = Math.max((Number(S.sessionSeq) || 0) + 1, nowSeed);
    S.sessionSeq = next;
    return next;
  }

  /** 切换会话/代次：复位去重与单飞队列（旧响应由 resetToken 丢弃）。 */
  function resetProgress() {
    resetToken += 1;
    inFlight = false;
    pendingSnap = null;
    lastProgKey = '';
    lastProgPos = -1;
    lastProgAt = 0;
    nextSessionSeq();
    lastProgGen = S.mediaGen || 0;
    lastProgSession = Number(S.sessionSeq) || 0;
    lastOnsrcKey = onsrcKeyOf();
    lastStateMedia = mediaIdOf(S.st);
    S.lastSnap = null;
    S.lastSeekFlushPos = -1;
  }
  var resetProgressState = resetProgress;

  function epIdentity(s) {
    if (s && s.sessionSeq !== undefined && s.sessionSeq !== null) return String(s.sessionSeq);
    var media = String((s && (s.media || s.path || s.url || s.title)) || '');
    var idx = (S.queue && S.queue.index !== undefined) ? S.queue.index : 0;
    return media + '#' + idx;
  }

  /** 合并宿主位置与未落地的乐观 seek 目标（前进/后退 seek 都生效）。 */
  function mergePos(stPos, optPos, optUntil) {
    var raw = Number(stPos) || 0;
    var now = Date.now();
    if (optUntil && now < optUntil && optPos !== null && optPos !== undefined && Number(optPos) >= 0) {
      var op = Number(optPos);
      if (Math.abs(raw - op) > 1) {
        return { pos: op, seek: true, seekTarget: op, rawPos: raw };
      }
      return { pos: raw, seek: false, seekTarget: op, rawPos: raw };
    }
    return { pos: raw, seek: false, seekTarget: 0, rawPos: raw };
  }

  /** 换集/换源后，旧 state（同媒体键）不得配新 S.onsrc 上报。 */
  function isStaleState(s) {
    if (!s) return false;
    var o = s.__onsrc || S.onsrc;
    var key = (o && o.title && o.ep) ? ('on:' + o.title + '#' + o.ep) : '';
    var media = mediaIdOf(s);
    return !!(key && lastOnsrcKey && key !== lastOnsrcKey
      && media && lastStateMedia && media === lastStateMedia);
  }

  function acceptOnsrcGuard(key, media) {
    if (!key) return true;
    if (key !== lastOnsrcKey) {
      if (lastOnsrcKey && media && lastStateMedia && media === lastStateMedia) return false;
      lastOnsrcKey = key;
      lastStateMedia = media;
      return true;
    }
    if (media && media !== lastStateMedia) lastStateMedia = media;
    return true;
  }

  /** 以同一拍状态冻结快照（PL-02：不从当前 UI 上下文反推）。 */
  function makeRawSnap(s, reason, doneOverride, genOverride) {
    if (!s || typeof s !== 'object') return null;
    var now = Date.now();
    var merged = mergePos(s.pos, S.optPos, S.optUntil);
    var pos = merged.pos;
    if (reason === 'seek' && S.optUntil && now < S.optUntil && S.optPos >= 0) pos = Number(S.optPos);
    var dur = Number(s.duration) || 0;
    var ended = !!s.ended || !!doneOverride;
    var done = ended || (Number.isFinite(pos) && pos >= 0 && Number.isFinite(dur) && dur > 0
      && (dur > 60 ? ((pos / dur) >= 0.90 || (dur - pos) <= 90)
        : (pos > 0 && ((pos / dur) >= 0.95 || (dur - pos) <= 3.0))));
    var optSeek = merged.seek || (reason === 'seek' && S.optUntil && now < S.optUntil && S.optPos >= 0);
    var seek = (reason === 'seek') || !!S.seekPending || optSeek;
    var payload = null;
    var key = '';
    var media = mediaIdOf(s);
    if (S.onsrc && S.onsrc.title && S.onsrc.ep) {
      key = 'on:' + S.onsrc.title + '#' + S.onsrc.ep;
      if (!acceptOnsrcGuard(key, media)) return null;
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
      if (!p || s.kind === 'url') return null;
      key = 'loc:' + p;
      payload = { path: p, pos: pos, duration: dur, done: done };
    }
    payload.sessionSeq = Number(S.sessionSeq) || 0;
    payload.clientUpdatedAt = new Date(now).toISOString();
    payload.seek = !!seek;
    payload.seekTarget = seek ? pos : 0;
    var snap = {
      key: key,
      gen: (genOverride !== undefined && genOverride !== null) ? genOverride : (S.mediaGen || 0),
      sessionSeq: payload.sessionSeq,
      ts: now,
      dur: dur,
      payload: payload,
      pos: pos,
      rawPos: merged.rawPos,
      reason: reason || 'tick',
      frozenAt: now
    };
    S.lastSnap = snap;
    return snap;
  }

  /** 外部冻结快照：buildSnapshot({gen, ended, reason, doneOverride})。 */
  function buildSnapshot(opts) {
    opts = opts || {};
    if (!S.st) return null;
    var doneOverride = opts.doneOverride !== undefined ? opts.doneOverride
      : (opts.ended !== undefined ? opts.ended : false);
    return makeRawSnap(S.st, opts.reason || 'snapshot', doneOverride, opts.gen);
  }

  function makeSnapshot(force, doneOverride, reason) {
    if (!S.st) return null;
    var snap = makeRawSnap(S.st, reason, doneOverride, S.mediaGen || 0);
    if (!snap) return null;
    var sameGen = (lastProgGen === snap.gen && lastProgSession === snap.sessionSeq);
    if (!force) {
      if (snap.dur <= 0 && snap.pos <= 0) return null;
      if (sameGen && snap.key === lastProgKey && Math.abs(snap.pos - lastProgPos) < 5
        && (snap.ts - lastProgAt) < 10000) return null;
    }
    lastProgKey = snap.key;
    lastProgPos = snap.pos;
    lastProgAt = snap.ts;
    lastProgGen = snap.gen;
    lastProgSession = snap.sessionSeq;
    return snap;
  }

  function httpPost(payload) {
    /* PL-11：统一走 post()（api 包装可透传 opts），禁止裸 fetch。 */
    if (typeof post === 'function') return Promise.resolve(post('/api/anime/progress', payload));
    return Promise.resolve(null);
  }

  function startSend(snap) {
    inFlight = true;
    var seq = snap.seq;
    var gen = snap.gen;
    var token = resetToken;
    return httpPost(snap.payload).then(function (res) {
      if (token === resetToken && gen === (S.mediaGen || 0) && seq === lastAppliedSeq) {
        var detail = Object.assign({}, snap.payload, res || {});
        try {
          window.dispatchEvent(new CustomEvent('mh:anime-progress', { detail: detail }));
        } catch (e) { S.progressErr = errText(e); }
        if (window.MHRESUME && typeof MHRESUME.reload === 'function') MHRESUME.reload();
      }
    }, function (e) {
      S.progressErr = errText(e);
    }).then(function () {
      if (token !== resetToken) return;
      inFlight = false;
      var nxt = pendingSnap;
      pendingSnap = null;
      if (nxt) return startSend(nxt);
      return null;
    });
  }

  /** 单飞队列：在飞只保留最新 pending（覆盖旧 pending，不堆队列）；旧响应不乱序广播。 */
  function enqueue(snap) {
    if (!snap || !snap.payload) return Promise.resolve(false);
    snap.seq = ++progressSeq;
    snap.payload.progressSeq = snap.seq;
    lastAppliedSeq = snap.seq;
    if (inFlight) {
      pendingSnap = snap;
      return Promise.resolve(true);
    }
    return startSend(snap);
  }

  /** 最后一笔（close / pagehide）：sendBeacon → post(keepalive:true) 兜底。 */
  function sendFinalSnapshot(reason, snap, doneOverride) {
    if (!snap) snap = makeSnapshot(true, doneOverride, reason);
    if (!snap || !snap.payload) return Promise.resolve(false);
    snap.seq = ++progressSeq;
    snap.payload.progressSeq = snap.seq;
    lastAppliedSeq = snap.seq;
    lastProgKey = snap.key;
    lastProgPos = snap.pos;
    lastProgAt = snap.ts;
    lastProgGen = snap.gen;
    lastProgSession = snap.sessionSeq;
    S.lastSnap = snap;
    var sent = false;
    if (typeof navigator !== 'undefined' && navigator && typeof navigator.sendBeacon === 'function') {
      try {
        var blob = new Blob([JSON.stringify(snap.payload)], { type: 'application/json' });
        sent = !!navigator.sendBeacon('/api/anime/progress', blob);
      } catch (e) { S.progressErr = errText(e); }
    }
    if (!sent && typeof post === 'function') {
      try {
        var pr = post('/api/anime/progress', snap.payload, { keepalive: true });
        if (pr && typeof pr.catch === 'function') pr.catch(function (e) { S.progressErr = errText(e); });
        sent = true;
      } catch (e3) { S.progressErr = errText(e3); }
    }
    return Promise.resolve(sent);
  }

  function hasHostState() {
    if (A) return typeof A.mh_player_state === 'function';
    return !!(C && typeof C.host === 'function');
  }

  function collectHostState(reason, doneOverride) {
    var gen = S.mediaGen || 0;
    return new Promise(function (resolve) {
      var done = false;
      var timer = 0;
      function finish(s, ok) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (!ok || gen !== (S.mediaGen || 0)) { resolve(null); return; }
        if (!s) { resolve(null); return; }
        resolve(makeRawSnap(s, reason, doneOverride, gen));
      }
      timer = setTimeout(function () { finish(S.st, true); }, 150);
      var hp;
      try {
        hp = (A && typeof A.mh_player_state === 'function') ? A.mh_player_state() : C.host('mh_player_state');
      } catch (e) {
        S.progressErr = errText(e);
        finish(S.st, true);
        return;
      }
      Promise.resolve(hp).then(function (s) { finish(s || S.st, true); },
        function (e) { S.progressErr = errText(e); finish(S.st, true); });
    });
  }

  function sendSnapshotNow(reason, force, presetSnap, doneOverride) {
    var snap = presetSnap || makeRawSnap(S.st, reason, doneOverride, S.mediaGen || 0);
    if (!snap) return Promise.resolve(false);
    S.lastSnap = snap;
    if (!force) {
      var sameGen = (lastProgGen === snap.gen && lastProgSession === snap.sessionSeq);
      if (snap.dur <= 0 && snap.pos <= 0) return Promise.resolve(false);
      if (sameGen && snap.key === lastProgKey && Math.abs(snap.pos - lastProgPos) < 5
        && (snap.ts - lastProgAt) < 10000) return Promise.resolve(false);
    }
    lastProgKey = snap.key;
    lastProgPos = snap.pos;
    lastProgAt = snap.ts;
    lastProgGen = snap.gen;
    lastProgSession = snap.sessionSeq;
    return enqueue(snap);
  }

  /** 兼容旧调用 reportProgress(force, doneOverride)。 */
  function reportProgress(force, doneOverride) {
    var snap = makeSnapshot(!!force, doneOverride, force ? 'force' : 'tick');
    if (!snap) return Promise.resolve(false);
    return enqueue(snap);
  }

  /** 统一 flush：reason ∈ {tick,seek,switch,close,pagehide}，opts={doneOverride,beacon,snap}。 */
  function flushProgress(reason, opts) {
    opts = opts || {};
    reason = reason || 'tick';
    var doneOverride = !!opts.doneOverride;
    if (reason === 'pagehide') {
      return sendFinalSnapshot('pagehide', opts.snap || null, doneOverride);
    }
    if (reason === 'close') {
      if (!hasHostState()) {
        return sendFinalSnapshot('close', opts.snap || null, doneOverride);
      }
      return collectHostState('close', doneOverride).then(function (snap) {
        if (!snap || snap.gen !== (S.mediaGen || 0)) {
          if (!snap) return false;
        }
        return sendFinalSnapshot('close', snap, doneOverride);
      });
    }
    if (reason === 'switch') {
      /* 切集前同步冻结旧集快照并先发出（不等响应），再改 S.onsrc/队列索引。 */
      return sendSnapshotNow('switch', true, opts.snap || null, doneOverride);
    }
    return sendSnapshotNow(reason, true, opts.snap || null, doneOverride);
  }

  /* PL-11：页面卸载/隐藏时兜底发最后一笔。 */
  if (typeof window !== 'undefined' && window.addEventListener && !window.__mhProgressUnloadBound) {
    window.__mhProgressUnloadBound = true;
    window.addEventListener('pagehide', function () {
      if (S.open) flushProgress('pagehide');
    });
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden' && S.open) flushProgress('pagehide');
      });
    }
  }

  return {
    reportProgress: reportProgress,
    flushProgress: flushProgress,
    resetProgress: resetProgress,
    resetProgressState: resetProgressState,
    buildSnapshot: buildSnapshot,
    mergePos: mergePos,
    isStaleState: isStaleState,
    epIdentity: epIdentity,
    nextSessionSeq: nextSessionSeq
  };
};
