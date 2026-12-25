/**
 * MangaNest Web Mobile — Coalesced MutationObserver orchestration, bootstrap,
 * and public `MHWEB.mobile` API surface.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  // Scoped dirty flags so each observer only updates its owning UI slice.
  var ALL_SCOPES = {
    chrome: 1,
    capsule: 2,
    reader: 4,
    resume: 8,
    scrim: 16,
    look: 32,
    lookPreview: 64,
    settings: 128,
    strips: 256,
    empty: 512,
    search: 1024,
    toasts: 2048,
    history: 4096,
    wire: 8192,
  };
  var DEFAULT_MASK = ALL_SCOPES.chrome | ALL_SCOPES.capsule | ALL_SCOPES.scrim | ALL_SCOPES.history;
  var FULL_MASK = 16383;

  function scopeToMask(scope) {
    if (!scope) return DEFAULT_MASK;
    if (typeof scope === 'number') return scope;
    if (Array.isArray(scope)) {
      var m = 0;
      for (var i = 0; i < scope.length; i += 1) m |= (ALL_SCOPES[scope[i]] || 0);
      return m || DEFAULT_MASK;
    }
    return ALL_SCOPES[scope] || DEFAULT_MASK;
  }

  function registerObserver(obs) {
    var state = M.state;
    if (!state.observers) state.observers = [];
    state.observers.push(obs);
    return obs;
  }

  function drainObservers() {
    var list = M.state.observers;
    if (!list) return;
    for (var i = 0; i < list.length; i += 1) {
      try { list[i].takeRecords(); } catch (e) { }
    }
  }

  function readBodyExtSig() {
    var b = document.body;
    if (!b) return '';
    var cl = b.classList;
    return [
      b.getAttribute('data-tab') || 'lib',
      cl.contains('has-selbar') ? 1 : 0,
      cl.contains('has-anisel') ? 1 : 0,
      cl.contains('has-bg') ? 1 : 0,
      cl.contains('has-page') ? 1 : 0,
      cl.contains('pd-open') ? 1 : 0,
      cl.contains('pd-full') ? 1 : 0,
      cl.contains('wiz-on') ? 1 : 0,
      cl.contains('dark') ? 1 : 0,
    ].join('|');
  }

  // Single shared MutationObserver dispatching per-root dirty masks to rAF flush.
  function ensureSharedObserver() {
    var state = M.state;
    if (state.rootObserver || typeof MutationObserver === 'undefined') return state.rootObserver;
    state.obsRules = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;
    state.obsFallback = state.obsRules ? null : [];
    state.lastBodySig = readBodyExtSig();
    var getRule = function (node) {
      if (!node) return null;
      if (state.obsRules) return state.obsRules.get(node) || null;
      for (var i = 0; i < state.obsFallback.length; i += 1) {
        if (state.obsFallback[i].el === node) return state.obsFallback[i].rule;
      }
      return null;
    };
    var obs = new MutationObserver(function (records) {
      if (M.state.syncBusy) return;
      var mask = 0;
      var sawBodyChild = false;
      var sawBodyAttr = false;
      var cbs = null;
      for (var i = 0; i < records.length; i += 1) {
        var rec = records[i];
        var tgt = rec.target;
        if (tgt === document.body) {
          if (rec.type === 'childList') sawBodyChild = true;
          else if (rec.type === 'attributes') sawBodyAttr = true;
          continue;
        }
        var cur = tgt;
        var matched = null;
        while (cur && cur !== document.body) {
          var r = getRule(cur);
          if (r && (cur === tgt || r.subtree)) { matched = r; break; }
          cur = cur.parentNode;
        }
        if (!matched) continue;
        if (matched.cb) {
          if (!cbs) cbs = [];
          if (cbs.indexOf(matched.cb) === -1) cbs.push(matched.cb);
        } else if (rec.type === 'attributes') {
          mask |= matched.attrMask || matched.mask || 0;
        } else {
          mask |= matched.childMask || matched.mask || 0;
        }
      }
      if (sawBodyChild) {
        mask |= ALL_SCOPES.wire | ALL_SCOPES.reader | ALL_SCOPES.scrim | ALL_SCOPES.toasts | ALL_SCOPES.strips;
      }
      if (sawBodyAttr) {
        var nextSig = readBodyExtSig();
        if (nextSig !== state.lastBodySig) {
          var prevParts = state.lastBodySig.split('|');
          var nextParts = nextSig.split('|');
          state.lastBodySig = nextSig;
          if (prevParts[0] !== nextParts[0]) {
            mask |= ALL_SCOPES.chrome | ALL_SCOPES.capsule | ALL_SCOPES.resume | ALL_SCOPES.look | ALL_SCOPES.settings | ALL_SCOPES.history;
          }
          if (prevParts[1] !== nextParts[1] || prevParts[2] !== nextParts[2]) {
            mask |= ALL_SCOPES.capsule | ALL_SCOPES.history;
          }
          if (prevParts[3] !== nextParts[3] || prevParts[8] !== nextParts[8]) {
            mask |= ALL_SCOPES.look | ALL_SCOPES.lookPreview;
          }
          if (prevParts[4] !== nextParts[4] || prevParts[5] !== nextParts[5] || prevParts[6] !== nextParts[6] || prevParts[7] !== nextParts[7]) {
            mask |= ALL_SCOPES.capsule | ALL_SCOPES.history;
          }
        }
      }
      if (cbs) {
        for (var j = 0; j < cbs.length; j += 1) cbs[j]();
      }
      if (mask) scheduleSync(mask);
    });
    state.rootObserver = obs;
    registerObserver(obs);
    return obs;
  }

  function observeTarget(el, opts, rule, key) {
    if (!el || el[key]) return;
    var obs = ensureSharedObserver();
    if (!obs) return;
    var state = M.state;
    el[key] = true;
    var prev = state.obsRules ? state.obsRules.get(el) : null;
    if (!prev && state.obsFallback) {
      for (var i = 0; i < state.obsFallback.length; i += 1) {
        if (state.obsFallback[i].el === el) { prev = state.obsFallback[i].rule; break; }
      }
    }
    var merged = prev ? {
      attrMask: (prev.attrMask || 0) | (rule.attrMask || 0),
      childMask: (prev.childMask || 0) | (rule.childMask || 0),
      mask: (prev.mask || 0) | (rule.mask || 0),
      subtree: !!(prev.subtree || rule.subtree),
      cb: rule.cb || prev.cb || null,
    } : rule;
    if (state.obsRules) state.obsRules.set(el, merged);
    else if (!prev) state.obsFallback.push({ el: el, rule: merged });
    obs.observe(el, opts);
  }

  function watchEl(el, attrFilter, scopeMask, key, cb) {
    observeTarget(el, { attributes: true, attributeFilter: attrFilter }, { attrMask: scopeMask, cb: cb || null }, key);
  }

  function watchText(id, scopeMask) {
    var el = document.getElementById(id);
    if (!el) return;
    observeTarget(el, { childList: true, characterData: true, subtree: true }, { childMask: scopeMask, subtree: true }, '__mhTxtObs');
  }

  function wireScopedObservers() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    var ATTR_VIS = ['class', 'style', 'hidden', 'aria-expanded', 'disabled'];

    watchEl(document.getElementById('rtFly'), ATTR_VIS, ALL_SCOPES.scrim | ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('spdrawer'), ATTR_VIS, ALL_SCOPES.scrim | ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('ctxMenu'), ATTR_VIS, ALL_SCOPES.scrim | ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('aniCtx'), ATTR_VIS, ALL_SCOPES.scrim | ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('rrCtx'), ATTR_VIS, ALL_SCOPES.scrim | ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('importBox'), ATTR_VIS, ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('wizard'), ATTR_VIS, ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('readerLayer'), ATTR_VIS, ALL_SCOPES.reader | ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('readerMenu'), ATTR_VIS, ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('readerVolPop'), ATTR_VIS, ALL_SCOPES.history, '__mhAttrObs');
    watchEl(document.getElementById('tab-lib'), ['class', 'hidden', 'style'], ALL_SCOPES.chrome | ALL_SCOPES.capsule | ALL_SCOPES.search | ALL_SCOPES.empty, '__mhAttrObs');
    watchEl(document.getElementById('libStoreBtn'), ['hidden', 'disabled', 'class'], ALL_SCOPES.chrome, '__mhAttrObs');
    watchEl(document.getElementById('libCatBtn'), ['class', 'aria-expanded', 'hidden'], ALL_SCOPES.chrome, '__mhAttrObs');
    watchEl(document.getElementById('rcRestore'), ['disabled', 'hidden'], ALL_SCOPES.capsule, '__mhAttrObs');
    watchEl(document.getElementById('rcPurge'), ['disabled', 'hidden'], ALL_SCOPES.capsule, '__mhAttrObs');
    watchEl(document.getElementById('bgLayer'), ['style', 'class', 'hidden'], ALL_SCOPES.lookPreview, '__mhAttrObs');

    var chromeTextIds = ['libCount', 'libStoreName', 'aniSum'];
    for (var ci = 0; ci < chromeTextIds.length; ci += 1) watchText(chromeTextIds[ci], ALL_SCOPES.chrome);
    watchText('libSelCount', ALL_SCOPES.capsule);
    watchText('aniSelCount', ALL_SCOPES.capsule);
    watchText('rcCount', ALL_SCOPES.capsule | ALL_SCOPES.chrome);
    watchText('railRecycleN', ALL_SCOPES.settings | ALL_SCOPES.chrome);
    var lookTextIds = ['valBgZoom', 'valMask', 'valScrimBlur', 'valCardAlpha', 'valRadius', 'valPdBarAlpha'];
    for (var li = 0; li < lookTextIds.length; li += 1) watchText(lookTextIds[li], ALL_SCOPES.lookPreview | ALL_SCOPES.look);

    var tabSet = document.getElementById('tab-set');
    if (tabSet) {
      observeTarget(tabSet, { childList: true, subtree: true }, { childMask: ALL_SCOPES.settings, subtree: true }, '__mhSetObs');
    }

    var rcList = document.getElementById('rcList');
    if (rcList && !rcList.__mhRcBound) {
      rcList.__mhRcBound = true;
      rcList.addEventListener('change', function () { scheduleSync(ALL_SCOPES.capsule); }, true);
    }

    var undoStack = document.getElementById('undoStack');
    if (undoStack) {
      observeTarget(undoStack, { childList: true }, { childMask: ALL_SCOPES.toasts }, '__mhUndoObs');
    }

    var aniFinder = document.querySelector('.modal.anifinder');
    if (aniFinder) {
      observeTarget(aniFinder, { childList: true, subtree: true }, { childMask: ALL_SCOPES.strips, subtree: true }, '__mhStripObs');
    }

    var dock = document.querySelector('.pdock');
    if (dock) {
      M.bindPlayerDockMobile(dock);
      watchEl(dock, ATTR_VIS, ALL_SCOPES.history, '__mhAttrObs');
    }
  }

  function runSync() {
    var state = M.state;
    state.syncRaf = 0;
    var mask = state.syncFlags || DEFAULT_MASK;
    state.syncFlags = 0;
    if (state.syncBusy) return;
    state.syncBusy = true;
    try {
      M.ensureEscBackDelegate();
      var tab = (document.body && document.body.getAttribute('data-tab') || 'lib').trim();
      if ((mask & ALL_SCOPES.chrome) && M.isMobileNow() && !state.inPopHandling && document.body) {
        M.trackTabHistory(tab);
      }
      if (mask & ALL_SCOPES.reader) M.syncReaderState();
      if (mask & ALL_SCOPES.resume) M.syncResumePlacement();
      if (mask & ALL_SCOPES.scrim) M.syncGlobalScrim();
      if (mask & ALL_SCOPES.look) M.syncLookDrilldown();
      if (mask & ALL_SCOPES.settings) {
        M.syncSettingsDrilldown();
        M.enhanceMobileSettingsRows();
        M.polishMobileSettingsCopy();
      }
      if (mask & (ALL_SCOPES.look | ALL_SCOPES.settings)) M.enhanceMobileSliders();
      if (mask & ALL_SCOPES.strips) { M.enhanceAnimeFinderStrips(); M.enhanceSearchInputs(); }
      if (mask & ALL_SCOPES.empty) M.polishMobileEmptyStates();
      if (mask & ALL_SCOPES.chrome) M.syncTopBar();
      if (mask & ALL_SCOPES.capsule) M.syncCapsuleBar();
      if (mask & (ALL_SCOPES.lookPreview | ALL_SCOPES.look)) M.syncLookPreviews();
      if (mask & ALL_SCOPES.search) M.enhanceSearchInputs();
      if (mask & ALL_SCOPES.toasts) M.syncMobileToastSwipeTargets();
      if (mask & ALL_SCOPES.history) M.syncMobileHistoryStack();
      if (mask & ALL_SCOPES.wire) wireScopedObservers();
    } finally {
      drainObservers();
      state.syncBusy = false;
    }
  }

  function scheduleSync(scope) {
    var state = M.state;
    state.syncFlags = (state.syncFlags || 0) | scopeToMask(scope);
    if (state.syncBusy || state.syncRaf) return;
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
    observeTarget(document.body, {
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'data-tab'],
    }, { mask: 0 }, '__mhBodyObs');
    wireScopedObservers();
    scheduleSync(FULL_MASK);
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
    normalizeDetailDom: M.normalizeDetailDom,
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
