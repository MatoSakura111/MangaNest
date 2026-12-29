/* reader.js —— 内置阅读器（P5 重做，桌面优先）。
 *
 * ⚠ 这是**电脑**，不是手机：靠鼠标滚轮 + 键盘，不用手机那套三分区点按/捏合。
 *
 * 交互（照 haka_comic 的阅读器思路，落在桌面输入上）
 *   · 5 种模式：vertical（连续条漫）/ ltr / rtl（单页）/ dbl-ltr / dbl-rtl（双页）
 *   · 左→右 / 右→左 是**整条阅读轴镜像**（口径变更 2026-10-17）：两侧圆钮的语义、点按左右、
 *     ←/→、翻页动画方向、双页同屏的页序全部跟着翻转。Space / PageUp / PageDown 表达的是
 *     "往后读 / 往回翻"的绝对语义，不随镜像变。**凡新增带左右语义的入口，一律走
 *     readerLeftDir() / readerRightDir()**，别再各自写 readerIsReverse() ? -1 : 1。
 *   · 滚轮：单页=翻页（200ms 锁，一格一页）、条漫=原生滚动、缩放态=平移
 *   · ← → ↑ ↓ PageUp/PageDown 空格翻页；Ctrl+滚轮 与 +/- 缩放；Esc 退出；F 全屏/退出全屏；M 菜单
 *   · 单击屏幕左 25% / 右 25% 翻页（桌面惯例），中间不动
 *   · 双击放大到 2 倍 / 还原（以点击点为锚）；放大后可左键拖动平移
 *
 * 缩放口径（本轮修正，「我希望两种模式的缩放都是恰好占满一张图」）
 *   · 默认 = **适应屏幕**：整张图等比缩到可用区域内，绝不溢出、绝不留大片黑边
 *   · 单页与条漫**同一套口径**，区别只是"翻页"还是"滚动"
 *   · ⚠ 缩放**不再持久化**（上一版存服务端 readerZoom，导致下次打开是 121%、
 *     滚轮被当成平移、左键能拖图 —— 正是这个）
 *   · 用户可以主动放大（滚轮/Ctrl+滚轮/菜单），放大态才允许拖动平移
 *
 * 页面 chrome（「上面一整条工具栏严重占据阅读位置，最好全部收起来」）
 *   · 平时**零 chrome**，只有图
 *   · 鼠标移到屏幕**顶部 52px** → 顶部浮层淡入（退出 / 标题 / 页码 / 菜单 / 全屏）
 *   · 鼠标移到屏幕**底部 52px** → 底部细进度条淡入（3px，点击跳转）
 *   · 全部设置进**二级菜单**（点 ☰ 弹出，样式照 app 的 .ctxmenu 口径）
 *
 * 页源三种（app/api_reader.py 的 pages 形状）
 *   {local: 本地图片}        → /api/reader/page?path=
 *   {arch: 归档, idx: 页号}  → /api/reader/arch?path=&idx=   （zip/cbz/tar/pdf/rar/7z）
 *   {url:  云端直链}         → 直接当 img.src
 *
 * 对外契约（别的文件在用，改名前先 grep）：
 *   readerOpen(bookId)  —— lib-actions.js 的「📖 阅读」动作调它，返回 Promise
 * readerOpenRemote —— 在线源把外部页源塞进这台阅读器，见函数头
 *   readerState         —— 全局状态（pages / cur / mode 等）
 *   #readerEmpty        —— 明确无页可翻时的空态出口
 *
 * ★ （「这些在线源阅读的你用我都阅读器不就行了吗」）
 *   在线源**不再自带一套阅读浮层**（旧的 #onReader / .onrbar / .onrflow 已整体删除）。
 *   所有阅读都走这里：缩放、模式、进度条、快捷键、全屏、底色，只有一份实现。
 *   在线源的页源比本地书多三件事，所以页对象多了三个可选字段：
 *     ck      —— 稳定缓存键（URL 会变：带签名/带时效，不能拿它当 key）
 *     resolve —— => Promise<{url, headers}>，源的 onImageLoad 是异步的
 *     decrypt —— (ArrayBuffer) => ArrayBuffer|Promise，ccc 那种整段加密的图
 *   另有 readerState.online / serial 两个开关：online 不写 /api/progress
 *   （那是本地书库的账本），serial 保证 nl 链的源按顺序取图。
 *
 * 顶层变量一律 reader 前缀（全局作用域共享，重名 = 白屏，先 grep 再命名）。
 */
