/* ---- 阅读器真全屏（桌面端 / 网页版同一语义）----
   桌面端 `mh_set_fullscreen(on)` = 主窗 set_fullscreen（真全屏，覆盖任务栏）；
   网页版同一个桥 = documentElement.requestFullscreen()。
   进出全屏窗口直接变/还原，页面层 #readerLayer 本身 fixed inset:0，不改布局、
   不再走旧版「整屏幕 → 改窗口 → 淡出」过场。
   状态唯一真源是宿主 mh_shell_info() 的 fullscreen；按钮类只是投影。 */

/** 全屏切换进行中（防抖：连点两下不该来回切）。 */
var readerFullAnim = false;
/** 最近一次从宿主确认的全屏态（按钮外观 / 退出阅读器时判断用）。 */
var readerFullOn = false;

/** 问宿主真实的全屏状态（mh_shell_info().fullscreen）。拿不到 → null。 */
function readerFullQuery() {
  var api = readerFullApi();
  if (!api || typeof api.mh_shell_info !== "function") return Promise.resolve(null);
  var take = function (v) {
    /* 网页版的 mh_shell_info 里 supported 是 false（不是桌面窗口壳），但 fullscreen 仍是真值 */
    if (!v || v.fullscreen === undefined) return null;
    return !!v.fullscreen;
  };
  try {
    var r0 = api.mh_shell_info();
    if (r0 && typeof r0.then === "function") return r0.then(take, function () { return null; });
    return Promise.resolve(take(r0));
  } catch (e) { return Promise.resolve(null); }
}

/** 全屏桥在不在：mh_set_fullscreen + mh_shell_info 同时存在（桌面端与网页版都有）。 */
function readerFullApi() {
  try {
    var a = window.manganest && window.manganest.api;
    if (!a) return null;
    if (typeof a.mh_set_fullscreen === "function" && typeof a.mh_shell_info === "function") return a;
  } catch (e) { }
  return null;
}

/** 按宿主真实全屏态刷新按钮（.on = 全屏中）。 */
function readerFullSync(on) {
  readerFullOn = !!on;
  var b = readerEl("readerFull");
  if (!b) return;
  b.classList.toggle("on", !!on);
  b.setAttribute("aria-label", on ? "退出全屏（F）" : "全屏（F）");
  var glyph = (typeof readerIconSvg === "function") ? readerIconSvg(on ? "minimize" : "maximize", 18, "viewxl") : "";
  if (glyph) b.innerHTML = glyph;
}

/** 按钮可用态：没有桥就置灰 + 说明原因（不做按了没反应的假按钮）。 */
function readerFullBindState() {
  var b = readerEl("readerFull");
  if (!b) return;
  var api = readerFullApi();
  b.disabled = !api;
  if (!api) {
    b.classList.add("rbtn-off");
  } else {
    b.classList.remove("rbtn-off");
    readerFullQuery().then(function (on) {
      /* 自动全屏/切换进行中不拿这次旧查询结果覆盖（waitFull 会回写真值） */
      if (on !== null && !readerAutoFull && !readerFullAnim) readerFullSync(on);
    });
  }
}

/** 等宿主真的到目标全屏态（轮询，最多约 400ms；超时按真实状态回写）。 */
function readerWaitFull(want, done) {
  var n = 0;
  var poll = function () {
    readerFullQuery().then(function (cur) {
      if (cur === want || n >= 16) {
        readerFullSync(cur === null ? want : cur);
        if (done) done();
        return;
      }
      n += 1;
      setTimeout(poll, 20);
    });
  };
  poll();
}

/** 全屏 / 退出全屏（F 键与顶栏按钮）。绝对语义：只发目标状态；不等查询，立刻发。 */
function readerToggleFull() {
  var api = readerFullApi();
  var b = readerEl("readerFull");
  if (!api) {
    if (b) readerFullBindState();
    try { toast("全屏要宿主支持窗口全屏接口（当前宿主没有）", 3600); } catch (e) { }
    return;
  }
  if (readerFullAnim) return;
  readerFullAnim = true;
  readerAutoFull = false;
  var want = !readerFullOn;
  try { api.mh_set_fullscreen(want); } catch (e) { }
  readerWaitFull(want, function () {
    readerFullAnim = false;
    readerShellRefresh();
  });
}

