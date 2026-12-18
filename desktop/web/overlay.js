/* ============================================================================
   叠层栈
   ----------------------------------------------------------------------------
   带 .page 的 .modal 是一个"大页面"（详情 / 在线源 / 标签筛选 / 目录 / 导入）。
   同时只画栈顶：栈非空时主界面 .wrap 不画，被压在下面的页面也不画，背后始终是
   #glassLayer + 壁纸。显隐状态仍归弹层自己的 hidden 属性，这里只读 DOM 事实，
   开关逻辑保持单一。

   ⚠ 两条性能红线：
     1. 不读 getComputedStyle / offsetXxx —— 每次都会强制同步布局，
        详情/在线看一次插几百个节点时会把主线程拖死。
     2. body 只盯直接子节点的 .modal 增删，不盯 subtree。
   ============================================================================ */
'use strict';

var PAGES = (function () {
  var stack = [];
  var timer = 0;

  function shown(el) { return !el.hidden && el.isConnected; }

  function isModal(n) {
    return !!(n && n.nodeType === 1 && n.classList && n.classList.contains('modal'));
  }

  function attach(el) {
    if (el.__pgObs || !window.MutationObserver) return;
    el.__pgObs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        /* 关闭（hidden=true）立即收栈：主界面早一帧恢复绘制，
           避免关闭动画结束后才突然重绘整页的卡顿感。 */
        if (recs[i].attributeName === 'hidden' && el.hidden) { soon(); return; }
      }
      schedule();
    });
    el.__pgObs.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] });
  }

  /* 播放器停靠 / 全屏时，多个页并排显示，不适用"只画栈顶" —— 交给
     12-player-dock.css 的 .pd-under 规则管理。 */
  function stackable(el) {
    return el.classList.contains('page')
      && !el.classList.contains('pd-split')
      && !el.classList.contains('pd-full');
  }

  function scan() {
    timer = 0;
    var list = document.querySelectorAll('.modal.page');
    var i, el;
    /* 关闭或进入播放器模式的移出栈；新打开的压栈 —— 栈顺序 = 打开顺序 */
    for (i = stack.length - 1; i >= 0; i--) {
      if (!shown(stack[i]) || !stackable(stack[i])) stack.splice(i, 1);
    }
    for (i = 0; i < list.length; i++) {
      el = list[i];
      attach(el);
      if (stackable(el) && shown(el) && stack.indexOf(el) === -1) stack.push(el);
    }
    var top = stack.length ? stack[stack.length - 1] : null;
    for (i = 0; i < list.length; i++) {
      el = list[i];
      var idx = stack.indexOf(el);
      el.classList.toggle('page-top', idx !== -1 && el === top);
      el.classList.toggle('page-under', idx !== -1 && el !== top);
    }
    document.body.classList.toggle('has-page', !!top);
  }

  function schedule() {
    if (timer) return;
    /* setTimeout 而不是 rAF：后台窗口里 rAF 可能整段不触发，栈就停在旧状态。
       30ms 合并同一帧内的多次增删。 */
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
          /* 移除 = 页已关：立即收栈；新加 = 页刚开：合并 30ms。 */
          for (j = 0; j < removed.length; j++) if (isModal(removed[j])) { soon(); return; }
          for (j = 0; j < added.length; j++) if (isModal(added[j])) { schedule(); return; }
        }
      }).observe(document.body, { childList: true });
    }
    scan();
  }

  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', watch);
  else watch();

  return { rescan: scan };
})();