"use strict";

/* ---- 模式（与 app/api_reader.py 的 READER_MODES 是同一份枚举，两边一起改） ---- */
var READER_MODES = ["vertical", "ltr", "rtl", "dbl-ltr", "dbl-rtl"];
var READER_MODE_LABEL = {
  "vertical": "连续条漫",
  "ltr": "单页 左→右",
  "rtl": "单页 右→左",
  "dbl-ltr": "双页 左→右",
  "dbl-rtl": "双页 右→左"
};
var READER_MODE_OLD = { scroll: "vertical", single: "ltr" };

var READER_PRELOAD = 2;   /* 预取队列深度（屏）：串行预取，不再等于并发数*/
var READER_PRELOAD_DEBOUNCE = 50;
var READER_ANIM_MS = 220;
/* .9：**大幅跳页**（拖底部进度条 / 菜单里输页码）的淡出淡入时长。
 .8 定的 190ms， 复核：「动画有点略慢了，缩减一半看看」→ 95ms。
   ⚠ 只影响"跨屏跳转"，相邻翻页仍是 READER_ANIM_MS。 */
var READER_JUMP_MS = 95;
/* .9：条漫模式跳页的时长（自己补间，不再用浏览器 smooth scroll）。
   「连续条漫的跳页速度也得快点，大幅翻页体感都到一秒了吧？」
   病因：Chrome 的 smooth scroll **时长随距离线性拉长且不可控**（远距离能到 700ms~1s），
   没有任何 API 能指定时长。所以自己按固定时长补间，远近一个速度。 */
var READER_SCROLL_MS = 260;
/* chrome 热区：**鼠标在哪一条上才显示哪一条**（
   「上下两条一定有一条不能关」—— 打开时两条都露着、中间要等 2.5 秒才收，观感像关不掉）。
   现在打开时零 chrome，只有鼠标贴上/下热区才出对应那条，离开很快收起。 */
var READER_TOP_ZONE = 58;            // 顶部热区（顶栏 48px + 余量）
var READER_BOTTOM_ZONE = 46;         // 底部热区（底栏 34px + 余量）
var READER_CHROME_HIDE_MS = 320;     // 鼠标离开热区后多久收起（要快，否则像关不掉）
/* 缩放滑块的刻度（百分数）。吸附是**松手时**做的软吸：距刻度 <= READER_ZOOM_SNAP 才对齐，
   拖动过程完全自由（「不能强吸」）。 */
/* 
   缩放范围从 100%–200% 放开成 35%–300%。**1.0 仍然叫「适应」**（= 整页放进一屏），
   但它不再是下限 —— 想退远一点看整页、或者放大到看清字，两头都够用。 */
var READER_ZOOM_TICKS = [40, 50, 75, 100, 125, 150, 200, 250, 300];
var READER_ZOOM_SNAP = 2;            // 吸附阈值（百分点）
var READER_TAP_SIDE = 0.25;          // 左右各 25% 点击翻页
var READER_TAP_DBL_MS = 240;         // 单击等这么久看有没有第二下
/* 触摸上的"双击窗口"要宽一点：240ms 是给鼠标的（人手双击一般 250–300ms），
   手机上按这个算会有一半人判不出来。单击的延迟仍按上面那个走，互不影响。 */
