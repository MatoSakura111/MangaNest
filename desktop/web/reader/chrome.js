/* ---- 真·无边框全屏（2026-11-29 停用）----
   阅读器不再改宿主窗口尺寸：窗口尺寸一帧不动，进出只做页面层淡入/淡出
   （readerBootFade / ANIM.flipClose），没有幕、没有窗口几何跳变。
   下面这套 `mh_reader_full` 桥保留但**没有任何调用点** —— 若将来要做
   “独立全屏窗口”（另开一个窗口、不动主窗），再从这里接。
   宿主侧 `src-tauri/src/win_curtain.rs` 的幕同样保留未调用。

   ⚠ 没有桥时（浏览器预览）**不许假装成功**：按钮置灰 + 说明原因。 */

/** F 键过场进行中：宿主正在铺幕 / 改窗口，这一下不再叠第二次请求。 */
var readerFullAnim = false;
/** 最近一次确认的全屏态（宿主真值）。关阅读器时用它决定走“幕”还是走淡出。 */
var readerFullOn = false;

/** 问宿主要**真实**的全屏状态（桥的 is_fullscreen）。拿不到 → null。
 *
 * ★ .6：为什么必须问真值 —— 以前全屏状态的唯一真相是 #readerFull 上的
 *    `.on` 类，而 toggle_fullscreen() 是**翻转**语义。类一旦丢（重绘菜单 /
 *    合集换卷 / 刚退出过一次），翻转方向就反了。三种症状其实是同一个病：
 *      · 按 Esc 回主页面，软件整体留在全屏（退出时类不在 on → 没退全屏）
 *      · 合集换下一集，全屏有概率变回窗口化（重开时又翻了一次）
 *      · 离线书/已上传书表现不一样（时序巧合，不是"离线"的特性） */
function readerFullQuery() {
  var api = readerFullApi();
  if (!api || typeof api.mh_shell_info !== "function") return Promise.resolve(null);
  /* 2026-11-29：只认「最大化」—— 按钮语义就是窗口铺满 / 还原。 */
  var take = function (v) {
    if (!v || v.supported === false || v.maximized === undefined) return null;
    return !!v.maximized;
  };
  try {
    var r0 = api.mh_shell_info();
    if (r0 && typeof r0.then === "function") return r0.then(take, function () { return null; });
    return Promise.resolve(take(r0));
  } catch (e) { return Promise.resolve(null); }
}

/** 把「要的状态」告诉宿主（**幂等**）：已经就是那个状态 → 什么都不做。
 *  所有地方（默认全屏 / Esc / F 键 / 退出阅读器）都走这一个函数，别再直接
 *  调 api.toggle_fullscreen() —— 那是翻转，一次多调就翻反一次。
 *
 * ★ .9：桥有 `mh_set_fullscreen`（绝对语义）就**只用它**，不再"先问再翻"。
 *    旧写法有两个致命点， 就是被这两个卡住的
 *    （mh_drop.log：19:54:24 `full: -> True` 之后**再没有一次 False**，
 *      窗口一直停在 2560x1440，退出阅读器也出不来）：
 *      ① `is_fullscreen()` 一旦没答上来，就退回"看按钮类"，而 readerFullExitIfNeeded
 *         刚好**先把类清掉了** → 判成"本来就不是全屏" → 干脆不发 toggle；
 *      ② toggle 是翻转语义，中间任何一次丢包/异常都会让两边永久错位，
 *         而且错位之后再切只会越错越远。
 *    绝对语义不猜、不翻：告诉宿主"我要窗口态"，要不要动由宿主按**真实几何**决定。
 *
 * 2026-11-29 停用：阅读器不再改宿主窗口尺寸（全屏进出只动页面层），
 * 本文件里已经没有调用点。整段保留是为了将来若真做"独立全屏窗口"时
 * 还能复用宿主那套 `mh_reader_full`；不要再接回 readerOpen / readerClose。 */
function readerSetFull(on, opening) {
  return Promise.resolve(false);
}

/** .9：让自绘标题栏重读一次宿主状态。
 *
 *  为什么需要：顶栏是靠 `body.shell-full` 藏起来的（CSS 把它 translateY(-100%)），
 *  而 SHELL 只在 **resize / visibilitychange** 时重读。如果窗口没有按预期变小
 *  （上一版就卡在这儿），resize 不来 → 顶栏永远藏着。
 *  「整个软件变全屏的 bug 又出来了……最上面一条直接缺了」。 */
