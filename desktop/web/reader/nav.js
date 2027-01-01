/* ---------------------------------------------------------------- 翻页 */

function readerCanTurn(dir) {
 /*：按**屏**判，不能按「页 + 每屏页数」——
     宽页单显时一屏只有 1 页，`cur + 2` 会跳过一页。 */
  var s = readerScreenOf(readerState.cur) + dir;
  return s >= 0 && s < readerScreenCount();
}

function readerTurn(dir) {
  if (!readerState.pages.length) return;
 /* .9 合集：到卷尾再"往后翻"就是翻下一卷（定的手势：
     「到最后一页时，再次出现向后面翻页的动作即为翻卷」）。
     条漫同理：滚到底还继续往下滚 = 往后翻。 */
  if (readerSetCtx) {
    if (dir > 0 && readerAtLastScreen() && readerVolHas(1)) return readerSwitchVolume(1);
    if (dir < 0 && readerAtFirstScreen() && readerVolHas(-1)) return readerSwitchVolume(-1);
  }
  if (readerIsVertical()) {
    var body = readerEl("readerBody");
 /* .9：不再写 behavior:"smooth"（时长不可控），改成固定 260ms 的补间 */
    if (body) readerScrollToY(body, body.scrollTop + dir * body.clientHeight * 0.92, READER_SCROLL_MS);
    return;
  }
  readerBuildSpreads();
  var curScreen = readerScreenOf(readerState.cur);
  var lastScreen = readerScreenCount() - 1;
  var target = Math.min(lastScreen, Math.max(0, curScreen + dir));
  if (target === curScreen) return;
  readerGoPage(readerFirstPageOfScreen(target), false, dir);
}

function readerGoPage(page, instant, dirHint) {
  if (!readerState.pages.length) return;
  var n = readerState.pages.length;
  page = Math.max(0, Math.min(n - 1, page | 0));
  /* 2.5.48b：按**最新**尺寸重算分段表再算屏号。云端书第一次打开时后端还没有
     全部宽高，翻到哪页才发现哪页是宽页 —— 在这里补算，新屏直接就是对的，
     用户看不到「先两页并排、再突然重排」。 */
  readerBuildSpreads();
  if (readerIsVertical()) {
    /* 条漫跳页（VERTJUMP_243k）：
       位置是**算**出来的 —— 每页在渲染那一刻就有确定高度（缓存的比例，或一屏占位），
       跳之前再用已加载的页把占位统一一次，所以一次就到位，没有"跳完再补"。
       动效只跟距离有关，全程 ≤190ms：
         · 近（间距 ≤8 页）：滚过去，100~188ms 随距离递增；
         · 远：**压暗 → 定位 → 亮回**（70+95ms）。几百页的距离滚过去只会像没响应，
           但也不能硬切 —— 一次快到不像"翻页"的暗场过渡，是最短又看得见的方式。
       翻页（下一页 / 滚轮）走 readerStep，不经过这里，手感不受影响。 */
    var gap = Math.abs(page - readerState.cur);
    setReaderCur(page);
    if (gap > 8) {
      readerJumpUntil = Date.now() + 400;
      readerJumpFlash(function () { readerScrollToCur(false); });
    } else {
      var ms = Math.min(190, 100 + gap * 11);
      readerJumpUntil = Date.now() + ms + 160;
      readerScrollToCur(true, ms);
    }
    readerUpdatePos();
    readerScheduleSave();
    readerSchedulePreload();
    return;
  }
  var fromScreen = readerScreenOf(readerState.cur);
  var toScreen = readerScreenOf(page);
  var dir = dirHint || (toScreen > fromScreen ? 1 : (toScreen < fromScreen ? -1 : 0));
  var adjacent = Math.abs(toScreen - fromScreen) === 1;
  setReaderCur(page);
  if (adjacent && !instant) {
    readerTrackPlace(true, dir);
    var track = readerEl("readerTrack");
    if (track) {
      var settled = false;
      var done = function () {
        if (settled) return;
        settled = true;
        track.removeEventListener("transitionend", done);
        readerTrackSettle(dir);
      };
      track.addEventListener("transitionend", done);
      setTimeout(done, READER_ANIM_MS + 80);
    }
  } else if (instant || dir === 0) {
    /* 原地重排（切模式后保持页码 / 同屏内跳）—— 不该有动画 */
    readerTrackSettle();
  } else {
 /* .8 大幅跳页：以前这里是 readerTrackSettle，**同步硬切** ——
       旧画面还没被新帧盖掉就先露出 1~2 帧旧图（的"残影"），然后啪一下换完。
       现在换成 ANIM.jump：淡出 → 在透明的那一帧里换 → 淡回。
       时长 READER_JUMP_MS，取条漫大跳（smooth scroll ≈350~450ms）的一半。 */
    var jbody = readerEl("readerBody");
    if (window.ANIM && ANIM.jump) ANIM.jump(jbody, READER_JUMP_MS, function () { readerTrackSettle(); });
    else readerTrackSettle();
  }
  readerUpdatePos();
  readerScheduleSave();
  readerSchedulePreload();
}

