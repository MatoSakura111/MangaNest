'use strict';

/* anim/tabfade.js — 主标签切换唯一入口 ANIM.switchTab。
   契约：方向性空间交接（opts.dir 1 前进 / -1 后退，由 gotoTab 按页签次序给出）；
   有/无壁纸统一：旧页同帧让位（摘 active + 清内联样式，绝不冻结为 absolute 覆盖层，杜绝残影/叠页），
   新页进流后只做纯 translateX 方向滑入（有壁纸 40px/280ms、无壁纸 34px/240ms），全程**绝不写 opacity**
   （opacity<1 会让玻璃 backdrop-filter 掉亮度台阶；不盖壁纸替身、不叠双重曝光、不闪浅底画布）；
   世代号 tabTok 防连点串台，reduced-motion / instant 立即落位；曲线复用 anim.js 共享 cubic-bezier(.16,1,.3,1) 求解器。 */
(function () {
  "use strict";
  var ANIM = window.ANIM = window.ANIM || {};
  if (ANIM.__r6veil) return;
  ANIM.__r6veil = 1;

  var TAB_NEXT_X = 40;        /* 有壁纸模式新页滑入起点位移 */
  var TAB_MS = 280;           /* 有壁纸模式新页滑入时长 */
  var PLAIN_IN_MS = 240;      /* 无壁纸新页方向位移滑入时长 */
  var PLAIN_X = 34;           /* 无壁纸新页滑入起点位移 */

  /* 共享曲线：复用 anim.js 导出的 cubic-bezier(.16,1,.3,1) 求解器（与 --ease-out token 同源）。 */
  function easeOut(p) {
    var f = ANIM.easeOutBezier || ANIM.easeOutCubic || ANIM.easeOutQuint;
    return typeof f === "function" ? f(p) : p;
  }
  function reduced() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
    catch (e) { return false; }
  }

  var CLEAR_PROPS = ["position", "left", "top", "width", "right", "bottom", "zIndex",
    "pointerEvents", "transform", "opacity", "transformOrigin", "transition", "willChange"];

  function strip(el) {
    if (!el || !el.style) return;
    for (var i = 0; i < CLEAR_PROPS.length; i++) el.style[CLEAR_PROPS[i]] = "";
    if (el.classList) el.classList.remove("anim-in", "anim-out");
  }

  var tabCur = null;
  var tabTok = 0;

  function slideIn(el, opts) {
    var dir = opts.dir < 0 ? -1 : 1;
    var hasBg = !!opts.hasBg;
    var dist = hasBg ? TAB_NEXT_X : PLAIN_X;
    var ms = hasBg ? TAB_MS : PLAIN_IN_MS;
    var ftok = (el.__floatTok = (el.__floatTok || 0) + 1);
    var cleanPage = function () {
      el.style.opacity = "";
      el.style.transform = "";
      el.style.transition = "";
      el.style.willChange = "";
    };
    el.style.transition = "none";
    el.style.transform = "translateX(" + (dir * dist) + "px)";
    el.style.opacity = "";
    el.style.willChange = "transform";
    if (opts.pointerNone) el.style.pointerEvents = "none";
    if (!ANIM.tween) { (opts.onDone || cleanPage)(); return; }
    ANIM.tween(ms, function (e) {
      if (opts.tok !== undefined && opts.tok !== tabTok) return;
      if (ftok !== el.__floatTok) return;
      el.style.transform = "translateX(" + (dir * dist * (1 - e)).toFixed(2) + "px)";
    }, function () {
      if (opts.tok !== undefined && opts.tok !== tabTok) return;
      if (ftok !== el.__floatTok) return;
      (opts.onDone || cleanPage)();
    }, easeOut);
  }

  ANIM.tabPageIn = function (el, opts) {
    if (!el || !el.style) return false;
    var o = opts || {};
    if (reduced() || !!o.instant) {
      el.__floatTok = (el.__floatTok || 0) + 1;
      el.style.opacity = "";
      el.style.transform = "";
      el.style.transition = "";
      el.style.willChange = "";
      return true;
    }
    var hasBg = !!(document.body && document.body.classList && document.body.classList.contains("has-bg"));
    slideIn(el, { dir: o.dir, hasBg: hasBg });
    return true;
  };

  ANIM.switchTab = function (next, opts) {
    var main = document.querySelector("main");
    if (!main || !next) return false;
    var tok = ++tabTok;
    var all = main.querySelectorAll("section"), cur = null, i;
    var targetScroll = (opts && typeof opts.scrollTop === "number" && opts.scrollTop > 0) ? opts.scrollTop : 0;
    var dir = (opts && opts.dir < 0) ? -1 : 1;

    for (i = 0; i < all.length; i++) strip(all[i]);

    if (tabCur && tabCur.parentNode && tabCur.classList.contains("active")) {
      for (i = 0; i < all.length; i++) { if (all[i] === tabCur) { cur = tabCur; break; } }
    }
    if (!cur) {
      for (i = 0; i < all.length; i++) { if (all[i].classList.contains("active")) cur = all[i]; }
    }

    var instant = reduced() || !!(opts && opts.instant);
    if (!cur || cur === next || instant) {
      for (i = 0; i < all.length; i++) all[i].classList.remove("active");
      next.classList.add("active");
      strip(next);
      tabCur = next;
      main.classList.remove("anim-host");
      if (cur !== next) main.scrollTop = targetScroll;
      return true;
    }

    var hasBg = !!(document.body && document.body.classList.contains("has-bg"));

    /* 有/无壁纸统一：旧页同帧让位（移除 active、清内联样式，不冻结覆盖层），新页进流纯位移滑入、不写 opacity。 */
    for (i = 0; i < all.length; i++) all[i].classList.remove("active");
    main.classList.remove("anim-host");
    next.classList.add("active");
    strip(next);
    main.scrollTop = targetScroll;
    tabCur = next;

    var cleanup = function () {
      strip(next);
      try { window.dispatchEvent(new Event("anim:tab")); } catch (e) { }
    };
    slideIn(next, { dir: dir, hasBg: hasBg, tok: tok, pointerNone: true, onDone: cleanup });
    return true;
  };
})();
