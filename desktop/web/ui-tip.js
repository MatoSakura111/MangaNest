/* ============================================================================
 全站统一的深色浮签（标题 + 副标题）
   ----------------------------------------------------------------------------
   · 外观沿用左栏浮签皮肤（css/07c-anime-panels.css 的 .mhtip，色值/圆角/阴影/字号不动）。
   · 锚定目标可见矩形（与视口及 overflow 裁剪祖先求交集）：
     普通目标默认下方 8px、不够翻上；右抽屉堆叠卡片 .spitem 放目标左侧（不盖住下一行按钮）。
   · 意图驱动（不把路过当想看）：
     - 冷启动停稳 280ms；刚隐藏 600ms 预热窗口内也要停稳 110ms（不用 0ms 秒弹，扫过不弹）；
     - 已亮时移到相邻目标：先留住当前浮签，指针在新目标停稳 110ms 才换文案并一次性滑过去，
       掠过不停则不换文案、不半路乱飞；离开宽限 160ms，宽限到点以指针实时位置二次确认。
   · 页面移动不打断（滚动 / 布局动画 / FLIP / 局部 DOM 重绘）：
     - 滚动不收起：rAF 跟随循环按目标实时 rect 每帧直写 left/top（1:1 贴合无滞后）；
       滚动中抑制鼠标下掠过的新浮签，滚动停稳 160ms 后按指针落点自动续接/切换；
     - 目标被重绘换新节点但指针仍在原处时，按指针位置命中新宿主平滑接管；
     - 仅当目标被移出 DOM、隐藏、滚出裁剪/视口、点击、Esc、切页、窗口失焦/隐藏时才收。
   · 文案分层：原生 title 支持换行、「前缀：说明」「标题（长说明）」「标题；补充」拆成 <b>+<i>，
     避免一长句说明全挤在粗体标题里；原生 title 首次命中即转存 data-tiptitle + aria-label 后摘除。

  对外契约保持不变：`data-tip` / `data-tipsub` / `data-notip`（自身或祖先）抑制；
  浮签内部 `<b>`（主文案）+ `<i>`（副文案，空则不建节点）；`MHTIP` 导出 `show` / `hide` 不变。
  ============================================================================ */
'use strict';

