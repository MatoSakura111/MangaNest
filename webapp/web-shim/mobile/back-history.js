/** 子模块：back-history.js（从 back-stack.js 拆分）：历史守卫与返回手势/底部导航历史。 */
window.MHBACK_HISTORY = function (C) {
  'use strict';
  var M = C.M, countActiveNavLayers = C.countActiveNavLayers, readUnifiedBackSnapshot = C.readUnifiedBackSnapshot, root = C.root, popUnifiedBackLayer = C.popUnifiedBackLayer, getMobileLayerSnapshot = C.getMobileLayerSnapshot, popMobileLayer = C.popMobileLayer, ensureGlobalScrim = C.ensureGlobalScrim, syncBodySheetLock = C.syncBodySheetLock, hasAnyMobileDrawerOpen = C.hasAnyMobileDrawerOpen, closeAllMobileDrawers = C.closeAllMobileDrawers;
  // suppressPopDepth：对账 history.go 期望落点的历史深度；popstate 落点深度与它相等才是自己触发的（吞掉），否则视为用户真实返回。
  // 初值 -1 表示无待核对期望。
  function makeHistState(depth) {
    return { __mhApp: true, __mhDepth: Math.max(0, Number(depth) || 0), __mhGuard: 1, mhGuard: 1 };
  }

  function isGuardedState(st) {
    if (!st) return false;
    if (!(st.__mhApp || st.mhGuard || st.__mhGuard)) return false;
    return Math.max(0, Number(st.__mhDepth || 0)) >= 1;
  }

  function currentHref() {
    try { return (typeof location !== 'undefined' && location.href) ? location.href : ''; }
    catch (e) { return ''; }
  }

  function pushGuardSentinel(state) {
    if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return false;
    try {
      window.history.pushState(makeHistState(1), '', currentHref());
      state.histDepth = 1;
      state.historyArmed = true;
      state.needsGestureRearm = true;
      return true;
    } catch (e) { return false; }
  }

  function armHistoryGuardOnGesture() {
    var state = M.state;
    if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
    if (!M.isMobileNow()) return;
    state.userActivated = true;
    if (state.inPopHandling) return;
    if (state.histDepth === 0 || state.needsGestureRearm) {
      state.needsGestureRearm = false;
      if (state.histDepth === 0) {
        try {
          window.history.pushState(makeHistState(1), '', currentHref());
          state.histDepth = 1;
          state.historyArmed = true;
        } catch (e) { }
      }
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
        var drop = Math.min(state.histDepth - target, state.histDepth - 1);
        if (drop <= 0) return;
        state.suppressPopCount += 1;
        state.suppressPopDepth = target;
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
          state.suppressPopDepth = -1;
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
          window.history.replaceState(makeHistState(0), '', currentHref());
          state.histDepth = 0;
        }
        // Always keep a same-origin sentinel entry above the base entry so the
        // first edge-swipe lands on a guarded in-app history state, never off-site.
        if (state.histDepth < 1 && typeof window.history.pushState === 'function') {
          window.history.pushState(makeHistState(1), '', currentHref());
          state.histDepth = 1;
          state.historyArmed = true;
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

      var evState = ev && ev.state;
      var guarded = isGuardedState(evState);
      var evDepth = guarded ? Math.max(0, Number(evState.__mhDepth || 0)) : 0;
      state.histDepth = evDepth;

      // First thing on every popstate: if the landing entry has no guard marker
      // or its guard count hit 0, synchronously re-pin a same-origin sentinel.
      if (!guarded || evDepth < 1) {
        pushGuardSentinel(state);
      }

      if (state.suppressPopCount > 0) {
        state.suppressPopCount -= 1;
        if (state.suppressPopCount === 0 && state.suppressPopTimer) {
          clearTimeout(state.suppressPopTimer);
          state.suppressPopTimer = 0;
        }
        /* 只有落点深度等于对账期望深度时才是自己 history.go 造成的；否则是用户真的按了返回，必须正常处理。 */
        if (evDepth === state.suppressPopDepth) {
          state.suppressPopDepth = -1;
          return;
        }
        state.suppressPopDepth = -1;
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
        if (state.histDepth < 1) pushGuardSentinel(state);
        state.historyArmed = state.histDepth > 0;
        if (M.scheduleSync) M.scheduleSync();
        return;
      }

      // Root page: never navigate away, reload, or call history.back().
      // The sentinel already re-pinned above when the guard was exhausted;
      // repeated swipes on the root page are always a no-op.
      if (state.histDepth < 1) pushGuardSentinel(state);
      state.exitPromptUntil = 0;
      state.historyArmed = state.histDepth > 0;
      if (typeof root.toast === 'function') root.toast('已在首页，再滑动也不会退出', 1500);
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
