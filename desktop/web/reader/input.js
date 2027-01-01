/* ---------------------------------------------------------------- 缩放 / 平移 */

function readerApplyZoom() {
  var layer = readerEl("readerLayer");
  if (!layer) return;
  layer.style.setProperty("--rzoom", String(readerState.zoom));
  layer.style.setProperty("--rpanx", readerState.panX + "px");
  layer.style.setProperty("--rpany", readerState.panY + "px");
  layer.classList.toggle("zoomed", readerState.zoom > 1.001);
  /* 缩放控件只有**下边栏一份**（菜单里那份已删）。仍按属性选择器刷，方便日后加位置。 */
  var vals = document.querySelectorAll("#readerLayer [data-zoom-val]");
  for (var vi = 0; vi < vals.length; vi++) {
    vals[vi].textContent = Math.abs(readerState.zoom - 1) < 0.005
      ? "适应" : Math.round(readerState.zoom * 100) + "%";
  }
  var sls = document.querySelectorAll("#readerLayer [data-zoom-slider]");
  var znow = Math.round(readerState.zoom * 100);
  var ztext = Math.abs(readerState.zoom - 1) < 0.005 ? "适应" : znow + "%";
  for (var si = 0; si < sls.length; si++) {
    if (sls[si].setAttribute) {
      sls[si].setAttribute("aria-valuemin", String(Math.round(READER_ZOOM_MIN * 100)));
      sls[si].setAttribute("aria-valuemax", String(Math.round(READER_ZOOM_MAX * 100)));
      sls[si].setAttribute("aria-valuenow", String(znow));
      sls[si].setAttribute("aria-valuetext", ztext);
    }
    if (!sls[si].classList.contains("dragging")) {
      readerSliderSet(sls[si], readerZoomPct(readerState.zoom));
    }
  }
}

/* 缩放滑块：100%–200% 线性映射。拖动时**实时**生效（自由、不抢）；
   松手才做软吸附 —— 只有距刻度 <= READER_ZOOM_SNAP 个百分点才对位。 */
function readerBindZoomRange() {
  var list = document.querySelectorAll("#readerLayer [data-zoom-slider]");
  for (var i = 0; i < list.length; i++) readerSliderBind(list[i], readerZoomDrag, readerZoomDrop, { step: 0.05 });
}

/* 滑块 0–1 线性映射到 35%–300%（"适应"=100% 落在约 24% 的位置） */
function readerZoomPct(z) {
  return (z - READER_ZOOM_MIN) / (READER_ZOOM_MAX - READER_ZOOM_MIN);
}

function readerZoomFromPct(pct) {
  return READER_ZOOM_MIN + pct * (READER_ZOOM_MAX - READER_ZOOM_MIN);
}

function readerZoomDrag(pct) {
  readerZoomTo(readerZoomFromPct(pct));        /* 拖动实时生效 */
}

/* 松手才软吸附：只有距刻度 <= READER_ZOOM_SNAP 个百分点才对位（不做"强吸"） */
function readerZoomDrop() {
  var v = Math.round(readerState.zoom * 100);
  var near = null, best = READER_ZOOM_SNAP + 1;
  READER_ZOOM_TICKS.forEach(function (t) {
    var d = Math.abs(t - v);
    if (d <= READER_ZOOM_SNAP && d < best) { best = d; near = t; }
  });
  if (near !== null) readerZoomTo(near / 100);
}

function readerBindZoomReset() {
  var list = document.querySelectorAll("#readerLayer [data-zoom-reset]");
  for (var i = 0; i < list.length; i++) {
    list[i].onclick = function (ev) { ev.stopPropagation(); readerZoomReset(); };
  }
}

/* 当前一屏画面的真实尺寸（offsetWidth 不受 transform 影响）。
   单页 = 那张图；双页 = 两张宽相加 + gap；条漫 = 第一张图。 */
function readerInvalidateFrame() { readerState.frame = null; }

/* 量一次真实尺寸（offsetWidth 会触发重排，只在缓存失效时调用） */
function readerFrameMeasure() {
  var body = readerEl("readerBody");
  if (!body) return { w: 0, h: 0, vw: 0, vh: 0 };
  var list;
  if (readerIsVertical()) {
    list = body.querySelectorAll("img.rpage");
    list = list.length ? [list[0]] : [];
  } else {
    var cur = readerSlot(0);
    list = cur ? cur.querySelectorAll("img.rpage") : [];
  }
  var w = 0, h = 0, gap = 0;
  for (var i = 0; i < list.length; i++) {
    w += list[i].offsetWidth;
    if (list[i].offsetHeight > h) h = list[i].offsetHeight;
    gap = 4;
  }
  if (list.length > 1) w += gap * (list.length - 1);
  return { w: w, h: h, vw: body.clientWidth, vh: body.clientHeight };
}

