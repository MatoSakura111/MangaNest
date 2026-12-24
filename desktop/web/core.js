/* ============================================================================
   核心：全局状态、请求封装、通用工具、分类筛选，以及导航。
**被所有其它文件依赖，必须最先加载。**
   —— 由 app.js 拆分而来（内容未改，只是搬了位置）。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

'use strict';

const $ = id => document.getElementById(id);
/* 产品版本号 —— 界面上显示的版本**只从这里来**（导航栏 / 设置页 / 页脚 / 标题栏）。
   ⚠ 这里的值是**兜底**：真源是后端 `/api/version`（读 `Cargo.toml` 的
   `workspace.package.version`），启动时 init.js 会用接口值覆盖它。
 以前两边各写一份（界面、更新日志)，界面看到的版本和更新日志
   永远对不上，以为装错了包。所以：**改版本只改 `Cargo.toml`**，这里只跟它一致。 */
var APP_VER = '0.1.4';

/* ============================================================================
 分段滑块
   ----------------------------------------------------------------------------
   「A. 分段滑块，视图切换也这么做吧，别的地方就不改了作用不一样」。
   约定：容器 `.seg` 里放一块 `.seg-thumb` + 若干 `<button>`，选中态仍是 `.on`
   （CSS 负责颜色），这里只负责**把滑块挪到选中的那颗底下**。
   ⚠ 状态不藏在 JS 里：谁切换就改 `.on`，然后调一次 SEG.sync —— 单一真源。
   ============================================================================ */
var SEG = (function () {
  function reduced() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }
  function sync(root, opts) {
    if (!root) return;
    watch(root);
    var thumb = root.querySelector('.seg-thumb');
    var on = root.querySelector('button.on');
    if (!thumb || !on) return;
 /* ⚠ 量不到就别画。
       切页时 section 是 display:none、左栏面板收起时也是 —— 那时 offsetWidth 是 0，
       照算就会画出一块 0 宽的滑块（用户截图里「最新」只剩半截高亮，点一下别的排序
       又正常了，因为那一下重新 sync 了一次）。宁可不显示，也不显示错的。 */
    var w = on.offsetWidth;
    if (!w) return;
    /* 滑块自带 `left:2px`（.seg 的 padding），按钮的 offsetLeft 也含那 2px ——
       直接用 offsetLeft 会整体右移 2px，压在两颗选项的分界线上。 */
    /* 首帧落位 / 显式 instant / 减少动效：先关掉过渡写完终态再恢复。
       否则新插入的 .seg-thumb（width:0; transform:none）在 transition 已生效时被赋值，
       会从轨道最左端「射」到目标位 —— 分段控件遮罩瞬移的根因。 */
    var instant = !thumb.__segReady || (opts && opts.instant) || reduced();
    var prev = thumb.style.transition;
    if (instant) thumb.style.transition = 'none';
    thumb.style.width = w + 'px';
    thumb.style.transform = 'translateX(' + (on.offsetLeft - thumb.offsetLeft) + 'px)';
    thumb.style.opacity = '1';
    if (instant) {
      void thumb.offsetWidth;
      thumb.style.transition = prev;
      thumb.__segReady = 1;
    }
  }
  /* 对容器内所有 .seg 同步一次（动态渲染完内容后调用；首帧自动无过渡落位）。 */
  function syncIn(root, opts) {
    if (!root) return;
    Array.prototype.forEach.call(root.querySelectorAll('.seg'), function (el) { sync(el, opts); });
  }
  function syncAll(opts) {
    Array.prototype.forEach.call(document.querySelectorAll('.seg'), function (el) {
      watch(el); sync(el, opts);
    });
  }
  window.addEventListener('resize', syncAll);
 /* ★ 字体就绪后再算一遍。
     滑块宽度按 `button.offsetWidth` 写死，而中文字宽在 webfont/系统字体替换的
     那一瞬间会变 —— .seg 容器宽度没变，ResizeObserver 不触发，thumb 就停在
     旧宽度上（偏移 1~2px，肉眼是"高亮压着分界线"）。uicheck 的 SEGOFF 抓的就是
     这个：冷启动 1.9 秒时量，字体刚好换完但没人重算。 */
  if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
    document.fonts.ready.then(function () {
      try { syncAll(); } catch (e) { }
    });
  }
 /*：宽度变了却没有任何事件的那种情况 —— 左栏收起/展开、分类面板被
     搬进抽屉（`#railTags` 整个节点换容器），`.seg` 的宽度跟着变，但 slider
     还停在旧位置。用户截图：收起左栏再点开，滑块压在"书名 / 页数"中间。
     ResizeObserver 盯每一块 .seg：宽度一变就重量一次。
     display:none 时宽度是 0，sync 自己会跳过（它宁可不画也不画错），
     等重新可见时这一条会再触发一次。 */
  var segRO = null;
  if (window.ResizeObserver) {
    segRO = new ResizeObserver(function (recs) {
      for (var i = 0; i < recs.length; i++) {
        var el = recs[i].target;
        if (el && el.classList && el.classList.contains('seg')) sync(el);
      }
    });
  }
  function watch(el) {
    if (!segRO || !el || el.__segWatch) return;
    el.__segWatch = 1;
    segRO.observe(el);
  }
  syncAll();          /* 首帧就挂上观察者：之后尺寸怎么变都有人管 */
  return { sync: sync, syncIn: syncIn, all: syncAll };
})();

