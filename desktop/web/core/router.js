'use strict';

/* ============================================================================
   全局返回路由（window.MHROUTER）
   ----------------------------------------------------------------------------
   · back(tab)：与 Esc 共用 MHESC 同一套分发（MHESC.back），不另造第二套页面栈；
     栈顶子页 → pop；栈空且播放器在 → 关播放器；根页 → 无操作。
   · sync()：把「当前标签有子页 / 播放器（含小窗）在」投影到顶栏 .railbrand 槽位：
     body.rail-back-on 切换返回键与品牌（visibility 占位，tabs 不横移）。
   · 调用点：overlay.js rescan、core/base.js MHESC push/pop、core/nav.js gotoTab；
     player-dock.js 开/关播放器或切小窗后调用 window.MHROUTER.sync()。
   ============================================================================ */
window.MHROUTER = (function () {
  function curTab() {
    try {
      if (typeof window.currentTab === 'function') {
        var t = window.currentTab();
        if (t) return t;
      }
    } catch (e) { }
    return (document.body && document.body.dataset && document.body.dataset.tab) || 'lib';
  }

  function hasSubpage(tab) {
    tab = tab || curTab();
    var has = false;
    try {
      if (window.PAGES && typeof window.PAGES.hasPage === 'function') has = !!window.PAGES.hasPage(tab);
    } catch (e) { }
    if (!has) {
      try {
        if (window.MHESC && typeof window.MHESC.hasPage === 'function') has = !!window.MHESC.hasPage(tab);
      } catch (e) { }
    }
    return has;
  }

  function hasPlayer() {
    try {
      return !!(window.MHPLAYER && typeof window.MHPLAYER.isOpen === 'function' && window.MHPLAYER.isOpen());
    } catch (e) { return false; }
  }

  function shouldShow(tab) {
    return hasSubpage(tab) || hasPlayer();
  }

  /** 投影返回键显隐；返回当前是否显示。 */
  function sync(tab) {
    var show = shouldShow(tab);
    var body = document.body;
    if (body && body.classList) body.classList.toggle('rail-back-on', show);
    var btn = document.getElementById('railBack');
    if (btn) {
      btn.setAttribute('aria-hidden', show ? 'false' : 'true');
      btn.tabIndex = show ? 0 : -1;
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

  function bind() {
    var btn = document.getElementById('railBack');
    if (btn && !btn.__mhBackBound) {
      btn.__mhBackBound = true;
      btn.onclick = function () { back(); };
    }
    sync();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  if (window.addEventListener) {
    window.addEventListener('mh:tabchange', function () { sync(); });
  }

  return { back: back, sync: sync, hasSubpage: hasSubpage, shouldShow: shouldShow };
})();