/* 拖动时每帧都要算可拖范围 —— 每次都读 offsetWidth 会持续触发重排。
   所以缓存一份：换屏 / 图加载完 / 窗口尺寸变化 → readerInvalidateFrame() */
function readerFrameSize() {
  if (!readerState.frame) readerState.frame = readerFrameMeasure();
  return readerState.frame;
}

var readerResizeBound = false;
function readerBindResize() {
  if (readerResizeBound) return;
  readerResizeBound = true;
  window.addEventListener("resize", function () {
    readerInvalidateFrame();
    if (readerState.zoom > 1.001) { readerClampPan(); readerApplyZoom(); }
    /* 全屏进 / 出不在缩放里做补间：全屏由宿主窗口直接切，页面层不缩放、
       前端不必也不该跟着做形变（见 readerSetFull 的注释）。 */
  });
}

function readerClampPan() {
  if (readerState.zoom <= 1.001) { readerState.panX = 0; readerState.panY = 0; return; }
  /* 条漫靠自身滚动条移动，--rpanx 对它不生效，直接归零 */
  if (readerIsVertical()) { readerState.panX = 0; readerState.panY = 0; return; }
  /* 按"画面真实尺寸 × 缩放"算可拖范围，而不是拿整层宽高估 —— 后者能把图整个拖出视野 */
  var f = readerFrameSize();
  var w = f.vw, h = f.vh;
  var mx = Math.max(0, (f.w * readerState.zoom - w) / 2);
  var my = Math.max(0, (f.h * readerState.zoom - h) / 2);
  readerState.panX = Math.max(-mx, Math.min(mx, readerState.panX));
  readerState.panY = Math.max(-my, Math.min(my, readerState.panY));
}

/* 条漫缩放的锚点
   条漫的缩放不是 transform，而是把每页的 max-width 改成 `100% * --rzoom` ——
   **页面真实高度会变**。高度一变，scrollTop 不变，视口里看到的东西就整个上下跑
   （「放大与缩小导致页更换，就像同时在滚动画面一样」）。
   所以缩放前后要把"鼠标底下那一点"钉回原处：记下它落在哪一页、页内比例，
   缩放后再把这个点滚回同一个屏幕位置。单页/双页用 transform，不动布局，不需要这套。 */
function readerVertAnchorAt(cy) {
  var body = readerEl("readerBody");
  if (!body) return null;
  var br = body.getBoundingClientRect();
  var vh = body.clientHeight;
  if (!vh) return null;
  /* cy 是「相对阅读器中心」的偏移（readerWheel 传的就是这个）；
     没传（滑块 / 复位）就以视口中心为锚。 */
  var y = (cy == null) ? vh / 2 : Math.max(0, Math.min(vh - 1, cy + vh / 2));
  var midY = br.top + y;
  var imgs = body.querySelectorAll("img.rpage");
  for (var i = 0; i < imgs.length; i++) {
    var r = imgs[i].getBoundingClientRect();
    if (r.height <= 1) continue;
    if (r.top <= midY && r.top + r.height >= midY) {
      return { el: imgs[i], ratio: (midY - r.top) / r.height, y: y };
    }
  }
  return null;
}

function readerVertKeepAnchor(a) {
  var body = readerEl("readerBody");
  if (!body || !a || !a.el) return;
  /* 读 rect 会顺带把刚改完的 --rzoom 布局 flush 掉，拿到的就是新高度。 */
  var br = body.getBoundingClientRect();
  var r = a.el.getBoundingClientRect();
  if (r.height <= 1) return;
  var topInContent = r.top - br.top + body.scrollTop;
  body.scrollTop = topInContent + a.ratio * r.height - a.y;
}