function readerScrollToCur(smooth, ms) {
  var body = readerEl("readerBody");
  if (!body) return;
  var im = body.querySelector('img[data-idx="' + readerState.cur + '"]');
  if (!im) return;
  /* ⚠ 跳页前必须摘掉 rcv：content-visibility 的元素在屏幕外没有真实位置，
     scrollIntoView 会偏几百像素（实测 150~300px，正好差小半屏）。
     只摘 rcv，**不摘 rmany** —— 那个管着"骨架别跑动画"，摘了 263 个 shimmer 立刻复活。 */
  var skip = body.classList.contains("rcv");
  if (skip) {
    body.classList.remove("rcv");
    void body.offsetHeight;              /* 强制布局一次，位置才是真的 */
  }
  var restore = function () {
    if (skip) body.classList.add("rcv");
  };
  if (!smooth) {
    readerScrollCancel();
    /* VERTJUMP_243i —— 最终版，
       「鼠标点在哪就跳到哪、拖到哪松手就跳到哪；页数本来就已经显示出来了，
        直接跳到对应页数不就行了？不要再缝缝补补了，我要干净可用的功能。」
       所以这里**只有一句话**：按页号取 offsetTop，设一次 scrollTop。
       不淡出、不等图片 decode、不定布局、不兜底、不校正。
       前提：渲染时每页已经有确定高度（缓存的比例 / 68vh 占位），
       布局在打开那一刻就是最终量级 —— 所以这个数是算出来的，不是"量出来再补"的。 */
    /* 用**已经加载出来的页**算一个平均高度，把还没加载的页占位统一成它 ——
       100vh 只是量级，实际每本书的页高不同（差几十像素 × 几十页就是半页）。
       这一步仍然属于"算"（跳之前定布局），不是"跳完之后再补"。 */
    var sum = 0, n = 0;
    var kids = body.children;
    for (var k = 0; k < kids.length; k++) {
      var el = kids[k];
      if (el.tagName !== "IMG" || !el.naturalWidth) continue;
      var rh = el.getBoundingClientRect().height;
      if (rh > 40) { sum += rh; n++; }
    }
    if (n >= 2) {
      var avg = Math.round(sum / n) + "px";
      for (var m = 0; m < kids.length; m++) {
        var e2 = kids[m];
        if (e2.tagName !== "IMG" || e2.naturalWidth) continue;
        if (e2.dataset.pf === "2") continue;   /* 已卸载位图的页锁着自己的基准高，别被平均高改掉 */
        if (e2.style.minHeight !== avg) e2.style.minHeight = avg;
      }
      void body.offsetHeight;
    }
    var t = im.offsetTop;
    /* ⚠ 不要再写 `t > 0` —— 第一页的 offsetTop 就是 0，加了这条判断就等于
       "跳首页什么也不做"（「跳页直接跳到首页居然干脆不跳」）。
       offsetTop 不会小于 0，判"和当前不同"就够了。 */
    if (body.scrollTop !== t) body.scrollTop = t;
    return;
  }
  /* 用 rect 差值算目标，别用 offsetTop：offsetParent 会随版式变（槽位/浮动），
     rect 差值永远相对"当前滚动容器"，不会错位。
     ⚠ VERTJUMP_243：补间结束必须**再校一次**。条漫是懒加载 + content-visibility，
     900ms 里图陆续撑开、总长一直在变；只在开头量一次 rect，跳过去以后对不上
     （「跳页与真实页不一致」）。收尾用实时 rect 补差值，跟非平滑那支同一套做法。 */
  var dur = ms > 0 ? ms : READER_SCROLL_MS;
  var top = im.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
  readerScrollToY(body, top, dur);
  setTimeout(function () {
    var dy = im.getBoundingClientRect().top - body.getBoundingClientRect().top;
    if (Math.abs(dy) > 2) body.scrollTop += dy;
    restore();
    /* 挂回 rcv 会让屏幕外页"失去高度"，刚对好的位置再吃一次（非平滑那支同样的做法） */
    requestAnimationFrame(function () {
      var d2 = im.getBoundingClientRect().top - body.getBoundingClientRect().top;
      if (Math.abs(d2) > 2) body.scrollTop += d2;
    });
  }, dur + 60);
}

/* ---- 条漫模式的滚动补间（.9）---------------------------------------
   以前所有跳页都写 `behavior:"smooth"`，时长由浏览器按距离决定，远距离能到
   一秒（「大幅翻页体感都到一秒了吧？」），而且**没有 API 能改**。
   现在自己用 rAF 补间：时长由调用方给（翻页 READER_SCROLL_MS，跳页 ≤190ms），
   easeOutCubic（起手就有速度，
   不会像 S 曲线那样前 1/4 像没动）。
   两个必要的配套：
     · readerJumpUntil：补间期间不要让滚动监听把 cur 回写（那是"用户滚的"那条路）；
     · 用户中途滚轮 → 立刻让位（否则会出现"我滚半天没反应"）。 */
var readerScrollAnim = { tok: 0, raf: 0 };

/* 大跳的"暗场过渡"：只盖图片区（不含顶栏/底栏），底色取阅读器自己的 --rbg，
   所以深色书是黑、宣纸书是米白，不会有一条突兀的黑边。
   70ms 压暗 → 在暗处定位（瞬时，位置是算好的）→ 95ms 亮回，共 165ms。
   连续跳（拖进度条连点）用世代号作废旧的那一次。 */
