/* ============================================================================
   工具头常驻第二行（漫画库 .libhead / 动画页 .anihead）
   ----------------------------------------------------------------------------
   - 工具头已移到 .stage 里的独立 .toolrow 行（在 section 之外）：不随滚动移动、
     不受页签切换的 section transform 动画影响，也不隐藏/重现；
   - 当前页 main 顶部固定留出 8px 内边距贴紧工具头，内容在工具头下方滚动，工具头后面只有页面背景；
   - 毛玻璃状态由 topbar.js 与顶栏 .rail.scrolled 同步切换（body.tool-head-scrolled），
     只做背景/底线淡入淡出，不改任何布局尺寸，滚动或拖滚动条都不会抖；
   - 本脚本只做一次性的量测：与 main 内容对齐的左右内边距（含滚动条槽宽）。
   ============================================================================ */
(function () {
  'use strict';

  var mainEl = null;

  function rootStyle() {
    var de = document.documentElement;
    return de && de.style && typeof de.style.setProperty === 'function' ? de.style : null;
  }

  function measure() {
    if (!mainEl) mainEl = document.querySelector('main');
    if (!mainEl) return;
    var cs = (typeof window.getComputedStyle === 'function') ? window.getComputedStyle(mainEl) : null;
    var pl = (cs && cs.paddingLeft) ? cs.paddingLeft : '24px';
    var prRaw = cs ? parseFloat(cs.paddingRight) : 24;
    if (!isFinite(prRaw)) prRaw = 24;
    var gutter = 0;
    if (typeof mainEl.offsetWidth === 'number' && typeof mainEl.clientWidth === 'number') {
      gutter = Math.max(0, mainEl.offsetWidth - mainEl.clientWidth);
    }
    var st = rootStyle();
    if (st) {
      st.setProperty('--tool-head-pl', pl || '24px');
      st.setProperty('--tool-head-pr', (prRaw + gutter) + 'px');
    }
  }

  function bind() {
    mainEl = document.querySelector('main');
    if (!mainEl) return;
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('mh:tabchange', function () {
      measure();
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(measure);
    });
    if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
      document.fonts.ready.then(measure);
    }
    if (typeof MutationObserver === 'function') {
      try {
        new MutationObserver(measure).observe(document.body, {
          attributes: true, attributeFilter: ['class', 'data-tab']
        });
      } catch (e) { }
    }
  }

  window.MHToolHead = { measure: measure };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