var READER_DBLTAP_WINDOW = 320;
var READER_DBLTAP_SCALE = 2.0;       // 双击放大到几倍
var READER_ZOOM_MIN = 0.35;
var READER_ZOOM_MAX = 3.0;
/*长条漫判据（高/宽）。韩漫那种一刀切的长图 ≥2.2；普通漫画页约 1.3–1.6。
   条漫模式里两者排版不一样：长图铺满屏宽，普通页整页放进一屏
   （不然普通页被拉成屏宽后比屏幕高一大截，最小缩放也是"糊一脸"）。 */
var READER_STRIP_RATIO = 2.2;
var READER_WHEEL_LOCK_MS = 200;      // 滚轮翻页锁（一格一页）
var READER_PROGRESS_DEBOUNCE = 1000;

/* ---------------- 阅读底色 / 默认全屏（.27，） ----------------
   「阅读器背景仅有黑色不够用，应该支持更多适合阅读的颜色」
            「默认进入全屏模式应该在设置里提供开关」。

   存两份，各管一段：
     · localStorage —— **打开那一下立刻可用**，不 await、不会先闪一下黑底再变色；
     · /api/config   —— 跟着人走（换机器/重装还在）。本地没有时才用服务端那份补。
   ⚠ 别把这两项塞进 /api/progress（那是"读到第几页"的账本，只认那三个字段）。 */
var READER_BGS = [
 /* .32：「玄黑，松墨，深澜，暖砂，宣纸，雪白」。
     排序就是顺序 —— 深三档 → 暖一档 → 浅两档，亮度 0% / 18% / 22% / 65% / 92% / 97%。
     每档都是「底色 + 正文色」成对的，改一个必须连 --rfg/--rdim 一起改。 */
  { k: 'ink',   name: '玄黑', c: '#000000' },
  { k: 'pine',  name: '松墨', c: '#123a2c' },
  { k: 'navy',  name: '深澜', c: '#12315c' },
  { k: 'clay',  name: '暖砂', c: '#cdb79a' },
  { k: 'xuan',  name: '宣纸', c: '#f4f0e6' },
  { k: 'snow',  name: '雪白', c: '#fbfbf9' },
];
/* 老键 → 新键（.28~存过的 readerBg 别丢，映射到最接近的那档） */
var READER_BG_LEGACY = {
  black: 'ink', green: 'pine', sepia: 'clay', paper: 'xuan', moss: 'xuan',
  charcoal: 'ink', dusk: 'navy', coffee: 'clay', sage: 'xuan'
};
var readerPref = { bg: 'black', full: false, enhance: false };

function readerBgOk(k) {
  for (var i = 0; i < READER_BGS.length; i++) if (READER_BGS[i].k === k) return true;
  return false;
}
/** 老配置迁移：把 .29 及以前的键换成现在的键（换不到就原样返回，交给调用方回退） */
function readerBgKey(k) {
  k = String(k || '');
  if (readerBgOk(k)) return k;
  return READER_BG_LEGACY[k] || k;
}

/** 把底色写到 #readerLayer 上，并同步菜单里那四个圆点（真源只有一个：readerPref.bg）*/
function readerApplyBg(k) {
  k = readerBgKey(k);
  if (!readerBgOk(k)) k = READER_BGS[0].k;
  readerPref.bg = k;
  var layer = readerEl('readerLayer');
  if (layer) layer.setAttribute('data-rbg', k);
  var dots = document.querySelectorAll('[data-rbgpick]');
  Array.prototype.forEach.call(dots, function (b) {
    b.classList.toggle('on', b.getAttribute('data-rbgpick') === k);
  });
}

/** 全屏过场幕的颜色 = 阅读器当前底色。
 *  宿主只负责“整屏盖住”，颜色必须由这里给：浅色皮肤（宣纸 / 雪白）上
 *  一块纯黑幕就是一次刺眼的白→黑→白闪烁。 */
function readerCurtainColor() {
  var k = readerBgKey(readerPref.bg);
  for (var i = 0; i < READER_BGS.length; i++) {
    if (READER_BGS[i].k === k) return READER_BGS[i].c;
  }
  return "#000000";
}