var readerFlashTok = 0;
function readerJumpFlash(mid) {
  var stage = readerEl("readerStage");
  if (!stage) { if (mid) mid(); return; }
  var v = document.getElementById("rjumpVeil");
  if (!v) {
    v = document.createElement("div");
    v.id = "rjumpVeil";
    v.style.cssText = "position:absolute;inset:0;z-index:6;pointer-events:none;"
      + "background:var(--rbg,#000);opacity:0;will-change:opacity";
    stage.appendChild(v);
  }
  var tok = ++readerFlashTok;
  v.style.transition = "opacity 70ms linear";
  v.style.opacity = "1";
  setTimeout(function () {
    if (tok !== readerFlashTok) return;
    if (mid) mid();
    v.style.transition = "opacity 95ms linear";
    v.style.opacity = "0";
  }, 72);
}

function readerScrollCancel() {
  readerScrollAnim.tok++;
  if (readerScrollAnim.raf) {
    try { cancelAnimationFrame(readerScrollAnim.raf); } catch (e) { }
    readerScrollAnim.raf = 0;
  }
  /* 退出阅读器（readerState.open 已置 false）时顺手收掉自动滚动/自动翻页的 timer/rAF；
     阅读中由翻页补间触发的取消不能停自动翻页，所以只在已关闭时收。 */
  if (typeof readerAutoStop === "function" && typeof readerState !== "undefined" && !readerState.open) {
    readerAutoStop("close");
  }
}

function readerScrollToY(body, y, ms) {
  if (!body) return;
  readerScrollCancel();
  var tok = readerScrollAnim.tok;
  var max = Math.max(0, body.scrollHeight - body.clientHeight);
  var to = Math.max(0, Math.min(max, y));
  var from = body.scrollTop;
  var d = to - from;
  var reduced = false;
  try { reduced = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) { }
  if (!(ms > 0) || Math.abs(d) < 1 || reduced) { body.scrollTop = to; return; }
  readerJumpUntil = Date.now() + ms + 200;
  var t0 = 0;
  var tick = function (ts) {
    if (tok !== readerScrollAnim.tok) return;
    if (!t0) t0 = ts;
    var p = Math.min(1, (ts - t0) / ms);
    var e = 1 - Math.pow(1 - p, 3);
    /* VERTJUMP_243：上限**每帧重算**。条漫是懒加载 + content-visibility，
       补间这 400ms 里 scrollHeight 会一路变（图撑开、rcv 恢复都可能改总长）。
       只在开头算一次 → 目标被夹到当时的总长，图长出来后停在错误位置；
       界面看到的就是「跳页与真实页不一致」和「滑块往回瞬移一下」。 */
    var max2 = Math.max(0, body.scrollHeight - body.clientHeight);
    var to2 = Math.max(0, Math.min(max2, y));
    body.scrollTop = from + (to2 - from) * e;
    if (p < 1) {
      readerScrollAnim.raf = requestAnimationFrame(tick);
    } else {
      readerScrollAnim.raf = 0;
      /* 收尾一帧再落一次：最后几帧新撑开的页可能才进布局 */
      var max3 = Math.max(0, body.scrollHeight - body.clientHeight);
      var to3 = Math.max(0, Math.min(max3, y));
      if (Math.abs(to3 - body.scrollTop) > 2) body.scrollTop = to3;
    }
  };
  readerScrollAnim.raf = requestAnimationFrame(tick);
}

/* ---------------------------------------------------------------- 自动翻页 / 自动滚动
   速度档映射（慢/中/快）：
     · 自动翻页 = 每屏停留毫秒（到点 readerTurn(1)，不跨卷）；
     · 自动滚动 = 每秒滚动像素（仅连续条漫，rAF 匀速推进 scrollTop）。
   状态收在 readerAutoCtl 一个对象里，不新增全局轮询：
     · 自动翻页用单条 setTimeout 链，hidden 时清掉、可见时续排；
     · 自动滚动用 rAF，hidden 时 cancel、可见时续帧；
     · 菜单开关、真实滚轮/滑动/翻页键/触发翻页的点击、缩放、切模式、退出阅读器才调用
       readerAutoStop 清理；关菜单不停止（持久开关）。 */
var READER_AUTO_SPEEDS = ["slow", "medium", "fast"];
var READER_AUTO_SPEED_LABEL = { slow: "慢", medium: "中", fast: "快" };
var READER_AUTO_PAGE_MS = { slow: 6000, medium: 4000, fast: 2500 };
var READER_AUTO_SCROLL_PPS = { slow: 45, medium: 90, fast: 150 };
var readerAutoCtl = {
  page: false, scroll: false, speed: "medium",
  timer: 0, raf: 0, lastTs: 0, carry: 0, visBound: false
};

