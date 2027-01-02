/** 在线看子模块：play.js（从 anime-onsrc.js 拆分）：起播 / 换源接线 / 片尾预取 / 续播入口。 */
window.MH_ONSRC_PLAY = function (OS) {
  'use strict';
  var api = OS.api, post = OS.post, toast = OS.toast;
  var onsrcPaintLines = OS.onsrcPaintLines;
  var onsrcPickLine = OS.onsrcPickLine, onsrcAskSwitch = OS.onsrcAskSwitch;
  var osProbeOf = OS.osProbeOf, osProbeDrop = OS.osProbeDrop;
  var osFacts = OS.osFacts, osEpN = OS.osEpN, rebuildEps = OS.rebuildEps;

  /* 片尾前预取：key = sid|ep，值是 { token, line, ads, at }。
     播放器剩余 3 分钟时发 mhplayer:near-end，这里提前解析下一集；
     真正切集时直接用 token，省掉解析那几百毫秒。 */
  var PREFETCH = {};
  var LAST_ONSR = null;
  /* 在线起播会话守卫：新起播/关闭播放器递增 token 并中止在途请求；
     旧会话的响应/异常一律丢弃，不碰 UI/播放器/状态。 */
  var _sessionTok = 0;
  var _activeCtl = null;
  function abortError() {
    var e = new Error('aborted');
    e.name = 'AbortError';
    return e;
  }
  function isAbortErr(e) {
    return !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'));
  }
  function cancelOnlinePlay() {
    _sessionTok++;
    if (_activeCtl) { try { _activeCtl.abort(); } catch (e) { } }
  }
  window.MH_ONSRC_CANCEL = cancelOnlinePlay;
  function signedPost(url, body, opts) {
    var ctl = _activeCtl;
    var sig = (opts && opts.signal) || (ctl && ctl.signal);
    if (sig && sig.aborted) return Promise.reject(abortError());
    if (ctl && ctl.signal && !(opts && opts.signal)) {
      opts = Object.assign({}, opts || {}, { signal: ctl.signal });
    }
    return opts === undefined ? post(url, body) : post(url, body, opts);
  }
  /* SRC-04：PREFETCH 不再写死 8 分钟，按解析接口返回的 expiresIn(秒) 收敛：
     min(8min, expiresIn*1000)；expiresIn 缺失/非法时回退 8 分钟。 */
  var PF_MAX_AGE_MS = 8 * 60 * 1000;
  function pfMaxAge(expiresIn) {
    var sec = Number(expiresIn);
    if (isFinite(sec) && sec > 0) return Math.min(PF_MAX_AGE_MS, sec * 1000);
    return PF_MAX_AGE_MS;
  }
  function pfExpiresAt(pf) {
    if (!pf) return 0;
    var at = Number(pf.at) || 0;
    if (pf.exp !== undefined && isFinite(Number(pf.exp))) return Number(pf.exp);
    return at + pfMaxAge(pf.expiresIn);
  }

  /* --------------------------------------------------------------------
     W4 起播编排：代际防串台 + 受控并行预解析 + 起播期五源自动接力
     -------------------------------------------------------------------- */
  /* 播放代际：每次用户显式发起一次新播放意图（非重试）就 +1。
     所有 await 之后先核对 gen===_playGen，旧代际的响应一律丢弃：
     绝不继续 /open、绝不改 UI 集数、绝不触发 autoSwitch。
     初值取时间大数（Date.now() % 2e9 + 1，落在后端低 32 位内）：
     后端 PLAY_GEN 是进程级状态，15s 内刷新 WebView/重进页面时模块重载，
     若从 0/1 重新计数会被后端判 stale_gen；新起点几乎必大于旧起点。 */
  var _playGen = (Math.floor(Date.now()) % 2000000000) + 1;
  /* 时间参数（测试可通过 OS.PLAY_TIMING 覆盖，默认即线上值）。 */
  var TIMING = {
    probeCount: 3,          /* 并行候选线路数 */
    probeSettleMs: 1500,    /* 首个成功返回后最多再等多久，收齐其他候选 */
    probeTotalMs: 4500,     /* 从发起起的总窗口上限 */
    probeClientMs: 7000,    /* 单个 probe 的客户端超时保护 */
    retryGapMs: 40,         /* 同源补线之间的小歇 */
    relayRounds: 6,         /* 起播期跨源接力最多轮数（覆盖全部已启用源） */
    relayBudgetMs: 40000,   /* 起播期跨源接力总墙钟预算 */
    relayGapMs: 200          /* 轮与轮之间的小歇 */
  };
  if (OS.PLAY_TIMING && typeof OS.PLAY_TIMING === 'object') {
    Object.keys(OS.PLAY_TIMING).forEach(function (k) {
      var v = Number(OS.PLAY_TIMING[k]);
      if (isFinite(v) && v >= 0) TIMING[k] = v;
    });
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function isStale(r) { return !!(r && (r.stale === true || r.error === 'stale_gen' || r.code === 'stale_gen')); }

  /* 播放全程的状态都由 ui.msgEl 承担：准备、切换线路、失败原因。 */

  var SRC_LIST = [];
  var SRC_LABEL = {};
  var SRC_P = null;
  /* 源描述只在后端注册表里定义：启动时拉一次，前端不再复制 id/label/icon。 */
  function loadSources() {
    if (SRC_P) return SRC_P;
    SRC_P = api('/api/anime/onsrc/sources').then(function (r) {
      var list = ((r && r.sources) || []).slice();
      list.sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
      SRC_LIST.length = 0;
      Object.keys(SRC_LABEL).forEach(function (k) { delete SRC_LABEL[k]; });
      list.forEach(function (s) {
        SRC_LIST.push({ id: s.id, label: s.label, icon: s.icon || '' });
        SRC_LABEL[s.id] = s.label;
      });
      return SRC_LIST;
    }).catch(function () {
      SRC_LIST.length = 0;
      Object.keys(SRC_LABEL).forEach(function (k) { delete SRC_LABEL[k]; });
      return SRC_LIST;
    });
    return SRC_P;
  }
  loadSources();

  function srcLabelOf(id) { return SRC_LABEL[String(id || '')] || '在线'; }

  /** 播放器窗口标题：番名 + 第几集 + 【源名】。 */
  function onsrcPlayerTitle(o, ep, src) {
    return String((o && o.title) || '在线看') + ' 第 ' + ep + ' 集【' + src + '】';
  }

  var SWITCH = window.MHANIME_ONSRC_SWITCH({
    post: signedPost, toast: toast,
    srcLabelOf: srcLabelOf,
    playerTitle: onsrcPlayerTitle,
    paintLines: onsrcPaintLines,
    facts: osFacts,
    epN: osEpN,
    rebuildEps: rebuildEps,
    probeOf: osProbeOf,
    probeDrop: osProbeDrop,
    sources: function () { return SRC_LIST; }
  });

  /** 播一集。BT 只用于补缺集下载，播放一律走在线源。
   *
 * ★ （「不如直接分开 bt 和 age 的入口」）之后曾经
 *    有两颗按钮；不做 BT 边下边播，入口收回到一颗。 */
  function onsrcPlayEp(ui, o, st, ep, btn, want, tried, startSec) {
    tried = tried || {};
    var isRetry = Object.keys(tried).length > 0;
    if (btn && btn.classList && btn.classList.contains('busy') && !isRetry) return;
    /* 换播并发保护：连点第1集→第2集→第3集时立即作废前一次未落地请求，不被上一集 .busy 卡死。 */
    var mySeq = isRetry ? (st && st.openSeq ? st.openSeq : 1) : (st ? (st.openSeq = (st.openSeq || 0) + 1) : 1);
    /* 播放代际：只有用户显式发起的起播才算“新意图”；同一次意图内部的重试/补线共用同一代。 */
    var gen = isRetry ? (_playGen || 1) : (++_playGen);
    if (gen >= 4000000000) gen = (_playGen = (Math.floor(Date.now()) % 2000000000) + 1);
    var session = isRetry ? _sessionTok : (++_sessionTok);
    if (isRetry && _activeCtl && _activeCtl.signal && _activeCtl.signal.aborted) return;
    var ctl = null;
    if (isRetry && _activeCtl && _activeCtl.signal && !_activeCtl.signal.aborted) {
      ctl = _activeCtl;
    } else {
      if (!isRetry && _activeCtl) { try { _activeCtl.abort(); } catch (e) { } }
      ctl = (typeof AbortController === 'function') ? new AbortController() : null;
      if (ctl) _activeCtl = ctl;
    }
    function req(url, body, opts) {
      if (ctl && ctl.signal && ctl.signal.aborted) return Promise.reject(abortError());
      var o2 = opts ? Object.assign({}, opts) : {};
      if (ctl && ctl.signal) o2.signal = ctl.signal;
      return Object.keys(o2).length ? post(url, body, o2) : post(url, body);
    }
    function playerAlive() {
      var d = window.MHPLAYER;
      if (!d || typeof d.isOpen !== 'function') return true;
      return !!d.isOpen();
    }
    if (st) { st.playGen = gen; st.started = false; }
    if (!isRetry && ui && ui.epEl) {
      Array.prototype.forEach.call(ui.epEl.querySelectorAll('.eprow.busy'), function (el) {
        if (el !== btn) {
          el.classList.remove('busy');
          var s0 = el.querySelector('.epplay');
          if (s0 && s0._origHtml) s0.innerHTML = s0._origHtml;
        }
      });
    }
    if (st) {
      st.manualBusy = false;
      st.autoBusy = false;
      st.swSeq = (st.swSeq || 0) + 1;
      if (st.failT) { clearTimeout(st.failT); st.failT = 0; }
      if (st.epCtrl) { st.epCtrl.destroy(); st.epCtrl = null; }
      if (st.pfTimer) { clearTimeout(st.pfTimer); st.pfTimer = 0; }
    }
    /* 没显式给起播秒数时，若这一集有未看完的断点（>5 秒），自动从断点续播。 */
    var start = Number(startSec);
    if (!(start >= 0)) {
      start = 0;
      var ow = (typeof window.MH_ANIME_ONLINE_WATCH === 'function')
        ? window.MH_ANIME_ONLINE_WATCH((o && o.title) || (st && st.title) || '') : null;
      var epRec = ow && ow.eps && ow.eps[String(ep)];
      if (epRec && !epRec.done && Number(epRec.pos) > 5) {
        start = Math.floor(Number(epRec.pos));
      } else if (ow && Number(ow.ep) === Number(ep) && !ow.done && Number(ow.pos) > 5) {
        start = Math.floor(Number(ow.pos));
      }
    }
    var slot = btn ? (btn.querySelector('.epplay') || btn) : null;
    var html = slot ? (slot._origHtml || (slot._origHtml = slot.innerHTML)) : '';
    var t0 = Date.now();
    if (btn && btn.classList) btn.classList.add('busy');
    if (slot) slot.textContent = '准备中…';
    ui.msgEl.hidden = true;
    /* 面板先就位（详情卡往左让位 + 视频子窗挂好），解析可以同时跑 ——
       两件事并行，用户少等那 300ms 的布局动画。 */
    var dock = window.MHPLAYER;
    if (dock && dock.clearFail) dock.clearFail();
    var dockP = dock ? dock.ensure() : Promise.resolve();
    function restoreBtn() {
      if (btn && btn.isConnected) btn.classList.remove('busy');
      if (slot && slot.isConnected && html) slot.innerHTML = html;
    }
    /* 代际失配：整次起播作废，不碰 UI 状态条（那是新意图的地盘）。 */
    function stale() {
      return gen !== _playGen || session !== _sessionTok
        || !!(st && st.openSeq !== mySeq) || !!(st && st.halted)
        || !!(ctl && ctl.signal && ctl.signal.aborted);
    }
    function bail() { if (!st || st.openSeq !== mySeq) restoreBtn(); }
    function sayBusy(txt) {
      if (stale() || !ui || !ui.msgEl) return;
      ui.msgEl.className = 'osmsgtxt busy';
      ui.msgEl.textContent = txt;
      ui.msgEl.hidden = false;
    }
    function failAll(e2) {
      if (isAbortErr(e2) || stale()) { bail(); return; }
      ui.msgEl.className = 'osmsgtxt bad';
      ui.msgEl.textContent = '没播成：' + ((e2 && e2.message) || e2);
      ui.msgEl.hidden = false;
      onsrcAskSwitch(o, st, ep, (e2 && e2.message) || '换过的源都不行', ui);
      restoreBtn();
    }

    /* ---------- 受控并行预解析 ---------- */
    /* 收集窗口：首个成功返回后最多再等 settleMs，且从发起起不超过 totalMs；单个 probe 有客户端超时保护。 */
    function raceProbe(cands, srcOverride, sidOverride) {
      return new Promise(function (resolve) {
        var results = [], firstOkAt = 0, done = false, timers = [];
        var startedAt = Date.now();
        function finish() {
          if (done) return;
          done = true;
          timers.forEach(clearTimeout);
          resolve(results);
        }
        timers.push(setTimeout(finish, TIMING.probeTotalMs));
        function maybeStartSettle() {
          if (firstOkAt) return;
          firstOkAt = Date.now();
          var remain = TIMING.probeTotalMs - (Date.now() - startedAt);
          timers.push(setTimeout(finish, Math.min(TIMING.probeSettleMs, Math.max(0, remain))));
        }
        cands.forEach(function (L, i) {
          var settled = false, guard;
          guard = setTimeout(function () {
            if (settled) return; settled = true;
            results.push({ line: L.line, order: i, ok: false, error: 'timeout' });
          }, TIMING.probeClientMs);
          timers.push(guard);
          req('/api/anime/onsrc/play', {
            sid: sidOverride || o.sid, line: L.line, ep: ep, source: srcOverride || st.src || '',
            gen: gen, probeOnly: true
          }).then(function (r) {
            if (settled) return; settled = true;
            clearTimeout(guard);
            if (done) return;
            var ok = !!(r && r.ok !== false && !isStale(r));
            results.push({
              line: L.line, order: i, ok: ok,
              height: ok ? (Number(r.height) || 0) : 0,
              error: ok ? '' : ((r && r.error) || '解析失败')
            });
            if (ok) maybeStartSettle();
          }, function (e) {
            if (settled) return; settled = true;
            clearTimeout(guard);
            if (done) return;
            results.push({ line: L.line, order: i, ok: false, error: (e && e.message) || String(e) });
          });
        });
      });
    }
    /* 按实际 height 降序（>0 才算，未知排后）→ 原偏好顺序升序 挑最优可播项。 */
    function pickWinner(results) {
      var oks = results.filter(function (r) { return r.ok; });
      if (!oks.length) return null;
      oks.sort(function (a, b) {
        var ha = a.height > 0 ? a.height : -1, hb = b.height > 0 ? b.height : -1;
        if (hb !== ha) return hb - ha;
        return a.order - b.order;
      });
      return oks[0];
    }

    /* ---------- 正式打开一条已选定线路 ---------- */
    function openLine(L, formal) {
      if (stale()) return Promise.resolve(null);
      if (st && L.line !== st.cur) { st.cur = L.line; onsrcPaintLines(ui, st); }
      var adsNow = null;
      var pfKey = o.sid + '|' + ep;
      var pf = PREFETCH[pfKey];
      var playP;
      if (pf && pf.line === L.line && Date.now() - pf.at < pfMaxAge(pf.expiresIn) && Date.now() < pfExpiresAt(pf)) {
        delete PREFETCH[pfKey];
        playP = Promise.resolve({ ok: true, token: pf.token, ads: pf.ads });
      } else {
        var body = { sid: o.sid, line: L.line, ep: ep, source: st.src || '', gen: gen };
        if (formal) body.probeOnly = false;
        playP = req('/api/anime/onsrc/play', body);
      }
      return playP.then(function (r) {
        if (stale() || isStale(r)) return null;
        if (!r || r.ok === false) throw new Error((r && r.error) || '解析失败');
        adsNow = (r && r.ads) || null;
        return dockP.then(function () {
          if (stale() || !playerAlive()) return null;
          return req('/api/anime/onsrc/open', {
            token: r.token,
            title: onsrcPlayerTitle(o, ep, o.srcLabel || srcLabelOf(o.src || o.source)),
            start: start > 0 ? start : 0
          });
        });
      }).then(function (r2) {
        if (!r2 || stale() || isStale(r2) || !playerAlive()) return null;
        if (r2.ok === false) throw new Error(r2.error || '播放器没打开');
        return onOpened(r2, L.line, adsNow);
      });
    }

    /* /open 成功后的统一收尾（原内联逻辑原样搬过来）。 */
    function onOpened(r2, lineAt, adsNow) {
      if (stale() || !playerAlive()) return null;
      if (dock && dock.beginMediaSwitch) dock.beginMediaSwitch();
      if (st) { st.started = true; st.cur = lineAt; }
      st.last = ep;
      LAST_ONSR = { ui: ui, o: o, st: st, ep: ep };
      if (o && o.title && ep > 0) {
        var oPayload = {
          name: o.title, ep: ep, label: '第 ' + ep + ' 集',
          pos: 0, duration: 0, done: false,
          count: (st.eps && st.eps.length) || 0,
          cover: o.cover || '', sid: o.sid || '', source: st.src || o.src || '',
          year: o.year || '', subject: o.subject || '',
          kind: o.kind || '', status: o.status || '',
          desc: o.desc || '', dir: o.dir || '',
          sessionSeq: (dock && dock.sessionSeq) ? dock.sessionSeq() : 0,
          clientUpdatedAt: new Date().toISOString(),
          seek: false, seekTarget: 0
        };
        req('/api/anime/progress', oPayload).then(function (pr) {
          if (stale() || !playerAlive()) return;
          var detail = Object.assign({}, oPayload, pr || {});
          try { window.dispatchEvent(new CustomEvent('mh:anime-progress', { detail: detail })); } catch (e) { }
          if (!(st && st.halted)) onsrcPaintLines(ui, st);
        }).catch(function () { });
      }
      onsrcPaintLines(ui, st);
      var secs = ((Date.now() - t0) / 1000).toFixed(1);
      var cp = st.probe[st.cur] || {};
      ui.msgEl.className = 'osmsgtxt ok';
      ui.msgEl.textContent = '正在播 · 在线源（' + (o.srcLabel || srcLabelOf(o.src || o.source)) + '）'
        + (cp.height ? ' · ' + cp.height + 'p' : '')
        + (adsNow ? (adsNow.n ? ' · 已剔广告 ' + adsNow.secs + ' 秒' : ' · 无广告') : '');
      ui.msgEl.hidden = false;
      if (dock && dock.setOnsrc) dock.setOnsrc(SWITCH.onsrcCtx(ui, o, ep, st));
      if (dock && dock.kickTick) dock.kickTick();
      SWITCH.armFail(ui, o, ep, st, dock);
      /* 当前集起播后延后 5 秒静默预取下一集解析缓存，不和本集抢带宽，换播近乎秒开。 */
      if (st && !st.halted) {
        st.pfTimer = setTimeout(function () {
          if (st.halted || st.openSeq !== mySeq) return;
          var nextEp = Number(ep) + 1;
          if (st.eps && st.eps.some(function (x) { return Number(x.no) === nextEp; })) {
            post('/api/anime/onsrc/warm', {
              sid: o.sid, line: st.cur, ep: nextEp, source: st.src || ''
            }).catch(function () { });
          }
        }, 5000);
      }
      if (!(r2 && r2.embedded === true)) {
        toast('已交给 ' + ((r2 && r2.used) || '本机播放器') + '：' + (o.title || '')
          + ' 第 ' + ep + ' 集（' + secs + ' 秒）', 4200);
      }
    }

    /* 这一集在当前源里尚未试过的候选线路（保持 st.lines 偏好顺序）。 */
    function candidates(triedMap) {
      var out = [];
      (st.lines || []).forEach(function (L) {
        if (triedMap[L.line]) return;
        if (!(L.eps || []).some(function (e) { return e.no === ep; })) return;
        out.push(L);
      });
      return out;
    }

    /* 给 /auto 的候选线路做受控并行 probe，按 height 选冠军。 */
    function probeStartup(candLines, rAuto) {
      if (stale()) return Promise.resolve(null);
      var cands = (candLines || []).filter(function (L) {
        return !(L.eps && L.eps.length) || L.eps.some(function (e) { return e.no === ep; });
      }).slice(0, TIMING.probeCount);
      if (!cands.length) return Promise.resolve(null);
      return raceProbe(cands, (rAuto && rAuto.source) || '', (rAuto && rAuto.sid) || '').then(function (results) {
        if (stale()) return null;
        var win = pickWinner(results);
        if (!win) return null;
        return (candLines || []).filter(function (x) { return x.line === win.line; })[0] || { line: win.line };
      });
    }

    /* 跨源接力：本次 gen 尚未成功起播时，不因一次 /auto 被拍回（auto_blocked / all_failed /
       timeout）就干耗或放弃 —— 在预算内多轮请求 /auto（带 gen / startup / 已试 source 排除），
       每轮成功后 autoSwitch 内部已按原路径 applySwitch + /open；open 失败也继续下一轮。 */
    function relayStartup(seedErr) {
      var tStart = Date.now();
      var exclude = [];
      var curSrc = (st && st.src) || (o && o.source) || '';
      if (curSrc) exclude.push(curSrc);
      var lastErr = seedErr || new Error('没有可用的备用源');
      var round = 0;
      function step() {
        if (stale()) { bail(); return Promise.resolve(null); }
        if (round >= TIMING.relayRounds || (Date.now() - tStart) >= TIMING.relayBudgetMs) {
          return Promise.reject(lastErr);
        }
        round++;
        sayBusy('正在尝试其他源…');
        return SWITCH.autoSwitch(ui, o, ep, st, lastErr, {
          startup: true, gen: gen, exclude: exclude.slice(), probe: probeStartup
        }).then(function (r) {
          if (r && !stale()) return r;
          if (stale()) return null;
          lastErr = new Error('换源没有打开播放器');
          return pauseAndRetry();
        }, function (e) {
          if (stale() || isStale(e)) { bail(); return null; }
          lastErr = e || lastErr;
          var triedSrcList = (e && e.exclude) || [];
          if (Array.isArray(triedSrcList)) triedSrcList.forEach(function (s) {
            var k = (s && typeof s === 'object') ? (s.source || s.id || s.key) : s;
            k = (typeof k === 'string') ? k.trim() : '';
            if (k && exclude.indexOf(k) < 0) exclude.push(k);
          });
          var triedSrc = (e && e.source) || '';
          if (triedSrc && exclude.indexOf(triedSrc) < 0) exclude.push(triedSrc);
          var nowSrc = (st && st.src) || (o && o.source) || '';
          if (nowSrc && exclude.indexOf(nowSrc) < 0) exclude.push(nowSrc);
          /* auto_blocked 的冷却类原因（如“起播接力间隔太短 2 秒”）等更久一点，避免空转烧满轮次。 */
          var wait = TIMING.relayGapMs;
          if (e && e.code === 'auto_blocked' && TIMING.relayGapMs >= 100) {
            var m = /(\d+(?:\.\d+)?)\s*秒/.exec(String(e.message || ''));
            if (m && Number(m[1]) > 0) wait = Math.min(Number(m[1]) * 1000, 3000);
          }
          return pauseAndRetry(wait);
        });
      }
      function pauseAndRetry(wait) {
        if (stale()) { bail(); return null; }
        var remain = TIMING.relayBudgetMs - (Date.now() - tStart);
        if (remain <= 0) return Promise.reject(lastErr);
        var w = Number(wait);
        if (!(w >= 0)) w = TIMING.relayGapMs;
        return sleep(Math.min(w, remain)).then(step);
      }
      return step();
    }

    /* 同源还有没试过的候选线路就隔一小拍补下一条；返回是否已安排补线。 */
    function retryIfRemain() {
      if (!candidates(tried).length) return false;
      setTimeout(function () {
        if (stale()) { bail(); return; }
        onsrcPlayEp(ui, o, st, ep, btn, '', tried, start);
      }, TIMING.retryGapMs);
      return true;
    }

    /* 打开某一条已选定线路；失败则同源补下一条，全部试完转跨源接力。 */
    function runOne(L, formal) {
      if (stale()) { bail(); return; }
      openLine(L, formal).then(function (res) {
        if (res === null) return;
        restoreBtn();
      }, function (e) {
        if (isAbortErr(e) || stale()) { bail(); return; }
        st.probe[L.line] = { state: 'bad', reason: (e && e.message) || String(e) };
        tried[L.line] = 1;
        if (retryIfRemain()) return;
        /* 同源候选全灭：起播期走五源自动接力；已起播则沿用原有播放中 autoSwitch。 */
        if (st && st.started) {
          SWITCH.autoSwitch(ui, o, ep, st, e).catch(failAll);
          return;
        }
        relayStartup(e).catch(failAll);
      });
    }

    function viaAge() {
      if (stale()) { bail(); return; }
      var L = onsrcPickLine(st, ep, want, tried);
      if (!L) { relayStartup(null).catch(failAll); return; }
      /* 手动指定 want：先直接尊重试 want，不并行抢别的线。 */
      if (want && L.line === Number(want)) { runOne(L, false); return; }
      var cands = candidates(tried);
      if (cands.length <= 1) { runOne(cands[0] || L, false); return; }
      if (cands.length > TIMING.probeCount) cands = cands.slice(0, TIMING.probeCount);
      /* 并行预热：只发不依赖 token 的 /warm HTTP 流预热，与 probe 同一时刻发起、失败静默。
         不再调宿主 mh_player_warm（旧实现后台建 libmpv 句柄会卡死并占锁，拖垮 /open）。 */
      if (st.cur && o.sid) {
        req('/api/anime/onsrc/warm', { sid: o.sid, line: st.cur, ep: ep, source: st.src || '' }).catch(function () { });
      }
      raceProbe(cands).then(function (results) {
        if (stale()) { bail(); return; }
        var win = pickWinner(results);
        if (win) {
          var byNo = (st.lines || []).filter(function (x) { return x.line === win.line; })[0];
          if (win.height > 0 && byNo && st.probe) {
            st.probe[byNo.line] = {
              state: 'ok', reason: '可播', height: win.height,
              ads: (st.probe[byNo.line] && st.probe[byNo.line].ads) || null
            };
            onsrcPaintLines(ui, st);
          }
          if (byNo && !tried[byNo.line]) { runOne(byNo, true); return; }
        }
        /* 窗口内没有任何成功项：标 bad 记 tried，剩余候选补一轮，没有就转跨源接力。 */
        results.forEach(function (r) {
          if (!r.ok && !tried[r.line]) {
            tried[r.line] = 1;
            if (st.probe) st.probe[r.line] = { state: 'bad', reason: r.error || '解析失败' };
          }
        });
        if (retryIfRemain()) return;
        relayStartup(new Error((results[0] && results[0].error) || '这一集的线路都不通')).catch(failAll);
      });
    }

    viaAge();
  }

  /* 片尾前 3 分钟：只解析下一集，不打开播放器。切集时直接用现成 token。 */
  function prefetchNext() {
    var s = LAST_ONSR;
    if (!s || !s.ui || !s.ui.epEl) return;
    var next = Number(s.ep) + 1;
    if (!(next > 0)) return;
    if (!s.ui.epEl.querySelector('[data-ep="' + next + '"]')) return;
    var key = s.o.sid + '|' + next;
    if (PREFETCH[key]) return;
    var L = onsrcPickLine(s.st, next, '', {});
    if (!L) return;
    post('/api/anime/onsrc/play', { sid: s.o.sid, line: L.line, ep: next, source: s.st.src || '' })
      .then(function (r) {
        if (!r || r.ok === false || !r.token) return;
        var now = Date.now(), keys = Object.keys(PREFETCH);
        keys.forEach(function (k) { if (now >= pfExpiresAt(PREFETCH[k])) delete PREFETCH[k]; });
        keys = Object.keys(PREFETCH);
        if (keys.length >= 12) delete PREFETCH[keys[0]];
        PREFETCH[key] = {
          token: r.token, line: L.line, ads: r.ads || null, at: now,
          expiresIn: r.expiresIn, exp: now + pfMaxAge(r.expiresIn)
        };
      })
      .catch(function () { });
  }
  window.addEventListener('mhplayer:near-end', function () {
    try { prefetchNext(); } catch (e) { }
  });

  return {
    SWITCH: SWITCH,
    srcLabelOf: srcLabelOf,
    onsrcPlayEp: onsrcPlayEp,
    pfMaxAge: pfMaxAge,
    pfExpiresAt: pfExpiresAt
  };
};
