/* ============================================================================
 合集：卷间切换（.9）
   ----------------------------------------------------------------------------
   口径：
     「合并不是真的就是从头翻到尾了，而是阅读器可选第一本阅读完毕后是否到下一集」
     「到最后一页时，再次出现向后面翻页的动作即为翻卷，此处要有动效能明显感觉到切换了章节」
     「想切换卷就在阅读器里改」（所以**库里那张卡一个字不用改**）
     「分阅读方式分别制作，比如条漫用 C（上浮淡入），从左到右与从右到左都是 A（整页横滑），
       注意方向不要固定你这所谓从右边推过来」

   于是这一层只做四件事：
     · 到卷尾再"往后翻" → 换下一卷（手势即翻卷，不点按钮也行）
     · 底部浮一条「继续读 卷2 / 留在这」—— 不点就一直等着，不自动跳
     · 顶部一个「卷 2/4」按钮，可以直接跳到任意一卷
     · 新卷第一页左上角挂「卷2/4」角标（用户选的 C 方案，不插扉页卡）

   ⚠ 卷仍然是**独立的两本书**：这里做的只是"关掉一本、打开另一本"，页表、进度、
     缓存全都不需要合并。所以不会出现"某卷没传完中间破洞"那种边界情况。
   ============================================================================ */

var readerSetCtx = null;        // {set, keys, members:[{id,key,title}], idx}
var readerVolPending = null;    // {dir, name}：等下一次渲染完播的换卷动画
var readerForcePage = null;     // 0 = 从第一页开始；'last' = 从最后一页开始
var readerVolTipAt = 0;
var readerVolStayAt = 0;        // 按过「留在这」的时间：20 秒内不再自动弹浮条
/* .7：卷首深色角标已删除（「压根没删掉」），计时器变量一并撤掉 */

/** 这本书属于哪一套？返回 {set, keys, members, idx}；不属于任何合集返回 null。 */
/* ⚠ 一律走 SETVIEW.keyOf()，不要读裸 b.key：后端曾经不给这个字段，
   于是「合集里切卷」「续读回到上次那一卷」在真机上一直静默失效（不报错、就是没反应）。 */
function readerKeyOf(b) {
  if (!b) return "";
  if (typeof SETVIEW !== "undefined" && SETVIEW.keyOf) return SETVIEW.keyOf(b);
  return b.key ? String(b.key) : "";
}

function readerSetMembership(bookId) {
  if (typeof LIBSET === "undefined") return null;
  var arr = (typeof LIB !== "undefined" && LIB.books) || [];
  var me = null;
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] && String(arr[i].id) === String(bookId)) { me = arr[i]; break; }
  }
  var myKey = readerKeyOf(me);
  if (!myKey) return null;
  var set = LIBSET.firstOfKey(myKey);          // 用户允许多套：取第一套即可
  if (!set || (set.keys || []).length < 2) return null;
  var members = set.keys.map(function (k) {
    var b = null;
    for (var j = 0; j < arr.length; j++) if (arr[j] && readerKeyOf(arr[j]) === k) { b = arr[j]; break; }
    /* path / archiveFile 是给「下一卷封面」用的（C 方案那张小卡片）：
       阅读器只认 key，但缩略图接口是按 path 取图的 —— 所以把条目**整个**带上，
       封面的口径交给 libCoverUrl（云库的书没有本机目录，自己拼 thumbdir 恒 403）。 */
    return {
      id: b ? b.id : null, key: k, title: b ? (b.title || "") : "",
      path: b ? (b.path || b.folder || "") : "",
      archive: !!(b && b.archiveFile),
      book: b || null
    };
  });
  var idx = set.keys.indexOf(myKey);
  if (idx < 0) return null;
  return { set: set, keys: set.keys.slice(), members: members, idx: idx };
}

/* 续读记忆：只记"这一套上次读到哪一卷"（一本书的页码后端已有 /api/progress）。
   放 localStorage：这是纯界面偏好，不该为了它去写 config.json。 */
function readerVolRemember(setId, key) {
  try { localStorage.setItem("setvol:" + setId, String(key || "")); } catch (e) { }
}
function readerVolRemembered(setId) {
  try { return localStorage.getItem("setvol:" + setId) || ""; } catch (e) { return ""; }
}

/** 库里点卡时用：这一本属于某套、而且上次读到的是**别的**卷 → 返回那一卷的 id。
 *  不是合集、没记忆、或记忆就是本卷 → 返回 null（调用方原样用 b.id）。 */
