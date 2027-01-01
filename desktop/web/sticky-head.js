'use strict';

/* 工具头行吸顶判态：sentinel + IntersectionObserver，零滚动监听。
   范围：动画 .anihead、漫画根页 #tab-lib .libhead、在线源 #onHead.onbar。
   哨兵（1px 高、负 margin 抵消占位）置于头行前；哨兵滚出 main 顶部即给头行加
   .is-stuck（仅吸顶态走毛玻璃底，见 07c/05c/08c 归属 CSS），离开即移除。
   切页 / 在线源模式切换后可见性变化由 IO 自动重算（无需轮询）；
   无 IntersectionObserver 环境直接不启用，不抛错。 */
(function (root) {
  var TARGETS = ['.anihead', '#tab-lib .libhead', '#onlinePane #onHead'];

  function create(doc, win) {
    var mainEl = doc.querySelector('main');
    var observed = [];

    function applyStuck(head, stuck) {
      if (!head || !head.classList || !head.classList.toggle) return;
      head.classList.toggle('is-stuck', !!stuck);
    }

    function observeHead(head) {
      if (!head || head.__mhStickyHead) return null;
      var IO = win.IntersectionObserver;
      if (typeof IO !== 'function') return null;
      if (!head.parentNode || !head.parentNode.insertBefore) return null;

      var sentinel = doc.createElement('div');
      sentinel.className = 'mh-sticky-sentinel';
      sentinel.setAttribute('aria-hidden', 'true');
      if (sentinel.style) {
        sentinel.style.height = '1px';
        sentinel.style.margin = '0 0 -1px';
        sentinel.style.padding = '0';
        sentinel.style.pointerEvents = 'none';
      }
      head.parentNode.insertBefore(sentinel, head);

      var io = new IO(function (records) {
        for (var i = 0; i < records.length; i++) {
          var visible = !!records[i].isIntersecting;
          var hasBox = head.offsetHeight === undefined ? true : head.offsetHeight > 0;
          applyStuck(head, !visible && hasBox);
        }
      }, { root: mainEl || null, threshold: 0, rootMargin: '-1px 0px 0px 0px' });
      io.observe(sentinel);

      head.__mhStickyHead = { head: head, sentinel: sentinel, io: io };
      observed.push(head.__mhStickyHead);
      return io;
    }

    function collectTargets() {
      var heads = [];
      for (var t = 0; t < TARGETS.length; t++) {
        var list = doc.querySelectorAll(TARGETS[t]);
        if (!list) continue;
        for (var i = 0; i < list.length; i++) {
          if (list[i]) heads.push(list[i]);
        }
      }
      return heads;
    }

    function init() {
      var heads = collectTargets();
      for (var i = 0; i < heads.length; i++) observeHead(heads[i]);
      return observed.length;
    }

    function rescan() {
      if (typeof win.IntersectionObserver !== 'function') return;
      var heads = collectTargets();
      for (var i = 0; i < heads.length; i++) observeHead(heads[i]);
    }

    function destroy() {
      for (var i = 0; i < observed.length; i++) {
        var entry = observed[i];
        try { if (entry.io && entry.io.disconnect) entry.io.disconnect(); } catch (_) { /* noop */ }
        if (entry.sentinel && entry.sentinel.parentNode && entry.sentinel.parentNode.removeChild) {
          try { entry.sentinel.parentNode.removeChild(entry.sentinel); } catch (_) { /* noop */ }
        }
        if (entry.head) entry.head.__mhStickyHead = null;
      }
      observed.length = 0;
    }

    return {
      init: init,
      rescan: rescan,
      destroy: destroy,
      observeHead: observeHead,
      _observed: observed
    };
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.MHSticky) {
    var api = create(document, window);
    window.MHSticky = api;
    function boot() {
      api.init();
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('mh:tabchange', function () { api.rescan(); });
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }
})(typeof window !== 'undefined' ? window : null);
