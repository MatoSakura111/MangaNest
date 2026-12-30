/** 播放器子模块：mini.js（从 player-dock.js 拆分）。
 *  切标签小窗：宿主独立 owned 小窗（/mini.html）承载视频与控件，主窗不搬 .pdock、
 *  不挖整页洞。本模块只维护 S.mini/miniTab、下发宿主命令并同步设置开关。 */
window.MHPD_MINI = function (C) {
  'use strict';
  var S = C.S, $ = C.$;

  /* 宿主桥统一走 C.pdHostCall（dom-bind.js 唯一实现；C.host 是同一函数的历史别名）。
     小窗串行队列只关心成败，失败一律折成 null 继续收敛 —— 不让 reject 打断
     enter / visible / leave 的时序。 */
  /* 调用时再取：MHPD_MINI(C) 在 Object.assign 尚未把 dom-bind 的 host/pdHostCall
     合并进 C 之前就会执行，不能在工厂阶段缓存引用；测试也会替换 C.host。 */
  function pdHostCall(name, arg) {
    return (C.pdHostCall || C.host)(name, arg);
  }

  /* ------------------------------------------------------- 小窗设置与 UI */
  function syncMiniUi() {
    var sw = $('pdMiniSw');
    if (sw && sw.checked !== !!S.pdMiniCfg) sw.checked = !!S.pdMiniCfg;
    if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
  }
  var peekTouched = false;
  function onPeekCfgEvt(ev) {
    var on = !(ev && ev.detail && ev.detail.on === false);
    S.pdPeekDefault = on;
    peekTouched = true;
  }
  if (document && document.addEventListener) document.addEventListener('mh-pd-peek', onPeekCfgEvt);
  function miniCfgLoad() {
    S.pdMiniCfg = true;
    return (window.MHCFG ? MHCFG.get() : C.getJSON('/api/config')).then(function (r) {
      var c = (r && r.config) || {};
      S.pdMiniCfg = c.pdMini !== false;
      if (!peekTouched) S.pdPeekDefault = c.pdPeekDefault !== false;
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
  /* 宿主小窗状态单一串行队列：enter / visible / leave 严格按发出顺序执行，
     每步 await 完再读最新期望收敛。杜绝并发 HTTP 让 leave 插到 enter 与
     visible(true) 之间，造成小窗壳可见但视频目标已切回主窗的空壳。 */
  var hostActive = false, hostVis = false, hostBusy = false, hostDirty = false;
  var hostChain = Promise.resolve();
  function wantMiniOn() { return !!(S.open && S.mini); }
  function wantMiniVis() {
    var hide = !!(document.body && document.body.classList && document.body.classList.contains('shell-full'));
    return wantMiniOn() && !hide;
  }
  function drainMiniHost() {
    function step() {
      var on = wantMiniOn(), vis = wantMiniVis();
      if (hostActive && !on) {
        return pdHostCall('mh_player_mini_leave').catch(function () { return null; }).then(function () { hostActive = false; hostVis = false; return step(); });
      }
      if (on && !hostActive) {
        return pdHostCall('mh_player_mini_enter', { w: 320, h: 180 }).catch(function () { return null; }).then(function (r) {
          if (!r) return;
          hostActive = true; hostVis = null; return step();
        });
      }
      if (hostActive && hostVis !== vis) {
        return pdHostCall('mh_player_mini_visible', vis).catch(function () { return null; }).then(function () { hostVis = vis; return step(); });
      }
      return Promise.resolve();
    }
    return step();
  }
  function syncMiniHost() {
    if (hostBusy) {
      hostDirty = true;
      return hostChain;
    }
    hostBusy = true;
    hostDirty = false;
    function pump() {
      return drainMiniHost().then(function () {
        if (hostDirty) { hostDirty = false; return pump(); }
        hostBusy = false;
      }, function () {
        if (hostDirty) { hostDirty = false; return pump(); }
        hostBusy = false;
      });
    }
    hostChain = pump();
    return hostChain;
  }
  /** 主窗进入阅读器/宿主全屏（body.shell-full）时隐藏小窗；仅小窗期生效。 */
  function syncMiniVisible() {
    if (!S.mini && !hostActive) return Promise.resolve();
    return syncMiniHost();
  }
  if (typeof MutationObserver === 'function' && document.body) {
    var obs = new MutationObserver(function () { if (S.mini || hostActive) syncMiniHost(); });
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  /* ------------------------------------------------------------ 缩/还原 */
  function shrinkToMini(tab) {
    if (!S.open || S.mini) return false;
    S.mini = true;
    S.miniTab = tab || (document.body && document.body.dataset && document.body.dataset.tab) || '';
    C.syncLayer();
    syncMiniUi();
    syncMiniHost();
    C.settle();
    return true;
  }
  function finishRestoreMini(skipLayout) {
    if (!S.mini) return false;
    S.mini = false;
    C.syncLayer();
    syncMiniUi();
    syncMiniHost();
    if (!skipLayout) C.settle();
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
    var ok = finishRestoreMini(needMove);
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
  /** 宿主 eval 入口：小窗页把非编辑类按键原样转回主窗，直接跑主窗同一份
   *  `S.keyHandler`（空格/方向键/f/m/数字键等与主窗完全同一套映射，小窗不再
   *  维护第二份键表，避免双份漂移）。 */
  window.__mhMiniKey = function (info) {
    info = info || {};
    var ev = {
      key: info.key || '',
      code: info.code || '',
      repeat: !!info.repeat,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      isComposing: !!info.isComposing,
      /* 主窗 keyHandler 只拿 target 判可编辑；小窗已过滤，这里给非编辑空壳。 */
      target: { tagName: '', isContentEditable: false, getAttribute: function () { return null; } },
      preventDefault: function () { },
      stopImmediatePropagation: function () { }
    };
    if (info.type === 'keyup') {
      if (typeof S.upHandler === 'function') S.upHandler(ev);
      return;
    }
    if (info.type === 'blur') {
      /* 小窗失焦：把按住的方向键状态收干净，防 mpv 一直快进/倒放。 */
      if (typeof S.blurHandler === 'function') S.blurHandler();
      return;
    }
    if (typeof S.keyHandler === 'function') S.keyHandler(ev);
  };

  /** 宿主 eval 入口：小窗页 mh_player_mini_cmd(action) 转成主窗动作。 */
  window.__mhMiniAction = function (action) {
    if (action === 'toggle') {
      if (typeof C.clickDrop === 'function') C.clickDrop();
      pdHostCall('mh_player_cmd', 'toggle').catch(function () { });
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
    syncMiniHost: syncMiniHost,
    shrinkToMini: shrinkToMini,
    finishRestoreMini: finishRestoreMini,
    restoreMiniToTab: restoreMiniToTab,
    exitMiniHere: exitMiniHere,
    onTabLeave: onTabLeave,
    onTabEnter: onTabEnter,
    miniAction: window.__mhMiniAction
  };
};