function readerAutoSpeedKey(k) {
  return READER_AUTO_SPEEDS.indexOf(k) >= 0 ? k : "medium";
}
function readerAutoCanScroll() {
  return typeof readerIsVertical === "function" && !!readerIsVertical();
}
function readerAutoActive() {
  return !!(readerAutoCtl.page || readerAutoCtl.scroll);
}
function readerAutoSyncMenu() {
  if (typeof readerAutoMenuSync === "function") readerAutoMenuSync();
}
function readerAutoOnVisibility() {
  if (!readerAutoActive()) return;
  if (typeof document !== "undefined" && document.hidden) {
    if (readerAutoCtl.timer) { clearTimeout(readerAutoCtl.timer); readerAutoCtl.timer = 0; }
    if (readerAutoCtl.raf) {
      try { cancelAnimationFrame(readerAutoCtl.raf); } catch (e) { }
      readerAutoCtl.raf = 0;
    }
    readerAutoSyncMenu();
    return;
  }
  if (readerAutoCtl.page && !readerAutoCtl.timer) readerAutoSchedulePage();
  if (readerAutoCtl.scroll && !readerAutoCtl.raf) {
    readerAutoCtl.lastTs = 0;
    readerAutoCtl.raf = requestAnimationFrame(readerAutoScrollTick);
  }
  readerAutoSyncMenu();
}
function readerAutoBindVisibility() {
  if (readerAutoCtl.visBound) return;
  readerAutoCtl.visBound = true;
  try { document.addEventListener("visibilitychange", readerAutoOnVisibility); } catch (e) { }
}
function readerAutoUnbindVisibility() {
  if (!readerAutoCtl.visBound) return;
  readerAutoCtl.visBound = false;
  try { document.removeEventListener("visibilitychange", readerAutoOnVisibility); } catch (e) { }
}
function readerAutoStop(reason) {
  if (readerAutoCtl.timer) { clearTimeout(readerAutoCtl.timer); readerAutoCtl.timer = 0; }
  if (readerAutoCtl.raf) {
    try { cancelAnimationFrame(readerAutoCtl.raf); } catch (e) { }
    readerAutoCtl.raf = 0;
  }
  readerAutoCtl.page = false;
  readerAutoCtl.scroll = false;
  readerAutoCtl.lastTs = 0;
  readerAutoCtl.carry = 0;
  readerAutoUnbindVisibility();
  readerAutoSyncMenu();
  return reason || "";
}
function readerAutoFinishEnd() {
  readerAutoStop("end");
  if (typeof readerSyncVolUI === "function") { try { readerSyncVolUI(); } catch (e) { } }
  var hasNext = false;
  try {
    hasNext = !!(typeof readerSetCtx !== "undefined" && readerSetCtx
      && typeof readerVolHas === "function" && readerVolHas(1));
  } catch (e) { hasNext = false; }
  if (!hasNext && typeof toast === "function") {
    try { toast("已经是最后一页了"); } catch (e) { }
  }
}
function readerAutoSchedulePage() {
  if (readerAutoCtl.timer) { clearTimeout(readerAutoCtl.timer); readerAutoCtl.timer = 0; }
  if (!readerAutoCtl.page || !readerState.open) return;
  if (typeof document !== "undefined" && document.hidden) return;
  var ms = READER_AUTO_PAGE_MS[readerAutoCtl.speed] || READER_AUTO_PAGE_MS.medium;
  readerAutoCtl.timer = setTimeout(function () {
    readerAutoCtl.timer = 0;
    readerAutoPageStep();
  }, ms);
}
function readerAutoPageStep() {
  if (!readerAutoCtl.page || !readerState.open) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (!readerState.pages || !readerState.pages.length) { readerAutoStop("empty"); return; }
  if (typeof readerAtLastScreen === "function" && readerAtLastScreen()) { readerAutoFinishEnd(); return; }
  var beforeCur = readerState.cur;
  if (typeof readerTurn === "function") readerTurn(1);
  if (typeof readerAtLastScreen === "function" && readerAtLastScreen()) { readerAutoFinishEnd(); return; }
  /* 非条漫翻页没前进（同屏/无下一页）：收住，避免空转 */
  if (!readerAutoCanScroll() && readerState.cur === beforeCur) { readerAutoFinishEnd(); return; }
  readerAutoSchedulePage();
}
function readerAutoScrollTick(ts) {
  readerAutoCtl.raf = 0;
  if (!readerAutoCtl.scroll || !readerState.open) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (!readerAutoCanScroll()) { readerAutoStop("mode"); return; }
  var body = typeof readerEl === "function" ? readerEl("readerBody") : null;
  if (!body) { readerAutoStop("nobody"); return; }
  if (typeof readerAtLastScreen === "function" && readerAtLastScreen()) { readerAutoFinishEnd(); return; }
  var now = (typeof ts === "number" && isFinite(ts)) ? ts : Date.now();
  if (!readerAutoCtl.lastTs) readerAutoCtl.lastTs = now;
  var dt = Math.max(0, Math.min(100, now - readerAutoCtl.lastTs));
  readerAutoCtl.lastTs = now;
  var pps = READER_AUTO_SCROLL_PPS[readerAutoCtl.speed] || READER_AUTO_SCROLL_PPS.medium;
  readerAutoCtl.carry += pps * dt / 1000;
  var step = Math.floor(readerAutoCtl.carry);
  if (step >= 1) {
    readerAutoCtl.carry -= step;
    var before = body.scrollTop;
    body.scrollTop = before + step;
    if (body.scrollTop <= before && body.scrollTop + body.clientHeight >= body.scrollHeight - 2) {
      readerAutoFinishEnd();
      return;
    }
  }
  if (typeof readerAtLastScreen === "function" && readerAtLastScreen()) { readerAutoFinishEnd(); return; }
  readerAutoCtl.raf = requestAnimationFrame(readerAutoScrollTick);
}
function readerAutoStartPage() {
  if (typeof readerState === "undefined" || !readerState.open
      || !readerState.pages || !readerState.pages.length) return false;
  readerAutoStop("restart");
  if (typeof readerAtLastScreen === "function" && readerAtLastScreen()) { readerAutoFinishEnd(); return false; }
  readerAutoCtl.page = true;
  readerAutoCtl.scroll = false;
  readerAutoBindVisibility();
  readerAutoSchedulePage();
  readerAutoSyncMenu();
  return true;
}
function readerAutoStartScroll() {
  if (typeof readerState === "undefined" || !readerState.open
      || !readerState.pages || !readerState.pages.length) return false;
  if (!readerAutoCanScroll()) return false;
  readerAutoStop("restart");
  if (typeof readerAtLastScreen === "function" && readerAtLastScreen()) { readerAutoFinishEnd(); return false; }
  readerAutoCtl.scroll = true;
  readerAutoCtl.page = false;
  readerAutoCtl.lastTs = 0;
  readerAutoCtl.carry = 0;
  readerAutoBindVisibility();
  readerAutoCtl.raf = requestAnimationFrame(readerAutoScrollTick);
  readerAutoSyncMenu();
  return true;
}
function readerAutoTogglePage() {
  if (readerAutoCtl.page) { readerAutoStop("toggle"); return false; }
  return readerAutoStartPage();
}
function readerAutoToggleScroll() {
  if (readerAutoCtl.scroll) { readerAutoStop("toggle"); return false; }
  return readerAutoStartScroll();
}
function readerAutoSetSpeed(k) {
  var key = READER_AUTO_SPEEDS.indexOf(k) >= 0 ? k : "";
  if (!key) return readerAutoCtl.speed;
  readerAutoCtl.speed = key;
  if (readerAutoCtl.page) readerAutoSchedulePage();
  readerAutoSyncMenu();
  return key;
}