function readerShellRefresh() {
  setTimeout(function () {
    try { if (window.SHELL && typeof SHELL.refresh === "function") SHELL.refresh(); } catch (e) { }
  }, 90);
}

/** 桥在不在？
 *
 *  宿主桥（`/__mh_shim.js`）只给 `mh_*` 开函数，所以按能力判断：
 *  需要 mh_shell_ctl + mh_shell_info 同时存在（语义是窗口最大化/还原）。 */
function readerFullApi() {
  try {
    var a = window.manganest && window.manganest.api;
    if (!a) return null;
    /* 语义 = 窗口最大化/还原（不是真全屏） */
    if (typeof a.mh_shell_ctl === "function" && typeof a.mh_shell_info === "function") return a;
  } catch (e) { }
  return null;
}

/** 按桥的返回值/真实状态刷新按钮外观。 */
function readerFullSync(on) {
  readerFullOn = !!on;
  var b = readerEl("readerFull");
  if (!b) return;
  b.classList.toggle("on", !!on);
  b.title = on ? "还原窗口大小（F）" : "窗口铺满屏幕（F）";
  b.textContent = on ? "⤡" : "⛶";
}

/** 按钮可用态：没有桥就不给按（不做"按了没反应"的假按钮）。 */
function readerFullBindState() {
  var b = readerEl("readerFull");
  if (!b) return;
  var api = readerFullApi();
  b.disabled = !api;
  if (!api) {
    b.title = "全屏要桌面端支持窗口控制（当前宿主没有这个接口）";
    b.classList.add("rbtn-off");
  } else {
    b.classList.remove("rbtn-off");
 /* .6：以桥的真值为准 —— 以前读的是按钮自己的类，等于自己证明自己，
       重绘一次就失真了。每次 readerRender 都会走到这里，所以重绘后状态自动回正。 */
    readerFullQuery().then(function (on) { if (on !== null) readerFullSync(on); });
  }
}


/** 切换“窗口铺满屏幕”= 最大化 / 还原（不碰全屏状态）。
 *  2026-11-29 定稿：按钮就是窗口最大化/还原；阅读器进出仍然不动窗口。 */
function readerToggleFull() {
  var api = readerFullApi();
  var b = readerEl("readerFull");
  if (!api) {
    if (b) readerFullBindState();
    try { toast("铺满屏幕要桌面端支持窗口控制（当前宿主没有这个接口）", 3600); } catch (e) { }
    return;
  }
  if (readerFullAnim) return;
  readerAutoMaxed = false;
  return readerFullQuery().then(function (cur) {
    if (cur === null) cur = !!(b && b.classList.contains("on"));
    readerFullAnim = true;
    var p = null;
    try { p = api.mh_shell_ctl(cur ? "restore" : "max"); } catch (e) { p = null; }
    var fin = function () {
      readerFullAnim = false;
      readerFullSync(!cur);
      readerShellRefresh();
    };
    if (p && p.then) p.then(fin, fin); else setTimeout(fin, 120);
  });
}

/* 2026-11-29：进阅读器时临时最大化。记 readerAutoMaxed，退出时 readerClose 的
   done 里 restore —— unmaximize 会还原到最大化之前的窗口尺寸，所以“退回去窗口
   该多小还是多小”。窗口本来就最大化则不记（退出也别动它）。 */