/** 让自绘标题栏重读一次宿主状态（全屏切换后 body.shell-full 跟着宿主真值刷新）。 */
function readerShellRefresh() {
  setTimeout(function () {
    try { if (window.SHELL && typeof SHELL.refresh === "function") SHELL.refresh(); } catch (e) { }
  }, 90);
}

/* 进阅读器时自动全屏（与网页版一致：打开即真全屏）。
   同步发 mh_set_fullscreen(true)（不再先问宿主，少一个 HTTP 往返；网页版还需要
   这次调用留在点击手势里）；状态由 readerWaitFull 回写。
   记 readerAutoFull：退出阅读器时 readerClose 立即退出全屏并还原窗口
   （全屏态归这次阅读器会话所有，与网页版「退阅读即退全屏」一致）。 */
var readerAutoFull = false;
function readerEnterFull() {
  var a = readerFullApi();
  if (!a) return Promise.resolve(false);
  readerAutoFull = true;
  try { a.mh_set_fullscreen(true, { auto: true }); } catch (e) { return Promise.resolve(false); }
  return new Promise(function (res) {
    readerWaitFull(true, function () { res(true); });
  });
}

/** 顶栏可拖动窗口：阅读器四周是自绘、抓不到系统边框；上栏显示时按下即拖。
 *  按钮/输入框不抢；双击上栏 = 最大化/还原（与外壳标题栏一致）。 */
function readerBindTopDrag() {
  var top = readerEl("readerTop");
  if (!top) return;
  top.addEventListener("pointerdown", function (ev) {
    if (ev.button !== 0) return;
    var t = ev.target;
    if (t && t.closest && t.closest("button,a,input,select,textarea")) return;
    try {
      var a = window.manganest && window.manganest.api;
      if (a && typeof a.mh_shell_move_start === "function") { ev.preventDefault(); a.mh_shell_move_start(); }
    } catch (e) { }
  });
  top.addEventListener("dblclick", function (ev) {
    var t = ev.target;
    if (t && t.closest && t.closest("button,a,input,select,textarea")) return;
    ev.preventDefault();
    try { readerToggleFull(); } catch (e) { }
  });
}


/* 条漫：按视口中心算当前页 */
function readerSyncCurFromScroll() {
  if (Date.now() < readerJumpUntil) return;   /* 跳页引出的平滑滚动，不是用户滚的 */
  var body = readerEl("readerBody");
  if (!body) return;
  var mid = body.scrollTop + body.clientHeight * 0.4;
  var imgs = body.querySelectorAll("img.rpage");
  var pick = readerState.cur;
  for (var i = 0; i < imgs.length; i++) {
    var top = imgs[i].offsetTop;
    if (top <= mid) pick = i; else break;
  }
  if (pick !== readerState.cur) {
    setReaderCur(pick);
    readerUpdatePos();
    readerScheduleSave();
  }
}

/* ---------------------------------------------------------------- 右上角抽屉
：
     「这两个选项都有个问题，互相挤占空间，应该点开另外一个的时候，原本打开的
       抽屉就收回去，而且这两抽屉都没啥动画。」

   两个抽屉（☰ 阅读设置 / 「卷 N/M」目录）都贴右上角同一块位置，所以
   **同一时刻只能有一个开着**：开 A 之前先关 B（见两个 Show/Toggle 里的互斥）。
   动画用 rAF 补间（ANIM.tween），不用 CSS transition ——
     · WebView2 在图片解码忙碌时 CSS 过渡会跳帧（anim.js 文件头有实测记录）；
     · #readerVolPop 旧写法把 hidden 和 .show 放在同一帧改，等于没有动画。
   形变：从顶边右侧往里落 8px + 轻微放大（transform-origin 在右上角）。 */