/* ---------------------------------------------------------------- 定位显示 */

function readerUpdatePos() {
  var total = readerState.total || readerState.pages.length;
  var label;
  if (!readerState.pages.length) label = "0 页";
  else if (readerIsDouble()) {
    var ps = readerScreenPages(readerScreenOf(readerState.cur));
    if (ps.length >= 2) {
      var a = ps[0] + 1;
      var b = ps[ps.length - 1] + 1;
      label = (a === b ? String(a) : a + "-" + b) + " / " + total;
    } else if (ps.length === 1) {
      label = (ps[0] + 1) + " / " + total;
    } else {
      label = (readerState.cur + 1) + " / " + total;
    }
  } else {
    label = (readerState.cur + 1) + " / " + total;
  }
  var pos = readerEl("readerPos");
  var binfo = readerEl("readerBottomInfo");
  var seek = readerEl("readerSeek");
  if (pos) pos.textContent = label;
  if (binfo) binfo.textContent = label;
  if (seek) {
    if (seek.setAttribute) {
      seek.setAttribute("aria-valuemin", "1");
      seek.setAttribute("aria-valuemax", String(Math.max(1, total)));
      seek.setAttribute("aria-valuenow", String(readerState.cur + 1));
      seek.setAttribute("aria-valuetext", label);
    }
    if (!seek.classList.contains("dragging")) {
      readerSliderSet(seek, total > 1 ? readerState.cur / (total - 1) : 1);
    }
  }
  readerUpdateNav();
 /* .9 合集：顶部「卷 N/M」、卷首角标、卷尾浮条都跟着页变化更新 */
  if (readerSetCtx && typeof readerSyncVolUI === "function") readerSyncVolUI();
}

/** 这个方向上还能不能走？—— 合集里"卷尾再往后"也算能走（等于翻下一卷）。 */
function readerVolCanTurn(dir) {
  if (!readerSetCtx || !dir) return false;
  if (dir > 0) return readerAtLastScreen() && readerVolHas(1);
  return readerAtFirstScreen() && readerVolHas(-1);
}

/* 圆钮的可用态与 aria-label 每次都在这里刷新 —— 切换模式不重建 DOM，
   写在 readerRender 里的话切完模式语义会留着上一套（假 DOM 抓出来的）。 */
function readerUpdateNav() {
  var prev = readerEl("readerPrev");
  var next = readerEl("readerNext");
 /* .9：卷尾/卷首那颗圆钮也要亮着 —— 按下去是"翻下一卷"，
     灰掉的话用户会以为这套只有这一卷。 */
  if (prev) {
    var ld = readerLeftDir();
    prev.disabled = !readerCanTurn(ld) && !readerVolCanTurn(ld);
    prev.setAttribute("aria-label", ld > 0 ? "下一页" : "上一页");
  }
  if (next) {
    var rd = readerRightDir();
    next.disabled = !readerCanTurn(rd) && !readerVolCanTurn(rd);
    next.setAttribute("aria-label", rd > 0 ? "下一页" : "上一页");
  }
}

/* ---- 自绘滑块 ----
   为什么不用 <input type=range>：**圆点是浏览器原生渲染的、蓝条是我们画的**，
   两套坐标基准（原生 thumb 走的是 轨道宽 - thumb宽，我们的填充走的是轨道宽）
   → 位置永远对不齐，"翻快了直接连不上"。
   这里改成全部自己画：圆点中心与蓝条终点共用同一个 --p（0..1），严丝合缝。 */
