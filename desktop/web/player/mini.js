/** 播放器子模块：mini.js（从 player-dock.js 拆分）。
 *  切标签小窗：宿主独立 owned 小窗（/mini.html）承载视频与控件，主窗不搬 .pdock、
 *  不挖整页洞。本模块只维护 S.mini/miniTab、下发宿主命令并同步设置开关。 */
window.MHPD_MINI = function (C) {
  'use strict';
  var S = C.S, $ = C.$;

  function host(name, arg) {
    var p;
    try { p = arg === undefined ? C.host(name) : C.host(name, arg); } catch (e) { return Promise.resolve(null); }
    return Promise.resolve(p).catch(function () { return null; });
  }

  /* ------------------------------------------------------- 小窗设置与 UI */
  function syncMiniUi() {
    var sw = $('pdMiniSw');
    if (sw && sw.checked !== !!S.pdMiniCfg) sw.checked = !!S.pdMiniCfg;
    if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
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
    if (!S.pdMiniCfg && S.mini) exitMiniHere();
  }
  function onMiniCfgEvt(ev) {
    var on = !(ev && ev.detail && ev.detail.on === false);
    var changed = (S.pdMiniCfg !== on);
    S.pdMiniCfg = on;
    syncMiniUi();
    if (changed && !on && S.mini) exitMiniHere();
  }

  /* ------------------------------------------------------------ 小窗显隐 */
  var lastVisible = null;
  /** 主窗进入阅读器/宿主全屏（body.shell-full）时隐藏小窗；仅 S.mini 时发宿主命令。 */
  function syncMiniVisible() {
    if (!S.mini) { lastVisible = null; return; }
    var hide = !!(document.body && document.body.classList && document.body.classList.contains('shell-full'));
    var on = !hide;
    if (on === lastVisible) return;
    lastVisible = on;
    host('mh_player_mini_visible', on);
  }
  if (typeof MutationObserver === 'function' && document.body) {
    var obs = new MutationObserver(function () { if (S.mini) syncMiniVisible(); });
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  /* ------------------------------------------------------------ 缩/还原 */
  function shrinkToMini(tab) {
    if (!S.open || S.mini) return false;
    S.mini = true;
    S.miniTab = tab || (document.body && document.body.dataset && document.body.dataset.tab) || '';
    lastVisible = null;
    host('mh_player_mini_enter', { w: 320, h: 180 });
    C.syncLayer();
    syncMiniUi();
    syncMiniVisible();
    C.settle();
    return true;
  }
  function finishRestoreMini() {
    if (!S.mini) return false;
    S.mini = false;
    lastVisible = null;
    host('mh_player_mini_leave');
    C.syncLayer();
    syncMiniUi();
    C.settle();
    return true;
  }
  function curTabName() {
    return (document.body && document.body.dataset && document.body.dataset.tab) || '';
  }
  function restoreMiniToTab() {
    if (!S.mini) return false;
    var tab = S.miniTab || curTabName();
    var cur = curTabName();
    if (cur !== tab && typeof gotoTab === 'function') { gotoTab(tab, { animate: false, keepPlayer: true }); return true; }
    return finishRestoreMini();
  }
  /* 关 pdMini 退出小窗只恢复播放显示、移动播放器容器节点，绝不 gotoTab 改当前主标签。 */
  function exitMiniHere() {
    if (!S.mini) return false;
    var needMove = !!(S.miniTab && curTabName() !== S.miniTab);
    var ok = finishRestoreMini();
    if (needMove && S.open && typeof C.redock === 'function' && document.body) {
      var wrap = document.createElement('div');
      wrap.className = 'modal pdstandalone';
      document.body.appendChild(wrap);
      C.redock(wrap, false, false);
      C.settle();
    }
    return ok;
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

  /* ------------------------------------------------ 小窗页按钮/键盘回主窗 */
  /** 宿主 eval 入口：小窗页 mh_player_mini_cmd(action) 转成主窗动作。 */
  window.__mhMiniAction = function (action) {
    if (action === 'toggle') {
      if (typeof C.clickDrop === 'function') C.clickDrop();
      host('mh_player_cmd', 'toggle');
      return;
    }
    if (action === 'toggleAuto') { setMiniCfg(!S.pdMiniCfg); return; }
    if (action === 'restore') { restoreMiniToTab(); return; }
    if (action === 'close') { C.close(); return; }
    if (action === 'esc') {
      if (window.MHESC && typeof window.MHESC.back === 'function') window.MHESC.back();
    }
  };

  return {
    syncMiniUi: syncMiniUi,
    miniCfgLoad: miniCfgLoad,
    setMiniCfg: setMiniCfg,
    onMiniCfgEvt: onMiniCfgEvt,
    syncMiniVisible: syncMiniVisible,
    shrinkToMini: shrinkToMini,
    finishRestoreMini: finishRestoreMini,
    restoreMiniToTab: restoreMiniToTab,
    exitMiniHere: exitMiniHere,
    onTabLeave: onTabLeave,
    onTabEnter: onTabEnter,
    miniAction: window.__mhMiniAction
  };
};