function readerPrefSave(key, val) {
  try { localStorage.setItem(key, val); } catch (e) { }
  try { post('/api/config', (function () { var o = {}; o[key] = val; return o; })()).catch(function () { }); }
  catch (e) { }
}

/** 启动时读一次：本地优先，服务端只补本地没有的键（换机器场景）。 */
function readerPrefInit() {
  try {
    var bg = localStorage.getItem('readerBg') || '';
    bg = readerBgKey(bg);
    if (readerBgOk(bg)) readerPref.bg = bg;
    /* 设置项「进入时全屏」（默认开，键名沿用旧的 readerMaxOnOpen 兼容老数据）：
       打开阅读器即真全屏（覆盖任务栏，与网页版 HTML5 全屏一致），
       退出阅读器时退出全屏并还原到进入前的窗口大小。 */
    var _mx = localStorage.getItem('readerMaxOnOpen');
    readerPref.full = (_mx === null || _mx === 'yes');
    readerPref.enhance = localStorage.getItem('readerEnhance') === '1';
  } catch (e) { }
  readerApplyBg(readerPref.bg);
  try {
    (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (d) {
      var c = (d && d.config) || {};
      var changed = false;
      var cb = readerBgKey(c.readerBg);
      if (!localStorage.getItem('readerBg') && readerBgOk(cb)) {
        readerPref.bg = cb; changed = true;
      }
      /* 全屏由 readerPref.full（开关）与宿主真值决定，旧 config.readerFullscreen 不再参与判定 */
      if (changed) readerApplyBg(readerPref.bg);
    }).catch(function () { });
  } catch (e) { }
}

/** 设置页控件的绑定（设置页是静态 DOM，脚本在 body 末尾，元素已在）。
    「进入时全屏」放在阅读器自己的设置抽屉里（见 readerBuildMenu），不在这里。 */
function readerBindPrefUI() {
  var pick = document.getElementById('readerBgPick');
  if (pick) {
    pick.onclick = function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-rbgpick]') : null;
      if (!b) return;
      readerApplyBg(b.getAttribute('data-rbgpick'));
      readerPrefSave('readerBg', readerPref.bg);
    };
  }
}

function makeReaderState(init) {
  var base = {
    bookId: null, title: "", pages: [], total: 0,
    cur: 0, mode: "vertical", open: false,
    note: "", pageUrl: "", source: "",
    zoom: 1, panX: 0, panY: 0,
    sizes: {},
    frame: null,           /* readerFrameSize 的缓存，拖动时不再每帧量 offsetWidth */
    local: false, cloud: false, fallback: [],
    loading: true, online: false, serial: false
  };
  if (init && typeof init === "object") Object.assign(base, init);
  return base;
}

/* 原地重置：保留 readerState 同一个对象引用，字段集合严格等于 makeReaderState 的全集
   （旧残留字段一并清掉）。session 的 readerOpen / readerOpenRemote 只走这里。 */
function resetReaderState(initObj) {
  var next = makeReaderState(initObj);
  var rk;
  for (rk in readerState) {
    if (Object.prototype.hasOwnProperty.call(readerState, rk)) delete readerState[rk];
  }
  for (rk in next) {
    if (Object.prototype.hasOwnProperty.call(next, rk)) readerState[rk] = next[rk];
  }
  return readerState;
}

var readerState = makeReaderState();

/* 核心字段 setter：只写状态，不碰 DOM、不触发重绘/动画。 */
function setReaderCur(i) { readerState.cur = i; }
function setReaderPages(pages, total) {
  readerState.pages = pages || [];
  readerState.total = typeof total === "number" ? total : readerState.pages.length;
}
function setReaderMode(m) { readerState.mode = m; }
function setReaderZoom(z) { readerState.zoom = z; }
function setReaderPan(x, y) { readerState.panX = x; readerState.panY = y; }

var readerWheelAt = 0;
var readerPreloadTimer = null;
var readerProgressTimer = null;
var readerTapTimer = null;
var readerTapAt = null;
var readerDrag = null;
var readerChromeTimer = null;
var readerMenuOpen = false;
var readerKeysBound = false;

