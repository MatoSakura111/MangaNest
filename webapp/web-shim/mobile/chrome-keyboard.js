/** 子模块：chrome-keyboard.js（从 chrome.js 拆分）：软键盘弹起状态（--m-kb-h / body.mh-kb-open）。 */
window.MHCHROME_KEYBOARD = function (C) {
  'use strict';
  var M = C.M;
  function bindSoftKeyboardState() {
    var state = M.state;
    if (typeof window === 'undefined' || window.__mhKbBound) return;
    window.__mhKbBound = true;

    function isEditable(el) {
      if (!el || !el.tagName) return false;
      var tag = el.tagName.toUpperCase();
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT') {
        var tp = (el.type || 'text').toLowerCase();
        return tp !== 'checkbox' && tp !== 'radio' && tp !== 'range' && tp !== 'button' && tp !== 'submit' && tp !== 'file';
      }
      return !!el.isContentEditable;
    }

    function syncKb() {
      if (!M.isMobileNow() || !document.body) {
        if (document.body) document.body.classList.remove('mh-kb-open');
        if (document.documentElement) document.documentElement.style.setProperty('--m-kb-h', '0px');
        return;
      }
      var curW = window.innerWidth || 0;
      if (Math.abs(curW - (state.kbLastW || 0)) > 60) {
        state.kbLastW = curW;
        state.kbBaseH = 0;
      }
      var editableFocused = isEditable(document.activeElement);
      var vv = window.visualViewport;
      var shrunk = false;
      if (vv) {
        if (document.documentElement && vv.height > 0) {
          document.documentElement.style.setProperty('--m-vh', Math.round(vv.height) + 'px');
        }
        if (!editableFocused) state.kbBaseH = Math.max(state.kbBaseH, vv.height, window.innerHeight || 0);
        var refH = Math.max(window.innerHeight || 0, state.kbBaseH || 0);
        shrunk = (refH - vv.height) > 120;
      }
      var kbOpen = !!(editableFocused && shrunk);
      var kb = kbOpen && vv ? Math.max(0, Math.round((window.innerHeight || 0) - vv.height - (vv.offsetTop || 0))) : 0;
      if (document.documentElement) document.documentElement.style.setProperty('--m-kb-h', kb + 'px');
      document.body.classList.toggle('mh-kb-open', kbOpen);
    }

    if (window.visualViewport) window.visualViewport.addEventListener('resize', syncKb);
    document.addEventListener('focusin', function () { setTimeout(syncKb, 80); }, true);
    document.addEventListener('focusout', function () { setTimeout(syncKb, 120); }, true);
  }
  return { bindSoftKeyboardState: bindSoftKeyboardState };
};
