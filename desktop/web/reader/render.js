/* ---------------------------------------------------------------- 渲染 */

/* 阅读器线性图标统一入口：优先新图标名，缺失时回退已有图标，绝不回落到文字符号。 */
function readerIconSvg(name, size, fallback) {
  try {
    if (typeof ICON !== "undefined" && ICON && typeof ICON.svg === "function") {
      if (!ICON.has || ICON.has(name)) return ICON.svg(name, size);
      if (fallback && (!ICON.has || ICON.has(fallback))) return ICON.svg(fallback, size);
    }
  } catch (e) { }
  return "";
}

function readerRender() {
 /*：渲染前先按已知尺寸重算「页 → 屏」分段表（宽页单显）。
     放在这里而不是打开书那一步：切模式、跳页、重开都会走 readerRender，
     一处覆盖全部分支。尺寸未知的页当普通页，翻到才发现（见 readerTrackSize）。 */
  readerBuildSpreads();
  var layer = readerEl("readerLayer");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "readerLayer";
    document.body.appendChild(layer);
  }
  /* 同上：保留 layer 上的状态类（沉浸 / 换卷过渡），只换阅读模式类 */
  READER_MODES.forEach(function (k) { layer.classList.remove("rmode-" + k); });
  layer.classList.add("rmode-" + readerState.mode);
  var wasOpen = layer.style.display === "flex";
  layer.style.display = "flex";
  layer.classList.remove("rentry");
  if (!wasOpen) layer.style.opacity = "";   /* READERFIX_216：不预置透明 */
  layer.innerHTML = [
    '<div id="readerTopWrap" class="rwrap rwrap-top">',
    '<div id="readerTop" class="rchrome">',
      /* 「阅读器上栏的退出键放到最右边，右边原有的选项顺位向左排」。
         右侧是「卷 / 全屏 / 菜单 / 退出」，标题独占左边整段。 */
      '<div id="readerMeta"><span id="readerTitle"></span><span id="readerPos"></span></div>',
      '<div id="readerTopRight">',
 /* .9 合集：只有这套确实有多卷时才显示（readerSyncVolUI 里控制） */
        '<button type="button" id="readerVolBtn" class="ricon rvolbtn" aria-label="选择卷" hidden>卷<span class="rvolcaret" aria-hidden="true"></span></button>',
        /* 按钮 = 真全屏 / 退出全屏（F）：桌面端与网页版同一套宿主桥 */
        '<button type="button" id="readerFull" class="ricon" aria-label="全屏（F）">' + readerIconSvg('maximize', 18, 'viewxl') + '</button>',
        '<button type="button" id="readerMenuBtn" class="ricon" aria-label="阅读设置">' + readerIconSvg('list', 18) + '</button>',
        '<button type="button" id="readerClose" class="ricon" aria-label="退出阅读">'
          + ICON.svg('close', 17) + '</button>',
      '</div>',
    '</div>',
    '<div id="readerMenu" hidden></div>',
 /* .9a 卷选择浮层：**必须挂在阅读器内部**
       —— 旧版用全局 appChoose 弹窗，而 .modal 是 z-index:90、阅读器是 10000，
         于是「点卷 N/M 没反应」（弹窗开在阅读器背后），Esc 关掉阅读器之后
         那个弹窗才露出来（"退出阅读器出现的多卷选择页"就是它）。
       现在改成阅读器自己的一个浮层节点，层级与阅读器同一套，不再借全局弹窗。 */
    '<div id="readerVolPop" hidden></div>',
    '</div>',
    '<div id="readerStage">',
      '<div id="readerBody"></div>',
 /* .7：「左上角那个黑色标注压根没删掉！」
         —— 那个深色角标（#readerVolBadge，写着「卷 2/4 · 套名」）删掉，
         卷/套信息本来就在顶栏「卷 N/M ▾」按钮里，不需要再糊一块在半透明页面上。 */
      /* 卷名闪条：翻卷时顶部闪一下，让人明确"换章了" */
      '<div id="readerVolFlash" hidden></div>',
      '<button type="button" id="readerPrev" class="rnav" aria-label="上一页">' + readerIconSvg('back', 18) + '</button>',
      '<button type="button" id="readerNext" class="rnav" aria-label="下一页">' + readerIconSvg('back', 18) + '</button>',
      /* 读完一卷的提示。
         不点它就一直在，绝不自动跳、也没有倒计时。 */
      '<div id="readerVolTip" hidden>',
        '<div id="readerVolTipCover" class="rvt-cover"></div>',
        '<div class="rvt-main">',
          '<u id="readerVolTipLead">下一卷</u>',
          '<em id="readerVolTipText"></em>',
        '</div>',
        '<button type="button" id="readerVolGo" class="rvt-go" aria-label="读下一卷">' + readerIconSvg('back', 16) + '</button>',
        '<button type="button" id="readerVolStay" class="rvt-x" aria-label="留在当前卷">'
          + ICON.svg('close', 13) + '</button>',
      '</div>',
    '</div>',
    '<div id="readerBottomWrap" class="rwrap rwrap-bottom">',
    '<div id="readerBottom" class="rchrome">',
      '<button type="button" id="readerAutoStatus" class="rbauto" aria-pressed="false" aria-label="自动阅读" hidden></button>',
      '<div class="rbgroup rbpage">',
        '<div id="readerSeek" class="rslider" role="slider" tabindex="0" aria-label="跳页" aria-valuemin="1" aria-valuemax="1" aria-valuenow="1" aria-valuetext="读取中…">',
          '<div class="rslider-track"><div class="rslider-fill"></div></div>',
          '<div class="rslider-thumb"></div>',
        '</div>',
        '<span id="readerBottomInfo" class="rbval">读取中…</span>',
      '</div>',
      '<div class="rbgroup rbzoom">',
        '<span class="rblabel">缩放</span>',
        '<div class="rslider rslider-zoom" data-zoom-slider role="slider" tabindex="0" aria-label="缩放" aria-valuemin="35" aria-valuemax="300" aria-valuenow="100" aria-valuetext="适应">',
          '<div class="rslider-track"><div class="rslider-fill"></div></div>',
          '<div class="rslider-thumb"></div>',
        '</div>',
        '<button type="button" class="rblink" data-zoom-val data-zoom-reset aria-label="重置缩放">适应</button>',
      '</div>',
    '</div>',
    '</div>'
  ].join("");

 /*：两个抽屉是刚重建的（都带 hidden），开合标记必须跟着归零 ——
     否则换卷 / 换书后上一次"开着"的状态还留着，第一次点 ☰ 会被
     readerToggleMenu 的「状态没变」判掉，看着像点不动。 */
  readerMenuOpen = false;
  readerVolPopOpen = false;

  /* READERLOAD_217：按数据源决定是否挂加载态（本地零提示 / 远程 E 方案） */
  readerLoadMount();

  readerEl("readerClose").onclick = readerClose;
  if (readerEl("readerFull")) readerEl("readerFull").onclick = readerToggleFull;

 /* .9 合集：卷切换三处入口（顶部「卷 N/M」按钮 / 底部浮条的两个按钮）。
     没有合集时这些节点都 hidden，点了也不存在 —— 与老包行为一致。 */
  if (readerEl("readerVolBtn")) readerEl("readerVolBtn").onclick = function (ev) {
    ev.stopPropagation();
    readerVolList();
  };

  if (readerEl("readerVolGo")) readerEl("readerVolGo").onclick = function (ev) {
    ev.stopPropagation();
    readerSwitchVolume(1);
  };
  if (readerEl("readerVolStay")) readerEl("readerVolStay").onclick = function (ev) {
    ev.stopPropagation();
    readerVolTipHide(true);
  };
  readerEl("readerMenuBtn").onclick = function (ev) {
    ev.stopPropagation();
    readerToggleMenu();
  };
  /* 圆钮的图标是"物理左右"（‹ 在左、› 在右），语义按当前阅读方向映射 */
  readerEl("readerPrev").onclick = function (ev) { ev.stopPropagation(); readerTurn(readerLeftDir()); };
  readerEl("readerNext").onclick = function (ev) { ev.stopPropagation(); readerTurn(readerRightDir()); };
  var autoCap = readerEl("readerAutoStatus");
  if (autoCap) autoCap.onclick = function (ev) {
    ev.stopPropagation();
    if (typeof readerAutoStop === "function" && typeof readerAutoActive === "function" && readerAutoActive()) {
      readerAutoStop("toggle");
    }
  };
  readerBindSeek();
  readerEl("readerTitle").textContent = readerState.title;
  readerBuildMenu();

  readerRenderBody();
 /* .9 合集：换卷的过渡动画就在这里播 —— 页已经进 DOM 了才播，
     否则滑进来的是一块空白。没在换卷时这个函数什么都不做。 */
  if (typeof readerVolPlayAnim === "function") readerVolPlayAnim();
  readerBindInput();
  readerBindResize();
  if (!readerKeysBound) {
    document.addEventListener("keydown", readerKeys);
    readerKeysBound = true;
  }
  readerApplyZoom();
  readerUpdatePos();
  /* 第一次打开：收骨架 + 播黑场过场；之后再渲染（回填内容 / 换模式）只收骨架，不重播 */
  readerBootHide();
  if (!wasOpen) readerBootFade(layer);
  /* 每次重建 DOM 后按真实窗口态刷新「铺满屏幕」按钮 */
  if (typeof readerFullBindState === "function") readerFullBindState();
  /* 顶栏显示时可拖动窗口（阅读器四周是自绘、抓不到系统边框） */
  readerBindTopDrag();
}

