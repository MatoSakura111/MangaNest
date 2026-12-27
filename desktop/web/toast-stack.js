/* #toast 弹簧入场增强：当 #toast 变成 .show 时重播一次 mh-toast-in 弹入。
   撤回提示条已独立到 core/undo.js + css/05f-undo.css（window.MHUNDO），
   旧的 .undo-stack 堆叠逻辑随 core.js 内联实现一并删除，本文件不再碰撤销条 DOM。 */
(function () {
  if (window.__MH_TOAST_STACK__) return;
  window.__MH_TOAST_STACK__ = true;

  var toastWasShown = false;
  var toastLastText = '';
  var springTimer = 0;

  function replaySpring(el) {
    el.classList.remove('mh-toast-in');
    void el.offsetWidth;
    el.classList.add('mh-toast-in');
    clearTimeout(springTimer);
    springTimer = setTimeout(function () {
      if (el) el.classList.remove('mh-toast-in');
    }, 620);
  }

  function syncToast(forceSpring) {
    var el = document.getElementById('toast');
    if (!el) return;
    var shown = el.classList.contains('show');
    var text = el.textContent || '';
    if (shown && (!toastWasShown || forceSpring || text !== toastLastText)) {
      replaySpring(el);
    }
    toastWasShown = shown;
    toastLastText = text;
  }

  function onMutations(records) {
    var needToast = false;
    var forceSpring = false;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      var t = r.target;
      if (!t || t.nodeType !== 1) continue;
      if (t.id === 'toast' || (t.closest && t.closest('#toast'))) {
        needToast = true;
        if (r.type === 'childList') forceSpring = true;
      }
    }
    if (needToast) syncToast(forceSpring);
  }

  function init() {
    syncToast(false);
    var root = document.body || document.documentElement;
    if (root && window.MutationObserver) {
      var mo = new MutationObserver(onMutations);
      mo.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class']
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
