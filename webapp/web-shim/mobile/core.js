/**
 * MangaNest Web Mobile — Core runtime, device classification, shared state, and SVG icon table.
 *
 * All sibling modules under `webapp/web-shim/mobile/` attach their exports onto the shared
 * internal namespace `MHWEB._m` and are bundled into one versioned `mobile-*.js` file.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  var PHONE_UA_RE = /iPhone|iPod|Windows Phone|BlackBerry|Mobile Safari|Android.*Mobile|HarmonyOS.*Phone|\bMobile\b/i;
  var TABLET_UA_RE = /iPad|Tablet|PlayBook|Silk|Kindle|KFAPWI|SM-T|SM-P|SM-X|\bPad\b|Lenovo Tab|Mi Pad|Pixel Tablet|Android(?!.*Mobile)/i;

  function readEnv() {
    var nav = typeof navigator !== 'undefined' ? navigator : {};
    var win = typeof window !== 'undefined' ? window : {};
    var mm = typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : null;
    var coarse = false;
    var noHover = false;
    try {
      if (mm) {
        coarse = mm('(pointer: coarse)').matches;
        noHover = mm('(hover: none)').matches;
      }
    } catch (e) { }
    var uaMobile = false;
    try {
      if (nav.userAgentData && typeof nav.userAgentData.mobile === 'boolean') {
        uaMobile = nav.userAgentData.mobile;
      }
    } catch (e) { }
    var scr = (win && win.screen) ? win.screen : {};
    return {
      ua: nav.userAgent || '',
      platform: nav.platform || '',
      maxTouchPoints: Number(nav.maxTouchPoints) || 0,
      width: Number(win.innerWidth) || 0,
      height: Number(win.innerHeight) || 0,
      screenW: Number(scr.width) || 0,
      screenH: Number(scr.height) || 0,
      coarse: coarse,
      noHover: noHover,
      uaMobile: uaMobile,
    };
  }

  /**
   * Pure device classifier (delegates to `MHWEB.device.detectDevice` when loaded).
   */
  function detectDevice(env) {
    if (MHWEB.device && typeof MHWEB.device.detectDevice === 'function') {
      return MHWEB.device.detectDevice(env);
    }
    env = env || readEnv();
    var ua = String(env.ua || '');
    var platform = String(env.platform || '');
    var touchPts = Number(env.maxTouchPoints) || 0;
    var w = Number(env.width) || 0;
    var h = Number(env.height) || 0;
    var sw = Number(env.screenW) || 0;
    var sh = Number(env.screenH) || 0;
    var shortSide = (w > 0 && h > 0) ? Math.min(w, h) : w;
    var screenShort = (sw > 0 && sh > 0) ? Math.min(sw, sh) : 0;
    var screenLong = (sw > 0 && sh > 0) ? Math.max(sw, sh) : 0;

    var isPhoneUA = PHONE_UA_RE.test(ua);
    var isTabletUA = TABLET_UA_RE.test(ua);
    var isIPadDesktopUA = (/Macintosh/i.test(ua) || platform === 'MacIntel') && touchPts > 1;
    var isUAMobile = env.uaMobile === true;
    var isTouchPrimary = !!(env.coarse && env.noHover);
    var isNarrowViewport = w > 0 && w <= 768;
    var isLandscape = w > 0 && h > 0 && w > h;
    var isPortraitTall = w > 0 && h > 0 && !isLandscape && (h / w >= 1.55);

    var isMobile = isPhoneUA || isTabletUA || isIPadDesktopUA || isUAMobile || isTouchPrimary || isNarrowViewport;
    var isPhysicalPhone = isPhoneUA
      || (shortSide > 0 && shortSide < 600)
      || (screenShort > 0 && screenShort < 600)
      || (isTouchPrimary && !isTabletUA && !isIPadDesktopUA && isPortraitTall && w >= 820 && w <= 1120);

    var isTablet = false;
    if (isMobile) {
      if (isPhysicalPhone) isTablet = false;
      else if (isTabletUA || isIPadDesktopUA || shortSide >= 600) isTablet = true;
    }

    var phone = isMobile && !isTablet;
    var uiScale = 1;
    if (phone && w > 540) {
      if (!isLandscape) {
        var targetW = (screenShort >= 340 && screenShort <= 460) ? screenShort : 390;
        uiScale = Math.round(Math.min(2.65, Math.max(1, w / targetW)) * 100) / 100;
      } else if (screenLong > 0 && w > screenLong * 1.1) {
        var targetLand = Math.min(860, Math.max(640, screenLong));
        uiScale = Math.round(Math.min(1.6, Math.max(1, w / targetLand)) * 100) / 100;
      }
    }

    return {
      mobile: isMobile,
      tablet: isTablet,
      phone: phone,
      landscape: isLandscape,
      uiScale: uiScale,
      kind: !isMobile ? 'desktop' : (isTablet ? 'tablet' : 'phone'),
    };
  }

  var state = {
    inited: false,
    device: { mobile: false, tablet: false, phone: false, landscape: false, uiScale: 1, kind: 'desktop' },
    suppressClickUntil: 0,
    topbarEl: null,
    topbarKey: '',
    libSearchOpen: false,
    capsuleEl: null,
    capsuleKey: '',
    lookSub: '',
    setSub: '',
    setSubLabel: '',
    lookNavEl: null,
    lookNavKey: '',
    setNavEl: null,
    setNavKey: '',
    adjustEl: null,
    adjustPanelEl: null,
    adjustOpen: false,
    adjustTarget: null,
    sheetOpen: false,
    sheetEl: null,
    sheetCardEl: null,
    globalScrimEl: null,
    resumeHome: null,
    syncRaf: 0,
    syncFlags: 0,
    syncBusy: false,
    observers: [],
    adjustStopTimers: [],
    pdTapTimer: 0,
    pdLastTap: 0,
    pdLastX: 0,
    pdOsdTimer: 0,
    pdSuppressClickUntil: 0,
    readerChromeTimer: 0,
    readerLastScrollTop: 0,
    readerWasOpen: false,
    readerTapTimer: 0,
    kbLastW: 0,
    kbBaseH: 0,
    autoSaving: false,
    setAutoSaveTimer: 0,
    lookEnhanced: false,
    lookOrigNodes: [],
    lookOrigTexts: [],
    historyArmed: false,
    histDepth: 0,
    userActivated: false,
    suppressPopCount: 0,
    suppressPopTimer: 0,
    reconcileTimer: 0,
    inPopHandling: false,
    exitPromptUntil: 0,
    needsGestureRearm: false,
    tabHistory: [],
    lastTrackedTab: '',
    escDelegateBound: false,
  };

  function isMobileNow() {
    return !!(state.device && state.device.mobile);
  }

  function applyDeviceClasses() {
    if (typeof document === 'undefined' || !document.body) return state.device;
    var d = detectDevice();
    var prevMobile = state.device.mobile;
    state.device = d;
    var cl = document.body.classList;
    cl.toggle('mh-mobile', d.mobile);
    cl.toggle('mh-tablet', d.tablet);
    cl.toggle('mh-phone', d.phone);
    cl.toggle('mh-landscape', d.landscape);
    var scaled = !!(d.mobile && d.phone && d.uiScale > 1.05);
    if (document.documentElement) {
      document.documentElement.classList.toggle('mh-mobile-root', d.mobile);
      document.documentElement.style.zoom = scaled ? String(d.uiScale) : '';
      if (d.mobile) {
        var vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight || 0;
        if (vh > 0) document.documentElement.style.setProperty('--m-vh', Math.round(vh) + 'px');
      } else {
        document.documentElement.style.removeProperty('--m-vh');
      }
    }
    if (d.mobile) cl.remove('rail-compact');
    if (prevMobile !== d.mobile) {
      state.topbarKey = '';
      state.capsuleKey = '';
      if (!d.mobile) {
        state.lookSub = '';
        state.setSub = '';
        state.libSearchOpen = false;
        state.tabHistory = [];
        if (state.topbarEl) state.topbarEl.classList.remove('search-mode', 'is-scrolled');
        if (state.capsuleEl) state.capsuleEl.hidden = true;
        if (M.closeAdjustSheet) M.closeAdjustSheet();
        if (M.closeCardSheet) M.closeCardSheet();
        cl.remove('mh-kb-open', 'mh-subpage', 'mh-has-capsule', 'mh-cap-lib', 'mh-sheet-open', 'mh-reader-open');
      }
      if (MHWEB.syncPermBanner) {
        try { MHWEB.syncPermBanner(); } catch (e) { }
      }
      if (M.onDeviceModeChanged) M.onDeviceModeChanged(d.mobile);
    } else if (d.mobile && M.onMobileViewportChanged) {
      M.onMobileViewportChanged();
    }
    return d;
  }

  // Table-driven SVG primitives (zero boilerplate)
  var ICON_DEFS = {
    moreVert: {
      size: 21,
      els: [
        { tag: 'circle', cx: 12, cy: 5.5, r: 1.65, fill: 'currentColor', stroke: 'none' },
        { tag: 'circle', cx: 12, cy: 12, r: 1.65, fill: 'currentColor', stroke: 'none' },
        { tag: 'circle', cx: 12, cy: 18.5, r: 1.65, fill: 'currentColor', stroke: 'none' },
      ],
    },
    close: {
      size: 18,
      els: [
        { d: 'M6 6l12 12', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' },
        { d: 'M18 6L6 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' },
      ],
    },
    chevronDown: { size: 14, els: [{ d: 'M6 9l6 6 6-6' }] },
    chevronRight: { size: 16, els: [{ d: 'M9 6l6 6-6 6' }] },
    search: {
      size: 20,
      els: [{ tag: 'circle', cx: 10.5, cy: 10.5, r: 6.2 }, { d: 'M15.2 15.2L20 20' }],
    },
    filter: { size: 20, els: [{ d: 'M4 6h16M7 12h10M10 18h4' }] },
    sort: {
      size: 20,
      els: [{ d: 'M4 7h11M4 12h8M4 17h5' }, { d: 'M17 6v12M14 15l3 3 3-3' }],
    },
    layers: {
      size: 17,
      els: [
        { d: 'M12 3.5L3.5 8 12 12.5 20.5 8 12 3.5Z' },
        { d: 'M3.5 12.2L12 16.7 20.5 12.2' },
        { d: 'M3.5 16.4L12 20.9 20.5 16.4' },
      ],
    },
    grid: {
      size: 18,
      els: [
        { tag: 'rect', x: 4, y: 4, width: 6.5, height: 6.5, rx: 1.4 },
        { tag: 'rect', x: 13.5, y: 4, width: 6.5, height: 6.5, rx: 1.4 },
        { tag: 'rect', x: 4, y: 13.5, width: 6.5, height: 6.5, rx: 1.4 },
        { tag: 'rect', x: 13.5, y: 13.5, width: 6.5, height: 6.5, rx: 1.4 },
      ],
    },
    list: {
      size: 18,
      els: [
        { d: 'M8.5 6.5h11.5M8.5 12h11.5M8.5 17.5h11.5' },
        { tag: 'circle', cx: 4.8, cy: 6.5, r: 1.25, fill: 'currentColor', stroke: 'none' },
        { tag: 'circle', cx: 4.8, cy: 12, r: 1.25, fill: 'currentColor', stroke: 'none' },
        { tag: 'circle', cx: 4.8, cy: 17.5, r: 1.25, fill: 'currentColor', stroke: 'none' },
      ],
    },
    refresh: {
      size: 18,
      els: [{ d: 'M19 12a7 7 0 1 1-2.2-5.1' }, { d: 'M19.5 3.5v4.8h-4.8' }],
    },
    arrowBack: { size: 21, els: [{ d: 'M15 6l-6 6 6 6' }] },
    back: {
      size: 20,
      els: [
        { d: 'M19 12H5' },
        { d: 'M11 18l-6-6 6-6' },
      ],
    },
    wizard: {
      size: 19,
      els: [
        { d: 'M12 3l1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7z' },
        { d: 'M5 17l.9 2.1L8 20l-2.1.9L5 23l-.9-2.1L2 20l2.1-.9z' },
      ],
    },
    image: {
      size: 19,
      els: [
        { tag: 'rect', x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 },
        { tag: 'circle', cx: 8.8, cy: 9.5, r: 1.5 },
        { d: 'M4.5 17.5l4.8-4.8 3.2 3.2 2.7-2.7 4.3 4.3' },
      ],
    },
    palette: {
      size: 19,
      els: [
        { d: 'M12 3.5a8.5 8.5 0 1 0 0 17h1.2a2.3 2.3 0 0 0 1.6-3.9 2.2 2.2 0 0 1 1.6-3.8h1.5A2.6 2.6 0 0 0 20.5 10 6.5 6.5 0 0 0 12 3.5Z' },
        { tag: 'circle', cx: 7.5, cy: 10.5, r: 1, fill: 'currentColor', stroke: 'none' },
        { tag: 'circle', cx: 10.5, cy: 7.5, r: 1, fill: 'currentColor', stroke: 'none' },
        { tag: 'circle', cx: 14.5, cy: 7.8, r: 1, fill: 'currentColor', stroke: 'none' },
      ],
    },
    book: {
      size: 19,
      els: [
        { d: 'M4 6.2c2.5-1.3 5.2-1.3 8 .7 2.8-2 5.5-2 8-.7v11.6c-2.5-1.1-5.2-1.1-8 .8-2.8-1.9-5.5-1.9-8-.8z' },
        { d: 'M12 6.9v11.7' },
      ],
    },
    play: { size: 18, els: [{ d: 'M8 6.5l10 5.5-10 5.5z', fill: 'currentColor' }] },
    sliders: {
      size: 19,
      els: [
        { d: 'M4 7h16M4 12h16M4 17h16' },
        { tag: 'circle', cx: 9, cy: 7, r: 2, fill: 'currentColor' },
        { tag: 'circle', cx: 15, cy: 12, r: 2, fill: 'currentColor' },
        { tag: 'circle', cx: 10, cy: 17, r: 2, fill: 'currentColor' },
      ],
    },
    cloud: { size: 19, els: [{ d: 'M7 18h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 6.8 9.2 3.8 3.8 0 0 0 7 18Z' }] },
    folder: { size: 19, els: [{ d: 'M3.5 6.5h6l2 2h9v9a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-11Z' }] },
    archive: {
      size: 19,
      els: [
        { tag: 'rect', x: 3.5, y: 4.5, width: 17, height: 4, rx: 1.2 },
        { d: 'M5 8.5v9.5a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18V8.5' },
        { d: 'M9.5 12.5h5' },
      ],
    },
    wrench: { size: 19, els: [{ d: 'M14.7 6.3a4 4 0 0 0-5.4 5.4l-5 5a1.6 1.6 0 0 0 2.3 2.3l5-5a4 4 0 0 0 5.4-5.4l-2.1 2.1-2.3-2.3 2.1-2.1Z' }] },
    trash: {
      size: 19,
      els: [
        { d: 'M4.5 7h15M9.5 7V4.8c0-.5.4-.8.9-.8h3.2c.5 0 .9.3.9.8V7' },
        { d: 'M6.5 7l.8 11.4c.1.9.8 1.6 1.7 1.6h6c.9 0 1.6-.7 1.7-1.6L17.5 7' },
      ],
    },
    reset: { size: 18, els: [{ d: 'M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8' }, { d: 'M4.5 4.2v4.6h4.6' }] },
    checkSquare: {
      size: 18,
      els: [{ tag: 'rect', x: 4, y: 4, width: 16, height: 16, rx: 3 }, { d: 'M8.5 12.2l2.4 2.4 4.8-5.1' }],
    },
    star: {
      size: 18,
      els: [{ d: 'M12 3.8l2.5 5.1 5.6.8-4.1 4 .96 5.6L12 16.6l-4.96 2.7.96-5.6-4.1-4 5.6-.8z' }],
    },
    starFilled: {
      size: 18,
      els: [{ d: 'M12 3.8l2.5 5.1 5.6.8-4.1 4 .96 5.6L12 16.6l-4.96 2.7.96-5.6-4.1-4 5.6-.8z', fill: 'currentColor' }],
    },
    eye: {
      size: 18,
      els: [
        { d: 'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z' },
        { tag: 'circle', cx: 12, cy: 12, r: 2.8 },
      ],
    },
  };

  function icon(name, sizeOverride) {
    var def = ICON_DEFS[name] || ICON_DEFS.book;
    var ns = 'http://www.w3.org/2000/svg';
    var sz = String(sizeOverride || def.size || 20);
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', sz);
    svg.setAttribute('height', sz);
    svg.setAttribute('aria-hidden', 'true');
    for (var i = 0; i < def.els.length; i += 1) {
      var item = def.els[i];
      var node = document.createElementNS(ns, item.tag || 'path');
      var keys = Object.keys(item);
      for (var k = 0; k < keys.length; k += 1) {
        if (keys[k] === 'tag') continue;
        node.setAttribute(keys[k], String(item[keys[k]]));
      }
      svg.appendChild(node);
    }
    return svg;
  }

  function backIcon(sizeOverride) {
    var sz = String(sizeOverride || 20);
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', sz);
    svg.setAttribute('height', sz);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    var p1 = document.createElementNS(ns, 'path');
    p1.setAttribute('d', 'M19 12H5');
    var p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M11 18l-6-6 6-6');
    svg.appendChild(p1);
    svg.appendChild(p2);
    return svg;
  }

  function vibrateLight() {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(8);
      }
    } catch (e) { }
  }

  function fmtTime(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var mm = (h > 0 && m < 10 ? '0' : '') + m;
    var rr = (r < 10 ? '0' : '') + r;
    return h > 0 ? (h + ':' + mm + ':' + rr) : (mm + ':' + rr);
  }

  function clickById(id) {
    var el = document.getElementById(id);
    if (el) el.click();
  }

  function getActiveViewMode(swId, attr) {
    var onBtn = document.querySelector('#' + swId + ' button.on');
    return onBtn ? (onBtn.getAttribute(attr) || 'thumb') : 'thumb';
  }

  function toggleViewSwitch(swId) {
    var other = document.querySelector('#' + swId + ' button:not(.on)');
    if (other) other.click();
    if (M.scheduleSync) M.scheduleSync();
  }

  function scrollMainTop() {
    var mainEl = document.querySelector('main');
    if (mainEl) mainEl.scrollTop = 0;
  }

  function isSubPageActive() {
    var tab = (document.body && document.body.getAttribute('data-tab')) || 'lib';
    if (tab === 'recycle') return true;
    if (tab === 'look' && state.lookSub) return true;
    if (tab === 'set' && state.setSub) return true;
    return false;
  }

  M.state = state;
  M.detectDevice = detectDevice;
  M.isMobileNow = isMobileNow;
  M.applyDeviceClasses = applyDeviceClasses;
  M.icon = icon;
  M.backIcon = backIcon;
  M.vibrateLight = vibrateLight;
  M.fmtTime = fmtTime;
  M.clickById = clickById;
  M.getActiveViewMode = getActiveViewMode;
  M.toggleViewSwitch = toggleViewSwitch;
  M.scrollMainTop = scrollMainTop;
  M.isSubPageActive = isSubPageActive;
})(typeof globalThis !== 'undefined' ? globalThis : window);
