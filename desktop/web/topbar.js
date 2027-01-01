/* ============================================================================
   顶栏辅助层
   ----------------------------------------------------------------------------
   只做四件事：滚动毛玻璃（.rail.scrolled）、在线源模式类（body.online-mode-on）、
   #topViewBtn 的视图图标与点击切换、#topNavMain 滑动下划线指示条。
   除插入 .railtabs-ind 指示节点外不搬动任何业务节点，布局归 index.html 与各模块。
   ============================================================================ */
(function () {
  'use strict';

  function byId(id) { return document.getElementById(id); }
  function raf(fn) {
    var r = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
    return r(fn);
  }

  /* ---------------- 1. 顶栏滚动毛玻璃 ---------------- */
  var rail = document.querySelector('.rail');
  var scrollRaf = 0, lastSub = null;

  /* 顶栏吸附态只反映当前可见根页滚动：进入子页（body.page-sub）时一律视为未吸附，不回写滚动位置。 */
  /* 漫画库/动画页存在工具头时，上栏毛玻璃延后到工具头完全被遮住并拼接的那一刻才亮
     （由 tool-head-sticky.js 的 MHToolHead.railPending() 回答）；其它页仍按 >8px 触发。 */
  function toolRailPending() {
    try {
      return !!(window.MHToolHead && typeof window.MHToolHead.railPending === 'function'
        && window.MHToolHead.railPending());
    } catch (e) { return false; }
  }
  function syncScrolled() {
    scrollRaf = 0;
    if (!rail) rail = document.querySelector('.rail');
    if (!rail) return;
    var mainEl = document.querySelector('main');
    var sub = !!(document.body && document.body.classList && document.body.classList.contains('page-sub'));
    lastSub = sub;
    var pending = !sub && toolRailPending();
    var on = !sub && !pending && !!((mainEl && mainEl.scrollTop > 8) || (window.scrollY || 0) > 8);
    rail.classList.toggle('scrolled', on);
  }
  function onScroll() {
    if (scrollRaf) return;
    scrollRaf = raf(syncScrolled);
  }

  /* ---------------- 2. 在线源模式类同步 ---------------- */
  function syncOnlineMode() {
    if (!document.body) return;
    var libSec = byId('tab-lib');
    var on = !!(libSec && libSec.classList && libSec.classList.contains('onlinemode'));
    if (!on && window.ONLINE && typeof window.ONLINE.isOn === 'function') {
      try { on = !!window.ONLINE.isOn(); } catch (e) { }
    }
    document.body.classList.toggle('online-mode-on', on);
  }

  /* ---------------- 3. 顶栏视图切换图标 ---------------- */
  var SVG_GRID = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">'
    + '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/>'
    + '<rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>';
  var SVG_LIST = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true">'
    + '<circle cx="5" cy="6.5" r="1" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="5" cy="17.5" r="1" fill="currentColor" stroke="none"/>'
    + '<path d="M9 6.5h11"/><path d="M9 12h11"/><path d="M9 17.5h11"/></svg>';

  function currentTab() {
    return (document.body && document.body.dataset && document.body.dataset.tab) || '';
  }

  function viewSeg(tab) {
    if (tab === 'lib') return { el: byId('viewSw'), attr: 'data-view' };
    if (tab === 'anime') return { el: byId('aniViewSw'), attr: 'data-aview' };
    return null;
  }

  /** 当前页的视图值：'thumb' = 网格，其它 = 列表；非 lib/anime 返回 null。 */
  function currentView() {
    var s = viewSeg(currentTab());
    if (!s) return null;
    var on = s.el && s.el.querySelector('button.on');
    return (on && on.getAttribute(s.attr)) || 'thumb';
  }

  function syncViewIcon() {
    var btn = byId('topViewBtn');
    if (!btn) return;
    var v = currentView();
    if (v === null) return;
    var grid = v === 'thumb';
    btn.innerHTML = grid ? SVG_GRID : SVG_LIST;
    var tip = grid ? '当前：缩略图网格 · 点击切换列表' : '当前：详细列表 · 点击切换网格';
    btn.setAttribute('aria-label', tip);
  }

  function onViewClick() {
    var s = viewSeg(currentTab());
    if (!s || !s.el) return;
    var cur = s.el.querySelector('button.on');
    var isThumb = !cur || cur.getAttribute(s.attr) === 'thumb';
    var want = isThumb ? 'card' : 'thumb';
    var target = s.el.querySelector('button[' + s.attr + '="' + want + '"]');
    if (target) target.click();
    raf(syncViewIcon);
  }

  /* ---------------- 4. 顶栏主导航滑动指示条（.railtabs-ind） ---------------- */
  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }

  function initRailTabsInd() {
    var nav = byId('topNavMain');
    if (!nav || !nav.classList || !nav.classList.contains('railtabs')) return;
    if (nav.querySelector('.railtabs-ind')) return;
    var ind = document.createElement('i');
    ind.className = 'railtabs-ind';
    ind.setAttribute('aria-hidden', 'true');
    nav.insertBefore(ind, nav.firstChild || null);
    nav.classList.add('has-ind');
    var rafPending = false;

    function place(instantOpt) {
      var on = nav.querySelector('button.active');
      var w = on ? on.offsetWidth : 0;
      if (!on || !w) {
        ind.style.opacity = '0';
        return;
      }
      var x = on.offsetLeft + 6;
      var bw = Math.max(0, w - 12);
      var instant = instantOpt || reducedMotion() || !ind.__indReady;
      var prev = ind.style.transition;
      if (instant) ind.style.transition = 'none';
      ind.style.width = bw + 'px';
      ind.style.transform = 'translateX(' + x + 'px)';
      ind.style.opacity = '1';
      if (instant) {
        void ind.offsetWidth;
        ind.style.transition = prev;
        ind.__indReady = 1;
      }
    }

    function schedulePlace(instantOpt) {
      if (rafPending) return;
      rafPending = true;
      raf(function () {
        rafPending = false;
        place(instantOpt);
      });
    }

    window.addEventListener('mh:tabchange', function () { schedulePlace(false); });
    window.addEventListener('resize', function () { place(true); });
    if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
      document.fonts.ready.then(function () { place(true); });
    }
    place(true);
  }

  /* ---------------- 启动 ---------------- */
  function init() {
    if (!document.body) return;

    rail = document.querySelector('.rail');
    var mainEl = document.querySelector('main');
    if (mainEl) mainEl.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    syncScrolled();

    syncOnlineMode();
    if (typeof MutationObserver === 'function') {
      var moOn = new MutationObserver(function () { syncOnlineMode(); });
      var opts = { attributes: true, attributeFilter: ['class', 'hidden'] };
      var libSec = byId('tab-lib');
      var pane = byId('onlinePane');
      if (libSec) moOn.observe(libSec, opts);
      if (pane) moOn.observe(pane, opts);
    }

    initRailTabsInd();

    var viewBtn = byId('topViewBtn');
    if (viewBtn) viewBtn.addEventListener('click', onViewClick);
    ['viewSw', 'aniViewSw'].forEach(function (id) {
      var sw = byId(id);
      if (sw) sw.addEventListener('click', function () { raf(syncViewIcon); });
    });
    syncViewIcon();

    window.addEventListener('mh:tabchange', function () {
      syncScrolled();
      syncOnlineMode();
      syncViewIcon();
    });
    window.addEventListener('mh:toolsticky', syncScrolled);
    if (typeof MutationObserver === 'function') {
      /* 只在 page-sub 投影翻转时补算，普通 body class 变化（如播放器栏显隐）不读 scrollTop 触发布局。 */
      new MutationObserver(function () {
        var sub = !!(document.body && document.body.classList && document.body.classList.contains('page-sub'));
        if (sub !== lastSub) onScroll();
      }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