function readerResumeIdFor(key) {
  if (typeof LIBSET === "undefined" || !key) return null;
  var set = LIBSET.firstOfKey(key);
  if (!set || (set.keys || []).length < 2) return null;
  var remembered = readerVolRemembered(set.id);
  if (!remembered || remembered === key) return null;
  if (set.keys.indexOf(remembered) < 0) return null;
  var arr = (typeof LIB !== "undefined" && LIB.books) || [];
  for (var i = 0; i < arr.length; i++) {
    if (arr[i] && readerKeyOf(arr[i]) === remembered && arr[i].id != null) return arr[i].id;
  }
  return null;
}

function readerVolHas(delta) {
  var c = readerSetCtx;
  if (!c) return false;
  var t = c.idx + delta;
  return t >= 0 && t < c.members.length && !!c.members[t].id;
}

/** 现在是不是真的在"最后一屏"？
 * ⚠ .9a 修的两处误判（"首页就显示已读完此卷"）：
 *    ① 条漫模式原来只看 scrollTop + clientHeight ≥ scrollHeight，
 *       而**刚打开、图还没撑开**时 scrollHeight ≈ clientHeight、scrollTop=0
 *       → 首页就判成"到底了"。现在必须同时满足「当前页已是最后一页」；
 *    ② 翻页/双页模式用的是 readerScreenOf，没问题，但也要页数真的到齐。 */
function readerAtLastScreen() {
  var n = readerState.pages.length;
  if (!n) return false;
  if (readerScreenOf(readerState.cur) < readerScreenCount() - 1) return false;   // ① 页号没到最后一屏，一律不算
  if (readerIsVertical()) {
    var body = readerEl("readerBody");
    if (!body) return false;
    /* 还没排版（scrollHeight 与 clientHeight 几乎相等且内容不足一屏）时别急着下结论 */
    if (body.scrollHeight <= body.clientHeight + 24) return n <= 1;
    return body.scrollTop + body.clientHeight >= body.scrollHeight - 24;
  }
  return true;
}

function readerAtFirstScreen() {
  var n = readerState.pages.length;
  if (!n) return false;
  if (readerIsVertical()) {
    var body = readerEl("readerBody");
    if (!body) return false;
    return body.scrollTop <= 4;
  }
  return readerScreenOf(readerState.cur) <= 0;
}

/** 换卷/换话：本地合集重开目标卷；在线漫画回调 onSwitch。 */
function readerSwitchVolume(delta) {
  var c = readerSetCtx;
  if (!c) return false;
  var unit = c.unit || "卷";
  var t = c.idx + delta;
  while (t >= 0 && t < c.members.length && !c.members[t].id) t += delta;   // 跳过失联的卷
  if (t < 0 || t >= c.members.length) {
    readerVolTipHide();
    toast(delta > 0 ? ("已经是最后一" + unit + "了") : ("这已经是第一" + unit + "了"));
    return false;
  }
  var m = c.members[t];
  readerVolPending = { dir: delta, name: m.title || (unit + " " + (t + 1)) };
  readerForcePage = (delta > 0) ? 0 : "last";
  readerVolTipHide();
  if (c.remote && typeof c.onSwitch === "function") {
    c.onSwitch(t, delta, readerForcePage);
    return true;
  }
  readerOpen(m.id);
  return true;
}

/* ---- 浮条 ---- */

/** 卷尾浮条（.9a 重做）
 *   的两条口径：
 *    ①「在合集的首页而非尾页显示已读完此卷」—— 现在只在**真的最后一屏**出现
 *       （见 readerVolTipShouldShow 的 judged 规则）；
 *    ②「此提示太显眼不好看」—— 从一整块深色通栏压成右下角一枚细条：
 *       无底色块、无大按钮，只有一行小字 + 两个文字链接式按钮。 */