var readerAutoMaxed = false;
function readerEnterMax() {
  var a = readerFullApi();
  if (!a) return Promise.resolve(false);
  return readerFullQuery().then(function (maxed) {
    if (maxed) return false;
    readerAutoMaxed = true;
    try { a.mh_shell_ctl("max"); } catch (e) { return false; }
    return new Promise(function (res) {
      setTimeout(function () { try { readerFullSync(true); } catch (e) { } res(true); }, 140);
    });
  }).catch(function () { return false; });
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


/** 退出阅读器时把窗口从全屏复原。
 *
 * .6：判据从"按钮类在不在 on"换成**桥的真值**。原来的写法一旦类丢了
 *  （重绘 / 换卷之后）就直接 return，窗口留在全屏 —— 界面看到的就是
 *  「退回主页面，整个软件变成全屏」。
 *
 * ★ .9：**无条件**要窗口态，而且不再先清按钮类。
 *    上一版这里先 readerFullSync(false) 摘掉 .on，再 readerSetFull(false)；
 *    只要 is_fullscreen() 那次没答上来（超时/异常 → 返回 null），readerSetFull
 *    就退回"看按钮类"——可类刚被自己摘掉了 → 判成"本来就不是全屏" → **不发请求**。
 *     卡住的正是这一步：mh_drop.log 里 `full: -> True` 之后
 *    再没有一次 False，窗口一直停在整屏、顶栏还被 shell-full 藏掉。
 *    现在绝对语义（mh_set_fullscreen）不猜不翻，多调一次也只是 no-op。 */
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
    readerState.cur = pick;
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
  if (!window.ANIM || !ANIM.tween) {          /* 兜底：没有动效引擎就直接显隐 */
    el.hidden = !on;
    clear();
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
    return '<button class="rmode" data-mode="' + k + '">' + READER_MODE_LABEL[k] + '</button>';
  }).join("");
  m.innerHTML = [
    '<div class="rmenu-sec"><div class="rmenu-title">阅读模式</div>',
      '<div class="rmenu-modes">' + modeBtns + '</div></div>',
    '<div class="rmenu-sec"><div class="rmenu-title">底色</div>',
      '<div class="rbgpicker">' + READER_BGS.map(function (b) {
        return '<button class="rbgdot" data-rbgpick="' + b.k + '" title="' + b.name + '">'
          + '<i style="background:' + b.c + '"></i><span>' + b.name + '</span></button>';
      }).join('') + '</div></div>',
    '<div class="rmenu-sec"><div class="rmenu-title">跳页</div>',
      '<div class="rmenu-row">',
        '<input id="readerJump" type="text" inputmode="numeric" placeholder="页码">',
        '<button id="readerJumpBtn" class="rmenu-btn">跳转</button>',
      '</div>',
    '</div>',
    '<div class="rmenu-sec"><div class="rmenu-title">窗口</div>',
      '<div class="rmenu-row">',
        '<button id="readerMaxToggle" class="rmenu-btn">进入时最大化</button>',
        '<button id="readerShortcutsBtn" class="rmenu-btn">快捷键（?）</button>',
      '</div>',
    '</div>',
  ].join("");
  m.querySelectorAll(".rmode").forEach(function (b) {
    b.onclick = function (ev) { ev.stopPropagation(); readerSetMode(b.dataset.mode); };
  });
  m.querySelectorAll("[data-rbgpick]").forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      readerApplyBg(b.getAttribute("data-rbgpick"));
      readerPrefSave("readerBg", readerPref.bg);
    };
  });
  readerApplyBg(readerPref.bg);        // 菜单是后建的，圆点的 .on 要在这里补一次
  readerBindZoomRange();
  readerBindZoomReset();
  readerEl("readerJumpBtn").onclick = function (ev) { ev.stopPropagation(); readerJumpGo(); };
  readerEl("readerJump").onkeydown = function (ev) {
    if (ev.key === "Enter") { ev.stopPropagation(); readerJumpGo(); }
  };
  var mxt = readerEl("readerMaxToggle");
  if (mxt) {
    mxt.classList.toggle("on", !!readerPref.full);
    mxt.onclick = function (ev) {
      ev.stopPropagation();
      readerPref.full = !readerPref.full;
      try { localStorage.setItem('readerMaxOnOpen', readerPref.full ? 'yes' : 'no'); } catch (e) { }
      mxt.classList.toggle("on", !!readerPref.full);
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
    m.querySelectorAll(".rmode").forEach(function (b) {
      b.classList.toggle("on", b.dataset.mode === readerState.mode);
    });
    readerApplyZoom();
    var j = readerEl("readerJump"); if (j) j.value = "";   /* 点开即清空，不保留上次数字 */
  }
}

/* ---------------------------------------------------------------- 模式切换 */

function readerSetMode(m) {
  m = readerNormMode(m);
  if (!m || m === readerState.mode) return;
  var keepPage = readerState.cur;
  readerState.mode = m;
  readerState.zoom = 1;
  readerState.panX = 0; readerState.panY = 0;
 /*：**必须带 bookId** —— 后端 set_progress 见到空 bookId 会整条丢弃
     （含 readerMode），这就是"切了双页、下次打开又变回条漫"的真正原因。
     同时写一份 localStorage：下一次打开的第一帧就能用对模式，不用等接口。 */
  try { localStorage.setItem(READER_MODE_LS, m); } catch (e) { }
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
  readerApplyZoom();
  if (!readerIsVertical()) readerGoPage(keepPage, true);
  else readerScrollToCur(false);
  readerUpdatePos();
  var menu = readerEl("readerMenu");
  if (menu) {
    menu.querySelectorAll(".rmode").forEach(function (b) {
      b.classList.toggle("on", b.dataset.mode === m);
    });
  }
}