/* 进阅读器只做一次 160ms 短淡入（书库 → 阅读器）；窗口全屏由宿主直接切
   （页面层 fixed inset:0 跟着铺满），不再做旧版的整屏幕/压黑过场。 */
function readerBootFade(layer) {
  if (!layer) return;
  var noMotion = false;
  try { noMotion = !!(window.MHMOTION && MHMOTION.reduce); } catch (e) { noMotion = false; }
  if (noMotion) return;
  var t0 = 0, dur = 160;
  layer.style.opacity = "0";
  var step = function (ts) {
    if (!t0) t0 = ts;
    var p = Math.min(1, (ts - t0) / dur);
    layer.style.opacity = String(1 - Math.pow(1 - p, 3));
    if (p < 1) requestAnimationFrame(step);
    else { layer.style.opacity = ""; readerInvalidateFrame(); }
  };
  requestAnimationFrame(step);
  /* 兜底：rAF 在窗口切后台时会停，别让层一直半透明 */
  setTimeout(function () {
    var v = parseFloat(layer.style.opacity);
    if (!isNaN(v) && v < 1) { layer.style.opacity = ""; readerInvalidateFrame(); }
  }, 1200);
}

function readerRenderBody() {
  var body = readerEl("readerBody");
  if (!body) return;
  /* 重建 DOM 前先停掉上一轮的观察器（喂图 + 位图驻留两个），否则旧 io 还盯着
     已经被丢掉的 img，切回单双页/换书时既白跑回调也漏着 DOM 引用。 */
  readerLazyStop();
  body.innerHTML = "";
  body.className = readerIsVertical() ? "vertical"
                 : (readerIsDouble() ? "spread" : "horizontal");
  /* 页数多的时候：屏幕外的页跳过渲染（rcv）+ 骨架不跑动画（rmany）。
     283 页的目录书不加这两条时 Task 2.74s / 重排 1401 次 —— 全花在"263 个骨架
     同时跑 shimmer + 算 283 个元素在哪"。阈值 40 = 再大的屏一屏也看不完 40 页。 */
  if ((readerState.pages.length || 0) > 40) { body.classList.add("rmany"); body.classList.add("rcv"); }
  /* READERLOAD_217d：数据还没回来（loading）→ 纯黑，不画任何文案。
     旧版这里会画「正在打开…」——那是一句又丑又没信息量的字，用户截图里看到的正是它。 */
  if (!readerState.pages.length) {
    if (!readerState.loading) readerRenderEmpty(body);
    readerUpdateNav();
    return;
  }

  if (readerIsVertical()) {
    var frag = document.createDocumentFragment();
    var curV = Number(readerState.cur) || 0;
    for (var i = 0; i < readerState.pages.length; i++) {
      var im = document.createElement("img");
      im.className = "rpage";
      im.setAttribute("loading", (i >= curV && i < curV + READER_VERT_EAGER) ? "eager" : "lazy");
      im.setAttribute("decoding", "async");
      im.dataset.idx = String(i);
      var pg = readerState.pages[i];
 /*：在线源的地址要现算（异步签名 / 加密图），不能在这一帧就写 src。
         交给 readerLazyFill 按视口喂 —— 一页一页解析，不会一次打 500 个请求。 */
      if (readerPageDeferred(pg) || readerEnhanceOn()) im.dataset.defer = "1";
      /* 直给的页同时标 pf=1：readerLazyFill 靠它判定「已经喂过」。
         少这一行会把同一页再抓去 readerByteLoad —— 本地散图白白多 fetch 一次 + 换一次 src。 */
      else { im.src = readerSrc(pg); im.dataset.pf = "1"; }
      readerTrackSize(im, pg);
      frag.appendChild(im);
    }
    body.appendChild(frag);
    readerLazyFill(body);
    readerScrollToCur(false);
  } else {
    var track = document.createElement("div");
    track.id = "readerTrack";
    for (var s = 0; s < 3; s++) {
      var slot = document.createElement("div");
      slot.className = "rslot";
      slot.dataset.role = String(s - 1);
      track.appendChild(slot);
    }
    body.appendChild(track);
    readerTrackFill();
    readerTrackPlace(false, 0);
  }
  readerUpdateNav();
}