var MHTIP = (function () {
  var el = null;
  var cur = null;           // 当前意图目标（待显示或已显示）
  var shownFor = null;      // 当前 .on 实际渲染的锚定目标（相邻切换倒计时期间仍是旧目标）
  var pendingFor = null;    // tShow 正在等待的目标（防子元素冒泡重置计时）
  var pendingFocus = false; // 当前 tShow 是否来自键盘 focus
  var viaFocus = false;     // 当前显示是否由键盘 focus 触发

  var tShow = 0;
  var tHide = 0;
  var hiddenAt = 0;         // 上次「真正亮过并收起」的时间戳（未亮过的冷悬停取消不算隐藏，不给预热）
  var lastScrollAt = 0;     // 最近一次滚轮/滚动时间戳
  var settleStamp = 0;      // 已完成停稳落点检查对应的 lastScrollAt
  var lastDownAt = 0;       // 最近一次 mousedown 时间
  var downX = 0, downY = 0;

  var suppressUntilMove = false; // mousedown 点击后抑制自动重弹，直到指针真实移动 >=8px
  var escTarget = null;     // Escape 收起所针对的目标：焦点/指针未离开该目标前不重弹（不影响其他目标）

  var hasPointer = false;
  var lastX = -1, lastY = -1;

  var rafId = 0;
  var lastAuditAt = 0;      // 上次节流审计时间
  var curSide = '';         // 当前锚点方向（连续跟随时锁定，防边界上下抖动翻转）
  var tipW = 0, tipH = 0;   // 上次文案渲染后的浮签尺寸缓存（rAF 跟随不再量自身，免回流）
  var glideAnim = null;     // WAAPI 相邻滑行（纯 transform，合成器执行）
  var tMidCache = 0;        // --t-mid 毫秒缓存
  var easeCache = '';       // --ease-out 曲线缓存

  var DELAY = 280;          // 冷启动停稳延迟
  var WARM_MS = 600;        // 真实隐藏后的预热窗口
  var WARM_DELAY = 110;     // 预热窗口内停稳延迟（取代 0ms 秒弹）
  var SWITCH_DELAY = 110;   // 已亮时相邻切换的停稳确认时间
  var HIDE_DELAY = 160;     // 离开提示区后的收起宽限
  var SCROLL_QUIET = 160;   // 最后一次滚轮/滚动后多久视为停稳
  var AUDIT_MS = 90;        // 布局移动下指针归属节流审计间隔
  var GAP = 8;              // 与目标间距
  var EDGE = 8;             // 与视口边缘最小间距

  var SEL = '[data-tipsub],[data-tip]';

  function node() {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'mhtip';
    /* 未激活时必须彻底不可见且不挡命中：内联 visibility 兜底，防停在 left:0/top:0 露出浮签残影 */
    el.style.pointerEvents = 'none';
    el.style.visibility = 'hidden';
    document.body.appendChild(el);
    return el;
  }

  function isOn() {
    return !!(el && el.classList && el.classList.contains('on'));
  }

  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }

  function motionTokens() {
    if (tMidCache) return;
    tMidCache = 180;
    easeCache = 'cubic-bezier(.22,1,.36,1)';
    try {
      if (window.getComputedStyle && document.documentElement) {
        var cs = window.getComputedStyle(document.documentElement);
        var rawT = String(cs.getPropertyValue('--t-mid') || '').trim();
        if (rawT) {
          var v = parseFloat(rawT);
          if (isFinite(v) && v >= 0) tMidCache = /s$/.test(rawT) && !/ms$/.test(rawT) ? v * 1000 : v;
        }
        var rawE = String(cs.getPropertyValue('--ease-out') || '').trim();
        if (rawE) easeCache = rawE;
      }
    } catch (e) { }
  }

  function cancelShow() {
    if (tShow) { clearTimeout(tShow); tShow = 0; }
    pendingFor = null;
  }

  function cancelHide() {
    if (tHide) { clearTimeout(tHide); tHide = 0; }
  }

  function cancelGlide() {
    if (!glideAnim) return;
    try { glideAnim.cancel(); } catch (e) { }
    glideAnim = null;
  }

  function ensureFollow() {
    if (rafId || !needLoop()) return;
    if (typeof window.requestAnimationFrame !== 'function') return;
    rafId = window.requestAnimationFrame(tick);
  }

  function scrollBusy() {
    return !!(lastScrollAt && (Date.now() - lastScrollAt) < SCROLL_QUIET);
  }

  function needLoop() {
    return !!(isOn() || cur || tShow || scrollBusy() || (lastScrollAt && settleStamp !== lastScrollAt));
  }

  /** 真正隐藏：清计时、取消滑行、移除 .on。只有亮过才计入预热窗口。 */
  function hide() {
    var wasOn = isOn();
    cancelShow();
    cancelHide();
    cancelGlide();
    cur = null;
    shownFor = null;
    viaFocus = false;
    curSide = '';
    if (el) {
      el.classList.remove('on');
      el.style.visibility = 'hidden';
      el.style.pointerEvents = 'none';
    }
    if (wasOn) hiddenAt = Date.now();
    /* 若刚发生过滚动，保留循环到停稳落点检查完成（由 needLoop 自动收口），避免滚动中 hide 后不再续接 */
    ensureFollow();
  }

  /** 原生 title 收编：转存 data-tiptitle + 补 aria-label 后摘掉 title，避免系统浮签并存。 */
  function adoptTitle(nodeEl) {
    if (!nodeEl || !nodeEl.getAttribute) return '';
    var t = nodeEl.getAttribute('title');
    if (t == null || t === '') return '';
    nodeEl.setAttribute('data-tiptitle', t);
    if (!nodeEl.getAttribute('aria-label')) nodeEl.setAttribute('aria-label', t);
    nodeEl.removeAttribute('title');
    return t;
  }

  /** 原生 title 拆成「标题 + 说明」，短标签原样保留。 */
  function splitTitle(txt) {
    var raw = String(txt || '').replace(/\r/g, '').trim();
    if (!raw) return null;
    if (raw.indexOf('\n') >= 0) {
      var lines = [];
      var parts = raw.split('\n');
      for (var i = 0; i < parts.length; i++) {
        var s = parts[i].trim();
        if (s) lines.push(s);
      }
      if (!lines.length) return null;
      if (lines.length > 1) return { title: lines[0], sub: lines.slice(1).join(' ') };
      raw = lines[0];
    }
    var one = raw.replace(/\s+/g, ' ').trim();
    if (!one) return null;

    var ci = one.indexOf('：');
    var sepLen = 1;
    if (ci < 0) { ci = one.indexOf(': '); sepLen = 2; }
    if (ci >= 2 && ci <= 10 && one.length >= 14) {
      var head = one.slice(0, ci).trim(), tail = one.slice(ci + sepLen).trim();
      if (head && tail) return { title: head, sub: tail };
    }

    var si = one.indexOf('；');
    if (si >= 2 && si <= 16 && one.length >= 18) {
      return { title: one.slice(0, si).trim(), sub: one.slice(si + 1).trim() };
    }

    var m = /^(.*?)[（(]([^（）()]+)[）)]$/.exec(one);
    if (m && m[1].trim().length >= 2 && m[2].trim().length >= 8) {
      return { title: m[1].trim(), sub: m[2].trim() };
    }
    return { title: one, sub: '' };
  }

  /** 该目标是否属于浮签宿主（纯读取，不碰 DOM；infoOf 与指针命中审计共用同一口径）。 */
  function hostFor(target) {
    if (!target || !target.tagName) return null;
    if (el && (target === el || (el.contains && el.contains(target)))) return null;
    if (target.tagName === 'OPTION' || target.tagName === 'SELECT') return null;
    /* `data-notip` = 这一块不要浮签（封面/书名/缩略图），自身或祖先命中都抑制。 */
    if (target.closest && target.closest('[data-notip]')) return null;
    var subBox = target.closest ? target.closest(SEL) : null;
    if (subBox) return subBox;
    /* 已打开的右键菜单 / 下拉弹层内不弹原生 title，避免浮签盖住相邻菜单项文字。 */
    if (target.closest && target.closest('.ctxmenu,.csel-pop')) return null;
    return (target.closest && target.closest('[title], [data-tiptitle]')) || null;
  }

  function infoForHost(box, adopt) {
    if (!box) return null;
    var hasTip = box.hasAttribute ? box.hasAttribute('data-tip') : box.getAttribute('data-tip') != null;
    var hasSubFlag = box.hasAttribute ? box.hasAttribute('data-tipsub') : box.getAttribute('data-tipsub') != null;
    if (hasTip || hasSubFlag) {
      var at = String(box.getAttribute('data-tip') || '').trim();
      if (at) {
        var sub0 = String(box.getAttribute('data-tipsub') || '').trim();
        if (sub0 === at) sub0 = '';
        return { title: at, sub: sub0 };
      }
      var b = box.querySelector ? box.querySelector('b') : null;
      var title = b ? String(b.textContent || '').trim() : '';
      var sub = '';
      var ch = box.children || [];
      for (var i = 0; i < ch.length; i++) {
        if (ch[i].tagName === 'SPAN') { sub = String(ch[i].textContent || '').trim(); break; }
      }
      if (!title) title = String(box.getAttribute('data-tipsub') || '').trim();
      if (sub === title) sub = '';
      return title ? { title: title, sub: sub } : null;
    }
    var txt = adopt ? adoptTitle(box) : '';
    if (!txt) txt = String(box.getAttribute('data-tiptitle') || box.getAttribute('title') || '');
    var clean = String(txt || '').replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    /* 与可见文字完全相同的冗余 title 不重复弹（文字被截断省略时除外——那是看全名的途径） */
    var vis = String(box.textContent || '').replace(/\s+/g, ' ').trim();
    var truncated = !!(box.clientWidth > 0 && box.scrollWidth > box.clientWidth + 1);
    if (vis && clean === vis && !truncated) return null;
    return splitTitle(String(txt || ''));
  }

  /** 这个元素该弹什么？返回 { el, info } 或 null。 */
  function infoOf(target) {
    var h = hostFor(target);
    if (!h) return null;
    var info = infoForHost(h, true);
    return info ? { el: h, info: info } : null;
  }

  function isStillFocused(target) {
    if (!target || !document.activeElement) return false;
    var a = document.activeElement;
    if (a !== target && !(target.contains && target.contains(a))) return false;
    if (target.matches) { try { return !!target.matches(':focus-visible'); } catch (e) { } }
    return viaFocus;
  }

  /** 指针此刻是否还落在目标（含子元素）上：elementFromPoint / :hover / 矩形与祖先命中兜底。
   *  Chromium 滚动瞬态会把 hit-test 短暂归到父容器 DIV（~30ms 外漂后回到目标），
   *  若命中的是目标祖先且坐标仍在目标矩形内，同样算悬停（命中兄弟元素则立即判离开）。 */
  function isPointerOver(target) {
    if (!target) return false;
    if (hasPointer && typeof document.elementFromPoint === 'function') {
      try {
        var hit = document.elementFromPoint(lastX, lastY);
        if (hit) {
          if (hit === target || (target.contains && target.contains(hit))) return true;
          if (hit.contains && hit.contains(target) && inRect(target)) return true;
          return false;
        }
      } catch (e) { }
    }
    if (target.matches) {
      try { if (target.matches(':hover')) return true; } catch (e) { }
    }
    if (hasPointer) return inRect(target);
    return false;
  }

  function inRect(target) {
    if (!target || !target.getBoundingClientRect) return false;
    var r = target.getBoundingClientRect();
    if (!r) return false;
    return lastX >= r.left - 1 && lastX <= (r.right != null ? r.right : r.left + r.width) + 1 &&
           lastY >= r.top - 1 && lastY <= (r.bottom != null ? r.bottom : r.top + r.height) + 1;
  }

  /** 指针当前位置命中的提示宿主（不修改 DOM）。 */
  function hostFromPoint() {
    if (!hasPointer || typeof document.elementFromPoint !== 'function') return null;
    var hit = null;
    try { hit = document.elementFromPoint(lastX, lastY); } catch (e) { return null; }
    return hostFor(hit);
  }

  /** 目标可见矩形：自身 rect 与视口及所有 overflow 裁剪祖先可视矩形求交集。 */
  function visibleRect(target) {
    if (!target || typeof target.getBoundingClientRect !== 'function') return null;
    if (typeof target.isConnected === 'boolean' && !target.isConnected) return null;
    if (target.getClientRects) {
      try { if (target.getClientRects().length === 0) return null; } catch (e) { }
    }
    var r = target.getBoundingClientRect();
    if (!r || !(r.width > 0) || !(r.height > 0)) return null;
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var rr = r.right != null ? r.right : r.left + r.width;
    var rb = r.bottom != null ? r.bottom : r.top + r.height;
    var L = Math.max(0, r.left), T = Math.max(0, r.top), R = Math.min(vw, rr), B = Math.min(vh, rb);
    var p = target.parentNode, depth = 0;
    while (p && p !== document.body && p !== document.documentElement && p.tagName && depth < 14) {
      depth++;
      try {
        var cs = window.getComputedStyle ? window.getComputedStyle(p) : null;
        var ov = cs ? ((cs.overflow || '') + ' ' + (cs.overflowX || '') + ' ' + (cs.overflowY || '')) : '';
        if (/(auto|scroll|hidden|clip)/.test(ov) && p.getBoundingClientRect) {
          var cr = p.getBoundingClientRect();
          L = Math.max(L, cr.left); T = Math.max(T, cr.top);
          R = Math.min(R, cr.right != null ? cr.right : cr.left + cr.width);
          B = Math.min(B, cr.bottom != null ? cr.bottom : cr.top + cr.height);
        }
      } catch (e) { }
      p = p.parentNode;
    }
    if (R <= L || B <= T) return null;
    return { left: L, top: T, right: R, bottom: B, width: R - L, height: B - T };
  }

  function isStackCard(target) {
    if (!target) return false;
    if (target.classList && target.classList.contains('spitem')) return true;
    return !!(target.closest && target.closest('.spdrawer'));
  }

  /** 计算落点：候选方向按优先级尝试，首个完整放得下者胜出；都不行则夹回视口内。 */
  function computeSpot(vr, tw, th, preferLeft, lockSide) {
    var vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
    var cx = vr.left + vr.width / 2, cy = vr.top + vr.height / 2;
    var order = [];
    function push(s) { if (order.indexOf(s) < 0) order.push(s); }
    if (lockSide) { push(lockSide); push('bottom'); push('top'); }
    else if (preferLeft) { push('left'); push('bottom'); push('top'); push('right'); }
    else { push('bottom'); push('top'); }

    var chosen = null;
    for (var i = 0; i < order.length; i++) {
      var s = order[i], left = 0, top = 0, fits = false;
      if (s === 'bottom') { left = cx - tw / 2; top = vr.bottom + GAP; fits = (top + th <= vh - EDGE); }
      else if (s === 'top') { left = cx - tw / 2; top = vr.top - th - GAP; fits = (top >= EDGE); }
      else if (s === 'left') { left = vr.left - tw - (preferLeft ? 10 : GAP); top = cy - th / 2; fits = (left >= EDGE); }
      else { left = vr.right + GAP; top = cy - th / 2; fits = (left + tw <= vw - EDGE); }
      if (!chosen) chosen = { left: left, top: top, side: s };
      if (fits) { chosen = { left: left, top: top, side: s }; break; }
    }
    if (!chosen) chosen = { left: cx - tw / 2, top: vr.bottom + GAP, side: 'bottom' };
    var maxL = Math.max(EDGE, vw - tw - EDGE), maxT = Math.max(EDGE, vh - th - EDGE);
    chosen.left = Math.round(Math.max(EDGE, Math.min(maxL, chosen.left)));
    chosen.top = Math.round(Math.max(EDGE, Math.min(maxT, chosen.top)));
    return chosen;
  }

  /** 锚定目标定位：同目标跟随只改变化的 left/top，不碰过渡属性。 */
  function place(n, targetEl, lockSide) {
    var vr = visibleRect(targetEl);
    if (!vr) return false;
    var tw = tipW || n.offsetWidth || (n.getBoundingClientRect().width || 0);
    var th = tipH || n.offsetHeight || (n.getBoundingClientRect().height || 0);
    if (!(tw > 0)) tw = n.offsetWidth || 0;
    if (!(th > 0)) th = n.offsetHeight || 0;
    var spot = computeSpot(vr, tw, th, isStackCard(targetEl), lockSide ? curSide : '');
    /* 二次硬钳制：无论宽度缓存如何，最终 left 必须让整块浮签落在视口 [EDGE, vw - tw - EDGE] 内 */
    var vw = window.innerWidth || 1024;
    var maxL = Math.max(EDGE, vw - tw - EDGE);
    var left = Math.round(Math.max(EDGE, Math.min(maxL, spot.left)));
    var ls = left + 'px', ts = spot.top + 'px';
    curSide = spot.side;
    if (n.style.left !== ls) n.style.left = ls;
    if (n.style.top !== ts) n.style.top = ts;
    return true;
  }

  /** 只改变化的文案，保持 <b>/<i> 结构；量一次新尺寸供后续零回流跟随。 */
  function applyText(n, title, sub) {
    var b = n.querySelector('b');
    var i = n.querySelector('i');
    if (title) {
      if (!b) { b = document.createElement('b'); n.insertBefore(b, n.firstChild); }
      if (b.textContent !== title) b.textContent = title;
    } else if (b) {
      n.removeChild(b);
    }
    if (sub) {
      if (!i) { i = document.createElement('i'); n.appendChild(i); }
      if (i.textContent !== sub) i.textContent = sub;
    } else if (i) {
      if (i.parentNode && i.parentNode.removeChild) i.parentNode.removeChild(i);
      else if (n.removeChild) n.removeChild(i);
    }
    /* 量尺寸前先归零坐标并给内容框设视口上限：fixed 元素 width:auto 的可用宽度受 left 约束，
       若停在上一处靠近右缘的 left 上测宽会把文案压成窄列（overflow-wrap:anywhere 甚至一字宽竖排）。 */
    var vw = window.innerWidth || 1024;
    var cap = Math.max(80, Math.min(280, vw - 2 * EDGE - 20));
    var capStr = cap + 'px';
    if (n.style.maxWidth !== capStr) n.style.maxWidth = capStr;
    n.style.left = '0px';
    n.style.top = '0px';
    tipW = n.offsetWidth || 0;
    tipH = n.offsetHeight || 0;
  }

  /** 立即落到某个目标。
   *  glide=true 且已亮：先量当前视觉中心（含正在播的滑行位移），落位后用 WAAPI transform 一次性滑过去；
   *  glide=false 冷启动：取消旧滑行，先落位再开 .on，由 CSS opacity/transform 淡入。 */
  function present(targetEl, info, glide) {
    /* 锚点必须仍在文档中、可见且有非零矩形；否则不得把 .on 挂到停在默认 left:0/top:0 的浮签上 */
    if (!targetEl || !info || !visibleRect(targetEl)) { hide(); return false; }
    var n = node();
    var wasOn = isOn();
    motionTokens();
    var canGlide = !!(glide && wasOn && !reducedMotion() && typeof n.animate === 'function');
    var oldR = canGlide ? n.getBoundingClientRect() : null;
    cancelGlide();
    applyText(n, info.title, info.sub);
    if (!place(n, targetEl, false)) { hide(); return false; }
    n.style.pointerEvents = 'none';
    n.style.visibility = 'visible';
    n.classList.add('on');
    shownFor = targetEl;
    cur = targetEl;

    if (oldR) {
      var nl = parseFloat(n.style.left) || 0, nt = parseFloat(n.style.top) || 0;
      var nw = tipW || n.offsetWidth || 0, nh = tipH || n.offsetHeight || 0;
      var dx = (oldR.left + oldR.width * 0.5) - (nl + nw * 0.5);
      var dy = (oldR.top + oldR.height * 0.5) - (nt + nh * 0.5);
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        var ga = n.animate(
          [{ transform: 'translate(' + Math.round(dx) + 'px,' + Math.round(dy) + 'px)' }, { transform: 'translate(0px,0px)' }],
          { duration: tMidCache, easing: easeCache }
        );
        glideAnim = ga;
        ga.onfinish = function () { if (glideAnim === ga) glideAnim = null; };
      }
    }
    ensureFollow();
  }

  function scheduleHide(ms) {
    cancelShow();
    /* 滚动活跃期挂起「鼠标离开」收起：滚动去留只看目标可见性，鼠标归属交给停稳检查统一判定 */
    if (scrollBusy()) {
      if (!isOn()) cur = null; /* 未亮过的待定目标取消即清引用，防 rAF 空挂 */
      ensureFollow();
      return;
    }
    if (!isOn()) { cur = null; ensureFollow(); return; }
    if (tHide) return;
    tHide = setTimeout(function () {
      tHide = 0;
      /* 地面真值：滚动/重绘/布局移动会产生假 mouseout，收起前确认指针与焦点确实已离开 */
      if (viaFocus && shownFor && isStillFocused(shownFor)) return;
      if (shownFor && isPointerOver(shownFor)) { cur = shownFor; place(el, shownFor, true); ensureFollow(); return; }
      if (cur && cur !== shownFor && isPointerOver(cur)) {
        var g = infoForHost(cur, true);
        if (g) { enterHost(cur, false, true); return; }
      }
      hide();
    }, ms || HIDE_DELAY);
  }

  function onShowTimer() {
    tShow = 0;
    var target = pendingFor;
    pendingFor = null;
    if (!target || cur !== target) return;
    var now = Date.now();
    if (!pendingFocus && scrollBusy()) {
      /* 页面还在滚：不取消也不中途弹出，顺延到滚动停稳后 */
      pendingFor = target;
      tShow = setTimeout(onShowTimer, Math.max(30, SCROLL_QUIET - (now - lastScrollAt)) + 20);
      ensureFollow();
      return;
    }
    if (!pendingFocus && hasPointer && !isPointerOver(target)) { scheduleHide(); return; }
    if (!visibleRect(target)) { hide(); return; }
    var info = infoForHost(target, true);
    if (!info) { hide(); return; }
    present(target, info, isOn());
  }

  /** 进入某目标：区分键盘 focus / 相邻切换 / 预热短延迟 / 冷启动延迟。 */
  function enterHost(host, fromFocus, ignoreScroll) {
    if (!host) return;
    cancelHide(); /* 落回提示目标先撤销收起计时，再做任何早退判断（防滚动瞬态旧 tHide 到点误收） */
    var now = Date.now();
    if (escTarget) {
      if (host !== escTarget && !(escTarget.contains && escTarget.contains(host))) escTarget = null;
      else return;
    }
    if (!fromFocus && suppressUntilMove) return;
    if (!fromFocus && !ignoreScroll && scrollBusy()) return;

    if (fromFocus) {
      var fi = infoForHost(host, true);
      if (!fi) return;
      if (!visibleRect(host)) { hide(); return; }
      if (isOn() && shownFor === host && !tShow) { cur = host; viaFocus = true; return; }
      cancelShow();
      cur = host;
      viaFocus = true;
      present(host, fi, isOn());
      return;
    }
    if (isOn() && shownFor === host && !tShow) { cur = host; viaFocus = false; return; }
    if (tShow && pendingFor === host) { cur = host; return; }

    var info = infoForHost(host, true);
    if (!info) { if (cur === host || isOn()) scheduleHide(); return; }

    /* 旧锚点已被重绘移除/换节点：同屏同位的新节点直接无损接管，不等切换延迟也不闪隐 */
    if (isOn() && (!shownFor || !visibleRect(shownFor))) {
      cancelShow();
      cur = host;
      present(host, info, true);
      return;
    }

    cur = host;
    viaFocus = false;
    cancelShow();
    pendingFor = host;
    pendingFocus = false;
    var delay;
    if (isOn()) delay = SWITCH_DELAY;
    else delay = (hiddenAt && (now - hiddenAt) < WARM_MS) ? WARM_DELAY : DELAY;
    tShow = setTimeout(onShowTimer, delay);
    ensureFollow();
  }

  /** 仅窗口期运行（浮签亮着/有待显示目标/滚动未停稳）的跟随循环，闲置即彻底停止。 */
  function tick() {
    rafId = 0;
    if (document.hidden) { hide(); return; }
    var now = Date.now();

    if (isOn() && shownFor && !visibleRect(shownFor)) {
      /* 当前显示的锚点失效：优先无损换到指针下有效宿主（局部重绘换节点 / FLIP 原位复用），否则收起 */
      var rescue = (cur && cur !== shownFor && visibleRect(cur)) ? cur : (!suppressUntilMove ? hostFromPoint() : null);
      var ri = rescue ? infoForHost(rescue, true) : null;
      if (ri && !scrollBusy()) {
        present(rescue, ri, true);
      } else {
        hide();
      }
    } else if (isOn() && shownFor) {
      place(el, shownFor, true);
    }

    /* 节流审计：页面布局自己移动（挤压/FLIP/重绘换节点）而指针没动时，按指针实况纠偏 */
    if (hasPointer && !suppressUntilMove && now - lastAuditAt >= AUDIT_MS) {
      lastAuditAt = now;
      var hostNow = hostFromPoint();
      if (isOn() && shownFor && cur === shownFor && !tShow) {
        if (hostNow !== shownFor) {
          if (hostNow) enterHost(hostNow, false, true);
          else scheduleHide();
        }
      } else if (tShow && cur && !pendingFocus) {
        if (hostNow !== cur) scheduleHide();
      }
    }

    /* 滚动停稳后补一次落点检查：滚轮停下后鼠标不动也能自然出当前位置的正确浮签 */
    if (lastScrollAt && settleStamp !== lastScrollAt && now - lastScrollAt >= SCROLL_QUIET) {
      settleStamp = lastScrollAt;
      if (hasPointer && !suppressUntilMove) {
        var h = hostFromPoint();
        if (h) {
          if (h !== shownFor || !isOn()) enterHost(h, false, true);
        } else if (isOn()) {
          scheduleHide();
        } else {
          cur = null;
        }
      }
    }
    ensureFollow();
  }

  document.addEventListener('mouseover', function (ev) {
    if (typeof ev.clientX === 'number' && isFinite(ev.clientX)) {
      lastX = ev.clientX; lastY = ev.clientY; hasPointer = true;
    }
    var target = ev.target;
    /* 打开菜单/下拉框后，不把上一个按钮的旧浮签压在菜单上面 */
    if (target && target.closest && target.closest('.ctxmenu,.csel-pop')) {
      if (isOn() && shownFor && !shownFor.contains(target)) { hide(); return; }
    }
    var got = infoOf(target);
    /* disabled 按钮不吃鼠标事件（事件落到父容器）：用坐标命中补捞 disabled 说明 */
    if (!got && hasPointer && typeof document.elementFromPoint === 'function') {
      try {
        var hit = document.elementFromPoint(lastX, lastY);
        if (hit && hit !== target) got = infoOf(hit);
      } catch (e) { }
    }
    if (got) enterHost(got.el, false, false);
    else if (cur || isOn()) scheduleHide();
  });

  document.addEventListener('mousemove', function (ev) {
    if (typeof ev.clientX !== 'number' || !isFinite(ev.clientX)) return;
    lastX = ev.clientX; lastY = ev.clientY; hasPointer = true;
    if (suppressUntilMove) {
      if (Math.abs(lastX - downX) + Math.abs(lastY - downY) >= 8) {
        suppressUntilMove = false;
        if (!scrollBusy()) {
          var got = infoOf(ev.target) || infoAtPoint();
          if (got) enterHost(got.el, false, true);
        }
      }
    }
  }, { passive: true });

  function infoAtPoint() {
    if (!hasPointer || typeof document.elementFromPoint !== 'function') return null;
    try {
      var hit = document.elementFromPoint(lastX, lastY);
      return hit ? infoOf(hit) : null;
    } catch (e) { return null; }
  }

  document.addEventListener('mouseout', function (ev) {
    if (escTarget && ev.relatedTarget && !(ev.relatedTarget === escTarget || (escTarget.contains && escTarget.contains(ev.relatedTarget)))) {
      escTarget = null;
    }
    if (!cur && !isOn()) return;
    if (ev.relatedTarget && cur && cur.contains && cur.contains(ev.relatedTarget)) return;
    if (ev.relatedTarget && shownFor && shownFor !== cur && shownFor.contains && shownFor.contains(ev.relatedTarget)) {
      /* 从候选 B 退回正在显示的 A：取消切换，继续稳在 A */
      cancelShow();
      cur = shownFor;
      cancelHide();
      return;
    }
    if (ev.relatedTarget === null || ev.relatedTarget === undefined) {
      /* 指针离开窗口：立即收 */
      var leavingCur = cur && ev.target && (ev.target === cur || (cur.contains && cur.contains(ev.target)));
      var leavingShown = shownFor && ev.target && (ev.target === shownFor || (shownFor.contains && shownFor.contains(ev.target)));
      if (leavingCur || leavingShown) hide();
      return;
    }
    var from = ev.target;
    if ((cur && from === cur) || (cur && cur.contains && cur.contains(from)) ||
        (shownFor && (from === shownFor || (shownFor.contains && shownFor.contains(from))))) {
      scheduleHide();
    }
  });

  /* 键盘可达：只认 :focus-visible（鼠标点击产生的 focus 不弹）；focusin/focusout 不新增 keydown 监听。 */
  document.addEventListener('focusin', function (ev) {
    var t = ev.target;
    if (!t || !t.tagName) return;
    var kb = false;
    if (t.matches) { try { kb = !!t.matches(':focus-visible'); } catch (e) { } }
    if (!kb && !(Date.now() - lastDownAt > 500 && !suppressUntilMove)) return;
    enterHost(t, true, true);
  });

  document.addEventListener('focusout', function (ev) {
    if (escTarget && (!ev.relatedTarget || !(ev.relatedTarget === escTarget || (escTarget.contains && escTarget.contains(ev.relatedTarget))))) {
      escTarget = null;
    }
    if (!cur && !isOn()) return;
    if (ev.relatedTarget && cur && cur.contains && cur.contains(ev.relatedTarget)) return;
    if (ev.relatedTarget && shownFor && shownFor.contains && shownFor.contains(ev.relatedTarget)) return;
    scheduleHide();
  });

  /* 滚动不打断：只记时间戳并保证跟随循环在跑，位置由 rAF 每帧直写；滚动中不弹鼠标下掠过的新浮签。 */
  document.addEventListener('scroll', function () {
    lastScrollAt = Date.now();
    settleStamp = 0;
    cancelHide();
    ensureFollow();
  }, { passive: true, capture: true });
  document.addEventListener('wheel', function () {
    lastScrollAt = Date.now();
    settleStamp = 0;
    cancelHide();
    ensureFollow();
  }, { passive: true, capture: true });

  window.addEventListener('resize', function () {
    if (isOn() && shownFor && el && visibleRect(shownFor)) place(el, shownFor, true);
    ensureFollow();
  });
  window.addEventListener('blur', hide);
  window.addEventListener('mh:tabchange', function () {
    escTarget = null;
    suppressUntilMove = false;
    hide();
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) hide();
  });

  document.addEventListener('mousedown', function (ev) {
    lastDownAt = Date.now();
    if (typeof ev.clientX === 'number' && isFinite(ev.clientX)) {
      downX = lastX = ev.clientX; downY = lastY = ev.clientY; hasPointer = true;
    }
    escTarget = null;
    suppressUntilMove = true;
    hide();
  }, true);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' || ev.key === 'Esc') {
      escTarget = (isOn() && shownFor) ? shownFor : (cur || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null));
      hide();
    }
  }, true);

  /** 对外：手动在某个锚点元素上显示/隐藏（保持旧导出名不变）。 */
  function show(anchorEl, title, sub) {
    if (!anchorEl) return;
    var t = title || '', s = sub || '';
    if (!t && !s) {
      var got = infoOf(anchorEl);
      if (got && got.info) { t = got.info.title; s = got.info.sub; }
    }
    if (!t && !s) return;
    suppressUntilMove = false;
    escTarget = null;
    viaFocus = false;
    cancelHide();
    cancelShow();
    cur = anchorEl;
    present(anchorEl, { title: t, sub: s }, isOn());
  }

  return { show: show, hide: hide };
})();