function readerEl(id) { return document.getElementById(id); }

function readerNormMode(v) {
  var m = String(v || "").trim();
  if (READER_MODE_OLD[m]) m = READER_MODE_OLD[m];
  return READER_MODES.indexOf(m) >= 0 ? m : "";
}
function readerIsDouble() { return readerState.mode === "dbl-ltr" || readerState.mode === "dbl-rtl"; }
function readerIsVertical() { return readerState.mode === "vertical"; }
function readerIsReverse() { return readerState.mode === "rtl" || readerState.mode === "dbl-rtl"; }
/* 左右两侧的操作语义（口径变更 2026-10-17）：
   正向阅读（ltr / dbl-ltr）= 左"上一页"、右"下一页"；
   右→左（rtl / dbl-rtl）= 整条阅读轴镜像，**左侧是"往后读"、右侧是"往回翻"**。
   凡是带左右语义的入口（两侧圆钮、点按左右、方向键、翻页动画方向）都必须走这两个函数，
   否则就会出现"切了模式却一模一样"（ 报的 bug：只有键盘/点按镜像了，
   圆钮与动画方向没镜像，双页的左右页序也没换）。 */
function readerLeftDir() { return readerIsReverse() ? 1 : -1; }
function readerRightDir() { return readerIsReverse() ? -1 : 1; }
function readerPerScreen() { return readerIsDouble() ? 2 : 1; }

/* ★ 宽页（跨页插图）单独占一屏
   ----------------------------------------------------------------------------
   漫画里 5~10% 的页是跨页插图（宽高比 > 1.15），双页模式会把它们切成左右两半 ——
   「宽页自动单显我早就想做了」。

   做法：算一张「页 → 屏」的分段表 `readerSpreads`（`[[0,1],[2],[3,4],…]`），
   宽页独占一屏、后面的页顺延。屏数会变（283 页可能从 142 屏变成 150 屏），
   所以下面这几个函数**全部改成查表** —— 别再假设「屏号 × 2 = 页号」。

   尺寸从哪来：`readerState.sizes`（图片 load 后按页 key 记的）。
   第一遍看这本书时不知道哪些页是宽页，翻到才发现 → 重排一次（`readerTrackFill`）；
   重排按**页号**定位（`readerState.cur` 就是页号），所以画面不会跳走。
   ---------------------------------------------------------------------------- */
var readerSpreads = null;        // null = 还不知道，按默认「两页一屏」
/*页尺寸缓存（bookId → {页 key: {w,h}}）。**不随关闭阅读器清空** ——
   宽页单显要靠它：清空了就得等每张图 load 完才知道哪页是宽页，
   用户会看到「先两页并排、再突然重排」。 */
/* VERTJUMP_243g：尺寸表**落盘**。
   条漫的高度全靠每页的 aspect-ratio 撑，这些值只在图片 load 之后才知道。
   以前只放在内存里，刷新/重启就全丢 —— 下次打开又是"每页半屏"的估算高度，
   跳页永远对不准。现在按书写进 localStorage（只留最近 12 本），
   第二次打开这本书时布局从一开始就是最终高度，跳哪都是准的。
   首次打开仍然会有一点偏差（图还不知道多大），这是物理限制，只能靠 250ms 那次兜底。 */
var readerSizeCache = {};
var readerSizeBookOrder = [];
try {
  var _szRaw = localStorage.getItem("readerSizes");
  if (_szRaw) {
    var _sz = JSON.parse(_szRaw);
    if (_sz && _sz.books && typeof _sz.books === "object") {
      readerSizeCache = _sz.books;
      readerSizeBookOrder = Array.isArray(_sz.order) ? _sz.order : [];
    }
  }
} catch (e) { readerSizeCache = {}; readerSizeBookOrder = []; }

