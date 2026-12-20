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
      post: post, toast: toast,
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

      function viaAge() {
        var L = onsrcPickLine(st, ep, want, tried);
        if (!L) {
          if (st && st.openSeq !== mySeq) { restoreBtn(); return; }
          ui.msgEl.className = 'osmsgtxt bad';
          ui.msgEl.textContent = '这一集试过的线路都不通 —— 换一集，或者走下载那条路';
          ui.msgEl.hidden = false;
          restoreBtn();
          return;
        }
        if (L.line !== st.cur) { st.cur = L.line; onsrcPaintLines(ui, st); }
        var adsNow = null;
        /* 片尾前或稳播预取过的直接用现成 token，不再等解析；过期或失败会走 catch 换线重试。 */
        var pfKey = o.sid + '|' + ep;
        var pf = PREFETCH[pfKey];
        var playP;
        if (pf && pf.line === L.line && Date.now() - pf.at < 8 * 60 * 1000) {
          delete PREFETCH[pfKey];
          playP = Promise.resolve({ ok: true, token: pf.token, ads: pf.ads });
        } else {
          playP = post('/api/anime/onsrc/play', { sid: o.sid, line: L.line, ep: ep, source: st.src || '' });
        }
        playP
          .then(function (r) {
            if (st && st.openSeq !== mySeq) return null;
            if (!r || r.ok === false) throw new Error((r && r.error) || '解析失败');
            adsNow = (r && r.ads) || null;
            return dockP.then(function () {
              if (st && st.openSeq !== mySeq) return null;
              return post('/api/anime/onsrc/open', {
                token: r.token,
                title: onsrcPlayerTitle(o, ep, o.srcLabel || srcLabelOf(o.src || o.source)),
                start: start > 0 ? start : 0
              });
            });
          })
          .then(function (r2) {
            if (!r2 || (st && st.openSeq !== mySeq)) return;
            if (r2.ok === false) throw new Error(r2.error || '播放器没打开');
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
                desc: o.desc || '', dir: o.dir || ''
              };
              post('/api/anime/progress', oPayload).then(function (pr) {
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
          })
          .catch(function (e) {
            if (st && st.openSeq !== mySeq) return;
            st.probe[L.line] = { state: 'bad', reason: (e && e.message) || String(e) };
            tried[L.line] = 1;
            if (Object.keys(tried).length < 3) {
              setTimeout(function () {
                if (st && st.openSeq !== mySeq) return;
                onsrcPlayEp(ui, o, st, ep, btn, '', tried, start);
              }, 40);
              return;
            }
            SWITCH.autoSwitch(ui, o, ep, st, e).catch(function (e2) {
              if (st && st.openSeq !== mySeq) return;
              ui.msgEl.className = 'osmsgtxt bad';
              ui.msgEl.textContent = '没播成：' + ((e2 && e2.message) || e2);
              ui.msgEl.hidden = false;
              onsrcAskSwitch(o, st, ep, (e2 && e2.message) || '换过的源都不行', ui);
            });
          })
          .then(function () {
            restoreBtn();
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
          keys.forEach(function (k) { if (now - PREFETCH[k].at >= 8 * 60 * 1000) delete PREFETCH[k]; });
          keys = Object.keys(PREFETCH);
          if (keys.length >= 12) delete PREFETCH[keys[0]];
          PREFETCH[key] = { token: r.token, line: L.line, ads: r.ads || null, at: now };
        })
        .catch(function () { });
    }
    window.addEventListener('mhplayer:near-end', function () {
      try { prefetchNext(); } catch (e) { }
    });

  return {
    SWITCH: SWITCH,
    srcLabelOf: srcLabelOf,
    onsrcPlayEp: onsrcPlayEp
  };
};
