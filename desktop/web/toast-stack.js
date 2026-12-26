/* Stacked undo toast interaction enhancer (Lucian #070/#435).
   Enhances existing #toast and .undo-stack produced by core.js:
   - toggles .is-stacked on .undo-stack when it holds >= 2 .undo-item children
   - toggles .is-hovered on hover so the stack expands into a column
   - replays a spring entrance class on #toast whenever it becomes .show
   Does not create any toast DOM of its own. */
(function () {
  if (window.__MH_TOAST_STACK__) return;
  window.__MH_TOAST_STACK__ = true;

  var toastWasShown = false;
  var toastLastText = '';
  var springTimer = 0;

  function stacks() {
    return document.querySelectorAll('.undo-stack');
  }

  function syncStack(st) {
    if (!st) return;
    var n = st.querySelectorAll('.undo-item').length;
    var stacked = n >= 2;
    if (st.classList.contains('is-stacked') !== stacked) {
      st.classList.toggle('is-stacked', stacked);
    }
    if (!stacked && st.classList.contains('is-hovered')) {
      st.classList.remove('is-hovered');
    }
  }

  function syncAll() {
    var list = stacks();
    for (var i = 0; i < list.length; i++) syncStack(list[i]);
  }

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
    var needStack = false;
    var needToast = false;
    var forceSpring = false;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      var t = r.target;
      if (!t || t.nodeType !== 1) continue;
      if (t.id === 'toast' || (t.closest && t.closest('#toast'))) {
        needToast = true;
        if (r.type === 'childList') forceSpring = true;
        continue;
      }
      if (r.type === 'attributes') {
        if (t.classList && t.classList.contains('undo-stack')) needStack = true;
        else if (t.classList && t.classList.contains('undo-item')) needStack = true;
      } else {
        if (t.classList && (t.classList.contains('undo-stack') || t.classList.contains('undo-item') || t === document.body)) {
          needStack = true;
        }
      }
    }
    if (needStack) syncAll();
    if (needToast) syncToast(forceSpring);
  }

  function onOver(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var st = t.closest('.undo-stack');
    if (st) st.classList.add('is-hovered');
  }

  function onOut(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var st = t.closest('.undo-stack');
    if (st && !(e.relatedTarget && st.contains(e.relatedTarget))) {
      st.classList.remove('is-hovered');
    }
  }

  function init() {
    syncAll();
    syncToast(false);
    document.addEventListener('mouseover', onOver, true);
    document.addEventListener('mouseout', onOut, true);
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
