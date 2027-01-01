/* ============================================================================
   工具头拼接吸顶（漫画库 .libhead / 动画页 .anihead）
   ----------------------------------------------------------------------------
   - 工具头先随页面正常上滚，直到完全被上栏遮住（滚过 main 顶部内边距 + 自身高度）；
   - 这一刻工具头原位固定（position:fixed）到上栏正下方、原地淡入，不做位移动画；
   - 同时 main 顶部让出同高的一条带（margin-top），内容整体不位移；该带内没有滚动内容，
     工具头与上栏的毛玻璃都只采样同一份页面背景，因此两块完全一致、无缝拼接；
   - 上栏毛玻璃延后到同一刻才亮（topbar.js 通过 MHToolHead.railPending() 门控），
     拼接时隐藏上栏底线，只在工具头下沿保留一条 hairline；
   - 滚回顶部时，工具头回到原位的瞬间解除拼接（滞回：回到原位前保持吸附）。
   ============================================================================ */
(function () {
  'use strict';

  var body = document.body;
  var mainEl = null;
  var heads = { lib: null, anime: null };
  var active = null;
  var pinned = false;
  var metrics = { P: 0, H: 0, M: 0, pl: '24px', pr: '24px', top: 50 };
  var dirty = true;

  function isBlocked() {
    if (!body || !body.classList) return true;
    if (body.classList.contains('page-sub')) return true;
    if (body.classList.contains('has-page')) return true;
    if (body.classList.contains('pd-vid')) return true;
    if (body.classList.contains('online-mode-on')) return true;
    return false;
  }

  function tabOf() {
    if (!body) return '';
    if (body.getAttribute) {
      var a = body.getAttribute('data-tab');
      if (a != null) return a;
    }
    return (body.dataset && body.dataset.tab) || '';
  }

  function visible(el) {
    if (!el || el.hidden) return false;
    if (typeof el.getClientRects === 'function') {
      try { if (!el.getClientRects().length) return false; } catch (e) { }
    }
    return true;
  }

  function pickHead() {
    if (!body || !body.classList || isBlocked()) return null;
    var tab = tabOf();
    if (tab !== 'lib' && tab !== 'anime') return null;
    var el = tab === 'lib' ? heads.lib : heads.anime;
    return visible(el) ? el : null;
  }

  function rootStyle() {
    var de = document.documentElement;
    return de && de.style && typeof de.style.setProperty === 'function' ? de.style : null;
  }

  function measure(head) {
    if (!mainEl || !head) return;
    var cs = (typeof window.getComputedStyle === 'function') ? window.getComputedStyle(mainEl) : null;
    var hcs = (typeof window.getComputedStyle === 'function') ? window.getComputedStyle(head) : null;
    var P = cs ? parseFloat(cs.paddingTop) : 0;
    var pl = (cs && cs.paddingLeft) ? cs.paddingLeft : '24px';
    var prRaw = cs ? parseFloat(cs.paddingRight) : 24;
    if (!isFinite(prRaw)) prRaw = 24;
    var gutter = 0;
    if (typeof mainEl.offsetWidth === 'number' && typeof mainEl.clientWidth === 'number') {
      gutter = Math.max(0, mainEl.offsetWidth - mainEl.clientWidth);
    }
    var M = hcs ? parseFloat(hcs.marginBottom) : 0;
    var rect = (typeof head.getBoundingClientRect === 'function') ? head.getBoundingClientRect() : null;
    var H = rect && typeof rect.height === 'number' ? rect.height : (head.offsetHeight || 0);
    var rail = document.querySelector ? document.querySelector('.rail') : null;
    var top = 50;
    if (rail && typeof rail.getBoundingClientRect === 'function') {
      var rb = rail.getBoundingClientRect();
      if (rb && typeof rb.bottom === 'number' && isFinite(rb.bottom)) top = rb.bottom;
    }
    metrics.P = isFinite(P) ? P : 0;
    metrics.H = isFinite(H) ? H : 0;
    metrics.M = isFinite(M) ? M : 0;
    metrics.pl = pl || '24px';
    metrics.pr = (prRaw + gutter) + 'px';
    metrics.top = top;
    var st = rootStyle();
    if (st) {
      st.setProperty('--tool-head-h', metrics.H + 'px');
      st.setProperty('--tool-head-space', (metrics.H + metrics.M) + 'px');
      st.setProperty('--tool-head-top', metrics.top + 'px');
      st.setProperty('--tool-head-pl', metrics.pl);
      st.setProperty('--tool-head-pr', metrics.pr);
    }
    dirty = false;
  }

  function emit() {
    try {
      var ev = null;
      if (typeof window.CustomEvent === 'function') ev = new window.CustomEvent('mh:toolsticky');
      else if (document.createEvent) {
        ev = document.createEvent('Event');
        ev.initEvent('mh:toolsticky', false, false);
      }
      if (ev && typeof window.dispatchEvent === 'function') window.dispatchEvent(ev);
    } catch (e) { }
  }

  function applyClasses() {
    if (heads.lib && heads.lib.classList) heads.lib.classList.toggle('is-pinned', pinned && active === heads.lib);
    if (heads.anime && heads.anime.classList) heads.anime.classList.toggle('is-pinned', pinned && active === heads.anime);
    if (body && body.classList) body.classList.toggle('tool-head-pinned', pinned);
  }

  function setPinned(next) {
    next = !!next;
    if (next === pinned) return;
    pinned = next;
    var prevAnchor = '';
    if (mainEl && mainEl.style) {
      prevAnchor = mainEl.style.overflowAnchor || '';
      mainEl.style.overflowAnchor = 'none';
    }
    applyClasses();
    emit();
    if (mainEl && mainEl.style) {
      var restore = function () { try { mainEl.style.overflowAnchor = prevAnchor; } catch (e) { } };
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(restore);
      else restore();
    }
  }

  function clearPinned() {
    var was = pinned;
    pinned = false;
    if (heads.lib && heads.lib.classList) heads.lib.classList.remove('is-pinned');
    if (heads.anime && heads.anime.classList) heads.anime.classList.remove('is-pinned');
    if (body && body.classList) body.classList.remove('tool-head-pinned');
    if (was) emit();
  }

  function sync() {
    if (!mainEl) mainEl = document.querySelector('main');
    if (!mainEl) return;
    if (!heads.lib) heads.lib = document.querySelector('#tab-lib .libhead');
    if (!heads.anime) heads.anime = document.querySelector('#tab-anime .anihead');
    var next = pickHead();
    if (next !== active) {
      clearPinned();
      active = next;
      dirty = true;
    }
    if (!active) {
      clearPinned();
      return;
    }
    if (dirty) measure(active);
    var st = mainEl.scrollTop || 0;
    var hideAt = metrics.P + metrics.H;
    if (!pinned && st >= hideAt - 0.5) setPinned(true);
    else if (pinned && st <= metrics.P + 0.5) setPinned(false);
  }

  function railPending() {
    if (!mainEl) mainEl = document.querySelector('main');
    if (!heads.lib) heads.lib = document.querySelector('#tab-lib .libhead');
    if (!heads.anime) heads.anime = document.querySelector('#tab-anime .anihead');
    var h = pickHead();
    if (!h) return false;
    return !(h.classList && h.classList.contains('is-pinned'));
  }

  function onResize() {
    dirty = true;
    sync();
  }

  function bind() {
    body = document.body;
    mainEl = document.querySelector('main');
    if (!mainEl) return;
    heads.lib = document.querySelector('#tab-lib .libhead');
    heads.anime = document.querySelector('#tab-anime .anihead');
    mainEl.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('resize', onResize);
    window.addEventListener('mh:tabchange', function () {
      dirty = true;
      sync();
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(sync);
      }
    });
    if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
      document.fonts.ready.then(function () { dirty = true; sync(); });
    }
    if (typeof MutationObserver === 'function') {
      try {
        var mo = new MutationObserver(function () { sync(); });
        if (body) mo.observe(body, { attributes: true, attributeFilter: ['class', 'data-tab'] });
        ['tab-lib', 'tab-anime'].forEach(function (id) {
          var sec = document.getElementById(id);
          if (sec) mo.observe(sec, { attributes: true, attributeFilter: ['class'] });
        });
      } catch (e) { }
    }
    sync();
  }

  window.MHToolHead = { sync: sync, railPending: railPending };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
