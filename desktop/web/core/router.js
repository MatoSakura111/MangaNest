'use strict';

/* ============================================================================
   全局返回/首页路由（window.MHROUTER）
   ----------------------------------------------------------------------------
   · curTab()：只读 body.dataset.tab（切页动画期间也不看残留 .active 的旧 section）。
   · back(tab)：委托 MHESC.back（与 Esc 同一入口）：真弹层 → 非小窗播放器 /
     小窗无当前标签子页时的播放器 → 当前标签栈顶子页 → 小窗播放器。
   · home(tab)：长按首页键：收瞬态层 → 阅读器 → 当前标签弹层与整叠子页（静默无撤回条）
     → 非小窗播放器（停靠/独立/全屏）；保留小窗继续播，最后回当前标签根页顶部。
   · hold：首页键 500ms 长按圆环（.holding）；位移 >8px / 抬起 / 失焦立即取消，短按不触发。
   · shouldShow/sync()：当前标签有子页，或本页非小窗播放器打开时显示 #railBack 与 #railHome；
     仅小窗开着不点亮当前根页面的返回/首页键（两者永远同显同隐）。
   ============================================================================ */
window.MHROUTER = (function () {
  var HOLD_MS = 500;
  var HOLD_SLOP = 8;
  var cancelHold = null;

  function curTab() {
    return (document.body && document.body.dataset && document.body.dataset.tab) || 'lib';
  }

  function hasSubpage(tab) {
    tab = tab || curTab();
    try {
      return !!(window.MHESC && typeof window.MHESC.hasSubpage === 'function' && window.MHESC.hasSubpage(tab));
    } catch (e) { return false; }
  }

  function isMini() {
    try {
      return !!(window.MHPLAYER && typeof window.MHPLAYER.isMini === 'function' && window.MHPLAYER.isMini());
    } catch (e) { return false; }
  }

  function hasPlayer() {
    try {
      return !!(window.MHPLAYER && typeof window.MHPLAYER.isOpen === 'function' && window.MHPLAYER.isOpen());
    } catch (e) { return false; }
  }

  function shouldShow(tab) {
    tab = tab || curTab();
    return hasSubpage(tab) || (hasPlayer() && !isMini());
  }

  /** 投影返回键与首页键显隐（同显同隐）；返回当前是否显示。 */
  function sync(tab) {
    var show = shouldShow(tab || curTab());
    var body = document.body;
    if (body && body.classList) body.classList.toggle('rail-back-on', show);
    if (!show && cancelHold) cancelHold();
    var ids = ['railBack', 'railHome'];
    for (var i = 0; i < ids.length; i++) {
      var btn = document.getElementById(ids[i]);
      if (btn) {
        btn.setAttribute('aria-hidden', show ? 'false' : 'true');
        btn.tabIndex = show ? 0 : -1;
      }
    }
    return show;
  }

  /** 返回动作：直接委托 MHESC.back（与 Esc 完全同路径），随后刷新显隐。 */
  function back(tab) {
    tab = tab || curTab();
    var handled = false;
    try {
      if (window.MHESC && typeof window.MHESC.back === 'function') handled = !!window.MHESC.back(tab);
    } catch (e) { }
    sync(tab);
    return handled;
  }

  function hideMenuEl(m) {
    if (!m || !m.classList || !m.classList.contains('show')) return;
    try {
      if (window.MHMOTION && typeof window.MHMOTION.hideMenu === 'function') {
        window.MHMOTION.hideMenu(m);
      } else {
        m.classList.remove('show');
        if ('hidden' in m || !m.classList.contains('mh-menu-leave')) m.hidden = true;
      }
    } catch (e) { }
  }

  /** 收起下拉/右键菜单/分类浮层/选集速跳浮层/抽屉/导入框等瞬态层。 */
  function dismissTransients() {
    try {
      if (window.MHEPLIST && typeof window.MHEPLIST.closePop === 'function') window.MHEPLIST.closePop();
    } catch (e) { }
    try {
      if (window.MHRT && typeof window.MHRT.close === 'function') window.MHRT.close();
    } catch (e) { }
    try {
      var seenMenus = [];
      function addMenu(m) { if (m && seenMenus.indexOf(m) < 0) seenMenus.push(m); }
      if (typeof document.querySelectorAll === 'function') {
        var menus = document.querySelectorAll('.ctxmenu.show');
        for (var i = 0; i < menus.length; i++) addMenu(menus[i]);
      }
      addMenu(document.getElementById('ctxMenu'));
      addMenu(document.getElementById('aniCtx'));
      for (var j = 0; j < seenMenus.length; j++) hideMenuEl(seenMenus[j]);
    } catch (e) { }
    try {
      if (window.PANEL && typeof window.PANEL.close === 'function'
          && (typeof window.PANEL.isOpen !== 'function' || window.PANEL.isOpen())) {
        window.PANEL.close();
      }
    } catch (e) { }
    try {
      var imp = document.getElementById('importBox');
      if (imp && !imp.hidden) {
        if (window.MHMOTION && typeof window.MHMOTION.hide === 'function') window.MHMOTION.hide(imp);
        else imp.hidden = true;
        if (window.MHFOCUS && typeof window.MHFOCUS.leave === 'function') window.MHFOCUS.leave(imp);
      }
    } catch (e) { }
  }

  /** 阅读器开着先关（在线阅读关闭会回填详情页，随后由 clearTab 一并收掉）。 */
  function closeReaderIfOpen() {
    var rs = window.readerState;
    var open = !!(rs && rs.open);
    if (!open) {
      var layer = document.getElementById('readerLayer');
      if (layer && !layer.hidden && !(layer.dataset && layer.dataset.closing)) open = true;
    }
    if (open && typeof window.readerClose === 'function') {
      try { window.readerClose(); return true; } catch (e) { }
    }
    return false;
  }

  /** 关闭非小窗播放器（停靠/独立/全屏）；小窗态保持播放不动。 */
  function closePlayerIfOpen() {
    var pl = window.MHPLAYER;
    if (!pl || typeof pl.isOpen !== 'function' || !pl.isOpen()) return null;
    if (typeof pl.isMini === 'function' && pl.isMini()) return null;
    try {
      if (typeof pl.close === 'function') return pl.close();
      if (typeof pl.escape === 'function') return pl.escape();
    } catch (e) { }
    return null;
  }

  /** 落根页收尾：静默清当前标签弹层与整叠子页，回顶部并重扫投影。 */
  function finishHome(tab) {
    try {
      if (window.MHESC && typeof window.MHESC.clearTab === 'function') {
        window.MHESC.clearTab(tab);
      } else if (window.MHESC) {
        var guard = 80;
        while (guard-- > 0 && typeof window.MHESC.popModal === 'function' && window.MHESC.popModal(tab)) { }
        guard = 80;
        while (guard-- > 0 && typeof window.MHESC.popPage === 'function' && window.MHESC.popPage(tab)) { }
      }
    } catch (e) { }
    if (tab !== curTab() && typeof window.gotoTab === 'function') {
      try { window.gotoTab(tab, { animate: false }); } catch (e) { }
    }
    try {
      if (typeof document.querySelector === 'function') {
        var main = document.querySelector('main');
        if (main) main.scrollTop = 0;
      }
    } catch (e) { }
    try {
      if (window.PAGES && typeof window.PAGES.rescan === 'function') window.PAGES.rescan();
    } catch (e) { }
    sync();
    return true;
  }

  /** 长按首页：直接回当前标签根页顶部（跨标签小窗保留）。
   *  非小窗播放器开着时先等它关闭落定（停靠页留在下方作退场背景，不走“只关左页”
   *  分支，避免留下无卡片的空壳 pd-split）；再静默清当前标签整叠子页。 */
  function home(tab) {
    var cur = curTab();
    tab = tab || cur;
    if (cancelHold) cancelHold();
    dismissTransients();
    closeReaderIfOpen();
    var pl = window.MHPLAYER;
    var closingP = null;
    if (pl && typeof pl.isOpen === 'function' && pl.isOpen()
        && !(typeof pl.isMini === 'function' && pl.isMini())) {
      closingP = closePlayerIfOpen();
    }
    if (closingP && typeof closingP.then === 'function') {
      closingP.then(function () { finishHome(tab); }, function () { finishHome(tab); });
      return true;
    }
    return finishHome(tab);
  }

  function bindHold(btn) {
    if (!btn || typeof btn.addEventListener !== 'function') return;
    var timer = 0;
    var active = false;
    var x0 = 0;
    var y0 = 0;
    var suppressClick = false;
    var winAttached = false;
    var docAttached = false;

    function clearTimer() {
      if (timer) {
        try { clearTimeout(timer); } catch (e) { }
        timer = 0;
      }
    }
    function detach() {
      if (winAttached && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancelEvt);
        window.removeEventListener('blur', onCancelEvt);
        winAttached = false;
      }
      if (docAttached && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVis);
        docAttached = false;
      }
    }
    function stop() {
      active = false;
      clearTimer();
      detach();
      try { btn.classList.remove('holding'); } catch (e) { }
    }
    cancelHold = stop;

    function onMove(ev) {
      if (!active) return;
      var x = (ev && typeof ev.clientX === 'number') ? ev.clientX : x0;
      var y = (ev && typeof ev.clientY === 'number') ? ev.clientY : y0;
      if (Math.abs(x - x0) > HOLD_SLOP || Math.abs(y - y0) > HOLD_SLOP) stop();
    }
    function onUp() {
      if (active) stop();
    }
    function onCancelEvt() {
      if (active) stop();
    }
    function onVis() {
      if (active && document.hidden) stop();
    }
    function attach() {
      if (!winAttached && typeof window.addEventListener === 'function' && typeof window.removeEventListener === 'function') {
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancelEvt);
        window.addEventListener('blur', onCancelEvt);
        winAttached = true;
      }
      if (!docAttached && typeof document.addEventListener === 'function' && typeof document.removeEventListener === 'function') {
        document.addEventListener('visibilitychange', onVis);
        docAttached = true;
      }
    }
    function trigger() {
      timer = 0;
      if (!active) return;
      active = false;
      detach();
      suppressClick = true;
      try { btn.classList.remove('holding'); } catch (e) { }
      try { home(); } catch (e) { }
    }

    btn.addEventListener('pointerdown', function (ev) {
      if (ev && ev.button !== undefined && ev.button !== 0) return;
      var body = document.body;
      if (body && body.classList && !body.classList.contains('rail-back-on')) return;
      suppressClick = false;
      stop();
      active = true;
      x0 = (ev && typeof ev.clientX === 'number') ? ev.clientX : 0;
      y0 = (ev && typeof ev.clientY === 'number') ? ev.clientY : 0;
      try { btn.classList.add('holding'); } catch (e) { }
      attach();
      timer = setTimeout(trigger, HOLD_MS);
    });
    btn.addEventListener('pointerleave', function () { if (active) stop(); });
    btn.addEventListener('pointercancel', function () { if (active) stop(); });
    btn.addEventListener('contextmenu', function (ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    });
    btn.addEventListener('click', function (ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      suppressClick = false;
    });
  }

  function bind() {
    var btn = document.getElementById('railBack');
    if (btn && !btn.__mhBackBound) {
      btn.__mhBackBound = true;
      btn.onclick = function () { back(); };
    }
    var hbtn = document.getElementById('railHome');
    if (hbtn && !hbtn.__mhHomeBound) {
      hbtn.__mhHomeBound = true;
      bindHold(hbtn);
    }
    sync();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  if (window.addEventListener) {
    window.addEventListener('mh:tabchange', function () { if (cancelHold) cancelHold(); sync(); });
    window.addEventListener('anim:tab', function () { sync(); });
  }

  return { back: back, home: home, sync: sync, hasSubpage: hasSubpage, shouldShow: shouldShow };
})();
