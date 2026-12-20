/* Dev-only visual QA HUD. Inert unless ?qa=1 or window.toggleQaHud() is called. */
(function () {
  'use strict';

  var INLINE_VARS = [
    '--bg', '--text', '--sub', '--ink', '--ink-2',
    '--line', '--hover', '--input',
    '--glass-tint', '--glass-alpha', '--card-alpha',
    '--scrim', '--mask-alpha', '--wash-alpha'
  ];

  var THEME_LIGHT = {
    '--bg': '#f2f4f8',
    '--text': '#101318',
    '--sub': '#333a45',
    '--ink': '#101318',
    '--ink-2': '#333a45',
    '--line': 'rgba(15,23,42,.10)',
    '--hover': 'rgba(15,23,42,.06)',
    '--input': 'rgba(255,255,255,.72)',
    '--glass-tint': '255,255,255'
  };

  var THEME_DARK = {
    '--bg': '#0d1524',
    '--text': '#f2f5f9',
    '--sub': '#b7c3d1',
    '--ink': '#f2f5f9',
    '--ink-2': '#b7c3d1',
    '--line': 'rgba(255,255,255,.12)',
    '--hover': 'rgba(255,255,255,.09)',
    '--input': 'rgba(255,255,255,.07)',
    '--glass-tint': '18,24,36'
  };

  var GUIDE_SELECTORS = '.topbar,.ws-topbar,.libhead,.grid,.thumbgrid,.anigrid,.modalbox';
  var state = {
    mounted: false,
    collapsed: false,
    theme: 'real',
    bg: 'real',
    guides: false,
    snap: null,
    hud: null,
    simBg: null,
    guideOverlay: null,
    rafId: 0,
    ro: null,
    refs: {}
  };

  function snapshotState() {
    var htmlStyle = document.documentElement.style;
    var body = document.body;
    var bodyStyle = body.style;
    var bgLayer = document.getElementById('bgLayer');
    var htmlVars = {};
    var bodyVars = {};
    for (var i = 0; i < INLINE_VARS.length; i++) {
      var k = INLINE_VARS[i];
      htmlVars[k] = htmlStyle.getPropertyValue(k);
      bodyVars[k] = bodyStyle.getPropertyValue(k);
    }
    return {
      dark: body.classList.contains('dark'),
      hasBg: body.classList.contains('has-bg'),
      htmlVars: htmlVars,
      bodyVars: bodyVars,
      bgLayer: bgLayer ? {
        backgroundImage: bgLayer.style.backgroundImage,
        backgroundColor: bgLayer.style.backgroundColor,
        backgroundSize: bgLayer.style.backgroundSize,
        backgroundPosition: bgLayer.style.backgroundPosition,
        transform: bgLayer.style.transform,
        transformOrigin: bgLayer.style.transformOrigin
      } : null
    };
  }

  function restoreVar(style, key, val) {
    if (val) style.setProperty(key, val);
    else style.removeProperty(key);
  }

  function setBothVar(key, val) {
    document.documentElement.style.setProperty(key, val);
    document.body.style.setProperty(key, val);
  }

  function restoreSnapshot() {
    if (!state.snap) return;
    var body = document.body;
    var htmlStyle = document.documentElement.style;
    var bodyStyle = body.style;
    body.classList.toggle('dark', state.snap.dark);
    body.classList.toggle('has-bg', state.snap.hasBg);
    body.classList.remove('qa-bg-sim-light', 'qa-guides');
    for (var i = 0; i < INLINE_VARS.length; i++) {
      var k = INLINE_VARS[i];
      restoreVar(htmlStyle, k, state.snap.htmlVars[k]);
      restoreVar(bodyStyle, k, state.snap.bodyVars[k]);
    }
    var bgLayer = document.getElementById('bgLayer');
    if (bgLayer && state.snap.bgLayer) {
      bgLayer.style.backgroundImage = state.snap.bgLayer.backgroundImage;
      bgLayer.style.backgroundColor = state.snap.bgLayer.backgroundColor;
      bgLayer.style.backgroundSize = state.snap.bgLayer.backgroundSize;
      bgLayer.style.backgroundPosition = state.snap.bgLayer.backgroundPosition;
      bgLayer.style.transform = state.snap.bgLayer.transform;
      bgLayer.style.transformOrigin = state.snap.bgLayer.transformOrigin;
    }
    if (state.simBg && state.simBg.parentNode) state.simBg.parentNode.removeChild(state.simBg);
    state.simBg = null;
  }

  function ensureSimBg() {
    if (state.simBg && state.simBg.parentNode) return state.simBg;
    var el = document.createElement('div');
    el.id = 'qaSimBg';
    var bgLayer = document.getElementById('bgLayer');
    if (bgLayer && bgLayer.parentNode) {
      bgLayer.parentNode.insertBefore(el, bgLayer.nextSibling);
    } else {
      document.body.insertBefore(el, document.body.firstChild);
    }
    state.simBg = el;
    return el;
  }

  function applySimulation() {
    if (!state.snap) return;
    var body = document.body;
    var htmlStyle = document.documentElement.style;
    var bodyStyle = body.style;
    var bgLayer = document.getElementById('bgLayer');

    for (var i = 0; i < INLINE_VARS.length; i++) {
      var k = INLINE_VARS[i];
      restoreVar(htmlStyle, k, state.snap.htmlVars[k]);
      restoreVar(bodyStyle, k, state.snap.bodyVars[k]);
    }

    var isDark = state.snap.dark;
    if (state.theme === 'light') {
      isDark = false;
      body.classList.remove('dark');
      Object.keys(THEME_LIGHT).forEach(function (key) { setBothVar(key, THEME_LIGHT[key]); });
    } else if (state.theme === 'dark') {
      isDark = true;
      body.classList.add('dark');
      Object.keys(THEME_DARK).forEach(function (key) { setBothVar(key, THEME_DARK[key]); });
    } else {
      body.classList.toggle('dark', state.snap.dark);
    }

    body.classList.remove('qa-bg-sim-light');
    if (state.bg === 'real') {
      body.classList.toggle('has-bg', state.snap.hasBg);
      if (state.simBg && state.simBg.parentNode) state.simBg.parentNode.removeChild(state.simBg);
      state.simBg = null;
      if (bgLayer && state.snap.bgLayer) {
        bgLayer.style.backgroundImage = state.snap.bgLayer.backgroundImage;
        bgLayer.style.backgroundColor = state.snap.bgLayer.backgroundColor;
      }
    } else if (state.bg === 'none') {
      body.classList.remove('has-bg');
      if (state.simBg && state.simBg.parentNode) state.simBg.parentNode.removeChild(state.simBg);
      state.simBg = null;
      if (bgLayer) {
        bgLayer.style.backgroundImage = 'none';
        bgLayer.style.backgroundColor = '';
      }
    } else {
      body.classList.add('has-bg');
      if (!isDark) body.classList.add('qa-bg-sim-light');
      if (bgLayer) {
        bgLayer.style.backgroundImage = 'none';
        bgLayer.style.backgroundColor = 'transparent';
      }
      ensureSimBg();
      var alpha = state.bg === 'sim-0' ? '0' : '0.35';
      var scrim = state.bg === 'sim-0' ? '0' : '0.25';
      setBothVar('--glass-alpha', alpha);
      setBothVar('--card-alpha', alpha);
      setBothVar('--scrim', scrim);
      setBothVar('--mask-alpha', scrim);
      setBothVar('--wash-alpha', '0');
    }

    body.classList.toggle('qa-guides', state.guides);
    syncButtons();
    scheduleGuideDraw();
    updateReadout();
  }

  function syncButtons() {
    var refs = state.refs;
    if (!refs.themeBtns) return;
    refs.themeBtns.forEach(function (b) {
      b.classList.toggle('on', b.dataset.qaTheme === state.theme);
    });
    refs.bgBtns.forEach(function (b) {
      b.classList.toggle('on', b.dataset.qaBg === state.bg);
    });
    if (refs.guideBtn) {
      refs.guideBtn.classList.toggle('on', state.guides);
      refs.guideBtn.textContent = state.guides ? 'Guides: On' : 'Guides: Off';
    }
    if (refs.hud && refs.collapseBtn) {
      refs.hud.classList.toggle('qa-collapsed', state.collapsed);
      refs.collapseBtn.textContent = state.collapsed ? '+' : '−';
      refs.collapseBtn.title = state.collapsed ? 'Expand HUD' : 'Collapse HUD';
    }
  }

  function measureWidth(selector) {
    var el = document.querySelector(selector);
    if (!el) return null;
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return Math.round(rect.width) + 'px';
  }

  function updateReadout() {
    var r = state.refs;
    if (!r.vSize) return;
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var dpr = Number(window.devicePixelRatio || 1);
    var resolvedTheme = document.body.classList.contains('dark') ? 'dark' : 'light';
    var bgLabels = { real: 'real', none: 'no-wp', 'sim-0': 'sim 0%', 'sim-35': 'sim 35%' };

    r.vSize.textContent = vw + '×' + vh;
    r.vDpr.textContent = (Math.round(dpr * 100) / 100) + 'x';
    r.vTheme.textContent = state.theme === 'real' ? 'real (' + resolvedTheme + ')' : state.theme;
    r.vBg.textContent = bgLabels[state.bg] || state.bg;

    var parts = [];
    var libW = measureWidth('.libbody');
    var aniW = measureWidth('.anibody');
    if (libW) parts.push('.lib ' + libW);
    if (aniW) parts.push('.ani ' + aniW);
    r.vCont.textContent = parts.length ? parts.join(' · ') : '—';
  }

  function drawGuides() {
    state.rafId = 0;
    if (!state.mounted || !state.guides) {
      if (state.guideOverlay && state.guideOverlay.parentNode) {
        state.guideOverlay.parentNode.removeChild(state.guideOverlay);
      }
      state.guideOverlay = null;
      return;
    }
    var overlay = state.guideOverlay;
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'qaGuideOverlay';
      document.body.appendChild(overlay);
      state.guideOverlay = overlay;
    }
    while (overlay.firstChild) overlay.removeChild(overlay.firstChild);

    var nodes = document.querySelectorAll(GUIDE_SELECTORS);
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (state.hud && state.hud.contains(el)) continue;
      var rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 16) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      var cls = (el.className && typeof el.className === 'string')
        ? el.className.trim().split(/\s+/)[0]
        : el.tagName.toLowerCase();
      var badge = document.createElement('span');
      badge.className = 'qa-guide-badge';
      badge.textContent = '.' + cls + ' ' + Math.round(rect.width) + 'px';
      badge.style.left = Math.max(4, Math.round(rect.left + 4)) + 'px';
      badge.style.top = Math.max(4, Math.round(rect.top + 4)) + 'px';
      overlay.appendChild(badge);
    }
  }

  function scheduleGuideDraw() {
    if (!state.mounted) return;
    if (!state.rafId) state.rafId = window.requestAnimationFrame(drawGuides);
  }

  function onViewportChange() {
    updateReadout();
    if (state.guides) scheduleGuideDraw();
  }

  function makeBtn(label, cls, attrs, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { b.dataset[k] = attrs[k]; });
    }
    b.addEventListener('click', onClick);
    return b;
  }

  function bindDrag(handle, box) {
    var startX = 0, startY = 0, origLeft = 0, origTop = 0, dragging = false;
    handle.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      var rect = box.getBoundingClientRect();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      box.style.left = origLeft + 'px';
      box.style.top = origTop + 'px';
      box.style.right = 'auto';
      box.style.bottom = 'auto';
      box.classList.add('qa-dragging');
      if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    handle.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var maxX = Math.max(6, window.innerWidth - box.offsetWidth - 6);
      var maxY = Math.max(6, window.innerHeight - box.offsetHeight - 6);
      var nx = Math.min(maxX, Math.max(6, origLeft + (e.clientX - startX)));
      var ny = Math.min(maxY, Math.max(6, origTop + (e.clientY - startY)));
      box.style.left = Math.round(nx) + 'px';
      box.style.top = Math.round(ny) + 'px';
    });
    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      box.classList.remove('qa-dragging');
      if (handle.releasePointerCapture && e && e.pointerId !== undefined) {
        try { handle.releasePointerCapture(e.pointerId); } catch (_) { }
      }
    }
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);
  }

  function addReadoutRow(parent, label) {
    var k = document.createElement('span');
    k.className = 'qa-rk';
    k.textContent = label;
    var v = document.createElement('span');
    v.className = 'qa-rv';
    v.textContent = '—';
    parent.appendChild(k);
    parent.appendChild(v);
    return v;
  }

  function resetAll() {
    state.theme = 'real';
    state.bg = 'real';
    state.guides = false;
    restoreSnapshot();
    if (state.guideOverlay && state.guideOverlay.parentNode) {
      state.guideOverlay.parentNode.removeChild(state.guideOverlay);
      state.guideOverlay = null;
    }
    syncButtons();
    updateReadout();
  }

  function mountHud() {
    if (state.mounted) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', mountHud, { once: true });
      return;
    }
    state.snap = snapshotState();
    state.mounted = true;

    var hud = document.createElement('aside');
    hud.id = 'qaHud';
    hud.setAttribute('aria-label', 'Visual QA HUD');

    var head = document.createElement('div');
    head.className = 'qa-head';

    var title = document.createElement('span');
    title.className = 'qa-title';
    var dot = document.createElement('span');
    dot.className = 'qa-dot';
    var titleText = document.createElement('span');
    titleText.textContent = 'Visual QA';
    title.appendChild(dot);
    title.appendChild(titleText);

    var headActs = document.createElement('div');
    headActs.className = 'qa-head-acts';
    var collapseBtn = makeBtn('−', 'qa-icon-btn', null, function () {
      state.collapsed = !state.collapsed;
      syncButtons();
    });
    var closeBtn = makeBtn('×', 'qa-icon-btn', null, function () { unmountHud(); });
    closeBtn.title = 'Reset & Close';
    headActs.appendChild(collapseBtn);
    headActs.appendChild(closeBtn);
    head.appendChild(title);
    head.appendChild(headActs);

    var body = document.createElement('div');
    body.className = 'qa-body';

    var themeRow = document.createElement('div');
    themeRow.className = 'qa-row';
    var themeLbl = document.createElement('div');
    themeLbl.className = 'qa-label';
    themeLbl.textContent = 'Theme';
    var themeSeg = document.createElement('div');
    themeSeg.className = 'qa-seg';
    var themeBtns = [
      ['Real', 'real'],
      ['Light', 'light'],
      ['Dark', 'dark']
    ].map(function (item) {
      return makeBtn(item[0], 'qa-btn', { qaTheme: item[1] }, function () {
        state.theme = item[1];
        applySimulation();
      });
    });
    themeBtns.forEach(function (b) { themeSeg.appendChild(b); });
    themeRow.appendChild(themeLbl);
    themeRow.appendChild(themeSeg);

    var bgRow = document.createElement('div');
    bgRow.className = 'qa-row';
    var bgLbl = document.createElement('div');
    bgLbl.className = 'qa-label';
    bgLbl.textContent = 'Background';
    var bgSeg = document.createElement('div');
    bgSeg.className = 'qa-seg';
    var bgBtns = [
      ['Real', 'real'],
      ['No-WP', 'none'],
      ['0%', 'sim-0'],
      ['35%', 'sim-35']
    ].map(function (item) {
      return makeBtn(item[0], 'qa-btn', { qaBg: item[1] }, function () {
        state.bg = item[1];
        applySimulation();
      });
    });
    bgBtns.forEach(function (b) { bgSeg.appendChild(b); });
    bgRow.appendChild(bgLbl);
    bgRow.appendChild(bgSeg);

    var acts = document.createElement('div');
    acts.className = 'qa-actions';
    var guideBtn = makeBtn('Guides: Off', 'qa-btn', null, function () {
      state.guides = !state.guides;
      applySimulation();
    });
    var resetBtn = makeBtn('Reset', 'qa-btn', null, resetAll);
    acts.appendChild(guideBtn);
    acts.appendChild(resetBtn);

    var readout = document.createElement('div');
    readout.className = 'qa-readout';
    var vSize = addReadoutRow(readout, 'Viewport');
    var vDpr = addReadoutRow(readout, 'DPR');
    var vTheme = addReadoutRow(readout, 'Theme');
    var vBg = addReadoutRow(readout, 'BG Mode');
    var vCont = addReadoutRow(readout, 'Container');

    body.appendChild(themeRow);
    body.appendChild(bgRow);
    body.appendChild(acts);
    body.appendChild(readout);
    hud.appendChild(head);
    hud.appendChild(body);
    document.body.appendChild(hud);

    state.hud = hud;
    state.refs = {
      hud: hud,
      collapseBtn: collapseBtn,
      themeBtns: themeBtns,
      bgBtns: bgBtns,
      guideBtn: guideBtn,
      vSize: vSize,
      vDpr: vDpr,
      vTheme: vTheme,
      vBg: vBg,
      vCont: vCont
    };

    bindDrag(head, hud);
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('scroll', scheduleGuideDraw, { passive: true, capture: true });
    if (typeof window.ResizeObserver === 'function') {
      state.ro = new window.ResizeObserver(onViewportChange);
      state.ro.observe(document.documentElement);
    }
    syncButtons();
    updateReadout();
  }

  function unmountHud() {
    if (!state.mounted) return;
    resetAll();
    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', scheduleGuideDraw, { capture: true });
    if (state.ro) {
      state.ro.disconnect();
      state.ro = null;
    }
    if (state.hud && state.hud.parentNode) state.hud.parentNode.removeChild(state.hud);
    state.hud = null;
    state.snap = null;
    state.refs = {};
    state.collapsed = false;
    state.mounted = false;
  }

  window.toggleQaHud = function () {
    if (state.mounted) unmountHud();
    else mountHud();
    return state.mounted;
  };

  try {
    if (new URLSearchParams(window.location.search).get('qa') === '1') {
      mountHud();
    }
  } catch (_) { }
})();
