/* anim.js — 全站交互动效入口
   契约：只动 transform/opacity；缓动统一共享 cubic-bezier(.16,1,.3,1) 求解器（与 --ease-out token 同源、无过冲）；
   菜单与模态显隐走 CSS keyframes + 状态类幂等切换；reduced-motion 全部瞬时完成；
   任何入口在元素缺失时立即执行回调，绝不让动效阻断业务或残留内联样式。 */
(function () {
  "use strict";
  var ANIM = window.ANIM = window.ANIM || {};

  var LIST_MS = 160;                  /* 列表整体淡入时长 */
  var CLOSE_MS = 160;                 /* 阅读器关闭淡出时长 */

  /* 共享 cubic-bezier(.16,1,.3,1) 求解器（与 CSS --ease-out token 同源）：
     x 轴二分求参数 t 再取 y(t)=t(3-3t+t²)，全程单调、值域 [0,1]、无过冲。
     easeOutCubic / easeOutQuint 保留旧函数名兼容，全部指向同一条曲线。 */
  function easeOutCubic(p) { if (!(p > 0)) return 0; if (p >= 1) return 1; var lo = 0, hi = 1, t = p, i, x; for (i = 0; i < 20; i++) { t = (lo + hi) / 2; x = 3 * (1 - t) * (1 - t) * t * 0.16 + 3 * (1 - t) * t * t * 0.3 + t * t * t; if (x < p) lo = t; else hi = t; } t = (lo + hi) / 2; return t * (3 - 3 * t + t * t); }

  function reduced() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
    catch (e) { return false; }
  }

  /* 逐帧补间：ms+600 setTimeout 兜底保证后台 rAF 暂停时也能触发 done 清理内联样式。 */
  function tween(ms, step, done, easeFn) {
    var ez = easeFn || easeOutCubic;
    var finished = false;
    var finish = function () {
      if (finished) return;
      finished = true;
      if (done) { try { done(); } catch (e) { } }
    };
    if (!(ms > 0) || reduced()) {
      try { step(1, 1); } catch (e) { }
      finish();
      return;
    }
    var t0 = 0;
    var tick = function (ts) {
      if (finished) return;
      if (!t0) t0 = ts;
      var p = Math.min(1, (ts - t0) / ms);
      try { step(ez(p), p); } catch (e) { finish(); return; }
      if (p < 1) requestAnimationFrame(tick); else finish();
    };
    requestAnimationFrame(tick);
    try { setTimeout(finish, ms + 600); } catch (e) { }
  }
  ANIM.tween = tween;
  ANIM.easeOutBezier = easeOutCubic;
  ANIM.easeOutCubic = easeOutCubic;
  function easeOutQuint(p) { return easeOutCubic(p); }
  ANIM.easeOutQuint = easeOutQuint;

  /* 列表错峰入场：仅 armList 后播一次，前 30 项 16ms 轻错峰 + 12px 浮起、起始透明度 0.7，单 rAF 驱动；重入先清上一批防残留。 */
  var LIST_MAX_ITEMS = 30;
  var LIST_LIFT = 12;
  var LIST_FROM_OP = 0.7;
  var LIST_ITEM_MS = 250;
  var LIST_STEP_MS = 16;
  var LIST_MAX_DELAY = 160;
  var armed = false;
  var listTok = 0;
  var listLive = [];
  function cleanListEls(els) {
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el && el.style) {
        el.style.opacity = '';
        el.style.transform = '';
        el.style.willChange = '';
      }
    }
  }
  ANIM.armList = function () { armed = true; };
  ANIM.listIn = function (box, sel) {
    if (!armed) return;
    armed = false;
    if (!box || !box.querySelectorAll) return;
    ++listTok;
    cleanListEls(listLive);
    listLive = [];
    if (reduced()) return;
    if (document.getElementById('bootVeil')) return;
    var nodes = box.querySelectorAll(sel || ".librow");
    if (!nodes || !nodes.length) return;
    var n = Math.min(nodes.length, LIST_MAX_ITEMS), els = [], i;
    for (i = 0; i < n; i++) { if (nodes[i]) els.push(nodes[i]); }
    if (!els.length) return;
    listLive = els;
    var tok = listTok;
    var delays = [];
    for (i = 0; i < els.length; i++) {
      delays.push(Math.min(i * LIST_STEP_MS, LIST_MAX_DELAY));
      els[i].style.opacity = String(LIST_FROM_OP);
      els[i].style.transform = 'translateY(' + LIST_LIFT + 'px)';
      els[i].style.willChange = 'opacity, transform';
    }
    var totalMs = LIST_MAX_DELAY + LIST_ITEM_MS;
    tween(totalMs, function (_, p) {
      if (tok !== listTok) return;
      var t = p * totalMs;
      for (var j = 0; j < els.length; j++) {
        var lp = Math.max(0, Math.min(1, (t - delays[j]) / LIST_ITEM_MS));
        var e = easeOutCubic(lp);
        els[j].style.opacity = (LIST_FROM_OP + (1 - LIST_FROM_OP) * e).toFixed(4);
        els[j].style.transform = 'translateY(' + (LIST_LIFT * (1 - e)).toFixed(2) + 'px)';
      }
    }, function () {
      if (tok !== listTok) return;
      cleanListEls(els);
      if (listLive === els) listLive = [];
    }, function (p) { return p; });
  };

  /* 形态/筛选切换：opacity 高谷值 0.84 换内容（不露近白画布），配极轻 scale(.986) 收放，令牌防连点。 */
  var SWAP_FLOOR = 0.84;
  ANIM.viewSwap = function (box, swap) {
    if (!box || !box.style) { if (typeof swap === 'function') { try { swap(); } catch (e) { } } return; }
    var prevWC = box.style.willChange || '';
    if (prevWC.indexOf('opacity') >= 0 || prevWC.indexOf('transform') >= 0) prevWC = '';
    var clearWC = function () { box.style.willChange = prevWC; };
    if (reduced() || typeof swap !== 'function') {
      if (typeof swap === 'function') { try { swap(); } catch (e) { } }
      box.style.opacity = '';
      box.style.transform = '';
      clearWC();
      return;
    }
    var tok = (box.__swapTok = (box.__swapTok || 0) + 1);
    box.style.willChange = 'opacity, transform';
    tween(110, function (e) {
      if (tok !== box.__swapTok) return;
      box.style.opacity = (1 - (1 - SWAP_FLOOR) * e).toFixed(4);
      box.style.transform = 'scale(' + (1 - 0.014 * e).toFixed(4) + ')';
    }, function () {
      if (tok !== box.__swapTok) return;
      box.style.opacity = String(SWAP_FLOOR);
      box.style.transform = 'scale(0.986)';
      try { swap(); } catch (e) { }
      tween(190, function (e2) {
        if (tok !== box.__swapTok) return;
        box.style.opacity = (SWAP_FLOOR + (1 - SWAP_FLOOR) * e2).toFixed(4);
        box.style.transform = 'scale(' + (0.986 + 0.014 * e2).toFixed(4) + ')';
      }, function () {
        if (tok !== box.__swapTok) return;
        box.style.opacity = '';
        box.style.transform = '';
        clearWC();
      }, easeOutQuint);
    }, easeOutCubic);
  };

  /* ---------------------------------------------- 2c. 内容/子视图切换（paneIn 单相入场）
     方向性微滑入：axis='x' 默认 24px、axis='y' 默认 14px（外部 dist 限幅 0~32px），
     时长默认 x 240ms / y 210ms / none 170ms（外部 ms 限幅 150~280ms），起始透明度默认 0.8（限幅 0.78~0.9）；
     axis='none' 纯淡化不写 transform；曲线走共享 cubic-bezier(.16,1,.3,1) 无过冲，令牌防连点串台。 */
  ANIM.paneIn = function (el, opts) {
    if (!el || !el.style) return;
    var o = opts || {};
    var axis = (o.axis === 'x' || o.axis === 'y') ? o.axis : 'none';
    var dir = o.dir < 0 ? -1 : 1;
    var dist = axis === 'none' ? 0
      : (typeof o.dist === 'number' && isFinite(o.dist) ? Math.max(0, Math.min(32, Math.abs(o.dist))) : (axis === 'x' ? 24 : 14));
    var ms = typeof o.ms === 'number' && isFinite(o.ms)
      ? Math.max(150, Math.min(280, o.ms))
      : (axis === 'x' ? 240 : (axis === 'y' ? 210 : 170));
    var from = typeof o.from === 'number' && isFinite(o.from) ? Math.max(0.78, Math.min(0.9, o.from)) : 0.8;
    var tok = (el.__floatTok = (el.__floatTok || 0) + 1);
    if (reduced()) {
      el.style.opacity = '';
      el.style.transform = '';
      el.style.willChange = '';
      return;
    }
    var shift = dir * dist;
    var fmt = function (e) {
      return 'translate' + (axis === 'x' ? 'X' : 'Y') + '(' + ((1 - e) * shift).toFixed(2) + 'px)';
    };
    el.style.willChange = axis === 'none' ? 'opacity' : 'opacity, transform';
    el.style.opacity = String(from);
    if (axis !== 'none') el.style.transform = fmt(0);
    tween(ms, function (e) {
      if (tok !== el.__floatTok) return;
      el.style.opacity = String(from + (1 - from) * e);
      if (axis !== 'none') el.style.transform = fmt(e);
    }, function () {
      if (tok !== el.__floatTok) return;
      el.style.opacity = '';
      el.style.transform = '';
      el.style.willChange = '';
    }, easeOutQuint);
  };

  /* ------------------------------------------------------------ 3. 阅读器关闭
     只淡出不碰缩放/位移，共享曲线起步即走，避免黑幕尾段突亮。 */
  ANIM.flipClose = function (layer, body, done) {
    if (!layer || !layer.parentNode) { if (done) done(); return; }
    tween(CLOSE_MS, function (e) {
      layer.style.opacity = String(1 - e);
    }, function () {
      layer.style.opacity = '';
      if (done) { try { done(); } catch (e) { } }
    }, easeOutCubic);
  };

  /* 大幅跳页：前 45% 线性进度淡至 0，在全透明帧同步 swap()，后 55% 淡回；只动 opacity 不与缩放冲突。 */
  var JUMP_MS = 160;
  var jumpTok = 0;
  ANIM.jump = function (el, ms, swap, done) {
    var tok = ++jumpTok;
    var finish = function () { if (done) { try { done(); } catch (e) { } } };
    var doSwap = function () {
      if (!swap) return;
      var s = swap; swap = null;
      try { s(); } catch (e) { }
    };
    if (!el || !el.style || reduced()) { doSwap(); finish(); return; }
    el.style.willChange = "opacity";
    tween(ms > 0 ? Math.min(ms, 200) : JUMP_MS, function (e, p) {
      if (tok !== jumpTok) return;
      if (swap) {
        if (p < 0.45) { el.style.opacity = (1 - p / 0.45).toFixed(3); return; }
        el.style.opacity = "0";
        doSwap();
        return;
      }
      el.style.opacity = Math.min(1, Math.max(0, (p - 0.45) / 0.55)).toFixed(3);
    }, function () {
      if (tok !== jumpTok) return;
      doSwap();
      el.style.opacity = "";
      el.style.willChange = "";
      finish();
    });
  };

  /* 原位淡化入场（返回/关层露出底层统一口径）：位移固定 0，时长固定 160ms，结束清空内联样式。
     opts 仅为兼容旧调用签名保留，传入 lift/ms 不再改变收敛档位。 */
  /* 浮入入场（露出底层/面板/.page 子页）：默认 14px 浮起 + 0.8→1 淡化、240ms 共享曲线；
     显式 opts.lift（含 0）与 opts.ms 在 ±24px / 140~320ms 内生效，结束清空内联样式。 */
  ANIM.floatIn = function (el, opts) {
    if (!el || !el.style) return;
    var o = opts || {};
    var lift = typeof o.lift === 'number' && isFinite(o.lift) ? Math.max(-24, Math.min(24, o.lift)) : 14;
    var ms = typeof o.ms === 'number' && isFinite(o.ms) ? Math.max(140, Math.min(320, o.ms)) : 240;
    var from = 0.8;
    var tok = (el.__floatTok = (el.__floatTok || 0) + 1);
    if (reduced()) {
      el.style.transition = '';
      el.style.opacity = '';
      el.style.transform = '';
      el.style.willChange = '';
      return;
    }
    var fmt = function (e) { return 'translateY(' + ((1 - e) * lift).toFixed(2) + 'px)'; };
    el.style.transition = 'none';
    el.style.opacity = String(from);
    el.style.transform = fmt(0);
    el.style.willChange = 'opacity, transform';
    tween(ms, function (e) {
      if (tok !== el.__floatTok) return;
      el.style.opacity = String(from + (1 - from) * e);
      el.style.transform = fmt(e);
    }, function () {
      if (tok !== el.__floatTok) return;
      el.style.transition = '';
      el.style.opacity = '';
      el.style.transform = '';
      el.style.willChange = '';
    }, easeOutQuint);
  };

  /* 瞬态菜单与模态框：状态驱动的纯 CSS 出入场（与 .dock 的 dockSetShown 同一原理）。
     入场只在不可见→可见播一次，已打开幂等不重播；退场播完才回调/隐藏；中途重开取消退场并定住。 */
  var MODAL_OUT_FALLBACK = 180;
  var MENU_OUT_FALLBACK = 130;

  function runMotionCbs(el, key) {
    var list = el[key] || [];
    el[key] = [];
    for (var i = 0; i < list.length; i++) { try { list[i](); } catch (e) { } }
  }

  function bindOutMotion(el, boundKey, animName, finish) {
    if (el[boundKey] || !el.addEventListener) return;
    el[boundKey] = true;
    el.addEventListener('animationend', function (ev) {
      if (ev.target === el && ev.animationName === animName) finish(el);
    });
  }

  function clearOutState(el, o) {
    el.classList.remove.apply(el.classList, o.outClasses);
    if (o.resetStyle) o.resetStyle(el);
    runMotionCbs(el, o.cbsKey);
    if (o.after) { try { o.after(el); } catch (e) { } }
  }

  function finishOut(el, o) {
    if (el[o.timerKey]) { clearTimeout(el[o.timerKey]); el[o.timerKey] = 0; }
    if (!el.classList.contains(o.outClass)) return;
    clearOutState(el, o);
  }

  function finishMenuOut(el) { finishOut(el, MENU_MOTION); }

  function enterMotion(el, o) {
    bindOutMotion(el, o.boundKey, o.outAnim, o.finish);
    if (o.before) o.before(el);
    if (el[o.timerKey]) { clearTimeout(el[o.timerKey]); el[o.timerKey] = 0; }
    el.style.pointerEvents = '';
    if (o.reveal) o.reveal(el);
    if (el.classList.contains(o.outClass)) {
      el.classList.remove(o.outClass, o.inClass);
      el.classList.add(o.holdClass);
      if (o.keepActiveOnLeave) el.classList.add(o.inClass);
      el[o.cbsKey] = [];
      return;
    }
    if (el.classList.contains(o.inClass) || el.classList.contains(o.holdClass)) return;
    el.classList.remove(o.outClass, o.holdClass);
    el.classList.add(o.inClass);
  }

  function leaveMotion(el, o, done) {
    var finish = function () { if (done) done(); };
    if (!el || (o.guard && !o.guard(el))) { finish(); return; }
    bindOutMotion(el, o.boundKey, o.outAnim, o.finish);
    if (o.preLeave) o.preLeave(el);
    if (o.activeCheck && !o.activeCheck(el)) { finish(); return; }
    if (done) (el[o.cbsKey] = el[o.cbsKey] || []).push(finish);
    if (o.shouldComplete && o.shouldComplete(el)) {
      if (el[o.timerKey]) { clearTimeout(el[o.timerKey]); el[o.timerKey] = 0; }
      if (o.complete) o.complete(el);
      else clearOutState(el, o);
      return;
    }
    if (o.beforeOut) o.beforeOut(el);
    if (el.classList.contains(o.outClass)) return;
    if (!o.keepActiveOnOut) el.classList.remove(o.inClass);
    el.classList.remove(o.holdClass);
    el.classList.add(o.outClass);
    el.style.pointerEvents = 'none';
    el[o.timerKey] = setTimeout(function () { o.finish(el); }, o.fallback);
  }

  var MENU_MOTION = {
    boundKey: '__mMenuBound', outAnim: 'mhMenuOut', timerKey: '__mMenuT', cbsKey: '__mMenuCbs',
    inClass: 'show', outClass: 'mh-menu-leave', holdClass: 'mh-menu-hold',
    outClasses: ['mh-menu-leave', 'mh-menu-hold', 'show'], fallback: MENU_OUT_FALLBACK,
    keepActiveOnLeave: true, keepActiveOnOut: true,
    before: function (el) { el.__mtok = (el.__mtok || 0) + 1; queueMenuOrigin(el); },
    activeCheck: function (el) { return el.classList.contains('show') || el.classList.contains('mh-menu-leave'); },
    shouldComplete: function () { return reduced(); },
    beforeOut: function (el) { el.__mtok = (el.__mtok || 0) + 1; },
    resetStyle: function (el) { el.style.pointerEvents = ''; },
    after: function (el) {
      var after = el.__afterMenuClose;
      el.__afterMenuClose = null;
      if (after) { try { after(); } catch (e) { } }
    },
    finish: function (el) { finishMenuOut(el); }
  };

  /* 学 Transitions menu-dropdown：transform-origin 跟随触发点（光标右键位置或按钮锚点），
     而不是永远从菜单左上角缩放。调用方在 showMenu 后才写 left/top，故放到微任务里（首帧 paint 前）
     读最终 getBoundingClientRect 并 clamp 进菜单矩形；__mtok 防过期回调写到已关闭/重开的菜单。 */
  function applyMenuOrigin(el, tok) {
    if (!el || !el.style || tok !== el.__mtok) return;
    if (!el.classList || !el.classList.contains('show')) return;
    if (typeof el.getBoundingClientRect !== 'function') return;
    var r = el.getBoundingClientRect();
    if (!r || !(r.width > 0) || !(r.height > 0)) return;
    var a = el.__menuAnchor;
    el.__menuAnchor = null;
    var ax = a && isFinite(a.x) ? Number(a.x) : (r.left + r.width * 0.5);
    var ay = a && isFinite(a.y) ? Number(a.y) : r.top;
    /* transform-origin 点是缩放不动点（屏幕位置恒为「未变换布局左上角 L + u」），
       故本地坐标 u = anchor - L（L 取不受 transform 影响的 offsetLeft/offsetTop）；
       非 fixed / 沙箱环境回退用当前 r 与当前 origin 反推 L。 */
    var lw = el.offsetWidth || r.width, lh = el.offsetHeight || r.height;
    var bx = null, by = null;
    if (el.offsetParent === null && isFinite(el.offsetLeft) && isFinite(el.offsetTop)) {
      bx = el.offsetLeft; by = el.offsetTop;
    } else {
      var uCur = 0, vCur = 0;
      try {
        var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (cs && cs.transformOrigin) {
          var pp = String(cs.transformOrigin).split(/\s+/);
          uCur = parseFloat(pp[0]) || 0; vCur = parseFloat(pp[1]) || 0;
        }
      } catch (e) { }
      bx = r.left - uCur * (1 - r.width / lw);
      by = r.top - vCur * (1 - r.height / lh);
    }
    var ox = Math.max(0, Math.min(lw, ax - bx));
    var oy = Math.max(0, Math.min(lh, ay - by));
    el.style.transformOrigin = Math.round(ox) + 'px ' + Math.round(oy) + 'px';
  }
  function queueMenuOrigin(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    var tok = el.__mtok;
    if (typeof Promise !== 'undefined' && Promise.resolve) {
      Promise.resolve().then(function () { applyMenuOrigin(el, tok); }, function () { });
    } else {
      setTimeout(function () { applyMenuOrigin(el, tok); }, 0);
    }
  }

  ANIM.menuIn = function (el) {
    if (!el) return;
    enterMotion(el, MENU_MOTION);
  };

  ANIM.menuOut = function (el, done) {
    leaveMotion(el, MENU_MOTION, done);
  };

  function finishModalOut(el) { finishOut(el, MODAL_MOTION); }

  var MODAL_MOTION = {
    boundKey: '__mModalBound', outAnim: 'mhModalBgOut', timerKey: '__mModalT', cbsKey: '__mModalCbs',
    inClass: 'mh-modal-in', outClass: 'mh-modal-out', holdClass: 'mh-modal-hold',
    outClasses: ['mh-modal-out', 'mh-modal-hold', 'mh-modal-in'], fallback: MODAL_OUT_FALLBACK,
    guard: function (el) { return !!(el && el.classList); },
    reveal: function (el) { el.hidden = false; el.style.opacity = ''; },
    preLeave: function (el) {
      el.__floatTok = (el.__floatTok || 0) + 1;
      el.__mtok = (el.__mtok || 0) + 1;
      var boxOut = el.querySelector && el.querySelector('.modalbox');
      if (boxOut && boxOut.style) {
        boxOut.__floatTok = (boxOut.__floatTok || 0) + 1;
        boxOut.style.transition = '';
        boxOut.style.opacity = '';
        boxOut.style.transform = '';
        boxOut.style.willChange = '';
      }
    },
    shouldComplete: function (el) { return reduced() || el.hidden; },
    complete: function (el) { clearOutState(el, MODAL_MOTION); el.hidden = true; },
    resetStyle: function (el) { el.style.opacity = ''; el.style.pointerEvents = ''; },
    finish: function (el) { finishModalOut(el); }
  };

  ANIM.modalIn = function (el) {
    if (!el || !el.classList) return;
    if (el.classList.contains('pd-split') || el.classList.contains('pd-full')
        || el.classList.contains('pdstandalone')) return;
    el.__mtok = (el.__mtok || 0) + 1;
    if (el.classList.contains('page')) {
      if (el.__mModalT) { clearTimeout(el.__mModalT); el.__mModalT = 0; }
      el.__mModalCbs = [];
      el.classList.remove('mh-modal-out', 'mh-modal-hold');
      el.style.pointerEvents = '';
      el.hidden = false;
      var boxP = el.querySelector('.modalbox') || el.firstElementChild;
      if (boxP && !reduced()) ANIM.floatIn(boxP, { ms: 250, lift: 16 });
      return;
    }
    enterMotion(el, MODAL_MOTION);
  };

  ANIM.modalOut = function (el, done) {
    leaveMotion(el, MODAL_MOTION, done);
  };

  ANIM.watchModals = function () {
    if (!window.MutationObserver) return;
    var ids = ["confirmBox", "colorBox", "dirPicker", "importBox", "shortcutModal"];
    var obs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var el = recs[i].target;
        if (el && el.nodeType === 1 && !el.hasAttribute("hidden")) ANIM.modalIn(el);
      }
    });
    for (var i = 0; i < ids.length; i++) {
      var el = document.getElementById(ids[i]);
      if (el) obs.observe(el, { attributes: true, attributeFilter: ["hidden"] });
    }
 /*：动态弹层（rtMoreModal / rtCatDialog / mhCopyDialog…）是 createElement
       之后 append 到 body 的，没有任何 hidden 变化可盯 —— 所以直接盯 body 的新增节点。
       modalIn 在 MutationObserver 的回调（microtask）里同步写初始态，不会先闪一帧。 */
    var bodyObs = new MutationObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var added = recs[i].addedNodes || [];
        for (var j = 0; j < added.length; j++) {
          var n = added[j];
          if (n && n.nodeType === 1 && n.classList && n.classList.contains("modal")) {
            ANIM.modalIn(n);
          }
        }
      }
    });
    bodyObs.observe(document.body, { childList: true });
  };

  /* ------------------------------------------------------------ 4. FLIP 飞行归位
     学 Transitions Free `table-sort-reorder`：先记旧位，DOM 更新后测新位，对存活项补间「旧-新」差值归零。
     剥掉位移以外的一切皮肤与过冲：只写纯 transform: translate(x,y)（不 scale 文字/封面、不碰 opacity 保玻璃亮度），
     统一走 tween + 共享 cubic-bezier 曲线；每项 __flipTok 防连点串台，结束/重入清干净内联样式。 */
  ANIM.flipMove = function (moves, opts) {
    if (!moves || !moves.length) return;
    var o = opts || {};
    var ms = typeof o.ms === 'number' && isFinite(o.ms) ? Math.max(150, Math.min(320, o.ms)) : 280;
    var rm = reduced();
    for (var i = 0; i < moves.length; i++) {
      (function (m) {
        if (!m || !m.el || !m.el.style) return;
        var el = m.el;
        var tok = (el.__flipTok = (el.__flipTok || 0) + 1);
        var dx = Number(m.dx) || 0, dy = Number(m.dy) || 0;
        el.style.transform = '';
        el.style.willChange = '';
        if (rm || (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5)) return;
        el.style.willChange = 'transform';
        el.style.transform = 'translate(' + dx.toFixed(2) + 'px,' + dy.toFixed(2) + 'px)';
        tween(ms, function (e) {
          if (tok !== el.__flipTok) return;
          var k = 1 - e;
          el.style.transform = 'translate(' + (dx * k).toFixed(2) + 'px,' + (dy * k).toFixed(2) + 'px)';
        }, function () {
          if (tok !== el.__flipTok) return;
          el.style.transform = '';
          el.style.willChange = '';
        }, easeOutQuint);
      })(moves[i]);
    }
  };

  ANIM.flipChildren = function (host, mutate, opts) {
    if (!host || typeof host.querySelectorAll !== 'function') {
      if (typeof mutate === 'function') { try { mutate(); } catch (e) { } }
      return 0;
    }
    var o = opts || {};
    var attr = o.attr || 'data-id';
    var sel = ':scope > [' + attr + ']';
    var childrenOf = function () {
      if (host.children && typeof host.children.length === 'number') {
        var out = [];
        for (var i = 0; i < host.children.length; i++) {
          var c = host.children[i];
          if (c && c.nodeType === 1 && c.getAttribute && c.getAttribute(attr) != null) out.push(c);
        }
        return out;
      }
      return Array.prototype.slice.call(host.querySelectorAll(sel));
    };
    var rm = reduced();
    var first = {}, firstList = childrenOf(), i, el, key;
    if (!rm) {
      for (i = 0; i < firstList.length; i++) {
        el = firstList[i];
        key = String(el.getAttribute(attr));
        if (first[key]) continue;
        var r = el.getBoundingClientRect();
        first[key] = { left: r.left, top: r.top };
      }
    }
    try { if (typeof mutate === 'function') mutate(); } catch (e) { }
    if (rm) return 0;

    var after = childrenOf(), moves = [], enters = [], seen = {};
    for (i = 0; i < after.length; i++) {
      el = after[i];
      key = String(el.getAttribute(attr));
      if (seen[key]) continue;
      seen[key] = 1;
      if (first[key]) {
        var r2 = el.getBoundingClientRect();
        moves.push({ el: el, dx: first[key].left - r2.left, dy: first[key].top - r2.top });
      } else {
        enters.push(el);
      }
    }
    ANIM.flipMove(moves, { ms: o.ms });
    var enterMax = typeof o.enterMax === 'number' ? Math.max(0, Math.min(60, o.enterMax)) : 36;
    var nEnter = Math.min(enters.length, enterMax);
    for (i = 0; i < nEnter; i++) {
      ANIM.paneIn(enters[i], { axis: 'y', dir: 1, dist: 10, ms: 210, from: 0.5 });
    }
    return moves.length + enters.length;
  };

  /* ------------------------------------------------------------ 5. 数字定向微滚动 / 按钮加载与复制态
     只给变化的字符位包一层 overflow:hidden 的滚动窗：旧位与新位同向交错（值变大向上、变小向下），
     相同位保留纯文本节点不动；结束后移除旧位节点保证 textContent 干净。reduced-motion 直接写文本。 */
  ANIM.numRoll = function (el, value) {
    if (!el) return;
    var str = String(value == null ? '' : value);
    var prev = el.__mhNumCur;
    var first = !el.__mhNumInit;
    el.__mhNumInit = true;
    el.__mhNumCur = str;
    el.__mhNumTok = (el.__mhNumTok || 0) + 1;
    if (el.__mhNumT) { clearTimeout(el.__mhNumT); el.__mhNumT = 0; }
    if (first || str === prev || reduced() || typeof document === 'undefined'
        || !document.createElement || !document.createTextNode || !el.appendChild) {
      el.textContent = str;
      return;
    }
    var prevLen = prev.length, nextLen = str.length;
    var maxLen = Math.max(prevLen, nextLen);
    var na = Number(prev), nb = Number(str);
    var dnAll = (!isNaN(na) && !isNaN(nb)) ? (nb < na) : (str < prev);
    var cols = [], col;
    for (col = maxLen - 1; col >= 0; col--) {
      cols.push({
        och: (prevLen - 1 - col >= 0) ? prev.charAt(prevLen - 1 - col) : '',
        nch: (nextLen - 1 - col >= 0) ? str.charAt(nextLen - 1 - col) : ''
      });
    }
    var frag = document.createDocumentFragment ? document.createDocumentFragment() : el;
    var olds = [];
    for (var i = 0; i < cols.length; i++) {
      var och = cols[i].och, nch = cols[i].nch;
      if (och === nch) {
        frag.appendChild(document.createTextNode(nch));
        continue;
      }
      var w = document.createElement('span');
      w.className = dnAll ? 'mh-num-w mh-num-dn' : 'mh-num-w';
      w.setAttribute('aria-hidden', 'true');
      var o = document.createElement('span');
      o.className = 'mh-num-o';
      o.textContent = och;
      var n = document.createElement('span');
      n.className = 'mh-num-n';
      n.textContent = nch;
      w.appendChild(o);
      w.appendChild(n);
      frag.appendChild(w);
      olds.push(o);
    }
    el.textContent = '';
    if (el.setAttribute) el.setAttribute('aria-label', str);
    el.appendChild(frag);
    el.__mhNumT = setTimeout(function () {
      el.__mhNumT = 0;
      for (var k = 0; k < olds.length; k++) {
        if (olds[k] && olds[k].parentNode) olds[k].parentNode.removeChild(olds[k]);
      }
    }, 200);
  };

  function ensureBtnRelative(btn) {
    try {
      var cs = window.getComputedStyle ? window.getComputedStyle(btn) : null;
      if (!cs || cs.position === 'static') btn.style.position = 'relative';
    } catch (e) { btn.style.position = 'relative'; }
  }

  function wrapBtnKids(btn, cls) {
    var wrap = document.createElement('span');
    wrap.className = cls;
    var kids = [], i;
    if (btn.childNodes && typeof btn.childNodes.length === 'number') {
      for (i = 0; i < btn.childNodes.length; i++) kids.push(btn.childNodes[i]);
    } else if (btn.firstChild) {
      for (var c = btn.firstChild; c; c = c.nextSibling) kids.push(c);
    }
    if (!kids.length && btn.textContent) kids.push(document.createTextNode(btn.textContent));
    for (var k = 0; k < kids.length; k++) wrap.appendChild(kids[k]);
    btn.appendChild(wrap);
    return wrap;
  }

  function clearBlTimers(btn) {
    if (btn.__mhBlT1) { clearTimeout(btn.__mhBlT1); btn.__mhBlT1 = 0; }
    if (btn.__mhBlT2) { clearTimeout(btn.__mhBlT2); btn.__mhBlT2 = 0; }
  }

  function blShowDone(btn, doneHold) {
    clearBlTimers(btn);
    btn.__mhBlWant = 'done';
    btn.__mhBlMinOk = false;
    btn.setAttribute('data-mh-state', 'done');
    btn.setAttribute('data-mh-phase', 'done');
    if (btn.removeAttribute) btn.removeAttribute('aria-busy');
    btn.__mhBlT2 = setTimeout(function () {
      btn.__mhBlT2 = 0;
      if (btn.__mhBlWant === 'done') ANIM.buttonLoading(btn, 'idle');
    }, doneHold);
  }

  /* 按钮加载/完成态（学 Transitions button-loading + Lucian #178）：
     · 一次性把原内容包进 .mh-btn-lb（不复制节点、不丢子元素监听），叠一层居中 .mh-btn-ico（双圈 spinner + 描边对勾）；
     · loading 先进 pending（~200ms 内完成的任务不显示 spinner，防快任务闪圈），超时才进 spin；
     · spin 至少停留 minSpin(~380ms) 才亮 done 对勾；done 停留 doneHold(~700ms) 自动回 idle 并解锁原内联 minWidth；
     · 全程 __mhBlT1/T2 + __mhBlWant 状态校验，连点/重入不会被旧定时器串台。 */
  ANIM.buttonLoading = function (btn, state, opts) {
    if (!btn || !btn.classList || typeof document === 'undefined' || !document.createElement) return btn;
    var o = opts || {};
    var st = state || 'idle';
    if (['loading', 'done', 'idle'].indexOf(st) < 0) st = 'idle';
    if (!btn.__mhBlInit) {
      btn.__mhBlInit = true;
      btn.__mhBlOrigMinW = btn.style.minWidth || '';
      wrapBtnKids(btn, 'mh-btn-lb');
      var ico = document.createElement('span');
      ico.className = 'mh-btn-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.innerHTML = '<svg class="mh-btn-sp" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">'
        + '<circle class="mh-btn-sp-t" cx="10" cy="10" r="7.5" pathLength="100"></circle>'
        + '<circle class="mh-btn-sp-h" cx="10" cy="10" r="7.5" pathLength="100"></circle></svg>'
        + '<svg class="mh-btn-ck" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'
        + '<path d="M4.8 10.3l3.4 3.4 7-7.2" pathLength="100"></path></svg>';
      btn.appendChild(ico);
      btn.classList.add('mh-btn-st');
      btn.setAttribute('data-mh-state', 'idle');
      btn.setAttribute('data-mh-phase', 'idle');
    }
    ensureBtnRelative(btn);
    var spinDelay = typeof o.spinDelay === 'number' && isFinite(o.spinDelay) ? Math.max(0, Math.min(600, o.spinDelay)) : 200;
    var minSpin = typeof o.minSpin === 'number' && isFinite(o.minSpin) ? Math.max(0, Math.min(1500, o.minSpin)) : 380;
    var doneHold = typeof o.doneHold === 'number' && isFinite(o.doneHold) ? Math.max(120, Math.min(4000, o.doneHold)) : 700;
    var blOpts = { spinDelay: spinDelay, minSpin: minSpin, doneHold: doneHold };

    if (st === 'loading') {
      clearBlTimers(btn);
      btn.__mhBlWant = 'loading';
      btn.__mhBlMinOk = false;
      if (!btn.__mhBlLocked && o.lockWidth !== false) {
        var w = 0;
        if (typeof btn.getBoundingClientRect === 'function') w = btn.getBoundingClientRect().width || 0;
        if (!(w > 0) && btn.offsetWidth) w = btn.offsetWidth;
        if (w > 0) {
          if (btn.__mhBlOrigMinW === undefined) btn.__mhBlOrigMinW = btn.style.minWidth || '';
          btn.style.minWidth = Math.ceil(w) + 'px';
          btn.__mhBlLocked = true;
        }
      }
      btn.setAttribute('data-mh-state', 'loading');
      btn.setAttribute('data-mh-phase', 'pending');
      btn.setAttribute('aria-busy', 'true');
      btn.__mhBlT1 = setTimeout(function () {
        btn.__mhBlT1 = 0;
        if (btn.__mhBlWant !== 'loading') return;
        btn.setAttribute('data-mh-phase', 'spin');
        btn.__mhBlT2 = setTimeout(function () {
          btn.__mhBlT2 = 0;
          btn.__mhBlMinOk = true;
          if (btn.__mhBlWant === 'done') blShowDone(btn, blOpts.doneHold);
        }, blOpts.minSpin);
      }, spinDelay);
    } else if (st === 'done') {
      btn.__mhBlWant = 'done';
      var phase = btn.getAttribute('data-mh-phase');
      if (phase !== 'spin') {
        /* pending 阶段就完成了：直接亮勾，绝不闪一下 spinner */
        blShowDone(btn, doneHold);
      } else if (btn.__mhBlMinOk) {
        blShowDone(btn, doneHold);
      } else if (btn.__mhBlT1) {
        clearTimeout(btn.__mhBlT1);
        btn.__mhBlT1 = 0;
      }
    } else {
      clearBlTimers(btn);
      btn.__mhBlWant = 'idle';
      btn.__mhBlMinOk = false;
      btn.setAttribute('data-mh-state', 'idle');
      btn.setAttribute('data-mh-phase', 'idle');
      if (btn.removeAttribute) btn.removeAttribute('aria-busy');
      if (btn.__mhBlLocked) {
        btn.style.minWidth = btn.__mhBlOrigMinW || '';
        btn.__mhBlLocked = false;
      }
    }
    return btn;
  };

  /* 复制成功原位反馈（学 Lucian #061 / shadcn copy-button）：原内容包一层轻淡出，原位叠一个 accent 色描边对勾，
     ~1400ms 自动恢复；不插文字、不改宽度，也不弹冗余成功 toast。ok === false 时不做任何事并返回 false（调用方走失败提示）。 */
  ANIM.copyFeedback = function (btn, ok) {
    if (ok === false || !btn || !btn.classList || typeof document === 'undefined' || !document.createElement) return false;
    if (!btn.__mhCpInit) {
      btn.__mhCpInit = true;
      wrapBtnKids(btn, 'mh-cp-c');
      var ci = document.createElement('span');
      ci.className = 'mh-cp-i';
      ci.setAttribute('aria-hidden', 'true');
      ci.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'
        + '<path d="M4.5 10.4l3.4 3.4 7.6-7.6" pathLength="100"></path></svg>';
      btn.appendChild(ci);
      btn.classList.add('mh-cp-b');
    }
    ensureBtnRelative(btn);
    if (btn.__mhCpT) { clearTimeout(btn.__mhCpT); btn.__mhCpT = 0; }
    btn.classList.add('mh-cp-on');
    btn.setAttribute('data-copied', 'true');
    btn.__mhCpT = setTimeout(function () {
      btn.__mhCpT = 0;
      btn.classList.remove('mh-cp-on');
      if (btn.removeAttribute) btn.removeAttribute('data-copied');
    }, 1400);
    return true;
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { ANIM.watchModals(); });
  } else {
    ANIM.watchModals();
  }
})();

