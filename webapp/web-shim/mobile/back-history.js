/** 子模块：back-history.js（从 back-stack.js 拆分）：历史守卫与返回手势/底部导航历史。 */
window.MHBACK_HISTORY = function (C) {
  'use strict';
  var M = C.M, countActiveNavLayers = C.countActiveNavLayers, readUnifiedBackSnapshot = C.readUnifiedBackSnapshot, root = C.root, popUnifiedBackLayer = C.popUnifiedBackLayer, getMobileLayerSnapshot = C.getMobileLayerSnapshot, popMobileLayer = C.popMobileLayer, ensureGlobalScrim = C.ensureGlobalScrim, syncBodySheetLock = C.syncBodySheetLock, hasAnyMobileDrawerOpen = C.hasAnyMobileDrawerOpen, closeAllMobileDrawers = C.closeAllMobileDrawers;
  function makeHistState(depth) {
    return { __mhApp: true, __mhDepth: Math.max(0, Number(depth) || 0) };
  }

  function armHistoryGuardOnGesture() {
    var state = M.state;
    if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
    if (!M.isMobileNow()) return;
    state.userActivated = true;
    if (state.inPopHandling) return;
    if (state.histDepth === 0 || state.needsGestureRearm) {
      state.needsGestureRearm = false;
      try {
        if (state.histDepth === 0) {
          window.history.pushState(makeHistState(1), '');
          state.histDepth = 1;
          state.historyArmed = true;
        }
      } catch (e) { }
    }
    syncMobileHistoryStack();
  }

  function syncMobileHistoryStack() {
    var state = M.state;
    if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
    if (!M.isMobileNow() || !state.userActivated || state.inPopHandling) return;

    var desiredDepth = Math.min(20, 1 + countActiveNavLayers(readUnifiedBackSnapshot()));

    if (state.reconcileTimer) {
      clearTimeout(state.reconcileTimer);
      state.reconcileTimer = 0;
    }

    if (state.histDepth < desiredDepth) {
      while (state.histDepth < desiredDepth) {
        state.histDepth += 1;
        try {
          window.history.pushState(makeHistState(state.histDepth), '');
        } catch (e) {
          state.histDepth -= 1;
          break;
        }
      }
      state.historyArmed = state.histDepth > 0;
      return;
    }

    // Debounce downward reconciliation so rapid sheet->modal transitions avoid history churn.
    if (state.histDepth > desiredDepth && state.histDepth > 1) {
      state.reconcileTimer = setTimeout(function () {
        state.reconcileTimer = 0;
        if (!M.isMobileNow() || state.inPopHandling) return;
        var curDesired = Math.min(20, 1 + countActiveNavLayers(readUnifiedBackSnapshot()));
        var target = Math.max(1, curDesired);
        var drop = state.histDepth - target;
        if (drop <= 0) return;
        state.suppressPopCount += 1;
        clearTimeout(state.suppressPopTimer);
        state.suppressPopTimer = setTimeout(function () {
          state.suppressPopCount = 0;
          state.suppressPopTimer = 0;
        }, 350);
        state.histDepth = target;
        try {
          window.history.go(-drop);
        } catch (e) {
          state.suppressPopCount = Math.max(0, state.suppressPopCount - 1);
        }
      }, 90);
    }
  }

  function ensureEscBackDelegate() {
    var state = M.state;
    if (state.escDelegateBound) return;
    if (root.MHESC && typeof root.MHESC.setBackDelegate === 'function') {
      state.escDelegateBound = true;
      root.MHESC.setBackDelegate({
        ownsHistory: function () { return M.isMobileNow(); },
        onPush: function () { syncMobileHistoryStack(); },
        onPop: function () { syncMobileHistoryStack(); },
      });
    }
  }

  function bindBackHistoryGesture() {
    var state = M.state;
    if (typeof window === 'undefined' || window.__mhPopStateBound) return;
    window.__mhPopStateBound = true;

    ensureEscBackDelegate();

    if (window.history && typeof window.history.replaceState === 'function') {
      try {
        var st = window.history.state;
        if (st && st.__mhApp && typeof st.__mhDepth === 'number') {
          state.histDepth = Math.max(0, st.__mhDepth);
        } else {
          window.history.replaceState(makeHistState(0), '');
          state.histDepth = 0;
        }
      } catch (e) { }
    }

    // Arm the root guard inside the first trusted user gesture so Chromium's
    // History Manipulation Intervention never marks the entry as skippable.
    var gestureEvents = ['pointerdown', 'touchstart', 'click', 'keydown'];
    for (var gi = 0; gi < gestureEvents.length; gi += 1) {
      window.addEventListener(gestureEvents[gi], armHistoryGuardOnGesture, { capture: true, passive: true });
    }

    window.addEventListener('popstate', function (ev) {
      if (!M.isMobileNow()) {
        state.historyArmed = false;
        return;
      }

      var evDepth = (ev && ev.state && ev.state.__mhApp) ? Number(ev.state.__mhDepth || 0) : 0;
      state.histDepth = Math.max(0, evDepth);

      if (state.suppressPopCount > 0) {
        state.suppressPopCount -= 1;
        if (state.suppressPopCount === 0 && state.suppressPopTimer) {
          clearTimeout(state.suppressPopTimer);
          state.suppressPopTimer = 0;
        }
        return;
      }

      state.inPopHandling = true;
      var popped = false;
      try {
        popped = popUnifiedBackLayer();
      } finally {
        state.inPopHandling = false;
      }

      if (popped) {
        state.exitPromptUntil = 0;
        if (state.histDepth < 1 && window.history && typeof window.history.pushState === 'function') {
          try {
            window.history.pushState(makeHistState(1), '');
            state.histDepth = 1;
            state.needsGestureRearm = true;
          } catch (e) { }
        }
        state.historyArmed = state.histDepth > 0;
        if (M.scheduleSync) M.scheduleSync();
        return;
      }

      // Root double-swipe exit protection: first swipe prompts for 2s; second swipe exits.
      var now = Date.now();
      if (state.exitPromptUntil && now < state.exitPromptUntil) {
        state.exitPromptUntil = 0;
        if (typeof root.toast === 'function' && typeof root.toast.clear === 'function') root.toast.clear();
        if (window.history && typeof window.history.back === 'function') {
          state.suppressPopCount += 1;
          try { window.history.back(); } catch (e) { }
        }
        return;
      }

      state.exitPromptUntil = now + 2000;
      if (typeof root.toast === 'function') root.toast('再返回一次退出网页', 2000);
      if (window.history && typeof window.history.pushState === 'function') {
        try {
          window.history.pushState(makeHistState(1), '');
          state.histDepth = 1;
          state.historyArmed = true;
          state.needsGestureRearm = true;
        } catch (e) { }
      }
    });
  }

  function closeTopMobileDrawer() {
    var top = getMobileLayerSnapshot();
    if (top === 'adjust' || top === 'sheet' || top === 'ctx' || top === 'aniCtx' || top === 'rrCtx' || top === 'spdrawer' || top === 'rtFly') {
      return popMobileLayer();
    }
    return false;
  }

  function syncGlobalScrim() {
    var state = M.state;
    if (!M.isMobileNow()) {
      if (state.globalScrimEl) {
        state.globalScrimEl.classList.remove('on');
        state.globalScrimEl.hidden = true;
      }
      syncBodySheetLock();
      return;
    }
    var fly = document.getElementById('rtFly');
    var sp = document.getElementById('spdrawer');
    var ctx = document.getElementById('ctxMenu');
    var aniCtx = document.getElementById('aniCtx');
    var rrCtx = document.getElementById('rrCtx');

    if (fly) {
      if (M.decorateRtFly) M.decorateRtFly(fly);
      if (fly.classList.contains('open')) {
        fly.style.left = '';
        fly.style.top = '';
        fly.style.maxHeight = '';
      }
    }
    if (sp && M.decorateSpDrawer) M.decorateSpDrawer(sp);
    if (ctx) {
      if (M.decorateCtxMenu) {
        M.decorateCtxMenu(ctx, function () {
          if (typeof root.hideLibCtx === 'function') root.hideLibCtx();
          else ctx.classList.remove('show');
        });
      }
      if (ctx.classList.contains('show')) {
        ctx.style.left = '';
        ctx.style.top = '';
      }
    }
    if (aniCtx) {
      if (M.decorateCtxMenu) M.decorateCtxMenu(aniCtx, function () { aniCtx.classList.remove('show'); });
      if (aniCtx.classList.contains('show')) {
        aniCtx.style.left = '';
        aniCtx.style.top = '';
      }
    }
    if (rrCtx) {
      if (M.decorateCtxMenu) {
        M.decorateCtxMenu(rrCtx, function () {
          if (root.MHMOTION && typeof root.MHMOTION.hideMenu === 'function') root.MHMOTION.hideMenu(rrCtx);
          else rrCtx.classList.remove('show');
        });
      }
      if (rrCtx.classList.contains('show')) {
        rrCtx.style.left = '';
        rrCtx.style.top = '';
      }
    }

    var anyOpen = (fly && fly.classList.contains('open'))
      || (sp && sp.classList.contains('open'))
      || (ctx && ctx.classList.contains('show'))
      || (aniCtx && aniCtx.classList.contains('show'))
      || (rrCtx && rrCtx.classList.contains('show'));
    var sc = ensureGlobalScrim();
    if (anyOpen) {
      sc.hidden = false;
      requestAnimationFrame(function () { sc.classList.add('on'); });
      syncMobileHistoryStack();
    } else {
      sc.classList.remove('on');
      setTimeout(function () {
        if (!sc.classList.contains('on')) sc.hidden = true;
      }, 180);
    }
    syncBodySheetLock();
  }

  function trackTabHistory(nextTab) {
    var state = M.state;
    if (!nextTab || nextTab === 'recycle') return;
    if (!state.lastTrackedTab) {
      state.lastTrackedTab = nextTab;
      return;
    }
    if (nextTab === state.lastTrackedTab) return;
    var prev = state.lastTrackedTab;
    state.lastTrackedTab = nextTab;
    if (nextTab === 'lib') {
      state.tabHistory = [];
      return;
    }
    var idx = state.tabHistory.indexOf(prev);
    if (idx >= 0) state.tabHistory.splice(idx, 1);
    state.tabHistory.push(prev);
    if (state.tabHistory.length > 6) state.tabHistory.shift();
  }

  function bindBottomNavErgonomics() {
    var state = M.state;
    var rail = document.querySelector('.rail');
    if (!rail || rail.__mhNavBound) return;
    rail.__mhNavBound = true;

    rail.addEventListener('click', function (ev) {
      if (!M.isMobileNow()) return;
      var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-tab]') : null;
      if (!btn) return;
      var targetTab = btn.getAttribute('data-tab') || '';
      var curTab = (document.body.getAttribute('data-tab') || '').trim();

      if (hasAnyMobileDrawerOpen()) closeAllMobileDrawers();
      state.lookSub = '';
      state.setSub = '';
      state.setSubLabel = '';
      state.libSearchOpen = false;
      if (targetTab && targetTab !== curTab) {
        trackTabHistory(targetTab);
      } else if (targetTab && targetTab === curTab) {
        var mainEl = document.querySelector('main');
        if (mainEl && mainEl.scrollTop > 12) {
          try { mainEl.scrollTo({ top: 0, behavior: 'smooth' }); }
          catch (e) { mainEl.scrollTop = 0; }
        }
      }
      if (M.scheduleSync) M.scheduleSync();
    }, true);
  }
  return { makeHistState: makeHistState, armHistoryGuardOnGesture: armHistoryGuardOnGesture, syncMobileHistoryStack: syncMobileHistoryStack, ensureEscBackDelegate: ensureEscBackDelegate, bindBackHistoryGesture: bindBackHistoryGesture, closeTopMobileDrawer: closeTopMobileDrawer, syncGlobalScrim: syncGlobalScrim, trackTabHistory: trackTabHistory, bindBottomNavErgonomics: bindBottomNavErgonomics };
};
