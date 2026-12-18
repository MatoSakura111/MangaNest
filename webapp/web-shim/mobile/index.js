/**
 * MangaNest Web Mobile — Coalesced MutationObserver orchestration, bootstrap,
 * and public `MHWEB.mobile` API surface.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  function runSync() {
    var state = M.state;
    state.syncRaf = 0;
    M.ensureEscBackDelegate();
    if (M.isMobileNow() && !state.inPopHandling && document.body) {
      M.trackTabHistory((document.body.getAttribute('data-tab') || 'lib').trim());
    }
    M.syncReaderState();
    M.syncResumePlacement();
    M.syncGlobalScrim();
    M.syncLookDrilldown();
    M.syncSettingsDrilldown();
    M.enhanceMobileSliders();
    M.enhanceMobileSettingsRows();
    M.polishMobileSettingsCopy();
    M.enhanceAnimeFinderStrips();
    M.polishMobileEmptyStates();
    M.syncTopBar();
    M.syncCapsuleBar();
    M.syncLookPreviews();
    M.enhanceSearchInputs();
    M.syncMobileToastSwipeTargets();
    M.syncMobileHistoryStack();

    var watchAttr = function (el, cb) {
      if (!el || el.__mhAttrObs || typeof MutationObserver === 'undefined') return;
      el.__mhAttrObs = true;
      new MutationObserver(cb || scheduleSync).observe(el, {
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-expanded', 'disabled'],
      });
    };

    watchAttr(document.getElementById('rtFly'));
    watchAttr(document.getElementById('spdrawer'));
    watchAttr(document.getElementById('ctxMenu'));
    watchAttr(document.getElementById('aniCtx'));
    watchAttr(document.getElementById('rrCtx'));
    watchAttr(document.getElementById('importBox'));
    watchAttr(document.getElementById('wizard'));
    watchAttr(document.getElementById('readerLayer'));
    watchAttr(document.getElementById('readerMenu'));
    watchAttr(document.getElementById('readerVolPop'));
    watchAttr(document.getElementById('tab-lib'));
    watchAttr(document.getElementById('libStoreBtn'));
    watchAttr(document.getElementById('libCatBtn'));
    watchAttr(document.getElementById('rcRestore'));
    watchAttr(document.getElementById('rcPurge'));
    watchAttr(document.getElementById('bgLayer'), M.syncLookPreviews);

    var undoStack = document.getElementById('undoStack');
    if (undoStack && !undoStack.__mhUndoObs && typeof MutationObserver !== 'undefined') {
      undoStack.__mhUndoObs = true;
      new MutationObserver(M.syncMobileToastSwipeTargets).observe(undoStack, { childList: true });
    }

    var aniFinder = document.querySelector('.modal.anifinder');
    if (aniFinder && !aniFinder.__mhStripObs && typeof MutationObserver !== 'undefined') {
      aniFinder.__mhStripObs = true;
      new MutationObserver(M.enhanceAnimeFinderStrips).observe(aniFinder, { childList: true, subtree: true });
    }

    var dock = document.querySelector('.pdock');
    if (dock) {
      M.bindPlayerDockMobile(dock);
      watchAttr(dock);
    }
  }

  function scheduleSync() {
    var state = M.state;
    if (state.syncRaf) return;
    if (typeof requestAnimationFrame === 'function') {
      state.syncRaf = requestAnimationFrame(runSync);
    } else {
      runSync();
    }
  }

  M.scheduleSync = scheduleSync;

  M.onDeviceModeChanged = function (isMob) {
    M.syncResumePlacement();
    M.syncLookDrilldown();
    M.syncSettingsDrilldown();
    M.enhanceMobileSliders();
    M.enhanceMobileSettingsRows();
    M.polishMobileSettingsCopy();
    M.enhanceAnimeFinderStrips();
    M.polishMobileEmptyStates();
    M.syncGlobalScrim();
    M.syncTopBar();
    M.syncCapsuleBar();
    if (isMob) {
      M.decorateAllCards();
      M.syncMobileToastSwipeTargets();
    }
  };

  M.onMobileViewportChanged = function () {
    M.enhanceAnimeFinderStrips();
    M.syncTopBar();
    M.syncCapsuleBar();
  };

  function watchDynamicLayers() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;

    new MutationObserver(scheduleSync).observe(document.body, {
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'data-tab'],
    });

    var textNodes = ['libCount', 'libStoreName', 'aniSum', 'rcCount', 'railRecycleN', 'valBgZoom', 'valMask', 'valCardAlpha', 'valRadius', 'valPdBarAlpha'];
    for (var i = 0; i < textNodes.length; i += 1) {
      var n = document.getElementById(textNodes[i]);
      if (n) {
        new MutationObserver(scheduleSync).observe(n, { childList: true, characterData: true, subtree: true });
      }
    }

    var tabSet = document.getElementById('tab-set');
    if (tabSet) {
      new MutationObserver(scheduleSync).observe(tabSet, { childList: true, subtree: true });
    }

    var rcList = document.getElementById('rcList');
    if (rcList) rcList.addEventListener('change', scheduleSync, true);

    scheduleSync();
  }

  function init() {
    var state = M.state;
    if (state.inited || typeof document === 'undefined') return;
    state.inited = true;

    M.applyDeviceClasses();
    M.ensureTopBar();
    M.ensureCapsuleBar();
    M.syncResumePlacement();
    M.syncLookDrilldown();
    M.syncSettingsDrilldown();
    M.enhanceMobileSliders();
    M.enhanceMobileSettingsRows();
    M.polishMobileSettingsCopy();
    M.enhanceAnimeFinderStrips();
    M.polishMobileEmptyStates();
    M.enhanceSearchInputs();
    M.bindBottomNavErgonomics();
    M.bindSoftKeyboardState();
    M.bindMobileSettingsAutoSave();
    M.bindBackHistoryGesture();
    M.bindMobileResumeAndDetailErgonomics();
    M.bindContainerInteractions('libContent', 'lib');
    M.bindContainerInteractions('aniBody', 'anime');
    M.bindContainerInteractions('onlinePane', 'online');
    M.syncMobileToastSwipeTargets();
    watchDynamicLayers();

    var resizeTimer = 0;
    var onViewportChange = function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(M.applyDeviceClasses, 80);
    };
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('orientationchange', onViewportChange, { passive: true });
    if (typeof window.matchMedia === 'function') {
      try {
        var mq = window.matchMedia('(pointer: coarse)');
        if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', onViewportChange);
      } catch (e) { }
    }
  }

  if (typeof document !== 'undefined' && document.body) {
    M.applyDeviceClasses();
  }

  MHWEB.mobile = {
    detectDevice: M.detectDevice,
    applyDeviceClasses: M.applyDeviceClasses,
    isMobile: M.isMobileNow,
    getDevice: function () { return M.state.device; },
    openCardSheet: M.openCardSheet,
    closeCardSheet: M.closeCardSheet,
    openSliderAdjuster: M.openSliderAdjuster,
    closeAdjustSheet: M.closeAdjustSheet,
    syncTopbar: M.syncTopBar,
    syncThumbBar: M.syncCapsuleBar,
    popLayer: M.popMobileLayer,
    popUnifiedBack: M.popUnifiedBackLayer,
    resolveTopMobileLayer: M.resolveTopMobileLayer,
    resolveTopBackAction: M.resolveTopBackAction,
    countActiveNavLayers: M.countActiveNavLayers,
    evalToastSwipeDismiss: M.evalToastSwipeDismiss,
    paginateStripItems: M.paginateStripItems,
    shouldTriggerSettingsAutoSave: M.shouldTriggerSettingsAutoSave,
    init: init,
  };

  if (typeof document !== 'undefined' && document.body && document.body.classList.contains('mh-web')) {
    init();
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