/* 等比例占位：已知尺寸的页先按 aspect-ratio 撑开，避免加载完跳动 */
/* 标出"长条漫"：条漫模式里长图铺满屏宽，普通页整页放进一屏。
   尺寸未知时先不标，load 到再补一次（CSS 两条规则，见 04-reader.css）。 */
function readerMarkStrip(im, w, h) {
  if (!w || !h) return;
  if (h / w >= READER_STRIP_RATIO) im.classList.add("rstrip");
  else im.classList.remove("rstrip");
}

function readerTrackSize(im, p) {
  var key = readerPageKey(p) || readerSrcOrig(p);
  var cached = readerState.sizes[key] || (p && p.w && p.h ? { w: p.w, h: p.h } : null);
  if (cached) {
    im.style.aspectRatio = cached.w + " / " + cached.h;
    readerMarkStrip(im, cached.w, cached.h);
  }
  else {
    im.classList.add("rpending");   /* 尺寸未知：先用 CSS 占住自己那半屏（否则双页会先居中一张） */
    /* VERTJUMP_243i（「鼠标点在哪就跳到哪，页数都显示出来了，
       直接跳到对应页数不就行了」「不要再缝缝补补」）：
       条漫里未加载的页以前是 `.rpending` 的"半屏"占位（≈294px），而真实页高是
       一屏的一半再多一点（≈588）—— 跳页纯算术也会差整整一页。
       这里在**渲染那一刻**就把占位改成"接近真实一页"的高度（68vh），
       布局从一开始就是最终量级，跳页才能做到「点哪到哪、零等待」。 */
    /* 高度取"整页放进一屏"的量级（100vh）。条漫的 fit 规则就是
       min(视口高, 屏宽/宽高比)，竖图几乎都吃满一屏；横图会被撑高一点，
       但那几张加载后 aspect-ratio 会接管（min-height 在 load 里撤掉）。
       ⚠ 归档书（`rdefer`）也是懒加载的页，同样要占位 —— 别按 defer 跳过。 */
    im.style.minHeight = "100vh";
  }
  /* 归档/在线源的页可能几百个，且都不能靠浏览器原生 lazy —— 它们不跑 shimmer，
     用静态深色块占位，别让几百个无限动画常驻（见 07-flows.css 的同名注释）。 */
  if (im.dataset.defer === "1") im.classList.add("rdefer");
  im.addEventListener("load", function () {
    im.classList.remove("rpending");
    /* 位图驻留窗口化（READEREVICT）：恢复加载完成后立刻撤销锁高，回到自然高度。
       故意不清 `_rRestoreAt`：冷却期还在，边界抖动那 2 秒内不许马上又被剥掉。 */
    im.classList.remove("revicted");
    if (im.style.getPropertyValue("--eh")) im.style.removeProperty("--eh");
    if (im.naturalWidth && im.naturalHeight) {
      readerState.sizes[key] = { w: im.naturalWidth, h: im.naturalHeight };
      im.style.aspectRatio = im.naturalWidth + " / " + im.naturalHeight;
      /* 跳页时按目标页高度占的位，真高度到了就撤 —— 留着会压着 aspect-ratio */
      if (im.style.minHeight) im.style.minHeight = "";
      readerSizeTouch(readerState.bookId);
      readerMarkStrip(im, im.naturalWidth, im.naturalHeight);
 /*：这张是宽页（跨页插图）→ 分段表要重算，屏数变了就重排三个槽。
         合并到下一帧：双页一屏两张同时 load 时不至于重建两次。
         重排按**页号**定位（readerState.cur 是页号），画面不会跳走。 */
      if (readerIsDouble() && im.naturalWidth > im.naturalHeight * READER_WIDE_RATIO
          && !readerSpreadsDirty) {
        readerSpreadsDirty = true;
        setTimeout(function () {
          readerSpreadsDirty = false;
          if (!readerState.open || !readerIsDouble()) return;
          /* 只有**当前这一屏**的页号集合变了才重建三个槽 —— 别的屏等翻到再排。
             这样最多闪一下；按总屏数判断的话，一屏两张图各 load 一次就可能闪两次。 */
          var cur = readerState.cur;
          var before = readerSpreads ? String(readerSpreads[readerScreenOf(cur)] || "") : "";
          readerBuildSpreads();
          var after = readerSpreads ? String(readerSpreads[readerScreenOf(cur)] || "") : "";
          if (before !== after) readerTrackFill();
        }, 0);
      }
    }
    readerInvalidateFrame();
    /* 新解码页立刻按驻留上限回收离当前页最远的页，不等下一次滚动 IO 回调 */
    var rb = (typeof readerEl === "function") ? readerEl("readerBody") : null;
    if (rb && typeof readerEvictSweep === "function") readerEvictSweep(rb);
  });
  im.addEventListener("error", function () {
    im.classList.remove("rpending");
    if (p && im.src && im.src.indexOf("blob:") === 0 && !im.dataset.blobRetry) {
      im.dataset.blobRetry = "1";
      im.dataset.pf = "";
      /* READ-04：坏 blob 已经写进缓存桶，先把它踢掉再重取一次 ——
         否则 readerByteLoad 仍命中同一个坏 blob，错误重试永远在死循环里裂图。 */
      try { readerByteDrop(readerCacheKey(p)); } catch (e) { }
      readerByteLoad(p).then(function (u) {
        if (u && im.parentNode) { im.src = u; return; }
        if (im.parentNode) {
          im.classList.add("rfail"); 
          im.style.cursor = "pointer"; im.src = readerFailSrc();
        }
      });
      return;
    }
    /* 本地档案渲不出这一页（加密 / 坏页）→ 退回云端页，且只退一次 */
    if (p && p.arch && !im.dataset.fb && readerState.fallback &&
        readerState.fallback[readerPageIndex(p)]) {
      im.dataset.fb = "1";
      im.src = readerState.fallback[readerPageIndex(p)];
      return;
    }
    /* READ-05：非在线页最终仍失败时给「可点重试」的失败占位，
       不再只剩一个无反馈的裂图（之前仅 readerInvalidateFrame）。 */
    im.classList.add("rfail"); 
    im.style.cursor = "pointer"; im.src = readerFailSrc();
    readerInvalidateFrame();
  });
}