var READER_DRAWER_MS = 160;

function readerDrawerAnim(el, on) {
  if (!el) return;
  /* 同一个元素上可能还挂着上一段补间（快速连点）：用序号把旧的作废，
     否则两条 tween 会各写一半内联样式，收起来时停在半透明。 */
  var seq = (el._rdSeq = (el._rdSeq || 0) + 1);
  var live = function () { return el._rdSeq === seq; };
  var clear = function () {
    el.style.opacity = "";
    el.style.transform = "";
    el.style.transformOrigin = "";
    el.style.willChange = "";
    el.style.pointerEvents = "";
  };
  var reduced = false;
  try {
    reduced = !!(window.MHMOTION && window.MHMOTION.reduce);
    if (!reduced && window.matchMedia) reduced = !!window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch (e) { reduced = false; }
  if (reduced || !window.ANIM || !ANIM.tween) {   /* reduced 或没有动效引擎：直接显隐 */
    clear();
    el.hidden = !on;
    return;
  }
  el.style.transformOrigin = "top right";
  el.style.willChange = "opacity,transform";
  if (on) {
    el.hidden = false;
    el.style.pointerEvents = "";
    ANIM.tween(READER_DRAWER_MS, function (e) {
      if (!live()) return;
      el.style.opacity = String(e);
      el.style.transform = "translateY(" + (-8 * (1 - e)).toFixed(2) + "px) scale("
        + (1 - 0.015 * (1 - e)).toFixed(4) + ")";
    }, function () {
      if (live()) clear();
    });
  } else {
    el.style.pointerEvents = "none";          /* 收起途中不许再点，免得点空 */
    ANIM.tween(READER_DRAWER_MS, function (e) {
      if (!live()) return;
      el.style.opacity = String(1 - e);
      el.style.transform = "translateY(" + (-8 * e).toFixed(2) + "px) scale("
        + (1 - 0.015 * e).toFixed(4) + ")";
    }, function () {
      if (!live()) return;
      el.hidden = true;
      clear();
    });
  }
}

/* ---------------------------------------------------------------- 二级菜单 */

function readerBuildMenu() {
  var m = readerEl("readerMenu");
  if (!m) return;
  var modeBtns = READER_MODES.map(function (k) {
    return '<button type="button" class="rmode" data-mode="' + k + '" aria-pressed="false">' + READER_MODE_LABEL[k] + '</button>';
  }).join("");
  m.innerHTML = [
    '<div class="rmenu-sec"><div class="rmenu-title">阅读模式</div>',
      '<div class="rmenu-modes">' + modeBtns + '</div></div>',
    '<div class="rmenu-sec"><div class="rmenu-title">自动阅读</div>',
      '<div class="rmenu-modes">',
        '<button type="button" id="readerAutoPageToggle" class="rmode" aria-pressed="false">自动翻页</button>',
        '<button type="button" id="readerAutoScrollToggle" class="rmode" aria-pressed="false">自动滚动</button>',
      '</div>',
      '<div class="rmenu-speed" role="group" aria-label="自动阅读速度">',
        '<button type="button" class="rmode" data-autospeed="slow" aria-pressed="false">' + READER_AUTO_SPEED_LABEL.slow + '</button>',
        '<button type="button" class="rmode" data-autospeed="medium" aria-pressed="false">' + READER_AUTO_SPEED_LABEL.medium + '</button>',
        '<button type="button" class="rmode" data-autospeed="fast" aria-pressed="false">' + READER_AUTO_SPEED_LABEL.fast + '</button>',
      '</div></div>',
    '<div class="rmenu-sec"><div class="rmenu-inline">',
      '<span class="rmenu-lab">底色</span>',
      '<div class="rbgpicker">' + READER_BGS.map(function (b) {
        return '<button type="button" class="rbgdot" data-rbgpick="' + b.k + '" aria-label="底色：' + b.name + '" aria-pressed="false">'
          + '<i style="background:' + b.c + '"></i></button>';
      }).join('') + '</div></div></div>',
    '<div class="rmenu-sec"><div class="rmenu-modes">',
      '<button type="button" id="readerEnhToggle" class="rmode" aria-pressed="false">画质增强</button>',
      '<button type="button" id="readerMaxToggle" class="rmode" aria-pressed="false">进入时全屏</button>',
    '</div></div>',
    '<div class="rmenu-sec"><div class="rmenu-row">',
      '<input id="readerJump" type="text" inputmode="numeric" placeholder="页码">',
      '<button type="button" id="readerJumpBtn" class="rmode">跳转</button>',
      '<button type="button" id="readerShortcutsBtn" class="rmode">快捷键 ?</button>',
    '</div></div>',
  ].join("");
  m.querySelectorAll(".rmode[data-mode]").forEach(function (b) {
    b.onclick = function (ev) { ev.stopPropagation(); readerSetMode(b.dataset.mode); };
  });
  m.querySelectorAll("[data-rbgpick]").forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      readerApplyBg(b.getAttribute("data-rbgpick"));
      readerSyncBgDotsAria();
      readerPrefSave("readerBg", readerPref.bg);
    };
  });
  var autoPageBtn = readerEl("readerAutoPageToggle");
  if (autoPageBtn) {
    autoPageBtn.onclick = function (ev) {
      ev.stopPropagation();
      if (typeof readerAutoTogglePage === "function") readerAutoTogglePage();
    };
  }
  var autoScrollBtn = readerEl("readerAutoScrollToggle");
  if (autoScrollBtn) {
    autoScrollBtn.onclick = function (ev) {
      ev.stopPropagation();
      if (typeof readerAutoToggleScroll === "function") readerAutoToggleScroll();
    };
  }
  m.querySelectorAll("[data-autospeed]").forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      if (typeof readerAutoSetSpeed === "function") readerAutoSetSpeed(b.getAttribute("data-autospeed"));
    };
  });
  if (typeof readerAutoMenuSync === "function") readerAutoMenuSync();
  readerApplyBg(readerPref.bg);        // 菜单是后建的，圆点的 .on 要在这里补一次
  readerSyncBgDotsAria();
  m.querySelectorAll(".rmode[data-mode]").forEach(function (b) {
    var on = b.dataset.mode === readerState.mode;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  readerBindZoomRange();
  readerBindZoomReset();
  readerEl("readerJumpBtn").onclick = function (ev) { ev.stopPropagation(); readerJumpGo(); };
  readerEl("readerJump").onkeydown = function (ev) {
    if (ev.key === "Enter") { ev.stopPropagation(); readerJumpGo(); }
  };
  var mxt = readerEl("readerMaxToggle");
  if (mxt) {
    mxt.classList.toggle("on", !!readerPref.full);
    mxt.setAttribute("aria-pressed", readerPref.full ? "true" : "false");
    mxt.onclick = function (ev) {
      ev.stopPropagation();
      readerPref.full = !readerPref.full;
      try { localStorage.setItem('readerMaxOnOpen', readerPref.full ? 'yes' : 'no'); } catch (e) { }
      mxt.classList.toggle("on", !!readerPref.full);
      mxt.setAttribute("aria-pressed", readerPref.full ? "true" : "false");
    };
  }
  var enh = readerEl("readerEnhToggle");
  if (enh) {
    readerApplyEnhanceMenuState();
    enh.onclick = function (ev) {
      ev.stopPropagation();
      readerPref.enhance = !readerPref.enhance;
      readerPrefSave('readerEnhance', readerPref.enhance ? '1' : '0');
      /* 只留当前开关那一套桶，另一套大图立刻 revoke（不等 readerClose） */
      readerByteKeepSwitchBucket();
      readerApplyEnhanceMenuState();
      readerRefreshEnhanceNow();
    };
  }
  var rsc = readerEl("readerShortcutsBtn");
  if (rsc) {
    rsc.onclick = function (ev) {
      ev.stopPropagation();
      readerToggleMenu(false);
      if (window.MHSHORTCUTS) MHSHORTCUTS.open();
    };
  }
  m.onclick = function (ev) { ev.stopPropagation(); };
}

function readerJumpGo() {
  var inp = readerEl("readerJump");
  if (!inp) return;
  var v = parseInt(inp.value, 10);
  var total = readerState.total || readerState.pages.length;
  if (!isFinite(v) || v < 1 || v > total) { toast('页码要在 1 – ' + total + ' 之间'); return; }
 /* .8：跳页码和拖进度条同一条路 —— 也走淡出淡入，不再硬切 */
  readerGoPage(v - 1, false);
  inp.value = "";                       /* 成功跳转后清空，下次点开不留旧数字 */
  readerToggleMenu(false);
}

function readerToggleMenu(force) {
  var m = readerEl("readerMenu");
  if (!m) return;
  var want = (force === undefined) ? !readerMenuOpen : !!force;
  if (want === readerMenuOpen) return;          /* 状态没变就别重播动画 */
  if (want) readerVolPopShow(false);            /*：互斥 —— 先收起卷目录 */
  readerMenuOpen = want;
  readerDrawerAnim(m, want);
  var btn = readerEl("readerMenuBtn");
  if (btn) btn.classList.toggle("on", want);
  if (want) {
    m.querySelectorAll(".rmode[data-mode]").forEach(function (b) {
      var on = b.dataset.mode === readerState.mode;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    readerApplyZoom();
    if (typeof readerAutoMenuSync === "function") readerAutoMenuSync();
    readerSyncBgDotsAria();
    var j = readerEl("readerJump"); if (j) j.value = "";   /* 点开即清空，不保留上次数字 */
  }
}

/* 菜单底色圆点的可访问态（伴随 .on 投影，不改视觉真源 readerPref.bg）。 */
function readerSyncBgDotsAria() {
  var cur = (typeof readerPref !== "undefined" && readerPref) ? readerPref.bg : "";
  var dots = document.querySelectorAll("[data-rbgpick]");
  for (var i = 0; i < dots.length; i++) {
    var on = dots[i].getAttribute("data-rbgpick") === cur;
    dots[i].classList.toggle("on", on);
    dots[i].setAttribute("aria-pressed", on ? "true" : "false");
  }
}

/* 自动翻页/自动滚动状态投影：抽屉内按钮 + 底部状态胶囊 + 菜单按钮提示。真源在 nav.js 的 readerAutoCtl。 */
function readerAutoMenuSync() {
  var pageBtn = readerEl("readerAutoPageToggle");
  var scrollBtn = readerEl("readerAutoScrollToggle");
  var ctl = (typeof readerAutoCtl !== "undefined" && readerAutoCtl) ? readerAutoCtl : null;
  var vertical = typeof readerIsVertical === "function" && !!readerIsVertical();
  var speed = (ctl && ctl.speed) || "medium";
  var active = !!(ctl && (ctl.page || ctl.scroll));
  var labels = (typeof READER_AUTO_SPEED_LABEL !== "undefined" && READER_AUTO_SPEED_LABEL)
    ? READER_AUTO_SPEED_LABEL : { slow: "慢", medium: "中", fast: "快" };
  if (pageBtn) {
    var pOn = !!(ctl && ctl.page);
    pageBtn.classList.toggle("on", pOn);
    pageBtn.setAttribute("aria-pressed", pOn ? "true" : "false");
  }
  if (scrollBtn) {
    var sOn = !!(ctl && ctl.scroll);
    scrollBtn.classList.toggle("on", sOn);
    scrollBtn.setAttribute("aria-pressed", sOn ? "true" : "false");
    scrollBtn.disabled = !vertical;
    scrollBtn.setAttribute("aria-label", vertical ? "自动滚动" : "自动滚动（仅连续条漫可用）");
  }
  var menu = readerEl("readerMenu");
  if (menu) {
    menu.querySelectorAll("[data-autospeed]").forEach(function (b) {
      var on = b.getAttribute("data-autospeed") === speed;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  var cap = readerEl("readerAutoStatus");
  if (cap) {
    cap.hidden = !active;
    cap.classList.toggle("on", active);
    cap.setAttribute("aria-pressed", active ? "true" : "false");
    if (active) {
      var modeLabel = (ctl && ctl.scroll) ? "自动滚动" : "自动翻页";
      var speedLabel = labels[speed] || labels.medium;
      var paused = false;
      try { paused = !!(typeof document !== "undefined" && document.hidden); } catch (e) { paused = false; }
      var text = modeLabel + " · " + speedLabel + (paused ? " · 已暂停" : "");
      cap.setAttribute("data-auto-mode", (ctl && ctl.scroll) ? "scroll" : "page");
      cap.setAttribute("data-auto-speed", speed);
      cap.setAttribute("aria-label", text + "，点击停止");
      var ico = (typeof readerIconSvg === "function")
        ? readerIconSvg((ctl && ctl.scroll) ? "sort" : "play", 12) : "";
      if (cap.innerHTML !== undefined) cap.innerHTML = ico + "<span>" + text + "</span>";
      else cap.textContent = text;
    } else {
      cap.removeAttribute("data-auto-mode");
      cap.removeAttribute("data-auto-speed");
      cap.setAttribute("aria-label", "自动阅读");
      if (cap.innerHTML !== undefined) cap.innerHTML = "";
      else cap.textContent = "";
    }
  }
  var menuBtn = readerEl("readerMenuBtn");
  if (menuBtn) {
    menuBtn.classList.toggle("has-auto", active);
    menuBtn.setAttribute("aria-label", active ? "阅读设置（自动阅读中）" : "阅读设置");
  }
}

/* ---------------------------------------------------------------- 画质增强 */

function readerApplyEnhanceMenuState() {
  var b = readerEl("readerEnhToggle");
  if (b) {
    b.classList.toggle("on", !!(readerPref && readerPref.enhance));
    b.setAttribute("aria-pressed", (readerPref && readerPref.enhance) ? "true" : "false");
  }
}

var readerEnhRefreshGen = 0;
var readerEnhObs = null;

function readerEnhStopObs() {
  if (readerEnhObs) { try { readerEnhObs.disconnect(); } catch (e) { } readerEnhObs = null; }
}

/** 切开关后原地换图：不重建 DOM、不调 readerRenderBody/readerGoPage、不碰 zoom/pan/scrollTop。
    旧图继续显示旧像素（绝不置空 src、绝不先换占位），新 URL 就绪后再原地换 src；
    只刷新当前在 DOM 里的 <img>：条漫里 DOM 挂着全书 img，视口内立即换，
    视口外已显示的等滚到附近（IO 240px 提前量）再原地换，还没取图的留给懒加载按新 key 取。 */
function readerRefreshEnhanceNow() {
  var gen = ++readerEnhRefreshGen;
  readerEnhStopObs();
  var body = readerEl("readerBody");
  if (!body) return;
  var vertical = readerIsVertical();
  var br = vertical ? body.getBoundingClientRect() : null;
  var watch = [];
  var refreshOne = function (el, pg, key) {
    var hit = readerCachePeek(pg);
    if (hit) {
      /* 新开关对应缓存已有现成图：同步换 src（blob 已就绪，无需再解码网络图） */
      if (el.getAttribute("src") !== hit) el.src = hit;
      return;
    }
    readerByteLoad(pg).then(function (u) {
      if (!u) return;
      if (gen !== readerEnhRefreshGen) return;       /* 途中又切了一次开关：旧回调作废 */
      if (!el.isConnected || !el.parentNode) return; /* 节点已被翻页/换模式重建 */
      if (String(el.dataset.idx) !== key) return;    /* 同一 img 已被别的页复用 */
      if (el.getAttribute("src") !== u) el.src = u;
    });
  };
  var imgs = body.querySelectorAll("img.rpage[data-idx]");
  for (var i = 0; i < imgs.length; i++) {
    var im = imgs[i];
    var idx = String(im.dataset.idx);
    var p = readerState.pages[Number(idx)];
    if (!p) continue;
    if (vertical && br) {
      var r = im.getBoundingClientRect();
      if (r.bottom < br.top - 240 || r.top > br.bottom + 240) {
        if (im.getAttribute("src")) watch.push(im);
        continue;
      }
    }
    (function (el, pg, key) { refreshOne(el, pg, key); })(im, p, idx);
  }
  if (watch.length && typeof IntersectionObserver === "function") {
    var jobs = new Map();
    var io = new IntersectionObserver(function (rows) {
      rows.forEach(function (row) {
        if (!row.isIntersecting) return;
        var el = row.target;
        var job = jobs.get(el);
        io.unobserve(el);
        jobs.delete(el);
        if (job && gen === readerEnhRefreshGen && el.isConnected) {
          refreshOne(el, job.pg, job.key);
        }
      });
    }, { root: body, rootMargin: "240px 0px" });
    for (var w = 0; w < watch.length; w++) {
      var wel = watch[w];
      var widx = String(wel.dataset.idx);
      var wp = readerState.pages[Number(widx)];
      if (!wp) continue;
      jobs.set(wel, { pg: wp, key: widx });
      io.observe(wel);
    }
    readerEnhObs = io;
  }
}

/* ---------------------------------------------------------------- 模式切换 */

function readerSetMode(m) {
  m = readerNormMode(m);
  if (!m || m === readerState.mode) return;
  if (typeof readerAutoStop === "function") readerAutoStop("mode");
  var keepPage = readerState.cur;
  setReaderMode(m);
  setReaderZoom(1);
  setReaderPan(0, 0);
 /*：**必须带 bookId** —— 后端 set_progress 见到空 bookId 会整条丢弃
     （含 readerMode），这就是"切了双页、下次打开又变回条漫"的真正原因。
     同时写一份 localStorage：下一次打开的第一帧就能用对模式，不用等接口。 */
  try { localStorage.setItem(READER_MODE_LS, m); } catch (e) { }
  /* 同时记本书最近模式：下一本未命中时仍回退全局，回到这本恢复它自己的模式。 */
  if (typeof readerModeBookSet === "function") readerModeBookSet(readerState.bookId, m);
  /* 在线源的 bookId 是 `online:<源>:<id>`，本地书库里没有这本书。写进 /api/progress
 只会在账本里留一条点不开的记录（顺手补）。模式本身照旧记 localStorage，
     下次打开第一帧就能用对。 */
  if (!readerState.online) {
    try { post("/api/progress", { bookId: readerState.bookId, readerMode: m }); } catch (e) {}
  }
  var layer = readerEl("readerLayer");
 /* ⚠ .9a：别再用 layer.className = ... 整串覆盖 —— 那会把挂在 layer 上的
     状态类（换卷过渡等）一起抹掉。只增删 rmode-*。 */
  if (layer) {
    READER_MODES.forEach(function (k) { layer.classList.remove("rmode-" + k); });
    layer.classList.add("rmode-" + m);
  }
  readerRenderBody();
  /* 模式切换只做透明度轻淡入，绝不碰 transform（缩放/平移写在同一层）。 */
  var rb0 = readerEl("readerBody");
  if (rb0 && window.ANIM && ANIM.paneIn) ANIM.paneIn(rb0, { axis: 'none' });
  readerApplyZoom();
  if (!readerIsVertical()) readerGoPage(keepPage, true);
  else readerScrollToCur(false);
  readerUpdatePos();
  var menu = readerEl("readerMenu");
  if (menu) {
    menu.querySelectorAll(".rmode[data-mode]").forEach(function (b) {
      var on = b.dataset.mode === m;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  if (typeof readerAutoMenuSync === "function") readerAutoMenuSync();
}

