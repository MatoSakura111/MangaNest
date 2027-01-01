/* ============================================================================
   工具头拼接吸顶（漫画库 .libhead / 动画页 .anihead）
   ----------------------------------------------------------------------------
   - 工具头先随页面正常上滚，直到完全被上栏遮住（滚过 main 顶部内边距 + 自身高度）；
   - 这一刻才吸附到上栏下沿并切成与 .rail.scrolled 相同的毛玻璃（JS 加 .is-pinned），
     同时上栏毛玻璃也延后到这一刻才亮（topbar.js 通过 railPending() 询问本模块）；
   - 上栏底线隐藏，只在工具头下沿保留一条 hairline，形成上栏+工具头同一块玻璃的拼接；
   - 滚回顶部时，工具头回到原位的瞬间解除拼接（滞回：滚上去在回到原位前保持吸附）。
   ============================================================================ */
(function () {
  'use strict';

  var body = document.body;
  var mainEl = null;
  var heads = { lib: null, anime: null };
  var active = null;
  var pinned = false;
  var metrics = { P: 0, H: 0, pl: '24px', pr: '24px' };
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

  function measure(head) {
    if (!mainEl || !head) return;
    var cs = (typeof window.getComputedStyle === 'function') ? window.getComputedStyle(mainEl) : null;
    var P = cs ? parseFloat(cs.paddingTop) : 0;
    var pl = (cs && cs.paddingLeft) ? cs.paddingLeft : '24px';
    var pr = (cs && cs.paddingRight) ? cs.paddingRight : '24px';
    var rect = (typeof head.getBoundingClientRect === 'function') ? head.getBoundingClientRect() : null;
    var H = rect && typeof rect.height === 'number' ? rect.height : (head.offsetHeight || 0);
    metrics.P = isFinite(P) ? P : 0;
    metrics.H = isFinite(H) ? H : 0;
    metrics.pl = pl || '24px';
    metrics.pr = pr || '24px';
    if (head.style && typeof head.style.setProperty === 'function') {
      head.style.setProperty('--tool-head-h', metrics.H + 'px');
      head.style.setProperty('--tool-head-pl', metrics.pl);
      head.style.setProperty('--tool-head-pr', metrics.pr);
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
    applyClasses();
    emit();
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