/* ---- 条漫的按需喂图（在线源） ----
   本地书的条漫是 <img src> 直给，浏览器自己 lazy；在线源要先 resolve（可能异步）、
   可能要解密，只能自己盯着视口喂。rootMargin 900px 与原在线源浮层同口径：
   滚到前一屏半就开始取，滚到了刚好有图。 */
var readerLazyTok = 0;
var readerLazyIO = null;

function readerPageDeferred(p) {
  /* 归档渲染页（`p.arch`：zip / rar / 7z / pdf 里的某一页）也算 deferred。
     为什么：这些页**每一张都要后端现渲染**，而目录书的图只是读个文件。条漫模式
     会把整本的 <img> 一次挂进 DOM，199 页的 PDF 就是 199 个 src 一起发 ——
     「点进去一个 pdf，CPU 飙到 50 多」，实测 8 秒内 398 个
     /api/reader/arch（199 × 2：src 一遍、lazyFill 又 warm 一遍）。
     现在改成"滚到才给 src"，条漫滚多远取多远。 */
  return !!(p && (p.arch || typeof p.resolve === "function" || typeof p.decrypt === "function"));
}

/* ---- 位图驻留窗口化（READEREVICT）：条漫滚几百页后 DOM 挂着几百个 <img>，
   每个都和已解码位图绑着（一张竖图 4~8MB），内存一路涨到 0.5~1GB。
   这里把**离开视口上下各 5 屏**的页从 DOM 上摘掉 src：位图释放，锁住原高度让版式
   1px 不动；滚回来由 readerEvictRestore 补回（blob 还在缓存就同步赋，0 网络）。
   跟 readerLazyIO 分工不同：那个只管「从没喂过的 deferred 页」，本观察器管所有页。 */