var readerSliderThumb = 14;          // 圆点直径（与 style.css 的 .rslider-thumb 同步）

function readerSliderSet(root, pct) {
  if (!root) return;
  pct = Number(pct);
  if (!isFinite(pct)) pct = 0;
  root.style.setProperty("--p", String(Math.max(0, Math.min(1, pct))));
}

function readerSliderBind(root, onDrag, onCommit, opts) {
  if (!root || root.dataset.bound === "1") return;
  root.dataset.bound = "1";
  root._rDrag = onDrag || null;
  root._rCommit = onCommit || null;
  root._rStep = (opts && opts.step) || 0.05;
  if (root.setAttribute && !(root.getAttribute && root.getAttribute("role"))) root.setAttribute("role", "slider");
  if (root.setAttribute && !(root.getAttribute && root.getAttribute("tabindex"))) root.setAttribute("tabindex", "0");
  var track = root.querySelector(".rslider-track");
  if (!track) return;
  var dragging = false, rect = null, lastPct = 0;

  function pctOf(clientX) {
    if (!rect) return lastPct;
    var usable = rect.width - readerSliderThumb;
    if (usable <= 1) return 0;
    return (clientX - rect.left - readerSliderThumb / 2) / usable;
  }
  function apply(clientX) {
    lastPct = Math.max(0, Math.min(1, pctOf(clientX)));
    readerSliderSet(root, lastPct);
    if (onDrag) onDrag(lastPct);
  }
  root.addEventListener("pointerdown", function (ev) {
    ev.stopPropagation();
    ev.preventDefault();
    dragging = true;
    rect = track.getBoundingClientRect();
    root.classList.add("dragging");
    try { root.setPointerCapture(ev.pointerId); } catch (e) {}
    apply(ev.clientX);
  });
  root.addEventListener("pointermove", function (ev) {
    if (!dragging) return;
    ev.stopPropagation();
    apply(ev.clientX);
  });
  function end(ev) {
    if (!dragging) return;
    dragging = false;
    root.classList.remove("dragging");
    try { root.releasePointerCapture(ev.pointerId); } catch (e) {}
    if (onCommit) onCommit(lastPct);
  }
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);
}

/* 滑块键盘步进：由 input.js 既有 readerKeys 入口调用（不另挂 keydown 监听）。
   返回 true 表示该按键已被滑块消费，不再当成翻页快捷键。 */
function readerSliderStep(root, key, ev) {
  if (!root || (!root._rDrag && !root._rCommit)) return false;
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "ArrowUp" && key !== "ArrowDown"
      && key !== "Home" && key !== "End" && key !== "PageUp" && key !== "PageDown") return false;
  if (ev && ev.preventDefault) ev.preventDefault();
  if (ev && ev.stopPropagation) ev.stopPropagation();
  var cur = NaN;
  try { cur = parseFloat(root.style.getPropertyValue("--p")); } catch (e) { cur = NaN; }
  if (!isFinite(cur)) cur = 0;
  var step = 0.05;
  try {
    step = typeof root._rStep === "function" ? root._rStep()
      : (typeof root._rStep === "number" ? root._rStep : 0.05);
  } catch (e) { step = 0.05; }
  if (!(step > 0)) step = 0.05;
  var pct = cur;
  if (key === "Home") pct = 0;
  else if (key === "End") pct = 1;
  else if (key === "ArrowLeft" || key === "ArrowDown") pct = cur - step;
  else if (key === "ArrowRight" || key === "ArrowUp") pct = cur + step;
  else if (key === "PageDown") pct = cur + step * 5;
  else if (key === "PageUp") pct = cur - step * 5;
  pct = Math.max(0, Math.min(1, pct));
  readerSliderSet(root, pct);
  if (root._rDrag) root._rDrag(pct);
  if (root._rCommit) root._rCommit(pct);
  return true;
}

/* 底部跳页：**拖动过程中只跟手**（圆点 + 蓝条 + 右侧数字），不碰页面；松手才跳页。
   每次值变化都重建图片是卡顿的来源，翻到第几页看右边数字就够了。 */
var readerSeekDrag = -1;
/* 条漫跳页是**平滑滚动**，滚动过程会被 scroll 监听当成"用户滚动"逐帧回写 cur，
   于是圆点从原点一路爬到目标页。跳页后的一小段时间里
   不做这种回写 —— 目标是已知的，没必要再拿滚动位置反推。 */
var readerJumpUntil = 0;
function readerBindSeek() {
  var seek = readerEl("readerSeek");
  if (seek && seek.setAttribute) seek.setAttribute("aria-label", "跳页");
  readerSliderBind(seek, function (pct) {
    var total = readerState.total || readerState.pages.length;
    if (!(total > 0)) total = 1;
    readerSeekDrag = total > 1 ? Math.round(pct * (total - 1)) : 0;
    var info = readerEl("readerBottomInfo");
    var label = (readerSeekDrag + 1) + " / " + total;
    if (info) info.textContent = label;
    if (seek && seek.setAttribute) {
      seek.setAttribute("aria-valuemin", "1");
      seek.setAttribute("aria-valuemax", String(total));
      seek.setAttribute("aria-valuenow", String(readerSeekDrag + 1));
      seek.setAttribute("aria-valuetext", label);
    }
  }, function () {
 /* .8：原来这里传 instant=true —— 拖动进度条**一律硬切**（连相邻的也是）。
       现在交给 readerGoPage 自己判：相邻走翻页滑动，跨屏走 ANIM.jump。 */
    if (readerSeekDrag >= 0) readerGoPage(readerSeekDrag, false);
    readerSeekDrag = -1;
  }, {
    step: function () {
      var total = readerState.total || readerState.pages.length;
      return total > 1 ? 1 / (total - 1) : 1;
    }
  });
}