function readerZoomTo(z, cx, cy) {
  z = readerClampZoom(z);
  if (typeof readerAutoStop === "function") readerAutoStop("zoom");
  var old = readerState.zoom;
  if (Math.abs(z - old) < 0.001) return;
  readerScrollCancel();
  var anchor = readerIsVertical() ? readerVertAnchorAt(cy) : null;
  if (cx != null && cy != null && z > 1) {
    var k = z / old;
    readerState.panX = cx - k * (cx - readerState.panX);
    readerState.panY = cy - k * (cy - readerState.panY);
  }
  readerState.zoom = z;
  if (z <= 1.001) { readerState.panX = 0; readerState.panY = 0; }
  readerClampPan();
  readerApplyZoom();
  readerVertKeepAnchor(anchor);
}

function readerZoomBy(f, cx, cy) { readerZoomTo(readerState.zoom * f, cx, cy); }
function readerZoomReset() { readerZoomTo(1); }

/* ---------------------------------------------------------------- 输入 */

function readerBindInput() {
  var layer = readerEl("readerLayer");
  if (!layer || layer.dataset.bound === "1") return;
  layer.dataset.bound = "1";

 /* .9：跳页补间还在跑时用户自己滚轮 → 立刻让位（否则会"我滚半天没反应"） */
  layer.addEventListener("wheel", function () {
    readerScrollCancel();
    if (typeof readerAutoStop === "function") readerAutoStop("user");
  }, { passive: true });
  layer.addEventListener("pointerdown", function (ev) {
    if (readerInChrome(ev.target)) return;
    /* 指针按下可能是「关菜单/拖拽/普通点击」，不在这里停自动阅读；
       只有真正触发翻页的点击或真实滚动才停。 */
    readerTapAt = { x: ev.clientX, y: ev.clientY };
    if (readerState.zoom > 1.001) {
      readerDrag = { x: ev.clientX, y: ev.clientY, px: readerState.panX, py: readerState.panY };
      layer.classList.add("grabbing");
      ev.preventDefault();
    }
  });

  layer.addEventListener("pointermove", function (ev) {
    if (!readerDrag) return;
    readerState.panX = readerDrag.px + (ev.clientX - readerDrag.x);
    readerState.panY = readerDrag.py + (ev.clientY - readerDrag.y);
    readerClampPan();
    readerApplyZoom();
  });

  var endDrag = function () {
    if (readerDrag) { readerDrag = null; layer.classList.remove("grabbing"); }
  };
  layer.addEventListener("pointerup", endDrag);
  layer.addEventListener("pointercancel", endDrag);
  layer.addEventListener("click", readerOnClick);
  readerBindTouchGestures(layer);
  layer.addEventListener("dblclick", readerOnDblClick);
  layer.addEventListener("wheel", readerWheel, { passive: false });
  layer.addEventListener("contextmenu", function (ev) {
    if (!readerInChrome(ev.target)) ev.preventDefault();
  });
  /* 条漫：滚动时更新当前页号
 ⚠ .9a 修的坑：监听器原来只挂在**当时那个** #readerBody 上，而
       readerRenderBody() 每次翻页/换卷都会重建 body 里的节点 ——
       一旦重建，旧监听随旧节点一起被丢弃，之后滚动就不再更新页号和卷尾浮条
       （"卷尾提示该出不出/出在首页"两个症状都跟这有关）。
       现在改成事件委托挂在常驻的 #readerLayer 上，谁重建都不影响。 */
  var readerScrollRaf = 0;
  layer.addEventListener("scroll", function (ev) {
    if (!ev.target || ev.target.id !== "readerBody") return;
    if (!readerIsVertical()) return;
    /* 滚动事件一帧可能来多次；合并到一帧跑一次，别每次都遍历所有页的 offsetTop。 */
    if (readerScrollRaf) return;
    readerScrollRaf = requestAnimationFrame(function () {
      readerScrollRaf = 0;
      readerSyncCurFromScroll();
 /* .9 合集：条漫滚到底也要把「继续读 卷2」浮条带出来 */
      if (readerSetCtx && typeof readerSyncVolUI === "function") readerSyncVolUI();
    });
  }, { passive: true, capture: true });
}

/* ---------------------------------------------------------------- 触摸手势
   手机上没有鼠标。原来只做了"放大之后拖动"，于是：
     · 单页/双页用手指滑不动（只有点左右 25% 才翻页）
     · 双指缩放完全没有
     · 双击放大没有过渡（而且 Android WebView 里 dblclick 不一定会触发）
   这一套**只对触摸生效**：鼠标事件一律 return，桌面行为一个字节都不改。 */
var readerGesture = { ptrs: {}, pinch: null, lastTap: 0, tapAt: null, suppressUntil: 0, moved: false };