/* 归档后缀 —— 与后端 `media.ARCH_SUFFIX` **同一套**。
   多的＝假支持（点了报错），少的＝某格式整本书消失（.cbz 那次就是这么来的）。
   改这里必须同步 backend/media.py；`.tar.gz` 这类复合后缀要排在单后缀前面。 */
/* 归档后缀 —— 与后端 media.ARCH_SUFFIX 同一套（加 rar / cbr，加 7z / cb7）。
   用途：前端判"这个 path 是包还是目录"（合集 key 的 f:/p: 前缀、阅读器走哪条取图路）。
   漏一个后缀 = 那类书在**合集里认不出、读的时候也当目录**，是静默错误。 */
var ARCH_RE = /\.(?:tar\.gz|tar\.bz2|tar\.xz|tgz|tbz2|txz|tar|zip|cbz|rar|cbr|7z|cb7|pdf)$/i;
/* 动画库右键菜单的**唯一定义**（2.9）：anime.js 用它画菜单，设置页用它画勾选表。
   加一个动作只改这里，两边自动对上 —— 以前菜单是 anime.js 里一个数组、
   设置页只有漫画那张表，于是「动画右键能点，但没地方关」。 */
window.ANICTX_ITEMS = [
  { id: 'open',     icon: 'info',     label: '详情 / 选集' },
  { id: 'play',     icon: 'read',     label: '播放第一集' },
  { id: 'finished', icon: 'check',    label: '标记为已看完' },
  { id: 'dir',      icon: 'folder',   label: '打开所在目录' },
  { id: 'copy',  icon: 'copyPath', label: '复制路径' },
  { sep: true },
  { id: 'bgm',   icon: 'info',     label: '在 Bangumi 看资料' },
  { sep: true },
  // ⚠ 只有一个是「删除」。另一个必须叫隐藏 —— 两个都像删除，用户点错就会以为
 // 「删除只是屏蔽」（那条 P0 的根因）。
  { id: 'block', icon: 'eye',      label: '隐藏（文件保留）' },
  { id: 'purge', icon: 'trash',    label: '删除这部（含文件 / 任务）', danger: true }
];

const SECRETS = ['telegraphToken', 'tgBotToken'];
const FIELDS = ['maxImagesPerPage', 'pageBudgetBytes', 'batchGapSec', 'tgChannelId',
  'mangaRoot', 'downloadRoot', 'workersBase', 'httpProxy', 'relayBase', 'uploadConcurrency',
  'minSendIntervalSec', 'verifyConcurrency',
  // F3 P4：压缩包怎么入库（split=解压当普通图集 / raw=整包原样入库）。
  // 后端 config.DEFAULTS 里已有 archiveMode，默认 split；放进 FIELDS 就能被
  // 设置页的收集/回填/改动追踪三条路一起管（见 ui-settings.js 的 CFG_KEYS）。
  'archiveMode',
  // P6 阅读器「平时在哪看」：local 本地优先 / cloud 云端优先。
  // 同样必须进 FIELDS，否则设置页的收集/回填/脏检查三条路都看不到它。
  'readingPref',
  // r8 启动默认页：lib 漫画库（出厂）/ run 生成 / look 外观 / set 设置。
  // 进 FIELDS 是关键 —— 收集、回填、脏检查三条路自动都有，不用再改一遍设置页。
  'startTab',
  // 动画主目录（单值）。附加目录走设置页的抽屉（`animeSources`），不占输入框。
  'animeRoot',
  // 2.9：缓存根（缩略图 / 封面 / BT 媒体）。空 = 安装目录下的 cache/。
  'cacheRoot',
 //：BT 缓存上限（GB），设置页可调
  'animeBtCacheGB'];