/* ---------------------------------------------------------------- 进度 / 预加载 */

function readerScheduleSave() {
  if (readerProgressTimer) clearTimeout(readerProgressTimer);
  readerProgressTimer = setTimeout(function () {
    readerProgressTimer = null;
    readerSaveProgress();
  }, READER_PROGRESS_DEBOUNCE);
}

function readerSaveProgress() {
  if (!readerState.bookId) return;
 /*：在线源不写 /api/progress。那张表是本地书库的账本
     （书架的「继续阅读」、库里每本的页码都读它），塞一个在线源的书 id 进去
     只会让书架冒出一本"打不开的书"。在线源进度按 key 存本机。 */
  if (readerState.online) {
    var curPg = readerState.cur;
    var totPg = readerState.total || readerState.pages.length;
    try {
      localStorage.setItem("readerOnlinePage:" + readerState.bookId, String(curPg));
    } catch (e) { /* 存不下就算了，下次从头读 */ }
    if (typeof readerOnlineProgress === "function") {
      try { readerOnlineProgress(curPg, totPg); } catch (e) { }
    }
    return;
  }
  try {
 /*：返回 promise —— 关阅读器时要等它落盘再刷左栏「继续阅读」，
       否则刷到的是上一次的数据（「点开了两个漫画，
       然而这块继续阅读压根没有变更」）。 */
    return post("/api/progress", { bookId: readerState.bookId, page: readerState.cur,
      total: readerState.total || readerState.pages.length, at: new Date().toISOString() });
  } catch (e) { /* 进度丢了不致命 */ }
}

/* READ-03：壳窗口关闭（Tauri 标题栏 ✕ / Alt+F4）与切后台不走 readerClose，
   1000ms 防抖里最后一次翻页会丢（MHSYNC.flushSync 只 flush 云端同步、不写 /api/progress）。
   这里在页面卸载/隐藏时用 sendBeacon 把待写进度兜底发出去；在线源不写本地书库账本。
   （init/boot.js、cloud-restore.js 不在本包白名单，故防御落在 nav.js，见报告移交。） */
function readerFlushProgressBeacon() {
  if (typeof readerState === "undefined" || !readerState || !readerState.bookId) return false;
  if (readerState.online) return false;
  if (readerProgressTimer) { clearTimeout(readerProgressTimer); readerProgressTimer = null; }
  var payload = { bookId: readerState.bookId, page: readerState.cur,
    total: readerState.total || (readerState.pages && readerState.pages.length) || 0,
    at: new Date().toISOString() };
  try {
    if (typeof navigator !== "undefined" && navigator && typeof navigator.sendBeacon === "function"
        && typeof Blob === "function") {
      var body = new Blob([JSON.stringify(payload)], { type: "application/json" });
      if (navigator.sendBeacon("/api/progress", body)) return true;
    }
  } catch (e) { /* 兜底失败不致命，回退同步 post */ }
  try { post("/api/progress", payload); } catch (e) { }
  return false;
}
function readerBindProgressFlush() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.__readerFlushBound) return;
  window.__readerFlushBound = true;
  window.addEventListener("pagehide", readerFlushProgressBeacon);
  window.addEventListener("beforeunload", readerFlushProgressBeacon);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") readerFlushProgressBeacon();
  });
}
readerBindProgressFlush();

function readerSchedulePreload() {
  if (readerPreloadTimer) clearTimeout(readerPreloadTimer);
  readerPreloadTimer = setTimeout(function () {
    readerPreloadTimer = null;
    readerPreload();
  }, READER_PRELOAD_DEBOUNCE);
}

function readerPreload() {
  if (readerIsVertical()) return;   /* 条漫：图片本身 lazy + 前 20 张 eager，不另跑队列 */
  readerPrefetchStart();
}


/* ------------------------------------------------------------ PREFETCH_215 预取队列
   点开就按**阅读方向**排 10 屏（双页 = 20 页）+ 后 2 屏，优先级：下一屏 > 再下一屏 …。
   - 并发 4；远端 telegra.ph 书降到 8 页 / 并发 2（跨域只能预热，读不到字节）
   - token：翻页/换书 ++token，旧队列立即失效，但**已缓存的字节保留**（回头翻是 0 网络）
   - 打开时不抢首屏连接：等首屏两张 started/complete 或 ~400ms 再启动 */