var READER_EVICT_LIVE_MAX = 8;      /* 已加载页数量软上限：超过才按「离当前页最远」补卸 */
var readerEvictIO = null;
var readerEvictSweepAt = 0;

function readerEvictStop() {
  if (readerEvictIO) { try { readerEvictIO.disconnect(); } catch (e) { } readerEvictIO = null; }
}

/* 卸载一页：先锁高再摘 src。**绝不 revokeObjectURL** —— blob URL 留在
   readerByteCache.map 里，滚回来直接重赋，0 网络 0 解码请求。 */
function readerEvictDrop(im, body) {
  if (!im || !im.parentNode) return;
  if (im.dataset.pf !== "1") return;       /* 还没加载 / 已经卸过了 */
  var src = im.getAttribute("src");
  if (!src || !im.naturalWidth || !im.naturalHeight) return;  /* 没解码成功就摘，白白抖一次 */
  if (im.classList.contains("rfail") || im.classList.contains("rpending")) return;
  if (Number(im.dataset.idx) === (readerState && readerState.cur)) return;   /* 当前阅读页绝不卸 */
  if (im._rRestoreAt && Date.now() - im._rRestoreAt < 2000) return;          /* 刚恢复的冷却期 */
  var z = Number(readerState && readerState.zoom) || 1;
  var h = 0;
  try { h = im.getBoundingClientRect().height; } catch (e) { h = 0; }
  /* --eh 存的是**未缩放**基准高度，CSS 里再乘 --rzoom：r.height 已经含了当前缩放，
     先除 z 再让 CSS 乘 --rzoom，缩放变化时锁高档位随之等比走，不会双重缩放。 */
  if (h > 40) im.style.setProperty("--eh", String(Math.round(h / z)));
  im.style.aspectRatio = im.naturalWidth + " / " + im.naturalHeight;
  im._rBlobUrl = src;                       /* 记下原 src，恢复时先用它（0 网络） */
  im._rEvictTok = (im._rEvictTok || 0) + 1; /* 作废本页还在路上的恢复回调 */
  im.dataset.pf = "2";
  im.classList.add("revicted");
  im.removeAttribute("src");
  void body;
}