let pollTimer = null;
let clockTimer = null;
let queueTimer = null;
let queueItems = [];        // 最近一次队列快照，右键菜单要判断"是否已在队列"
const qSel = new Set();     // 队列里勾选的条目路径（跨轮询渲染保持）
let lastPublishedUrl = '';  // 先出链接模式下，已经提示过的链接（避免重复弹）
let pollStartedAt = 0;
let lastJobRunning = false;      // 用来识别"任务刚结束"这个瞬间，好刷新卡片上的环
let bgImage = '';

/* ============================ 工具 ============================ */
function toast(msg, ms) {
  const el = $('toast');
  if (!el) return;
  el.style.transform = '';
  el.style.opacity = '';
  el.classList.remove('mh-toast-dragging', 'mh-toast-flyout');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  var dur = ms || 2200;
  el._dur = dur;
  el._remaining = dur;
  el._startedAt = Date.now();
  el._paused = false;
  el._t = setTimeout(() => {
    el.classList.remove('show');
    el._t = 0;
  }, dur);
}

/** 立刻收起当前提示：换搜索词 / 新面板打开时用，别让上一部的错误盖在新页面上。 */
toast.clear = function () {
  const el = $('toast');
  if (!el) return;
  clearTimeout(el._t);
  el._t = 0;
  el._paused = false;
  el.style.transform = '';
  el.style.opacity = '';
  el.classList.remove('show', 'mh-toast-dragging', 'mh-toast-flyout');
};

toast.pause = function () {
  const el = $('toast');
  if (!el || !el.classList.contains('show') || el._paused) return;
  el._paused = true;
  clearTimeout(el._t);
  el._t = 0;
  var elapsed = Date.now() - (el._startedAt || Date.now());
  el._remaining = Math.max(600, (el._remaining || el._dur || 2200) - elapsed);
};

toast.resume = function () {
  const el = $('toast');
  if (!el || !el.classList.contains('show') || !el._paused) return;
  el._paused = false;
  el._startedAt = Date.now();
  clearTimeout(el._t);
  el._t = setTimeout(() => {
    el.classList.remove('show');
    el._t = 0;
  }, el._remaining || 1200);
};

