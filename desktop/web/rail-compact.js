/* ============================================================================
   分类浮层控制器
   ----------------------------------------------------------------------------
   把 #railTags 收进 body 下的浮层 .rtfly（.rail 的 overflow 会裁掉绝对定位），
   只负责 #libCatBtn 的开合、定位、点外面/换页/窄屏关闭与按钮激活态。
   ============================================================================ */
'use strict';

(function () {
  var catBtn = get('libCatBtn');
  var tags = get('railTags');
  var fly = document.createElement('div');
  fly.className = 'rtfly';
  fly.id = 'rtFly';
  fly.setAttribute('role', 'dialog');
  fly.setAttribute('aria-modal', 'true');
  fly.setAttribute('aria-label', '分类筛选');
  fly.setAttribute('tabindex', '-1');
  if (tags) {
    fly.appendChild(tags);
    tags.removeAttribute('hidden');
  }
  if (document.body) document.body.appendChild(fly);
  var host = get('railTagsHost');
  if (host && !host.children.length) {
    if (host.parentNode) host.parentNode.removeChild(host);
  }

  var escPop = null;

  function isOpen() {
    return !!fly.classList.contains('open');
  }

  /** 对齐触发按钮：浮层贴在分类图标正下方并约束在视口内（宽度按 296 兜底）。 */
  function placeFly() {
    if (!catBtn) return;
    var r = catBtn.getBoundingClientRect();
    var left = Math.max(12, Math.min(r.left, window.innerWidth - 308));
    fly.style.left = Math.round(left) + 'px';
    fly.style.top = Math.round(r.bottom + 8) + 'px';
  }

  function pushEsc() {
    if (escPop) return;
    /* MHESC 的 dispatchEsc 只调用 fn 不会自动出栈，所以 onEsc 必须经 closeFly → popEsc
       调用 disposer 注销本条；popEsc 先置空 escPop、disposer 自带 removed 幂等保护，不会重复弹栈。 */
    function onEsc() { closeFly(); }
    try {
      if (typeof escPush === 'function') escPop = escPush(onEsc, { modal: false });
      else if (window.MHESC && typeof window.MHESC.push === 'function') {
        escPop = window.MHESC.push(onEsc, { modal: false });
      }
    } catch (e) { escPop = null; }
  }

  function popEsc() {
    if (!escPop) return;
    var p = escPop;
    escPop = null;
    try { p(); } catch (e) { }
  }

  function openFly() {
    if (tags) tags.style.display = '';
    fly.classList.add('open');
    if (catBtn) {
      catBtn.setAttribute('aria-expanded', 'true');
      catBtn.classList.add('is-open');
    }
    placeFly();
    pushEsc();
    if (window.MHFOCUS && typeof window.MHFOCUS.enter === 'function') {
      var first = fly.querySelector('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])');
      window.MHFOCUS.enter(fly, first);
    }
  }

  function closeFly() {
    fly.classList.remove('open');
    if (catBtn) {
      catBtn.setAttribute('aria-expanded', 'false');
      catBtn.classList.remove('is-open');
    }
    popEsc();
    if (window.MHFOCUS && typeof window.MHFOCUS.leave === 'function') window.MHFOCUS.leave(fly);
  }

  function toggleFly() {
    if (isOpen()) closeFly(); else openFly();
  }

  if (catBtn) {
    catBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var body = document.body;
      if (body && body.classList.contains('online-mode-on')) return;
      var tab = (body && body.dataset && body.dataset.tab) || '';
      if (tab !== 'lib') return;
      toggleFly();
    });
  }

  /* 点外面关闭：捕获阶段统一处理，命中浮层或触发按钮时放行 */
  document.addEventListener('pointerdown', function (ev) {
    if (!isOpen()) return;
    var t = ev.target;
    if (!t) return;
    if (fly.contains(t)) return;
    if (catBtn && (t === catBtn || catBtn.contains(t))) return;
    closeFly();
  }, true);

  window.addEventListener('resize', function () {
    if (window.innerWidth < 700) {
      closeFly();
    } else if (isOpen()) {
      placeFly();
    }
  });

  function syncCatState() {
    if (!catBtn) return;
    var on = !!(document.body && document.body.dataset && document.body.dataset.rtfilter === '1');
    catBtn.classList.toggle('on', on);
  }
  syncCatState();

  window.addEventListener('mh:tabchange', function () {
    var t = (document.body && document.body.dataset && document.body.dataset.tab) || '';
    if (t !== 'lib') closeFly();
    syncCatState();
  });

  if (document.body && typeof MutationObserver === 'function') {
    new MutationObserver(syncCatState).observe(document.body, {
      attributes: true,
      attributeFilter: ['data-rtfilter']
    });
  }

  window.MHRT = {
    open: openFly,
    close: closeFly,
    toggle: toggleFly,
    isOpen: isOpen
  };

  window.MHRAIL = {
    isCompact: function () { return false; },
    isOpen: isOpen,
    toggle: toggleFly,
    width: function () { return 0; },
    setWidth: function () { }
  };
})();
