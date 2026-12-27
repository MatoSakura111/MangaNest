/* ============================================================================
   叠层投影（PAGES）
   ----------------------------------------------------------------------------
   只按 DOM 事实与 MHESC 打开顺序做纯 CSS 投影：page-top / page-under / has-page /
   page-sub（当前标签处于导航子页）。PAGES 自身不保存任何页面顺序栈。
   开关逻辑仍归弹层自身的 hidden 属性；不读 getComputedStyle / offsetXxx。
   ============================================================================ */
'use strict';

var PAGES = (function () {
  var timer = 0;

  function shown(el) { return !el.hidden && el.isConnected; }

  function activeTab() {
    return (document.body && document.body.dataset && document.body.dataset.tab) || 'lib';
  }
  function stamp(el) {
    if (el && el.nodeType === 1 && el.classList && el.classList.contains('page')
        && !el.hasAttribute('data-mh-tab')) {
      el.setAttribute('data-mh-tab', activeTab());
    }
  }

  function isModal(n) {
    return !!(n && n.nodeType === 1 && n.classList && n.classList.contains('modal'));
  }

  function attach(el) {
    if (el.__pgObs || !window.MutationObserver) return;
    el.__pgObs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        if (recs[i].attributeName === 'hidden' && el.hidden) { soon(); return; }
      }
      schedule();
    });
    el.__pgObs.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] });
  }

  function stackable(el) {
    return el.classList.contains('page')
      && !el.classList.contains('pd-split')
      && !el.classList.contains('pd-full');
  }

  function scan() {
    timer = 0;
    var tab = activeTab();
    var list = document.querySelectorAll('.modal.page');
    var mine = [], layeredMine = [], i, el;
    for (i = 0; i < list.length; i++) {
      el = list[i];
      if (!el.hidden) stamp(el);
      attach(el);
      if (el.getAttribute('data-mh-tab') !== tab || !shown(el)) continue;
      if (stackable(el)) mine.push(el);
      else if (el.classList.contains('pd-split') || el.classList.contains('pd-full')) layeredMine.push(el);
    }

    /* 打开顺序唯一真源是 MHESC；未走 MHESC 的静态页只按 DOM 顺序补齐投影位置。 */
    var seq = [];
    if (window.MHESC && typeof window.MHESC.pageElements === 'function') {
      var tracked = window.MHESC.pageElements(tab);
      for (i = 0; i < tracked.length; i++) {
        if (mine.indexOf(tracked[i]) !== -1 && seq.indexOf(tracked[i]) === -1) seq.push(tracked[i]);
      }
    }
    for (i = 0; i < mine.length; i++) if (seq.indexOf(mine[i]) === -1) seq.push(mine[i]);

    var top = seq.length ? seq[seq.length - 1] : null;
    for (i = 0; i < list.length; i++) {
      el = list[i];
      var layered = layeredMine.indexOf(el) !== -1;
      var topVisible = !!top && el === top;
      el.classList.toggle('page-top', topVisible);
      el.classList.toggle('page-under', !(layered || topVisible));
    }
    document.body.classList.toggle('has-page', !!top || layeredMine.length > 0);
    document.body.classList.toggle('page-sub', !!top);
    try {
      if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
    } catch (e) { }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(scan, 30);
  }

  function soon() {
    if (timer) { clearTimeout(timer); timer = 0; }
    scan();
  }

  function watch() {
    if (window.MutationObserver) {
      new MutationObserver(function (recs) {
        for (var i = 0; i < recs.length; i++) {
          var added = recs[i].addedNodes, removed = recs[i].removedNodes, j;
          for (j = 0; j < removed.length; j++) if (isModal(removed[j])) { soon(); return; }
          for (j = 0; j < added.length; j++) if (isModal(added[j])) {
            if (added[j].classList.contains('page')) stamp(added[j]);
            schedule(); return;
          }
        }
      }).observe(document.body, { childList: true });
    }
    scan();
  }

  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', watch);
  else watch();

  return {
    rescan: scan,
    /** 当前主标签是否有投影显示中的页面（纯 DOM/类查询，不读内部栈）。 */
    hasPage: function (tab) {
      if (tab && String(tab) !== activeTab()) return false;
      return !!(document.body && document.body.classList && document.body.classList.contains('has-page'));
    }
  };
})();