function readerPtrCount() { return Object.keys(readerGesture.ptrs).length; }

function readerBindTouchGestures(layer) {
  /* ⚠ 用 **touch 事件** 而不是 pointer：WebView 在横滑时会把 pointer 手势当成滚动，
     发一个 pointercancel 就没了 —— pointerup 永远不到，滑动翻页于是"点了没反应"
     。touch 事件是滚动的源头，
     不会被自己取消，touchend 一定来。 */
  function dist(t) {
    return Math.max(1, Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY));
  }

  layer.addEventListener("touchstart", function (ev) {
    var t = ev.touches;
    if (!t || !t.length) return;
    if (readerInChrome(ev.target)) return;
    /* 触摸按下本身不代表滚动/翻页（单指点击可能只是关菜单），
       真正滑动/捏合缩放时再停自动阅读。 */
    readerGesture.moved = false;
    readerGesture.swipe = { x: t[0].clientX, y: t[0].clientY };
    if (t.length >= 2) {
      readerGesture.pinch = {
        d: dist(t),
        z: readerState.zoom,
        cx: (t[0].clientX + t[1].clientX) / 2,
        cy: (t[0].clientY + t[1].clientY) / 2
      };
      readerGesture.moved = true;
      readerGesture.swipe = null;
      if (readerTapTimer) { clearTimeout(readerTapTimer); readerTapTimer = null; }
    }
  }, { passive: true });

  layer.addEventListener("touchmove", function (ev) {
    var t = ev.touches;
    if (!t || !t.length) return;
    var g = readerGesture.pinch;
    if (g && t.length >= 2) {
      var d = dist(t);
      if (Math.abs(d / g.d - 1) < 0.01) return;
      ev.preventDefault();                    /* 别让 WebView 自己缩放页面 */
      readerZoomTo(readerClampZoom(g.z * (d / g.d)), g.cx, g.cy);
      return;
    }
    var sw = readerGesture.swipe;
    if (sw && t.length === 1) {
      if (Math.abs(t[0].clientX - sw.x) > 8 || Math.abs(t[0].clientY - sw.y) > 8) {
        if (!readerGesture.moved && typeof readerAutoStop === "function") readerAutoStop("user");
        readerGesture.moved = true;
      }
    }
  }, { passive: false });

  layer.addEventListener("touchend", function (ev) {
    if (readerGesture.pinch) {
      if (ev.touches.length < 2) {
        readerGesture.pinch = null;
        readerGesture.suppressUntil = Date.now() + 350;   /* 吃掉双指之后那次 click */
      }
      return;
    }
    var sw = readerGesture.swipe;
    readerGesture.swipe = null;
    if (!sw) return;
    var t = ev.changedTouches && ev.changedTouches[0];
    if (!t) return;
    var dx = t.clientX - sw.x, dy = t.clientY - sw.y;

    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      /* 横滑翻页：只在非条漫、且横向明显大于纵向时。
         条漫要留给原生滚动 —— 往上滑一屏不能变成翻页。 */
      if (readerState.zoom <= 1.001 && !readerIsVertical()
          && Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (typeof readerAutoStop === "function") readerAutoStop("user");
        readerTurn(dx < 0 ? readerRightDir() : readerLeftDir());
        readerGesture.suppressUntil = Date.now() + 350;
      }
      return;
    }

    /* 没位移 = 一次点击：判双击（WebView 里 dblclick 不一定来） */
    var now = Date.now();
    var near = readerGesture.tapAt &&
      Math.abs(t.clientX - readerGesture.tapAt.x) < 60 &&
      Math.abs(t.clientY - readerGesture.tapAt.y) < 60;
    if (now - readerGesture.lastTap < READER_DBLTAP_WINDOW && near) {
      readerGesture.lastTap = 0;
      readerGesture.tapAt = null;
      readerGesture.suppressUntil = now + 400;
      if (readerTapTimer) { clearTimeout(readerTapTimer); readerTapTimer = null; }
      var lay = readerEl("readerLayer");
      var cx = lay ? t.clientX - lay.clientWidth / 2 : 0;
      var cy = lay ? t.clientY - lay.clientHeight / 2 : 0;
      if (readerState.zoom > 1.001) readerZoomAnimated(1);
      else readerZoomAnimated(READER_DBLTAP_SCALE, cx, cy);
      return;
    }
    readerGesture.lastTap = now;
    readerGesture.tapAt = { x: t.clientX, y: t.clientY };
  }, { passive: true });

  layer.addEventListener("touchcancel", function () {
    readerGesture.swipe = null;
    readerGesture.pinch = null;
  });
}

