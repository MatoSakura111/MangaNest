/** 播放器子模块：mini.js（从 player-dock.js 拆分）。
 *  画中画小窗：切标签时把停靠的播放器缩成 320×180 悬浮小窗，切回原标签再还原。
 *  拖动契约：pointermove 用 rAF 合帧，每帧先搬 DOM 壳、再立刻 watchStart + layoutOnce
 *  把页面洞与宿主视频窗同步到同一矩形（watchLoop 450ms 无位移会停，不能等它自己醒）。 */
window.MHPD_MINI = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$;

  /* ------------------------------------------------------- 小窗设置与 UI */
  function syncMiniUi() {
    var b = $('pdMiniAuto');
    if (b) {
      b.classList.toggle('on', !!S.pdMiniCfg);
      b.title = S.pdMiniCfg ? '切标签使用小窗：开' : '切标签使用小窗：关';
      b.setAttribute('aria-label', b.title);
    }
    var sw = $('pdMiniSw');
    if (sw && sw.checked !== !!S.pdMiniCfg) sw.checked = !!S.pdMiniCfg;
  }
  function miniCfgLoad() {
    S.pdMiniCfg = true;
    return (window.MHCFG ? MHCFG.get() : C.getJSON('/api/config')).then(function (r) {
      var c = (r && r.config) || {};
      S.pdMiniCfg = c.pdMini !== false;
      S.pdPeekDefault = c.pdPeekDefault !== false;
      syncMiniUi();
    }).catch(function () { syncMiniUi(); });
  }
  function setMiniCfg(on) {
    S.pdMiniCfg = !!on;
    syncMiniUi();
    if (document && document.dispatchEvent && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('mh-pd-mini', { detail: { on: S.pdMiniCfg } }));
    }
    C.postJSON('/api/config', { pdMini: S.pdMiniCfg }).catch(function (e) {
      if (typeof toast === 'function') toast('保存小窗设置失败：' + ((e && e.message) || e));
    });
    if (!S.pdMiniCfg && S.mini) restoreMiniToTab();
  }
  function onMiniCfgEvt(ev) {
    var on = !(ev && ev.detail && ev.detail.on === false);
    var changed = (S.pdMiniCfg !== on);
    S.pdMiniCfg = on;
    syncMiniUi();
    if (changed && !on && S.mini) restoreMiniToTab();
  }

  /* ------------------------------------------------------------ 几何与位置 */
  var MINI_W = 320, MINI_H = 180;
  var MINI_MIN_W = 160, MINI_MIN_H = 90;
  /* 拖边缩放上限：宽高都 ≤ 屏宽/5、屏高/5（锁 16:9，取更紧的一边）；
     小屏上至少保留默认 320×180，否则默认尺寸本身会超出上限。 */
  function miniMaxW() {
    var vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    var byW = vw / 5;
    var byH = (vh / 5) * (MINI_W / MINI_H);
    return Math.max(MINI_W, Math.min(byW, byH));
  }
  function clampMini(left, top, w, h) {
    var vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    var bw = w || MINI_W, bh = h || MINI_H;
    var maxL = Math.max(8, vw - bw - 8), maxT = Math.max(8, vh - bh - 8);
    return { left: Math.max(8, Math.min(maxL, Math.round(left))), top: Math.max(8, Math.min(maxT, Math.round(top))) };
  }
  /* 位置不跨重启记忆：每次缩成小窗都用默认位置（右下留 20px）。 */
  function miniSavedPos() {
    return { left: (window.innerWidth || 1280) - MINI_W - 20, top: (window.innerHeight || 720) - MINI_H - 20 };
  }
  function placeMini(host, left, top) {
    var bw = parseFloat(host.style.width) || MINI_W;
    var bh = parseFloat(host.style.height) || MINI_H;
    var p = clampMini(left, top, bw, bh);
    host.style.left = p.left + 'px';
    host.style.top = p.top + 'px';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
  }
  /** 同一帧把洞和原生视频窗对到新位置：watchStart 保活 450ms 跟随，layoutOnce 立即落这一帧。 */
  function syncMiniFrame() {
    C.watchStart();
    C.layoutOnce();
  }

  /* ------------------------------------------------------------ 小窗宿主与拖动 */
  function ensureMiniHost() {
    var box = $('pdMini');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'pdMini';
    box.className = 'pdmini';
    box.hidden = true;
    box.innerHTML =
      '<div class="pdmini-grip" id="pdMiniGrip" aria-hidden="true"></div>'
      + '<div class="pdmini-stage" id="pdMiniStage"></div>'
      + '<div class="pdmini-ctl">'
      + '<button class="pdmini-btn" id="pdMiniPlay" type="button" title="播放 / 暂停" aria-label="播放/暂停">' + ICON.play + '</button>'
      + '<button class="pdmini-btn" id="pdMiniAuto" type="button" title="切标签使用小窗" aria-label="切标签使用小窗">' + ICON.pip + '</button>'
      + '<button class="pdmini-btn" id="pdMiniRestore" type="button" title="还原到原页面（Esc）" aria-label="还原到原页面">' + ICON.restore + '</button>'
      + '<button class="pdmini-btn close" id="pdMiniClose" type="button" title="关闭播放器" aria-label="关闭播放器">' + ICON.close + '</button>'
      + '</div>'
      + '<div class="pdmini-rs" id="pdMiniRs" aria-hidden="true"></div>';
    document.body.appendChild(box);
    $('pdMiniPlay').onclick = function (ev) {
      if (ev) ev.stopPropagation();
      C.clickDrop();
      C.host('mh_player_cmd', 'toggle').catch(function () { });
    };
    $('pdMiniAuto').onclick = function (ev) { if (ev) ev.stopPropagation(); setMiniCfg(!S.pdMiniCfg); };
    $('pdMiniRestore').onclick = function (ev) { if (ev) ev.stopPropagation(); restoreMiniToTab(); };
    $('pdMiniClose').onclick = function (ev) { if (ev) ev.stopPropagation(); C.close(); };
    var grip = $('pdMiniGrip'), drag = null, dragRaf = 0;
    /* 拖动用 transform 合帧：pointermove 只记坐标，rAF 里一次写 transform + 同帧同步洞/宿主。 */
    function dragFrame() {
      dragRaf = 0;
      if (!drag) return;
      box.style.transform = 'translate3d(' + (drag.x - drag.baseL) + 'px,' + (drag.y - drag.baseT) + 'px,0)';
      syncMiniFrame();
    }
    grip.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      var r = box.getBoundingClientRect();
      drag = {
        id: ev.pointerId,
        offX: ev.clientX - r.left, offY: ev.clientY - r.top,
        baseL: r.left, baseT: r.top,
        w: r.width || MINI_W, h: r.height || MINI_H,
        x: r.left, y: r.top
      };
      try { grip.setPointerCapture(ev.pointerId); } catch (e) { }
    });
    grip.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var p = clampMini(ev.clientX - drag.offX, ev.clientY - drag.offY, drag.w, drag.h);
      drag.x = p.left; drag.y = p.top;
      if (!dragRaf) dragRaf = requestAnimationFrame(dragFrame);
    });
    function endDrag(ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var d = drag;
      drag = null;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      box.style.transform = '';
      placeMini(box, d.x, d.y);
      syncMiniFrame();
    }
    grip.addEventListener('pointerup', endDrag);
    grip.addEventListener('pointercancel', endDrag);

    /* 右下角热区拖边缩放：锁 16:9，最小 160×90，最大宽 ≤ 屏宽/5 且高 ≤ 屏高/5；
       每帧 rAF 合帧改宽高并同帧同步洞/宿主视频窗；松手不记忆尺寸（下次仍 320×180）。 */
    var rs = $('pdMiniRs'), rsDrag = null, rsRaf = 0;
    function resizeFrame() {
      rsRaf = 0;
      if (!rsDrag) return;
      box.style.width = rsDrag.w + 'px';
      box.style.height = rsDrag.h + 'px';
      placeMini(box, rsDrag.left, rsDrag.top);
      syncMiniFrame();
    }
    if (rs) {
      rs.addEventListener('pointerdown', function (ev) {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        var r = box.getBoundingClientRect();
        rsDrag = {
          id: ev.pointerId, sx: ev.clientX, sy: ev.clientY,
          w: r.width || MINI_W, h: r.height || MINI_H,
          left: r.left, top: r.top
        };
        try { rs.setPointerCapture(ev.pointerId); } catch (e) { }
      });
      rs.addEventListener('pointermove', function (ev) {
        if (!rsDrag || ev.pointerId !== rsDrag.id) return;
        var k = MINI_W / MINI_H;
        var dx = ev.clientX - rsDrag.sx, dy = ev.clientY - rsDrag.sy;
        /* 沿 16:9 对角线投影位移，横/竖拖都按比例缩放。 */
        var nw = rsDrag.w + (dx + dy * k) / 2;
        nw = Math.max(MINI_MIN_W, Math.min(miniMaxW(), nw));
        rsDrag.w = Math.round(nw);
        rsDrag.h = Math.max(MINI_MIN_H, Math.round(rsDrag.w * MINI_H / MINI_W));
        if (!rsRaf) rsRaf = requestAnimationFrame(resizeFrame);
      });
      function endResize(ev) {
        if (!rsDrag || ev.pointerId !== rsDrag.id) return;
        var d = rsDrag;
        rsDrag = null;
        if (rsRaf) { cancelAnimationFrame(rsRaf); rsRaf = 0; }
        box.style.width = d.w + 'px';
        box.style.height = d.h + 'px';
        placeMini(box, d.left, d.top);
        syncMiniFrame();
      }
      rs.addEventListener('pointerup', endResize);
      rs.addEventListener('pointercancel', endResize);
    }
    if (!window.__mhPdMiniResize) {
      window.__mhPdMiniResize = true;
      window.addEventListener('resize', function () {
        if (!S.mini) return;
        var h = $('pdMini');
        if (!h) return;
        var r = h.getBoundingClientRect();
        placeMini(h, r.left, r.top);
        syncMiniFrame();
      });
    }
    return box;
  }
  function shrinkToMini(tab) {
    if (!S.open || !S.root || S.mini) return false;
    var host = ensureMiniHost();
    var stage = $('pdMiniStage');
    if (!stage) return false;
    S.mini = true;
    S.miniTab = tab || (document.body && document.body.dataset && document.body.dataset.tab) || '';
    var dp = miniSavedPos();
    /* 每次缩成小窗都回到默认 320×180，不沿用上次拖边缩放的尺寸。 */
    host.style.width = '';
    host.style.height = '';
    placeMini(host, dp.left, dp.top);
    host.hidden = false;
    stage.appendChild(S.root);
    C.syncLayer();
    syncMiniUi();
    C.watchStart();
    C.settle();
    if (window.requestAnimationFrame) requestAnimationFrame(function () { C.settle(); });
    return true;
  }
  function finishRestoreMini() {
    if (!S.mini) return false;
    var host = $('pdMini');
    var wrap = S.wrap;
    S.mini = false;
    if (host) { host.hidden = true; host.classList.remove('on'); }
    if (wrap && S.root) wrap.appendChild(S.root);
    C.syncLayer();
    C.watchStart();
    C.settle();
    if (window.requestAnimationFrame) requestAnimationFrame(function () { C.settle(); });
    return true;
  }
  function restoreMiniToTab() {
    if (!S.mini) return false;
    var tab = S.miniTab || (document.body && document.body.dataset && document.body.dataset.tab) || '';
    var cur = (typeof currentTab === 'function' ? currentTab() : '') || (document.body && document.body.dataset && document.body.dataset.tab) || '';
    if (cur !== tab && typeof gotoTab === 'function') { gotoTab(tab, { animate: false, keepPlayer: true }); return true; }
    return finishRestoreMini();
  }
  function onTabLeave(from, to) {
    if (!S.open || !to || from === to) return;
    if (S.mini) return;
    if (S.full) { C.close(); return; }
    if ((S.hostKind === 'detail' || S.hostKind === 'finder') && S.pdMiniCfg && !S.cardClosed) {
      if (shrinkToMini(from)) return;
    }
    C.close();
  }
  function onTabEnter(name) {
    if (S.mini && name === S.miniTab) finishRestoreMini();
    syncMiniUi();
  }

  return {
    syncMiniUi: syncMiniUi,
    miniCfgLoad: miniCfgLoad,
    setMiniCfg: setMiniCfg,
    onMiniCfgEvt: onMiniCfgEvt,
    ensureMiniHost: ensureMiniHost,
    shrinkToMini: shrinkToMini,
    finishRestoreMini: finishRestoreMini,
    restoreMiniToTab: restoreMiniToTab,
    onTabLeave: onTabLeave,
    onTabEnter: onTabEnter,
    placeMini: placeMini,
    clampMini: clampMini,
    miniMaxW: miniMaxW
  };
};
