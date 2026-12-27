'use strict';

/* ============================================================================
   全局返回路由（window.MHROUTER）
   ----------------------------------------------------------------------------
   · curTab()：只读 body.dataset.tab（切页动画期间也不看残留 .active 的旧 section）。
   · back(tab)：委托 MHESC.back（与 Esc 同一入口）：真弹层 → 非小窗播放器 /
     小窗无当前标签子页时的播放器 → 当前标签栈顶子页 → 小窗播放器。
   · shouldShow/sync()：当前标签有子页，或本页非小窗播放器打开时显示 #railBack；
     仅小窗开着不点亮当前根页面的返回键。
   ============================================================================ */
window.MHROUTER = (function () {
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

  /** 投影返回键显隐；返回当前是否显示。 */
  function sync(tab) {
    var show = shouldShow(tab || curTab());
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
    window.addEventListener('anim:tab', function () { sync(); });
  }

  return { back: back, sync: sync, hasSubpage: hasSubpage, shouldShow: shouldShow };
})();