/* 恢复一页：能 0 网络就同步赋（blob 仍在缓存 / 本地直给 URL），被 LRU 淘汰才重取 */
function readerEvictRestore(im) {
  if (!im || !im.parentNode) return;
  var p = readerState && readerState.pages && readerState.pages[Number(im.dataset.idx)];
  if (!p) return;
  var src = im._rBlobUrl || "";
  var tok = (im._rEvictTok = (im._rEvictTok || 0) + 1);
  im.dataset.pf = "1";          /* 先设回 1：load 监听/readerLazyFill 都按「已喂过」看待 */
  im.dataset.blobRetry = "";
  im.classList.remove("rfail");
  im._rRestoreAt = Date.now();
  if (!src) { im.src = readerSrc(p) || readerSrcOrig(p); return; }
  if (src.indexOf("blob:") !== 0) { im.src = src; return; }   /* 本地/归档直给：HTTP 缓存兜底 */
  var k = readerCacheKey(p);
  if (k && readerByteCache.map.get(k) === src) { im.src = src; return; }   /* blob 还在：同步恢复 */
  readerByteLoad(p).then(function (u) {
    /* 路上又被卸掉了（pf 变 "2"）或换了 token：过期回调必须丢弃，绝不塞回已卸载页 */
    if (!u || im.dataset.pf !== "1" || im._rEvictTok !== tok || !im.parentNode) return;
    im.src = u;
  }, function () { });
}