function readerInChrome(target) {
  return !!(target && target.closest &&
            target.closest("#readerTop,#readerBottom,#readerMenu,#readerVolPop,.rnav,.rbtn"));
}

/* chrome 显隐**不在这里**：顶/底各有一层 .rwrap 热区，显示与否由 CSS
   （.rwrap:hover .rchrome）自己决定。上一版用 pointermove + 状态标记 + 定时器，
   一旦事件没到或 readerMenuOpen 卡住就"挪开了也不消失"。
   纯 CSS hover 没有状态残留，浏览器天然保证"离开就收"。 */

function readerOnClick(ev) {
  if (readerInChrome(ev.target)) return;
  /* 触摸双击 / 双指结束后紧跟的这一次 click 不是"点一下翻页"，吃掉它。 */
  if (readerGesture.suppressUntil && Date.now() < readerGesture.suppressUntil) return;
  if (readerVolPopOpen) { readerVolPopShow(false); return; }
  if (readerMenuOpen) { readerToggleMenu(false); return; }
  if (readerTapAt) {
    var dx = Math.abs(ev.clientX - readerTapAt.x);
    var dy = Math.abs(ev.clientY - readerTapAt.y);
    if (dx > 8 || dy > 8) return;           // 拖动过，不算点击
  }
  var failImg = ev.target && ev.target.closest && ev.target.closest("img.rpage.rfail");
  if (failImg) {
    var fp = readerState.pages[Number(failImg.dataset.idx)];
    if (fp && typeof readerRetryPageImg === "function") {
      ev.stopPropagation();
      readerRetryPageImg(failImg, fp);
      return;
    }
  }
  var mobileMode = !!(window.MHWEB && window.MHWEB.mobile
    && typeof window.MHWEB.mobile.isMobile === 'function'
    && window.MHWEB.mobile.isMobile());
  if (mobileMode) {
    var curLayer = readerEl("readerLayer");
    // On mobile touch, vertical webtoon mode scrolls continuously and tapping toggles chrome;
    // when chrome is already visible, tapping the sides hides chrome instead of turning a page.
    if (readerIsVertical() || (curLayer && curLayer.classList.contains('mh-chrome-on'))) return;
  }
  var x = ev.clientX;
  if (readerTapTimer) { clearTimeout(readerTapTimer); readerTapTimer = null; return; }
  readerTapTimer = setTimeout(function () {
    readerTapTimer = null;
    var layer = readerEl("readerLayer");
    if (!layer) return;
    var r = layer.getBoundingClientRect();
    var dx2 = x - r.left;
    var side = dx2 < r.width * READER_TAP_SIDE ? readerLeftDir()
      : (dx2 > r.width * (1 - READER_TAP_SIDE) ? readerRightDir() : 0);
    if (!side) return;
    if (typeof readerAutoStop === "function") readerAutoStop("user");
    readerTurn(side);
  }, READER_TAP_DBL_MS);
}

function readerOnDblClick(ev) {
  if (readerInChrome(ev.target)) return;
  if (readerTapTimer) { clearTimeout(readerTapTimer); readerTapTimer = null; }
  var layer = readerEl("readerLayer");
  var cx = layer ? ev.clientX - layer.clientWidth / 2 : 0;
  var cy = layer ? ev.clientY - layer.clientHeight / 2 : 0;
  if (readerState.zoom > 1.001) readerZoomAnimated(1);
  else readerZoomAnimated(READER_DBLTAP_SCALE, cx, cy);
}

/** 带过渡的缩放（双击 / 触摸双击用）。
 *  只在"程序发起"的缩放上挂 .rzoomanim —— 双指捏合和拖拽期间绝不能有过渡，
 *  否则手指跟着走、画面慢半拍。 */
var readerZoomAnimT = 0;
function readerZoomAnimated(z, cx, cy) {
  var layer = readerEl("readerLayer");
  if (!layer) return readerZoomTo(z, cx, cy);
  layer.classList.add("rzoomanim");
  readerZoomTo(z, cx, cy);
  if (readerZoomAnimT) clearTimeout(readerZoomAnimT);
  readerZoomAnimT = setTimeout(function () {
    layer.classList.remove("rzoomanim");
    readerZoomAnimT = 0;
  }, 280);
}