function readerVolTipShow() {
  var tip = readerEl("readerVolTip");
  if (!tip) return;
  var c = readerSetCtx;
  if (!c || !readerVolHas(1)) { readerVolTipHide(); return; }
  var nx = c.idx + 1;
  var nm = c.members[nx] || {};
  var unit = c.unit || "卷";
  var t = readerEl("readerVolTipText");
  if (t) t.textContent = nm.title || (unit + " " + (nx + 1));
  var lead = readerEl("readerVolTipLead");
  if (lead) lead.textContent = "下一" + unit + " · " + (nx + 1) + "/" + c.members.length;
  /* 下一卷封面：与漫画库/上传页同一套口径（libCoverUrl）——
     以前这里按 archive 二分 thumbfile / thumbdir，云库的书（path 是虚拟路径
     `cloud:/…`）永远 403，那张小卡片就是一块空白。 */
  var cv = readerEl("readerVolTipCover");
  if (cv) {
    var url = (nm.book && typeof libCoverUrl === "function") ? libCoverUrl(nm.book, undefined, LIB_W_VOLTIP) : "";
    if (url) {
      cv.style.backgroundImage = 'url(' + url + ')';
      cv.hidden = false;
    } else {
      cv.style.backgroundImage = "";
      cv.hidden = true;
    }
  }
  var go = readerEl("readerVolGo");
  if (go) go.title = "读「" + (nm.title || ("卷 " + (nx + 1))) + "」";
  if (tip.hidden) readerVolTipAt = Date.now();
  tip.hidden = false;
  tip.classList.add("show");
}

function readerVolTipHide(stay) {
  var tip = readerEl("readerVolTip");
  if (!tip) return;
  tip.classList.remove("show");
  tip.hidden = true;
  if (stay) readerVolStayAt = Date.now();     // 「留在这」：本次不再自动弹
}

/** 每次换页/滚动都调一次：更新顶部「卷 N/M」、卷尾浮条。
 * .7：卷首深色角标（#readerVolBadge）已整块删除 —— 
 *  「左上角那个黑色标注压根没删掉！」那块半透明深底压在漫画第一页上，
 *  字还跟底色糊在一起；卷/套信息顶栏「卷 N/M ▾」里已经有了。 */
function readerSyncVolUI() {
  var btn = readerEl("readerVolBtn");
  var c = readerSetCtx;
  if (!c) {
    if (btn) btn.hidden = true;
    readerVolTipHide();
    return;
  }
  if (btn) {
    var unit = c.unit || "卷";
    btn.hidden = false;
    btn.textContent = unit + " " + (c.idx + 1) + "/" + c.members.length;
    btn.title = c.set.name + " · 跳到这一套的其他" + unit;
  }
  /* 卷尾浮条：**只在真的最后一屏**出现（"首页就提示已读完"就修在这里）；
     「留在这」按过之后本次不再弹。 */
  if (readerAtLastScreen() && readerVolHas(1)) {
    if (!readerVolStayAt || Date.now() - readerVolStayAt > 20000) readerVolTipShow();
  } else {
    readerVolTipHide();
  }
  /* 浮层开着时换卷 → 重画，让"在读"标到新的那一卷上 */
  if (readerVolPopOpen) readerVolPopBuild();
}

/* ---- 卷选择浮层（.9a）----
   「右上角显示类似卷2/4的选项不能点开选择卷」。
   病因不在点击绑定，而在**层级**：旧实现借全局 appChoose，它建的 .modal 是
   z-index:90，而 #readerLayer 是 10000 —— 弹窗开在阅读器背后，看着就是"点了没反应"；
   等 Esc 关掉阅读器，那块弹窗才露出来（这就是用户截图里"退出阅读器后出现的选卷页"）。
   现在改成阅读器自己的浮层，节点就在 #readerLayer 里面，层级天然跟着阅读器走。 */
var readerVolPopOpen = false;

function readerVolPopNode() { return readerEl("readerVolPop"); }

/** 画（或重画）浮层内容。卷很多时浮层自己滚动，不撑破屏幕。 */
function readerVolPopBuild() {
  var pop = readerVolPopNode();
  var c = readerSetCtx;
  if (!pop || !c) return;
  var unit = c.unit || "卷";
  var head = '<div class="rvp-head"><b>' + escText(c.set.name) + '</b>'
    + '<span>' + c.members.length + ' ' + unit + '</span>'
    + '<button class="rvp-x" type="button" title="关闭（Esc）" aria-label="关闭">'
    + ICON.svg('close', 13) + '</button></div>';
  var rows = c.members.map(function (m, i) {
    var cur = (i === c.idx);
    var gone = !m.id;
    return '<button class="rvp-row' + (cur ? ' cur' : '') + '" type="button"'
      + ' data-vol="' + i + '"' + (gone ? ' disabled' : '') + '>'
      + '<span class="rvp-no">' + (i + 1) + '</span>'
      + '<span class="rvp-name">' + escText(m.title || m.key) + '</span>'
      + (cur ? '<span class="rvp-now">在读</span>' : (gone ? '<span class="rvp-gone">缺失</span>' : ''))
      + '</button>';
  }).join('');
  pop.innerHTML = head + '<div class="rvp-list">' + rows + '</div>';
  pop.querySelector('.rvp-x').onclick = function (ev) {
    ev.stopPropagation();
    readerVolPopShow(false);
  };
  pop.querySelectorAll('.rvp-row').forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      var i = parseInt(b.dataset.vol, 10);
      if (!isFinite(i)) return;
      readerVolPopShow(false);
      readerVolGoto(i);
    };
  });
}

