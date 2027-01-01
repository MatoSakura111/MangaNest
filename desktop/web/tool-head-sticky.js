/* ============================================================================
   工具头常驻第二行（漫画库 .libhead / 动画页 .anihead）
   ----------------------------------------------------------------------------
   - 工具头始终固定在顶栏正下方（position:fixed），不随滚动移动、不隐藏/重现；
   - 当前页 main 顶部固定让出工具头高度，内容永远在工具头下方滚动，工具头后面只有页面背景，
     因此滚动态的毛玻璃与顶栏采样同一份背景、完全一致；
   - 毛玻璃状态由 topbar.js 与顶栏 .rail.scrolled 同步切换（body.tool-head-scrolled），
     只做背景/底线淡入淡出，不改任何布局尺寸，滚动或拖滚动条都不会抖；
   - 本脚本只做一次性的量测：顶栏底边、工具头高度、与内容对齐的左右内边距（含滚动条槽宽）。
   ============================================================================ */
(function () {
  'use strict';

  var mainEl = null;
  var rail = null;
  var heads = [];

  function rootStyle() {
    var de = document.documentElement;
    return de && de.style && typeof de.style.setProperty === 'function' ? de.style : null;
  }

  function measure() {
    if (!mainEl) mainEl = document.querySelector('main');
    if (!mainEl) return;
    if (!rail) rail = document.querySelector('.rail');
    if (!heads.length) {
      heads = [document.querySelector('#tab-lib .libhead'), document.querySelector('#tab-anime .anihead')]
        .filter(Boolean);
    }
    var cs = (typeof window.getComputedStyle === 'function') ? window.getComputedStyle(mainEl) : null;
    var pl = (cs && cs.paddingLeft) ? cs.paddingLeft : '24px';
    var prRaw = cs ? parseFloat(cs.paddingRight) : 24;
    if (!isFinite(prRaw)) prRaw = 24;
    var gutter = 0;
    if (typeof mainEl.offsetWidth === 'number' && typeof mainEl.clientWidth === 'number') {
      gutter = Math.max(0, mainEl.offsetWidth - mainEl.clientWidth);
    }
    var top = 50;
    if (rail && typeof rail.getBoundingClientRect === 'function') {
      var rb = rail.getBoundingClientRect();
      if (rb && typeof rb.bottom === 'number' && isFinite(rb.bottom)) top = rb.bottom;
    }
    var H = 0;
    for (var i = 0; i < heads.length; i++) {
      var el = heads[i];
      if (el.hidden) continue;
      if (typeof el.getClientRects === 'function') {
        try { if (!el.getClientRects().length) continue; } catch (e) { continue; }
      }
      var rect = (typeof el.getBoundingClientRect === 'function') ? el.getBoundingClientRect() : null;
      var h = rect && typeof rect.height === 'number' ? rect.height : (el.offsetHeight || 0);
      if (isFinite(h) && h > 0) { H = h; break; }
    }
    var st = rootStyle();
    if (st) {
      st.setProperty('--tool-head-top', top + 'px');
      st.setProperty('--tool-head-pl', pl || '24px');
      st.setProperty('--tool-head-pr', (prRaw + gutter) + 'px');
      if (H > 0) st.setProperty('--tool-head-h', H + 'px');
    }
  }

  function bind() {
    mainEl = document.querySelector('main');
    if (!mainEl) return;
    rail = document.querySelector('.rail');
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