function readerWheel(ev) {
  if (!readerState.open || !readerState.pages.length) return;
  var layer = readerEl("readerLayer");
  if (!layer) return;
  if (ev.ctrlKey || ev.metaKey) {                     // Ctrl+滚轮 = 缩放（永远）
    ev.preventDefault();
    readerZoomBy(ev.deltaY < 0 ? 1.15 : 1 / 1.15,
                 ev.clientX - layer.clientWidth / 2,
                 ev.clientY - layer.clientHeight / 2);
    return;
  }
  if (readerIsVertical()) return;                     // 条漫：原生滚动
  ev.preventDefault();
  if (readerState.zoom > 1.001) {                     // 放大态：滚轮平移（不看细节时按 0 复位）
    readerState.panY -= ev.deltaY;
    readerState.panX -= ev.deltaX || 0;
    readerClampPan();
    readerApplyZoom();
    return;
  }
  var now = Date.now();
  if (now - readerWheelAt < READER_WHEEL_LOCK_MS) return;
  if (!ev.deltaY) return;
  readerWheelAt = now;
  readerTurn(ev.deltaY > 0 ? 1 : -1);
}

function readerKeys(ev) {
  if (!readerState.open) return;
  var t = ev.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) {
    if (ev.key === 'Escape') t.blur();
    return;
  }
  var k = ev.key;
  /* 只有真正的翻页/跳页/缩放键才停自动阅读；M 菜单、F 全屏、Esc 关菜单不算阅读操作。 */
  var stopAuto = function () {
    if (typeof readerAutoStop === "function") readerAutoStop("key");
  };
  if (k === "Escape") {
    if (readerVolPopOpen) { readerVolPopShow(false); return; }
    if (readerMenuOpen) { readerToggleMenu(false); return; }
    /* Esc **一步**回主页面：readerClose 淡出后统一退出全屏（见 session.js done）。 */
    readerClose(); return;
  }
  if (k === "m" || k === "M") { ev.preventDefault(); readerToggleMenu(); return; }
  if (k === "f" || k === "F") { ev.preventDefault(); readerToggleFull(); return; }
  if (k === "F2") {
    ev.preventDefault();
    if (typeof readerAutoActive === "function" && readerAutoActive()) {
      if (typeof readerAutoStop === "function") readerAutoStop("key");
    } else if (typeof readerAutoCanScroll === "function" && readerAutoCanScroll()) {
      if (typeof readerAutoToggleScroll === "function") readerAutoToggleScroll();
    } else if (typeof readerAutoTogglePage === "function") {
      readerAutoTogglePage();
    }
    return;
  }
  if (t && t.classList && t.classList.contains("rslider")
      && typeof readerSliderStep === "function" && readerSliderStep(t, k, ev)) return;
  if (k === "ArrowRight") { ev.preventDefault(); stopAuto(); readerTurn(readerRightDir()); return; }
  if (k === "ArrowLeft") { ev.preventDefault(); stopAuto(); readerTurn(readerLeftDir()); return; }
  /* Space / PageDown / PageUp 表达的是"往后读 / 往回翻"，与左右无关，不随镜像翻转 */
  if (k === "PageDown" || k === " ") { ev.preventDefault(); stopAuto(); readerTurn(1); return; }
  if (k === "PageUp") { ev.preventDefault(); stopAuto(); readerTurn(-1); return; }
  if (k === "Home") { ev.preventDefault(); stopAuto(); readerGoPage(0); return; }
  if (k === "End") { ev.preventDefault(); stopAuto(); readerGoPage(Math.max(0, readerState.pages.length - 1)); return; }
  if (k === "?" || (k === "/" && ev.shiftKey)) {
    ev.preventDefault();
    if (window.MHSHORTCUTS && typeof window.MHSHORTCUTS.open === "function") window.MHSHORTCUTS.open();
    else if (typeof _mhOpenShortcuts === "function") _mhOpenShortcuts();
    return;
  }
  if (k === "ArrowDown" || k === "ArrowUp") {
    ev.preventDefault();
    stopAuto();
    readerTurn(k === "ArrowDown" ? 1 : -1); return;
  }
  if (k === "+" || k === "=") { ev.preventDefault(); readerZoomBy(1.25); return; }
  if (k === "-" || k === "_") { ev.preventDefault(); readerZoomBy(1 / 1.25); return; }
  if (k === "0") { ev.preventDefault(); readerZoomReset(); return; }
}