/** 打开/收起浮层（force 省略 = 切换）。 */
function readerVolPopShow(force) {
  var pop = readerVolPopNode();
  var c = readerSetCtx;
  if (!pop) return;
  var want = (force === undefined) ? !readerVolPopOpen : !!force;
  if (want && !c) want = false;
  if (want === readerVolPopOpen) return;        /* 状态没变就别重播动画 */
  if (want) readerToggleMenu(false);            /*：互斥 —— 先收起 ☰ 菜单 */
  readerVolPopOpen = want;
  if (want) readerVolPopBuild();
  readerDrawerAnim(pop, want);
  var btn = readerEl("readerVolBtn");
  if (btn) btn.classList.toggle("on", want);
}

/** 跳到第 i 卷/话（i 是合集/章节列表下标）。 */
function readerVolGoto(i) {
  var c = readerSetCtx;
  if (!c) return;
  if (!(i >= 0) || i >= c.members.length || i === c.idx) return;
  var unit = c.unit || "卷";
  var m = c.members[i];
  if (!m.id) { toast("这一" + unit + "不在当前库里（可能被删/改名了）"); return; }
  readerVolPending = { dir: i > c.idx ? 1 : -1, name: m.title || (unit + " " + (i + 1)) };
  readerForcePage = 0;              // 主动跳卷/话：从第一页看起
  readerVolTipHide();
  if (c.remote && typeof c.onSwitch === "function") {
    c.onSwitch(i, i > c.idx ? 1 : -1, 0);
    return;
  }
  readerOpen(m.id);
}

/** 顶部「卷 N/M」的点击入口：开自己的浮层，不再借全局弹窗。 */
function readerVolList() {
  if (!readerSetCtx) return;
  readerVolPopShow();
}

/** 换卷动画：条漫用上浮淡入；翻页模式用整页横滑，**方向跟着阅读方向走**。
 *  只在换卷那一次播（readerVolPending 消费掉就没了），不影响平时的翻页动画。 */
function readerVolPlayAnim() {
  if (!readerVolPending) return;
  if (!readerState.pages.length) return;           // 页还没到，等下一次渲染
  var p = readerVolPending;
  readerVolPending = null;
  var stage = readerEl("readerStage");
  var layer = readerEl("readerLayer");
  var cls;
  if (readerIsVertical()) {
    cls = "volin-up";
  } else {
    /* 正向阅读：下一卷从右往左推进来；右→左模式镜像（用户特意强调过别固定方向） */
    var fromRight = (p.dir > 0) === !readerIsReverse();
    cls = fromRight ? "volin-right" : "volin-left";
  }
  if (stage) {
    stage.classList.remove("volin-up", "volin-right", "volin-left");
    void stage.offsetWidth;                        // 强制重排，动画才能重播
    stage.classList.add(cls);
    setTimeout(function () { stage.classList.remove(cls); }, 460);
  }
  /* 顶部闪一条卷名：让人明确"换章了"（横滑/上浮都配这一条） */
  var flash = readerEl("readerVolFlash");
  if (flash) {
    var fUnit = (readerSetCtx && readerSetCtx.unit) || "卷";
    flash.textContent = p.name + "　·　" + (readerSetCtx ? (fUnit + " " + (readerSetCtx.idx + 1) + "/" + readerSetCtx.members.length) : "");
    flash.hidden = false;
    flash.classList.add("show");
    setTimeout(function () {
      flash.classList.remove("show");
      setTimeout(function () { flash.hidden = true; }, 300);
    }, 1400);
  }
  if (layer) layer.classList.add("rvol-swap");
  setTimeout(function () { if (layer) layer.classList.remove("rvol-swap"); }, 500);
}

/* 启动：读偏好 + 绑设置页那两枚控件（脚本挂在 body 末尾，DOM 已就绪）。
   两段各自 try：读配置失败不该连"设置页开关点不动"一起带走。 */
(function () {
  function boot() {
    try { readerPrefInit(); } catch (e) { }
    try { readerBindPrefUI(); } catch (e) { }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
