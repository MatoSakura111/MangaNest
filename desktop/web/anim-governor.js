/* 契约：装饰性无限 CSS 动画按视口可见性与页面可见性自动 paused/running，离屏与隐藏页不占合成开销。
   仅暴露 window.MHAnimGovernor.init/refresh；不改选择器、不改布局、不新增定时器与全局变量。 */
(function () {
  'use strict';
  var SELECTORS = [
    '.scrow[data-s="run"] .scdot',
    '#bootVeil .boot-dots i',
    '.wz-ring svg',
    '.wz-ring .ra',
    '.afdots i',
    '.srowstrip.is-loading .stripcell',
    'img.skel:not(.skeldone)',
    '.anispin',
    '.anibar i',
    '#readerLoad .rl-dots i'
  ].join(',');
  var tracked = new Set();
  var inView = new WeakSet();
  var queue = new Map();
  var observer = null;
  var started = false;
  var rafId = 0;

  function reduced() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function flush() {
    rafId = 0;
    queue.forEach(function (state, el) {
      if (el.style.animationPlayState !== state) el.style.animationPlayState = state;
    });
    queue.clear();
  }

  function schedule(el, state) {
    if (queue.get(el) === state) return;
    queue.set(el, state);
    if (!rafId) rafId = requestAnimationFrame(flush);
  }

  function desired(el) {
    return (!document.hidden && inView.has(el)) ? 'running' : 'paused';
  }

  function scan() {
    var els = document.querySelectorAll(SELECTORS);
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (tracked.has(el)) continue;
      tracked.add(el);
      observer.observe(el);
      if (document.hidden) schedule(el, 'paused');
    }
  }

  function onVisibility() {
    if (document.hidden) {
      tracked.forEach(function (el) { schedule(el, 'paused'); });
    } else {
      tracked.forEach(function (el) { schedule(el, desired(el)); });
    }
  }

  function init() {
    if (started || reduced()) return;
    started = true;
    observer = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (e.isIntersecting) inView.add(e.target);
        else inView.delete(e.target);
        schedule(e.target, desired(e.target));
      }
    }, { rootMargin: '200px 0px' });
    document.addEventListener('visibilitychange', onVisibility);
    scan();
  }

  function refresh() {
    if (reduced() || !observer) return;
    tracked.forEach(function (el) {
      if (el.isConnected) return;
      observer.unobserve(el);
      tracked.delete(el);
      inView.delete(el);
      queue.delete(el);
    });
    scan();
  }

  window.MHAnimGovernor = { init: init, refresh: refresh };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