/* 数量兜底：已加载页超过 40 张时按「离当前阅读页最远」补卸（500ms 节流，不每帧扫） */
function readerEvictSweep(body) {
  if (!body) return;
  var now = Date.now();
  if (now - readerEvictSweepAt < 500) return;
  readerEvictSweepAt = now;
  var all = body.querySelectorAll("img.rpage"), live = [];
  for (var i = 0; i < all.length; i++) {
    if (all[i].dataset.pf === "1" && all[i].naturalWidth) live.push(all[i]);
  }
  if (live.length <= READER_EVICT_LIVE_MAX) return;
  var cur = Number(readerState && readerState.cur) || 0;
  live.sort(function (a, b) {
    return Math.abs(Number(b.dataset.idx) - cur) - Math.abs(Number(a.dataset.idx) - cur);
  });
  for (var j = 0; j < live.length - READER_EVICT_LIVE_MAX; j++) readerEvictDrop(live[j], body);
}

/* 建本轮的卸载/恢复观察器（只建一次；readerLazyStop 里 disconnect 后置空，下一轮重建） */
function readerEvictWatch(body, tok) {
  if (!body || typeof IntersectionObserver !== "function") return;
  var vh = body.clientHeight || (window && window.innerHeight) || 0;
  var m = Math.max(4000, Math.round((vh || 800) * 5));   /* 上下各约 5 屏不卸 */
  var rm = m + "px 0px " + m + "px 0px";
  var io = new IntersectionObserver(function (rows) {
    for (var i = 0; i < rows.length; i++) {
      var im = rows[i] && rows[i].target;
      if (!im || !im.parentNode) continue;
      if (rows[i].isIntersecting) { if (im.dataset.pf === "2") readerEvictRestore(im); }
      else readerEvictDrop(im, body);
    }
    readerEvictSweep(body);
  }, { root: body, rootMargin: rm });
  /* 同样等一帧再 observe：这一帧还没布局，所有 img 的 rect 都是 0，
     会被判成「全在缓冲区外」而一进来就把整本卸干净。 */
  requestAnimationFrame(function () {
    if (tok !== readerLazyTok) { try { io.disconnect(); } catch (e) { } return; }
    var all = body.querySelectorAll("img.rpage");
    for (var i = 0; i < all.length; i++) io.observe(all[i]);
    readerEvictIO = io;
  });
}

function readerLazyStop() {
  readerEvictStop();
  if (readerLazyIO) { try { readerLazyIO.disconnect(); } catch (e) { } readerLazyIO = null; }
}