var READER_PREFETCH_AHEAD = 10;          /* 屏（双页 = 20 页） */
var READER_PREFETCH_AHEAD_SINGLE = 20;   /* 单页模式：20 屏 = 20 页 */
var READER_PREFETCH_BACK = 2;            /* 屏 */
var READER_PREFETCH_CONC = 4;
var READER_PREFETCH_REMOTE_AHEAD = 20;   /* READERLOAD_217：与本地对齐（原 8） */    /* 页 */
var READER_PREFETCH_REMOTE_CONC = 8;    /* READERLOAD_217：实测 conc8 最快（19页2251ms），原 2 */
/* ★ 在线源单独一档 —— 它跟本地书/Telegraph 完全是两种东西。
   每张图是「前端 fetch 本机代理 → 代理再开一条出站 HTTPS」，代理没有连接池，
   一张图一次握手。并发 8 的实测后果（截图 + hang.log）：
   61 个 h_online_img 线程卡住，其中 42 个停在 ssl.do_handshake，20 秒都没握上；
   前端那张图于是永远没有 src，双页模式左边就空着一格、中间一个裂图图标。
   降到 2 路 + 只预取 6 页：翻到哪取到哪，比"全部排队一起卡死"快得多。 */
var READER_PREFETCH_ONLINE_AHEAD = 6;
var READER_PREFETCH_ONLINE_CONC = 2;
var READER_ORDER_GAP_MS = 120;
var READER_VERT_EAGER = 4;

var readerPF2 = { token: 0, timer: 0, queue: [], at: 0, active: 0,
                  total: 0, done: 0, fail: 0, startAt: 0, stop: false };

function readerPrefetchQueue() {
  var n = readerState.pages.length, per = readerPerScreen();
  var remote = readerIsRemote();
  var online = !!readerState.online;
  var aheadS;
  if (online) aheadS = Math.max(1, Math.ceil(READER_PREFETCH_ONLINE_AHEAD / per));
  else if (remote) aheadS = Math.max(1, Math.ceil(READER_PREFETCH_REMOTE_AHEAD / per));
  else aheadS = (per > 1 ? READER_PREFETCH_AHEAD : READER_PREFETCH_AHEAD_SINGLE);
  var backS = READER_PREFETCH_BACK;
  var base = readerScreenOf(readerState.cur);
  var out = [], seen = {};
  var pushScreen = function (s) {
    if (s < 0 || s >= readerScreenCount()) return;
    var ps = readerReadingOrderPages(s);
    for (var i = 0; i < ps.length; i++) {
      var p = readerState.pages[ps[i]];
      var k = readerPageKey(p) || readerSrcOrig(p);
      if (!k || seen[k]) continue;
      seen[k] = 1;
      out.push(p);
    }
  };
  for (var a = 1; a <= aheadS; a++) pushScreen(base + a);
  for (var b = 1; b <= backS; b++) pushScreen(base - b);
  return out;
}

function readerPrefetchPump() {
  var st = readerPF2, tok = st.token;
  var conc = readerState.online ? READER_PREFETCH_ONLINE_CONC
           : (readerIsRemote() ? READER_PREFETCH_REMOTE_CONC : READER_PREFETCH_CONC);
  var pump = function () {
    if (tok !== st.token || st.stop) return;
    while (st.active < conc && st.at < st.queue.length) {
      var p = st.queue[st.at++];
      st.active++;
      /* READ-01：旧代（tok 已变）的在途请求回来时**绝不能**再动 st.active ——
         以前先 -- 再判 token，切章后 6 个旧回调把新代 active 扣成 -6，
         新代 pump 一次放出远超并发上限的请求。改成先判 token，旧代直接丢弃。 */
      readerByteLoad(p).then(function (u) {
        if (tok !== st.token) return;
        st.active--;
        if (u) st.done++; else st.fail++;
        pump();
      }, function () {
        if (tok !== st.token) return;
        st.active--;
        st.fail++;
        pump();
      });
    }
  };
  pump();
}

function readerPrefetchStart() {
  var st = readerPF2;
  st.token++;
  if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
  st.queue = []; st.at = 0; st.active = 0; st.total = 0; st.done = 0;
  st.fail = 0; st.startAt = 0; st.stop = false;
  var tok = st.token;
  st.stop = readerIsVertical() || !readerState.pages.length;   /* 条漫：图片自载 */
  if (st.stop) return;
  var begin = function () {
    if (tok !== st.token) return;
    st.queue = readerPrefetchQueue();
    st.total = st.queue.length;
    st.startAt = Date.now();
    readerPrefetchPump();
  };
  /* 首屏两张开始加载后再启动，避免抢连接 */
  var tries = 0;
  var poll = function () {
    if (tok !== st.token) return;
    var imgs = document.querySelectorAll("#readerLayer .rslot img.rpage");
    var ready = 0;
    for (var i = 0; i < imgs.length; i++) {
      /* 只认「已经发出去的真实请求」：没有 src 的 <img> 在 Chrome 里 complete 也是 true，
         拿 complete 当判据会让预取在首屏两张还没发请求时就开跑，抢走队头。 */
      if (imgs[i].dataset.started === "1") ready++;
    }
    if (ready >= Math.min(2, imgs.length) || ++tries > 16) { begin(); return; }
    st.timer = setTimeout(poll, 25);
  };
  st.timer = setTimeout(poll, 25);
}

function readerPrefetchStop() {
  readerPF2.token++;
  readerPF2.stop = true;
  if (readerPF2.timer) { clearTimeout(readerPF2.timer); readerPF2.timer = 0; }
  readerPF2.queue = []; readerPF2.at = 0; readerPF2.active = 0;
}

/* 关闭阅读器时调用（验收：blob 归零） */