/* ============================ 通用撤销 Toast（MHUNDO） ============================ */
(function () {
  var MAX_ITEMS = 3;
  var items = [];
  var host = null;

  function ensureHost() {
    if (host && host.parentNode) return host;
    host = document.createElement('div');
    host.id = 'undoStack';
    host.className = 'undo-stack';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
    return host;
  }

  function removeItem(it) {
    if (!it || it.removed) return;
    it.removed = true;
    clearTimeout(it.timer);
    var idx = items.indexOf(it);
    if (idx >= 0) items.splice(idx, 1);
    if (it.el) {
      it.el.classList.remove('show');
      setTimeout(function () {
        if (it.el && it.el.parentNode) it.el.parentNode.removeChild(it.el);
      }, 180);
    }
  }

  function armTimer(it) {
    clearTimeout(it.timer);
    it.startedAt = Date.now();
    it.timer = setTimeout(function () { removeItem(it); }, it.remaining);
  }

  function triggerUndo(it) {
    if (!it || it.removed) return;
    var fn = it.undo;
    removeItem(it);
    if (typeof fn === 'function') {
      try {
        var r = fn();
        if (r && typeof r.catch === 'function') {
          r.catch(function (e) { toast('撤销失败：' + ((e && e.message) || e), 3200); });
        }
      } catch (e) {
        toast('撤销失败：' + ((e && e.message) || e), 3200);
      }
    }
  }

  function push(opts) {
    if (!opts || typeof opts.undo !== 'function') return;
    var ttl = Number(opts.ttl) > 0 ? Number(opts.ttl) : 5000;
    var group = opts.group ? String(opts.group) : '';
    var label = String(opts.label || '操作已完成');

    if (group) {
      var prev = items.find(function (x) { return !x.removed && x.group === group; });
      if (prev) {
        var oldUndo = prev.undo;
        var newUndo = opts.undo;
        prev.count = (prev.count || 1) + (opts.count || 1);
        prev.label = typeof opts.mergeLabel === 'function'
          ? opts.mergeLabel(prev.count)
          : label;
        prev.undo = function () {
          return Promise.resolve(newUndo()).then(function () { return oldUndo(); });
        };
        prev.remaining = ttl;
        if (prev.labelEl) prev.labelEl.textContent = prev.label;
        armTimer(prev);
        return prev;
      }
    }

    while (items.length >= MAX_ITEMS) removeItem(items[0]);

    var container = ensureHost();
    var el = document.createElement('div');
    el.className = 'undo-item';
    var span = document.createElement('span');
    span.className = 'undo-msg';
    span.textContent = label;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'undo-btn';
    btn.textContent = '撤销';
    el.appendChild(span);
    el.appendChild(btn);
    container.appendChild(el);

    var it = {
      label: label,
      group: group,
      count: opts.count || 1,
      undo: opts.undo,
      remaining: ttl,
      startedAt: Date.now(),
      timer: 0,
      el: el,
      labelEl: span,
      removed: false
    };
    items.push(it);

    btn.addEventListener('click', function () { triggerUndo(it); });
    el.__mhUndoDismiss = function () { removeItem(it); };
    el.__mhUndoPause = function (paused) {
      if (it.removed) return;
      if (paused) {
        clearTimeout(it.timer);
        it.remaining = Math.max(800, it.remaining - (Date.now() - it.startedAt));
      } else {
        armTimer(it);
      }
    };
    el.addEventListener('mouseenter', function () { el.__mhUndoPause(true); });
    el.addEventListener('mouseleave', function () { el.__mhUndoPause(false); });

    requestAnimationFrame(function () { el.classList.add('show'); });
    armTimer(it);
    return it;
  }

  /* Ctrl+Z 撤销走**下面那个全局非 Esc 快捷键分发器**（唯一入口），
     这里不再自己挂 document keydown。 */
  window.MHUNDO = {
    push: push,
    has: function () { return items.length > 0; },
    undoLatest: function () { if (items.length) triggerUndo(items[items.length - 1]); },
    clear: function () { items.slice().forEach(removeItem); }
  };
})();

/* 底部批量悬浮条唯一显隐入口（本机漫画 / 动画库 / 在线收藏三处共用，别绕过它直接改 hidden）：
   - 入场：hidden 由 true 变 false 时 CSS dockPop 自动播一次（缩放弹出+淡入）；
   - 已显示时反复调 show=true 不碰任何属性/类名，加减勾选绝不重播动画；
   - 退场：show=false 时先加 .dock-leaving 播 dockLeave（下滑+淡出），动画结束才落 hidden=true；
   - 退场途中重新勾选：取消退场并挂 .dock-hold（animation:none）定住，不重播入场、不延迟消失。 */
window.dockSetShown = (function () {
  var EXIT_MS = 230;

  function finishExit(el) {
    if (el.__dockExitT) { clearTimeout(el.__dockExitT); el.__dockExitT = 0; }
    if (!el.classList.contains('dock-leaving')) return;
    el.classList.remove('dock-leaving');
    el.classList.remove('dock-hold');
    el.hidden = true;
  }

  return function (el, show) {
    if (!el) return;
    if (!el.__dockEvtBound) {
      el.__dockEvtBound = true;
      el.addEventListener('animationend', function (ev) {
        if (ev.target === el && ev.animationName === 'dockLeave') finishExit(el);
      });
    }
    if (show) {
      if (el.__dockExitT) { clearTimeout(el.__dockExitT); el.__dockExitT = 0; }
      if (el.classList.contains('dock-leaving')) {
        el.classList.remove('dock-leaving');
        el.classList.add('dock-hold');
      }
      if (el.hidden) {
        el.classList.remove('dock-hold');
        el.hidden = false;
      }
      return;
    }
    if (el.hidden) {
      if (el.__dockExitT) { clearTimeout(el.__dockExitT); el.__dockExitT = 0; }
      el.classList.remove('dock-leaving');
      el.classList.remove('dock-hold');
      return;
    }
    if (el.classList.contains('dock-leaving')) return;
    el.classList.remove('dock-hold');
    el.classList.add('dock-leaving');
    el.__dockExitT = setTimeout(function () { finishExit(el); }, EXIT_MS);
  };
})();