function readerLazyFill(body) {
  readerLazyStop();
  if (!body) return;
  readerLazyTok++;                       /* 作废上一轮还在路上的回调 */
  var tok = readerLazyTok;
  var pages = readerState.pages;
  var fire = function (im) {
    if (!im) return;
    var i = Number(im.dataset.idx);
    var p = pages[i];
    if (!p) return;
    var k = readerCacheKey(p);
    var evictedBlob = im.dataset.pf === "1" && im.src && im.src.indexOf("blob:") === 0 && k && !readerByteCache.map.has(k);
    if (im.dataset.pf === "1" && !evictedBlob) return;
    im.dataset.pf = "1";
    /* 归档页只需要一个 URL，**不要走 readerByteLoad**：
       readerByteCache 只留 48 条，199 页的条漫滚到 50 页时前面的 blob 就被 revoke 了，
       回头再看是裂图。直接给 src，让浏览器自己的图片缓存兜 —— 同一页滚回来是 0 请求。 */
    if (p.arch && typeof p.resolve !== "function" && typeof p.decrypt !== "function" && !readerEnhanceOn()) {
      if (!im.getAttribute("src")) im.src = readerSrc(p);
      return;
    }
    readerByteLoad(p).then(function (u) {
      if (tok !== readerLazyTok || !im.parentNode) return;
      if (u) { im.dataset.blobRetry = ""; im.src = u; return; }
      /* 取不回来：撤掉骨架，换成带说明的占位图，点击可重试 */
      im.classList.remove("rpending");
      im.classList.add("rfail");
      
      im.style.cursor = "pointer";
      im.src = readerFailSrc();
    });
  };
  /* 只盯 deferred 的页。已经写了 src 的（目录书）交给浏览器原生 lazy ——
     以前把它们也一起 observe，等于每页又 warm 一次，条漫一屏能白打一倍的请求。 */
  var all = body.querySelectorAll("img.rpage");
  var imgs = [];
  for (var a = 0; a < all.length; a++) {
    if (all[a].dataset.defer === "1") imgs.push(all[a]);
  }
  /* 位图驻留观察器盯**所有页**（本地直给的页也挂着解码位图），
     要在 `!imgs.length` 提前返回之前建，不然纯本地书根本没有回收。 */
  readerEvictWatch(body, tok);
  if (!imgs.length) return;
  /* 首屏几张不等观察器：IntersectionObserver 要等一帧才回调，先看到一排空框很傻 */
  /* 首帧预热从当前页起取 3 张（续读跳页时不再把第 1 页起 6 张全拉一遍白占位图） */
  var curIdx = Number(readerState && readerState.cur) || 0;
  var startAt = 0;
  for (var f = 0; f < imgs.length; f++) {
    if (Number(imgs[f].dataset.idx) >= curIdx) { startAt = f; break; }
    if (f === imgs.length - 1) startAt = imgs.length;
  }
  if (startAt >= imgs.length) startAt = Math.max(0, imgs.length - 3);
  for (var s = startAt; s < Math.min(imgs.length, startAt + 3); s++) fire(imgs[s]);
  if (typeof IntersectionObserver !== "function") {
    for (var j = 0; j < imgs.length; j++) fire(imgs[j]);
    return;
  }
  var io = new IntersectionObserver(function (rows) {
    rows.forEach(function (row) {
      if (!row.isIntersecting) return;
      var target = row.target;
      var p = pages[Number(target.dataset.idx)];
      if (p && p.arch && typeof p.resolve !== "function" && typeof p.decrypt !== "function" && !readerEnhanceOn()) {
        io.unobserve(target);
      }
      fire(target);
    });
  }, { root: body, rootMargin: "900px 0px" });
  /* ⚠ 一定要等一帧再 observe：刚 append 完这一帧还没布局，所有 img 的
     getBoundingClientRect 都是 0，IntersectionObserver 会把整本判成"都在视口内"
     —— 那等于没懒加载（199 页一次全拉）。上一版就是这么翻车的。 */
  requestAnimationFrame(function () {
    if (tok !== readerLazyTok) return;
    for (var k = 0; k < imgs.length; k++) io.observe(imgs[k]);
    readerLazyIO = io;
  });
}

function readerRenderEmpty(body) {
  var box = document.createElement("div");
  box.id = "readerEmpty";
  var msg = document.createElement("p");
  msg.className = "rempty-msg";
  msg.textContent = readerState.note || "这本书没有可读的页。";
  box.appendChild(msg);
  if (readerState.pageUrl) {
    var a = document.createElement("button");
    a.className = "rbtn";
    a.textContent = "去 Telegraph 页面看";
    a.onclick = function () { openExternal(readerState.pageUrl); };
    box.appendChild(a);
  }
  body.appendChild(box);
}

