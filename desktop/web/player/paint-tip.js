/** 播放器子模块：文字过渡与缓冲三点提示（从 paint.js 拆分）。 */
window.MHPD_PAINT_TIP = function (C) {
  'use strict';
  var S = C.S, $ = C.$;

  function tickNow() { return S.st; }

  /** 文字不要硬切：先压暗 90ms，再换字。自动换源时标题/状态位不会"啪"地跳。 */
  function smoothText(el, text) {
    if (!el || el.textContent === text) return;
    if (el._swapT) clearTimeout(el._swapT);
    el.classList.add('swap');
    el._swapT = setTimeout(function () {
      el.textContent = text;
      el.classList.remove('swap');
      el._swapT = 0;
    }, 90);
  }

  /* 缓冲三点：延迟 250ms 才出现、出现后至少停 500ms。
     短缓冲一闪而过等于没有提示，来回闪比不显示更烦。 */
  function paintTip(want, err) {
    var tip = $('pdTip');
    if (!tip) return;
    var now = Date.now();
    if (err) {
      clearTimeout(S.tipT);
      S.tipT = 0;
      S.tipWant = false;
      S.tipWantAt = 0;
      S.tipAt = 0;
      tip.classList.remove('on');
      return;
    }
    S.tipWant = !!want;
    if (S.tipT) { clearTimeout(S.tipT); S.tipT = 0; }
    if (S.tipWant) {
      if (tip.classList.contains('on')) return;
      if (!S.tipWantAt) S.tipWantAt = now;
      var wait = 250 - (now - S.tipWantAt);
      if (wait <= 0) { tip.classList.add('on'); S.tipAt = now; return; }
      S.tipT = setTimeout(function () {
        S.tipT = 0;
        if (!S.tipWant) return;
        tip.classList.add('on');
        S.tipAt = Date.now();
      }, wait);
      return;
    }
    S.tipWantAt = 0;
    if (!tip.classList.contains('on')) return;
    var held = now - S.tipAt;
    if (held >= 500) { tip.classList.remove('on'); return; }
    S.tipT = setTimeout(function () {
      S.tipT = 0;
      if (!S.tipWant) tip.classList.remove('on');
    }, 500 - held);
  }

  return {
    tickNow: tickNow,
    smoothText: smoothText,
    paintTip: paintTip
  };
};
