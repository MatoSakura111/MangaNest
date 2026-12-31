'use strict';

/* anim/tabfade.js — 主标签切换唯一入口 ANIM.switchTab。
   契约：方向性空间交接（opts.dir 1 前进 / -1 后退，由 gotoTab 按页签次序给出）；
   有壁纸时新页**绝不写 opacity**（opacity<1 会让玻璃 backdrop-filter 掉亮度台阶，transform 实测不掉），
   只让新页做 translateX 滑入、旧页绝对定位反向轻漂快淡出，全程不盖壁纸替身、不叠双重曝光；
   无壁纸时旧页同帧让位（零重叠），新页 0.86→1 淡化 + 34px 方向滑入；世代号 tabTok 防连点串台，
   reduced-motion / instant 立即落位。 */
(function () {
  "use strict";
  var ANIM = window.ANIM = window.ANIM || {};
  if (ANIM.__r6veil) return;
  ANIM.__r6veil = 1;

  var TAB_OUT = 150;          /* 壁纸模式旧页淡出时长 */
  var TAB_CUR_DRIFT = 24;     /* 壁纸模式旧页反向漂移幅度 */
  var TAB_NEXT_X = 40;        /* 壁纸模式新页滑入起点位移 */
  var TAB_MS = 280;           /* 壁纸模式总时长（新页滑入完成即收尾） */
  var PLAIN_IN_MS = 240;      /* 无壁纸新页滑入+淡化时长 */
  var PLAIN_X = 34;           /* 无壁纸新页滑入起点位移 */
  var PLAIN_FROM_OP = 0.86;   /* 无壁纸起始透明度（防闪浅底画布） */

  function easeOutQuint(p) { return 1 - Math.pow(1 - p, 5); }
  function easeOutCubic(p) { return 1 - Math.pow(1 - p, 3); }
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

  ANIM.tabPageIn = function (el, opts) {
    if (!el || !el.style) return false;
    var o = opts || {};
    var instant = reduced() || !!o.instant;
    var ftok = (el.__floatTok = (el.__floatTok || 0) + 1);
    var cleanPage = function () {
      el.style.opacity = "";
      el.style.transform = "";
      el.style.transition = "";
      el.style.willChange = "";
    };
    if (instant) {
      cleanPage();
      return true;
    }
    var dir = o.dir < 0 ? -1 : 1;
    var hasBg = !!(document.body && document.body.classList && document.body.classList.contains("has-bg"));
    var dist = hasBg ? TAB_NEXT_X : PLAIN_X;
    var ms = hasBg ? TAB_MS : PLAIN_IN_MS;
    el.style.transition = "none";
    el.style.transform = "translateX(" + (dir * dist) + "px)";
    if (hasBg) {
      el.style.opacity = "";
      el.style.willChange = "transform";
    } else {
      el.style.opacity = String(PLAIN_FROM_OP);
      el.style.willChange = "opacity, transform";
    }
    if (!ANIM.tween) { cleanPage(); return true; }
    ANIM.tween(ms, function (e) {
      if (ftok !== el.__floatTok) return;
      if (!hasBg) el.style.opacity = (PLAIN_FROM_OP + (1 - PLAIN_FROM_OP) * e).toFixed(4);
      el.style.transform = "translateX(" + (dir * dist * (1 - e)).toFixed(2) + "px)";
    }, function () {
      if (ftok !== el.__floatTok) return;
      cleanPage();
    }, easeOutQuint);
    return true;
  };

  ANIM.switchTab = function (next, opts) {
    var main = document.querySelector("main");
    if (!main || !next) return false;
    var tok = ++tabTok;
    var all = main.querySelectorAll("section"), cur = null, i;
    var targetScroll = (opts && typeof opts.scrollTop === "number" && opts.scrollTop > 0) ? opts.scrollTop : 0;
    var dir = (opts && opts.dir < 0) ? -1 : 1;
    var skipOut = !!(opts && opts.skipOut);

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

    /* 无壁纸或来源页是子页（根页本就被遮罩隐藏）：旧页同帧让位，新页方向滑入（不叠双重曝光、不闪旧根页）。 */
    if (!hasBg || skipOut) {
      for (i = 0; i < all.length; i++) all[i].classList.remove("active");
      main.classList.remove("anim-host");
      next.classList.add("active");
      strip(next);
      main.scrollTop = targetScroll;
      tabCur = next;

      var ftok = (next.__floatTok = (next.__floatTok || 0) + 1);
      var dist = hasBg ? TAB_NEXT_X : PLAIN_X;
      var ms = hasBg ? TAB_MS : PLAIN_IN_MS;
      var cleanupPlain = function () {
        strip(next);
        try { window.dispatchEvent(new Event("anim:tab")); } catch (e) { }
      };
      next.style.transition = "none";
      if (!hasBg) {
        next.style.opacity = String(PLAIN_FROM_OP);
        next.style.willChange = "opacity, transform";
      } else {
        next.style.willChange = "transform";
      }
      next.style.transform = "translateX(" + (dir * dist) + "px)";
      next.style.pointerEvents = "none";

      if (!ANIM.tween) { cleanupPlain(); return true; }
      ANIM.tween(ms, function (e) {
        if (tok !== tabTok || ftok !== next.__floatTok) return;
        if (!hasBg) next.style.opacity = (PLAIN_FROM_OP + (1 - PLAIN_FROM_OP) * e).toFixed(4);
        next.style.transform = "translateX(" + (dir * dist * (1 - e)).toFixed(2) + "px)";
      }, function () {
        if (tok !== tabTok || ftok !== next.__floatTok) return;
        cleanupPlain();
      }, easeOutQuint);
      return true;
    }

    /* 有壁纸：量取旧页当前视口矩形后冻结为覆盖层退出；新页进流、保持 opacity=1 只做滑入。 */
    var mr = main.getBoundingClientRect();
    var cr = cur.getBoundingClientRect();
    var left = cr.left - mr.left;
    var top = cr.top - mr.top + targetScroll;
    var wid = cr.width;

    for (i = 0; i < all.length; i++) {
      if (all[i] !== cur) all[i].classList.remove("active");
    }

    cur.classList.add("anim-out");
    cur.style.position = "absolute";
    cur.style.left = left + "px";
    cur.style.top = top + "px";
    cur.style.width = wid + "px";
    cur.style.right = "auto";
    cur.style.bottom = "auto";
    cur.style.transition = "none";
    cur.style.willChange = "opacity, transform";
    cur.style.opacity = "1";
    cur.style.transform = "translateX(0px)";

    next.classList.add("active", "anim-in");
    next.style.transition = "none";
    next.style.willChange = "transform";
    next.style.transform = "translateX(" + (dir * TAB_NEXT_X) + "px)";

    main.classList.add("anim-host");
    main.scrollTop = targetScroll;
    tabCur = next;

    var t0 = 0, done = false;
    function finish() {
      if (tok !== tabTok || done) return;
      done = true;
      strip(next);
      strip(cur);
      cur.classList.remove("active");
      main.classList.remove("anim-host");
      main.style.minHeight = "";
      tabCur = next;
      try { window.dispatchEvent(new Event("anim:tab")); } catch (e) { }
    }
    function tick(ts) {
      if (tok !== tabTok || done) return;
      if (!t0) t0 = ts;
      var t = ts - t0;
      var pOut = Math.min(1, t / TAB_OUT);
      var pDrift = Math.min(1, t / 180);
      cur.style.opacity = (1 - easeOutCubic(pOut)).toFixed(4);
      cur.style.transform = "translateX(" + (-dir * TAB_CUR_DRIFT * easeOutQuint(pDrift)).toFixed(2) + "px)";
      var eNext = easeOutQuint(Math.min(1, t / TAB_MS));
      next.style.transform = "translateX(" + (dir * TAB_NEXT_X * (1 - eNext)).toFixed(2) + "px)";
      if (t < TAB_MS) requestAnimationFrame(tick); else finish();
    }
    requestAnimationFrame(tick);
    setTimeout(finish, TAB_MS + 600);
    return true;
  };
})();
