/**
 * MangaNest Web Mobile — Unified layered back-navigation, History API guard,
 * global drawer scrim, and bottom-nav tab history.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  function ensureGlobalScrim() {
    var state = M.state;
    if (state.globalScrimEl) return state.globalScrimEl;
    var sc = document.createElement('div');
    sc.id = 'mhSheetScrim';
    sc.className = 'mh-sheet-scrim';
    sc.hidden = true;
    sc.addEventListener('click', function (ev) {
      ev.stopPropagation();
      closeTopMobileDrawer();
    });
    document.body.appendChild(sc);
    state.globalScrimEl = sc;
    return sc;
  }

  function hasAnyMobileDrawerOpen() {
    var state = M.state;
    if (state.adjustOpen || state.sheetOpen) return true;
    var fly = document.getElementById('rtFly');
    var sp = document.getElementById('spdrawer');
    var ctx = document.getElementById('ctxMenu');
    var aniCtx = document.getElementById('aniCtx');
    var rrCtx = document.getElementById('rrCtx');
    return !!((fly && fly.classList.contains('open'))
      || (sp && sp.classList.contains('open'))
      || (ctx && ctx.classList.contains('show'))
      || (aniCtx && aniCtx.classList.contains('show'))
      || (rrCtx && rrCtx.classList.contains('show')));
  }

  function closeAllMobileDrawers() {
    if (M.closeAdjustSheet) M.closeAdjustSheet();
    if (M.closeCardSheet) M.closeCardSheet();
    var ctx = document.getElementById('ctxMenu');
    if (ctx && ctx.classList.contains('show')) {
      if (typeof root.hideLibCtx === 'function') root.hideLibCtx();
      else ctx.classList.remove('show');
    }
    var aniCtx = document.getElementById('aniCtx');
    if (aniCtx && aniCtx.classList.contains('show')) aniCtx.classList.remove('show');
    var rrCtx = document.getElementById('rrCtx');
    if (rrCtx && rrCtx.classList.contains('show')) {
      if (root.MHMOTION && typeof root.MHMOTION.hideMenu === 'function') root.MHMOTION.hideMenu(rrCtx);
      else rrCtx.classList.remove('show');
    }
    if (root.PANEL && typeof root.PANEL.isOpen === 'function' && root.PANEL.isOpen()) root.PANEL.close();
    var fly = document.getElementById('rtFly');
    if (fly && fly.classList.contains('open')) {
      if (root.MHRT && typeof root.MHRT.close === 'function') root.MHRT.close();
      else fly.classList.remove('open');
    }
    syncGlobalScrim();
  }

  /**
   * Pure ordered close-stack resolver for mobile-owned layers (unit-tested).
   */
  function resolveTopMobileLayer(s) {
    s = s || {};
    if (s.adjustOpen) return 'adjust';
    if (s.sheetOpen) return 'sheet';
    if (s.ctxOpen) return 'ctx';
    if (s.aniCtxOpen) return 'aniCtx';
    if (s.rrCtxOpen) return 'rrCtx';
    if (s.spOpen) return 'spdrawer';
    if (s.rtFlyOpen) return 'rtFly';
    if (s.libSearchOpen) return 'libSearch';
    if (s.tab === 'look' && s.lookSub) return 'lookSub';
    if (s.tab === 'set' && s.setSub) return 'setSub';
    if (s.tab === 'recycle') return 'recycle';
    return '';
  }

  /**
   * Pure unified back-navigation resolver across all web layers (unit-tested).
   * Pops strictly one top-most layer per edge-swipe / hardware Back event.
   */
  function resolveTopBackAction(s) {
    s = s || {};
    if (s.cselOpen) return 'csel';
    if (s.afSugOpen) return 'afsug';
    if (s.adjustOpen) return 'adjust';
    if (s.sheetOpen) return 'sheet';
    if (s.escModalOpen) return 'escModal';
    if (s.importOpen) return 'importBox';
    if (s.wizardOpen) return 'wizard';
    if (s.ctxOpen) return 'ctx';
    if (s.aniCtxOpen) return 'aniCtx';
    if (s.rrCtxOpen) return 'rrCtx';
    if (s.spOpen) return 'spdrawer';
    if (s.rtFlyOpen) return 'rtFly';
    if (s.readerOpen && s.readerVolPopOpen) return 'readerVolPop';
    if (s.readerOpen && s.readerMenuOpen) return 'readerMenu';
    if (s.readerOpen) return 'reader';
    if (s.playerOpen && s.playerHasLayer) return 'playerLayer';
    if (s.escPageOpen) return 'escPage';
    if (s.playerOpen) return 'player';
    if (s.escStackSize > 0) return 'escStack';
    if (s.libSearchOpen) return 'libSearch';
    if (s.selActive) return 'sel';
    if (s.aniSelActive) return 'aniSel';
    if (s.onlineOn && s.onlineFavOpen) return 'onlineFav';
    if (s.onlineOn && s.onlineHistOpen) return 'onlineHist';
    if (s.onlineOn && s.onlineDetailOpen) return 'onlineDetail';
    if (s.onlineOn && s.onlineCatOpen) return 'onlineCat';
    if (s.onlineOn) return 'online';
    if (s.tab === 'look' && s.lookSub) return 'lookSub';
    if (s.tab === 'set' && s.setSub) return 'setSub';
    if (s.tab === 'recycle') return 'recycle';
    if ((Number(s.tabHistoryLen) || 0) > 0 || (s.tab && s.tab !== 'lib')) return 'tabBack';
    return '';
  }

  function countActiveNavLayers(s) {
    s = s || {};
    var n = 0;
    if (s.cselOpen) n += 1;
    if (s.afSugOpen) n += 1;
    if (s.adjustOpen) n += 1;
    if (s.sheetOpen) n += 1;
    if (s.importOpen) n += 1;
    if (s.wizardOpen) n += 1;
    if (s.ctxOpen) n += 1;
    if (s.aniCtxOpen) n += 1;
    if (s.rrCtxOpen) n += 1;
    if (s.spOpen) n += 1;
    if (s.rtFlyOpen) n += 1;
    if (s.readerOpen) {
      n += 1;
      if (s.readerMenuOpen) n += 1;
      if (s.readerVolPopOpen) n += 1;
    }
    if (s.playerOpen) {
      n += 1;
      if (s.playerHasLayer) n += 1;
    }
    if (s.escStackSize > 0) n += Math.min(6, s.escStackSize);
    if (s.libSearchOpen) n += 1;
    if (s.selActive) n += 1;
    if (s.aniSelActive) n += 1;
    if (s.onlineOn) {
      n += 1;
      if (s.onlineDetailOpen) n += 1;
      if (s.onlineFavOpen) n += 1;
      if (s.onlineHistOpen) n += 1;
      if (s.onlineCatOpen) n += 1;
    }
    if ((s.tab === 'look' && s.lookSub) || (s.tab === 'set' && s.setSub) || s.tab === 'recycle') n += 1;
    if ((Number(s.tabHistoryLen) || 0) > 0) n += Math.min(4, Number(s.tabHistoryLen) || 0);
    else if (s.tab && s.tab !== 'lib') n += 1;
    return n;
  }

  function readUnifiedBackSnapshot() {
    if (typeof document === 'undefined' || !document.body) return {};
    var state = M.state;
    var fly = document.getElementById('rtFly');
    var sp = document.getElementById('spdrawer');
    var ctx = document.getElementById('ctxMenu');
    var aniCtx = document.getElementById('aniCtx');
    var rrCtx = document.getElementById('rrCtx');
    var imp = document.getElementById('importBox');
    var wiz = document.getElementById('wizard');
    var rLayer = document.getElementById('readerLayer');
    var rMenu = document.getElementById('readerMenu');
    var rVol = document.getElementById('readerVolPop');
    var readerOpen = !!(rLayer && rLayer.style.display && rLayer.style.display !== 'none');
    var pl = root.MHPLAYER;
    var playerOpen = !!(pl && typeof pl.isOpen === 'function' && pl.isOpen());
    var playerHasLayer = !!(playerOpen && typeof pl.hasLayer === 'function' && pl.hasLayer());
    var esc = root.MHESC;
    var onl = root.ONLINE;
    var onlineOn = !!(onl && typeof onl.isOn === 'function' && onl.isOn());
    var onlSt = (onl && onl.state) || {};
    var cselPop = document.querySelector('.csel.open, .csel-pop.on');
    var afSug = document.querySelector('.afsug:not([hidden])');
    var tab = (document.body.getAttribute('data-tab') || 'lib').trim();
    return {
      cselOpen: !!cselPop,
      afSugOpen: !!(afSug && afSug.childElementCount > 0),
      adjustOpen: state.adjustOpen,
      sheetOpen: state.sheetOpen,
      escModalOpen: !!(esc && typeof esc.hasModal === 'function' && esc.hasModal()),
      escPageOpen: !!(esc && typeof esc.hasPage === 'function' && esc.hasPage()),
      escStackSize: (esc && typeof esc.size === 'function') ? esc.size() : 0,
      importOpen: !!(imp && !imp.hidden),
      wizardOpen: !!(wiz && !wiz.hidden),
      ctxOpen: !!(ctx && ctx.classList.contains('show')),
      aniCtxOpen: !!(aniCtx && aniCtx.classList.contains('show')),
      rrCtxOpen: !!(rrCtx && rrCtx.classList.contains('show')),
      spOpen: !!((sp && sp.classList.contains('open')) || (root.PANEL && typeof root.PANEL.isOpen === 'function' && root.PANEL.isOpen())),
      rtFlyOpen: !!(fly && fly.classList.contains('open')),
      readerOpen: readerOpen,
      readerMenuOpen: !!(readerOpen && rMenu && !rMenu.hidden),
      readerVolPopOpen: !!(readerOpen && rVol && !rVol.hidden),
      playerOpen: playerOpen,
      playerHasLayer: playerHasLayer,
      libSearchOpen: state.libSearchOpen,
      selActive: document.body.classList.contains('has-selbar'),
      aniSelActive: document.body.classList.contains('has-anisel'),
      onlineOn: onlineOn,
      onlineFavOpen: !!(onlineOn && onlSt.favOpen),
      onlineHistOpen: !!(onlineOn && onlSt.histOpen),
      onlineDetailOpen: !!(onlineOn && onlSt.detail),
      onlineCatOpen: !!(onlineOn && onlSt.catOpen),
      tab: tab,
      lookSub: state.lookSub,
      setSub: state.setSub,
      tabHistoryLen: state.tabHistory.length,
    };
  }

  function getMobileLayerSnapshot() {
    if (typeof document === 'undefined' || !document.body) return '';
    return resolveTopMobileLayer(readUnifiedBackSnapshot());
  }

  function popMobileLayer() {
    var state = M.state;
    var top = getMobileLayerSnapshot();
    if (!top) return false;
    if (top === 'adjust') {
      if (M.closeAdjustSheet) M.closeAdjustSheet();
      return true;
    }
    if (top === 'sheet') {
      if (M.closeCardSheet) M.closeCardSheet();
      return true;
    }
    if (top === 'ctx') {
      var ctx = document.getElementById('ctxMenu');
      if (typeof root.hideLibCtx === 'function') root.hideLibCtx();
      else if (ctx) ctx.classList.remove('show');
      syncGlobalScrim();
      return true;
    }
    if (top === 'aniCtx') {
      var aniCtx = document.getElementById('aniCtx');
      if (aniCtx) aniCtx.classList.remove('show');
      syncGlobalScrim();
      return true;
    }
    if (top === 'rrCtx') {
      var rrCtx = document.getElementById('rrCtx');
      if (rrCtx) {
        if (root.MHMOTION && typeof root.MHMOTION.hideMenu === 'function') root.MHMOTION.hideMenu(rrCtx);
        else rrCtx.classList.remove('show');
      }
      syncGlobalScrim();
      return true;
    }
    if (top === 'spdrawer') {
      if (root.PANEL && typeof root.PANEL.close === 'function') root.PANEL.close();
      else {
        var sp = document.getElementById('spdrawer');
        if (sp) sp.classList.remove('open');
      }
      syncGlobalScrim();
      return true;
    }
    if (top === 'rtFly') {
      var fly = document.getElementById('rtFly');
      if (root.MHRT && typeof root.MHRT.close === 'function') root.MHRT.close();
      else if (fly) fly.classList.remove('open');
      syncGlobalScrim();
      return true;
    }
    if (top === 'libSearch') {
      if (M.closeLibInlineSearch) M.closeLibInlineSearch(false);
      return true;
    }
    if (top === 'lookSub') {
      state.lookSub = '';
      if (M.syncLookDrilldown) M.syncLookDrilldown();
      if (M.syncTopBar) M.syncTopBar();
      M.scrollMainTop();
      return true;
    }
    if (top === 'setSub') {
      state.setSub = '';
      state.setSubLabel = '';
      if (M.syncSettingsDrilldown) M.syncSettingsDrilldown();
      if (M.syncTopBar) M.syncTopBar();
      if (M.syncCapsuleBar) M.syncCapsuleBar();
      M.scrollMainTop();
      return true;
    }
    if (top === 'recycle') {
      state.setSub = '';
      state.setSubLabel = '';
      if (typeof root.gotoTab === 'function') root.gotoTab('set');
      else {
        var setBtn = document.querySelector('.rail button[data-tab="set"]');
        if (setBtn) setBtn.click();
      }
      if (M.scheduleSync) M.scheduleSync();
      return true;
    }
    return false;
  }

  function popUnifiedBackLayer() {
    var state = M.state;
    var snap = readUnifiedBackSnapshot();
    var action = resolveTopBackAction(snap);
    if (!action) return false;

    if (action === 'csel') {
      if (root.CSELECT && typeof root.CSELECT.closeAll === 'function') root.CSELECT.closeAll();
      return true;
    }
    if (action === 'afsug') {
      var sug = document.querySelector('.afsug:not([hidden])');
      if (sug) { sug.hidden = true; sug.textContent = ''; }
      return true;
    }
    if (action === 'adjust' || action === 'sheet' || action === 'ctx' || action === 'aniCtx'
        || action === 'rrCtx' || action === 'spdrawer' || action === 'rtFly'
        || action === 'libSearch' || action === 'lookSub' || action === 'setSub' || action === 'recycle') {
      return popMobileLayer();
    }
    if (action === 'escModal') {
      return !!(root.MHESC && typeof root.MHESC.popModal === 'function' && root.MHESC.popModal());
    }
    if (action === 'importBox') {
      var imp = document.getElementById('importBox');
      if (imp) {
        if (root.MHMOTION && typeof root.MHMOTION.hide === 'function') root.MHMOTION.hide(imp);
        else imp.hidden = true;
      }
      return true;
    }
    if (action === 'wizard') {
      var wiz = document.getElementById('wizard');
      var wClose = wiz && wiz.querySelector('[data-wz-close], #wzSkip, .wz-close');
      if (wClose) wClose.click();
      else if (wiz) wiz.hidden = true;
      return true;
    }
    if (action === 'readerVolPop') {
      if (typeof root.readerVolPopShow === 'function') root.readerVolPopShow(false);
      else {
        var rv = document.getElementById('readerVolPop');
        if (rv) rv.hidden = true;
      }
      return true;
    }
    if (action === 'readerMenu') {
      if (typeof root.readerToggleMenu === 'function') root.readerToggleMenu(false);
      else {
        var rm = document.getElementById('readerMenu');
        if (rm) rm.hidden = true;
      }
      return true;
    }
    if (action === 'reader') {
      if (typeof root.readerClose === 'function') root.readerClose();
      return true;
    }
    if (action === 'playerLayer') {
      if (root.MHPLAYER && typeof root.MHPLAYER.escape === 'function') root.MHPLAYER.escape();
      return true;
    }
    if (action === 'escPage') {
      return !!(root.MHESC && typeof root.MHESC.popPage === 'function' && root.MHESC.popPage());
    }
    if (action === 'player') {
      if (root.MHPLAYER && typeof root.MHPLAYER.escape === 'function') root.MHPLAYER.escape();
      else if (root.MHPLAYER && typeof root.MHPLAYER.close === 'function') root.MHPLAYER.close();
      return true;
    }
    if (action === 'escStack') {
      return !!(root.MHESC && typeof root.MHESC.popTop === 'function' && root.MHESC.popTop());
    }
    if (action === 'sel') {
      if (root.SEL && typeof root.SEL.clear === 'function') root.SEL.clear();
      return true;
    }
    if (action === 'aniSel') {
      var clrBtn = document.getElementById('aniSelClr') || document.querySelector('#aniBatchActs [data-act="clear"]');
      if (clrBtn) clrBtn.click();
      else document.body.classList.remove('has-anisel');
      return true;
    }
    if (action === 'onlineFav') {
      if (root.ONLINE && root.ONLINE.state) {
        root.ONLINE.state.favOpen = false;
        if (typeof root.ONLINE.render === 'function') root.ONLINE.render();
      }
      return true;
    }
    if (action === 'onlineHist') {
      if (root.ONLINE && root.ONLINE.state) {
        root.ONLINE.state.histOpen = false;
        if (typeof root.ONLINE.render === 'function') root.ONLINE.render();
      }
      return true;
    }
    if (action === 'onlineDetail') {
      if (root.ONLINE && root.ONLINE.state) {
        root.ONLINE.state.detail = null;
        if (typeof root.ONLINE.render === 'function') root.ONLINE.render();
      }
      return true;
    }
    if (action === 'onlineCat') {
      if (root.ONLINE && root.ONLINE.state) {
        root.ONLINE.state.catOpen = false;
        if (typeof root.ONLINE.render === 'function') root.ONLINE.render();
      }
      return true;
    }
    if (action === 'online') {
      if (root.ONLINE && typeof root.ONLINE.leave === 'function') root.ONLINE.leave();
      return true;
    }
    if (action === 'tabBack') {
      var prevTab = state.tabHistory.length ? state.tabHistory.pop() : 'lib';
      if (!prevTab || prevTab === snap.tab) prevTab = 'lib';
      state.lastTrackedTab = prevTab;
      if (typeof root.gotoTab === 'function') root.gotoTab(prevTab);
      else {
        var tBtn = document.querySelector('.rail button[data-tab="' + prevTab + '"]');
        if (tBtn) tBtn.click();
      }
      if (M.scheduleSync) M.scheduleSync();
      return true;
    }
    return false;
  }

  function syncBodySheetLock() {
    if (typeof document === 'undefined' || !document.body) return;
    document.body.classList.toggle('mh-sheet-open', !!(M.isMobileNow() && hasAnyMobileDrawerOpen()));
  }

  /* 历史守卫与返回手势/底部导航历史 已拆到 back-history.js，经共享上下文 C 挂回。 */
  var C = { MHWEB: MHWEB, M: M, ensureGlobalScrim: ensureGlobalScrim,
      hasAnyMobileDrawerOpen: hasAnyMobileDrawerOpen, closeAllMobileDrawers: closeAllMobileDrawers,
      resolveTopMobileLayer: resolveTopMobileLayer, resolveTopBackAction: resolveTopBackAction,
      countActiveNavLayers: countActiveNavLayers, readUnifiedBackSnapshot: readUnifiedBackSnapshot,
      getMobileLayerSnapshot: getMobileLayerSnapshot, popMobileLayer: popMobileLayer,
      popUnifiedBackLayer: popUnifiedBackLayer, syncBodySheetLock: syncBodySheetLock, root: root };
  Object.assign(C, window.MHBACK_HISTORY(C));
  var syncMobileHistoryStack = C.syncMobileHistoryStack, ensureEscBackDelegate = C.ensureEscBackDelegate,
      bindBackHistoryGesture = C.bindBackHistoryGesture, closeTopMobileDrawer = C.closeTopMobileDrawer,
      syncGlobalScrim = C.syncGlobalScrim, trackTabHistory = C.trackTabHistory,
      bindBottomNavErgonomics = C.bindBottomNavErgonomics;


  M.ensureGlobalScrim = ensureGlobalScrim;
  M.hasAnyMobileDrawerOpen = hasAnyMobileDrawerOpen;
  M.closeAllMobileDrawers = closeAllMobileDrawers;
  M.resolveTopMobileLayer = resolveTopMobileLayer;
  M.resolveTopBackAction = resolveTopBackAction;
  M.countActiveNavLayers = countActiveNavLayers;
  M.readUnifiedBackSnapshot = readUnifiedBackSnapshot;
  M.getMobileLayerSnapshot = getMobileLayerSnapshot;
  M.popMobileLayer = popMobileLayer;
  M.popUnifiedBackLayer = popUnifiedBackLayer;
  M.syncBodySheetLock = syncBodySheetLock;
  M.syncMobileHistoryStack = syncMobileHistoryStack;
  M.ensureEscBackDelegate = ensureEscBackDelegate;
  M.bindBackHistoryGesture = bindBackHistoryGesture;
  M.closeTopMobileDrawer = closeTopMobileDrawer;
  M.syncGlobalScrim = syncGlobalScrim;
  M.trackTabHistory = trackTabHistory;
  M.bindBottomNavErgonomics = bindBottomNavErgonomics;
})(typeof globalThis !== 'undefined' ? globalThis : window);