var readerSizeSaveT = 0;
function readerSizeTouch(bookId) {
  if (!bookId) return;
  var i = readerSizeBookOrder.indexOf(bookId);
  if (i >= 0) readerSizeBookOrder.splice(i, 1);
  readerSizeBookOrder.unshift(bookId);
  while (readerSizeBookOrder.length > 12) {
    var drop = readerSizeBookOrder.pop();
    if (drop && drop !== bookId) delete readerSizeCache[drop];
  }
  if (readerSizeSaveT) return;
  readerSizeSaveT = setTimeout(function () {
    readerSizeSaveT = 0;
    try {
      var out = {};
      readerSizeBookOrder.forEach(function (k) {
        if (readerSizeCache[k]) out[k] = readerSizeCache[k];
      });
      localStorage.setItem("readerSizes",
        JSON.stringify({ books: out, order: readerSizeBookOrder }));
    } catch (e) { }
  }, 1500);
}
var readerSpreadsDirty = false;  // 一帧内多张图 load 时只重排一次
/*宽页判据。1.15 是实测口径：普通漫画页 0.65~0.75，跨页插图 1.3~1.5，
   中间这档（接近正方）极罕见，取 1.15 不会误伤。 */
var READER_WIDE_RATIO = 1.15;

function readerWidePage(p) {
  /* 后端在 /api/reader/book 里直接给了宽高（本地书读文件头、云端书读已缓存的图），
     优先用它 —— 这是「打开就排对、不抖」的唯一办法。拿不到再退回图片 load 后记的尺寸。 */
  if (p && p.w && p.h) return p.w / p.h > READER_WIDE_RATIO;
  var k = readerPageKey(p) || readerSrcOrig(p);
  var s = k ? readerState.sizes[k] : null;
  if (!s || !s.w || !s.h) return false;
  return s.w / s.h > READER_WIDE_RATIO;
}

/** 重算分段表。返回 true = 表有效（双页模式）。 */
function readerBuildSpreads() {
  var n = readerState.pages.length;
  if (!readerIsDouble() || n < 2) { readerSpreads = null; return false; }
  var out = [], i = 0;
  while (i < n) {
    if (readerWidePage(readerState.pages[i])) { out.push([i]); i++; continue; }
    /* 下一页是宽页：这一页也别跟它凑一对 —— 凑了宽页就只能占半屏 */
    if (i + 1 < n && !readerWidePage(readerState.pages[i + 1])) {
      out.push([i, i + 1]); i += 2;
    } else {
      out.push([i]); i++;
    }
  }
  readerSpreads = out;
  return true;
}

/** 一屏的页号（**页码升序** = 阅读顺序）。s 越界或负数返回空数组。 */
function readerScreenPages(s) {
  var n = readerState.pages.length;
  if (!readerIsDouble()) return (s >= 0 && s < n) ? [s] : [];
  if (readerSpreads) {
    var row = readerSpreads[s];
    return row ? row.slice() : [];
  }
  var a = s * 2, out = [];
  if (a >= 0 && a < n) out.push(a);
  if (a + 1 >= 0 && a + 1 < n) out.push(a + 1);
  return out;
}

function readerScreenCount() {
  var n = readerState.pages.length;
  if (!readerIsDouble()) return n;
  if (readerSpreads) return readerSpreads.length;
  return Math.ceil(n / 2);
}

function readerScreenOf(page) {
  if (!readerIsDouble()) return page;
  if (!readerSpreads) return Math.floor(page / 2);
  for (var s = 0; s < readerSpreads.length; s++) {
    if (readerSpreads[s].indexOf(page) >= 0) return s;
  }
  return Math.max(0, readerSpreads.length - 1);
}

function readerFirstPageOfScreen(s) {
  var idxs = readerScreenPages(s);
  return idxs.length ? idxs[0] : 0;
}
function readerClampZoom(v) {
  var n = Number(v);
  if (!isFinite(n) || n <= 0) return 1;
  return Math.min(READER_ZOOM_MAX, Math.max(READER_ZOOM_MIN, n));
}

