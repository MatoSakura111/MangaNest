function readerBootHide() {
  var b = readerEl("readerBoot");
  if (b && b.parentNode) b.parentNode.removeChild(b);
}

/*：「阅读模式似乎被覆写为默认仅为条漫模式，切换后无法永久生效
   例如双页模式从右到左」。
   病根有两处，缺一条都还是"一重启就变回条漫"：
     ① readerSetMode 只发了 {readerMode}，没有 bookId —— 后端 set_progress 在
        bookId 为空时**直接 return False**（它只认"某本书读到第几页"），模式压根没落盘；
     ② 启动时没人读这份偏好：readerLastMode 写死 "vertical"，第一次打开永远是条漫。
   现在：模式进 localStorage（下一帧就能用，不 await）+ 后端（换机器还在），
   readerOpen 优先用 readerLastMode，其次才回退 vertical。 */
var READER_MODE_LS = "readerMode";

function readerModeStored() {
  try { return readerNormMode(localStorage.getItem(READER_MODE_LS)) || ""; }
  catch (e) { return ""; }
}

/* 按书记忆：每本书最近一次阅读模式存 `readerMode:<bookId>`（与后端 progress 的
   bookId 同口径，在线源是 online:<源>:<id>）。打开时本书优先，未命中回退全局，
   旧数据（只有全局 key）无缝兼容。 */
function readerModeBookKey(bookId) {
  var id = (bookId == null) ? "" : String(bookId);
  return id ? (READER_MODE_LS + ":" + id) : "";
}

function readerModeBookStored(bookId) {
  var key = readerModeBookKey(bookId);
  if (!key) return "";
  try { return readerNormMode(localStorage.getItem(key)) || ""; }
  catch (e) { return ""; }
}

function readerModeBookSet(bookId, mode) {
  var key = readerModeBookKey(bookId);
  mode = readerNormMode(mode);
  if (!key || !mode) return;
  try { localStorage.setItem(key, mode); } catch (e) { }
}

function readerModeFor(bookId) {
  return readerModeBookStored(bookId) || readerModeStored() || "";
}

var readerLastMode = readerModeStored() || "vertical";
/* 阅读器会话租约：告诉后端"我还在看书，别回收"（后端 8 分钟过期，这里 3 分钟续一次）。
   为什么要有续租：漏掉一次关闭报告不能让回收永久失效 —— 那会变成另一个方向的 bug。 */
var readerLeaseTimer = null;
var readerLeaseCapTimer = null;
/* B3：绝对上限兜底。即便某条退出路径漏报 on:false，到点也强制释放，
   否则续租定时器永远活着、memtrim 永不回收宿主 WS（"有时一直高"的来源）。 */
var READER_LEASE_MAX_MS = 60 * 60 * 1000;
function readerLeaseStart() {
  readerLeaseStop();
  try {
    readerLeaseTimer = setInterval(function () {
      try { post("/api/mem/reader", { on: true }); } catch (e) { }
    }, 180000);
  } catch (e) { readerLeaseTimer = null; }
  try {
    readerLeaseCapTimer = setTimeout(function () {
      readerLeaseStop();
      try { post("/api/mem/reader", { on: false }); } catch (e) { }
    }, READER_LEASE_MAX_MS);
    if (readerLeaseCapTimer && typeof readerLeaseCapTimer.unref === 'function') readerLeaseCapTimer.unref();
  } catch (e) { readerLeaseCapTimer = null; }
}
function readerLeaseStop() {
  if (readerLeaseTimer) { clearInterval(readerLeaseTimer); readerLeaseTimer = null; }
  if (readerLeaseCapTimer) { clearTimeout(readerLeaseCapTimer); readerLeaseCapTimer = null; }
}

/** 阅读器开关投影：body.reader-open 供全局提示层（toast/MHUNDO）避让；不改业务状态。 */
function readerSetBodyOpen(on) {
  try {
    var b = document.body;
    if (b && b.classList) b.classList.toggle("reader-open", !!on);
  } catch (e) { }
}

async function readerOpen(bookId, hint) {
  /* READERFIX_216 —— 顺序是这次的关键：
     ① 同一帧先把阅读器层摆出来（空页 + "正在打开…"），点击立刻有反馈；
     ② 再去等那几个接口，回来只**回填内容**，不重播进场动画。
     旧版是「await /api/library → await /api/reader/book → await /api/progress → 才 readerRender()」，
     用户感受到的就是"点了之后卡 0.x 秒"。
     ⚠ 不要再把 readerRender() 移回 await 之后 —— 那正是卡顿的来源。 */
  var cloudBook = readerCloudBook(bookId);
  readerSetBodyOpen(true);
 /* .9 合集：先认清"这本属于哪一套、是第几卷"，再照旧打开。
     不属于任何合集时 readerSetCtx=null，下面所有卷相关 UI 都不出现 —— 老行为不变。 */
  readerSetCtx = (typeof readerSetMembership === "function") ? readerSetMembership(bookId) : null;
  if (readerSetCtx) readerVolRemember(readerSetCtx.set.id, readerSetCtx.keys[readerSetCtx.idx]);
  readerVolTipHide();
  /* READERLOAD_217b：点击瞬间先用库元信息预判是否远程，是就立刻挂加载层。 */
  /* READERLOAD_217f：优先用调用现场传进来的元信息判远程（最可靠）；
     没有 hint 时再退回按 LIB 查（LIB.books 可能为空 —— 没进过漫画页时不会加载）。 */
  readerPreRemote = readerHintFromMeta(hint) || readerHintRemote(bookId);
  /* 尺寸缓存按书留着（readerSizeCache）：重开同一本书时排版一次就对，
     不会「先两页并排、再突然重排」。 */
  if (!readerSizeCache[bookId]) readerSizeCache[bookId] = {};
  /* 换书 / 换卷：上一本的 K:/L:/A: blob 先 revoke 清空再开新书，
     否则旧 key 常驻 LRU（48 条 / 180MB 上限）白挤掉新书要用的窗口。
     与 readerClose 的清理同一条函数，幂等。 */
  readerByteClear();
  resetReaderState({
    bookId: bookId, title: "", pages: [], total: 0, cur: 0,
    mode: readerModeFor(bookId) || readerNormMode(readerLastMode) || "vertical",
    open: true,
    note: "正在打开…", pageUrl: "", source: "",
    zoom: 1, panX: 0, panY: 0,
    sizes: readerSizeCache[bookId],
    local: false, cloud: false, fallback: [],
    loading: true
  });
 /* ★ 告诉后端"阅读器开着"。
     看书是长时间没请求的（盯一页 30 秒很正常），后端光看空闲时间会在翻页前
     把图换出去 —— 下一张图现换回来，观感就是进入/翻页"卡一下、闪一下"。
     这里只是报告，失败不挡任何事。 */
  try { post("/api/mem/reader", { on: true }); } catch (e) { }
  readerLeaseStart();                   /* 每 3 分钟续一次，后端 8 分钟过期 */
  readerRender();                       /* ① 立刻可见（#readerLayer 就是在这里建的） */
  readerApplyBg(readerPref.bg);         /* 底色：同一帧内补上，不会先闪一下纯黑 */
  /* 打开阅读器即真全屏（与网页版一致；退出阅读器时由 readerClose 还原）。
     先挂阅读器层再进全屏：页面层 fixed inset:0 直接跟着窗口铺满，书库不会在
     全屏窗口里闪一下；不 await，进全屏与回填内容并行。 */
  if (readerPref.full) { try { readerEnterFull(); } catch (e) { } }

  /* 这里起只负责内容回填 */

  /* READERLOAD_217c：接口失败不许卡在「正在打开…」。
     旧版这三段 await 全裸奔，后端一挂（fetch failed）就抛进未捕获的 Promise，
     界面看到的就是一整屏「正在打开…」永远不动 —— 实测后端不可达时正是如此。 */
  var localBook = null, d = null, saved = {};
  try {
    localBook = cloudBook ? null : await readerLocalBook(bookId);
    d = cloudBook || localBook;
    if (!d) d = await api("/api/reader/book?id=" + encodeURIComponent(bookId));
  } catch (e) { d = null; readerOpenFailed = String((e && e.message) || e); }
  try { saved = await api("/api/progress"); } catch (e) { saved = {}; }
  if (!d) {
    /* 拿不到任何页源：明确告诉用户是连不上后端，而不是留一屏「正在打开…」 */
    readerState.loading = false;
    readerState.note = "读不到这本书：" + (readerOpenFailed || "后端没有返回页源") +
                       "\n（如果软件刚重启，稍等几秒再点一次）";
    readerRender();
    /* B3：拿不到页源 = 开书失败。这里必须释放租约（清 180s 续期 + 报 on:false），
       否则续租定时器一直活着，租约被无限续、memtrim 永不回收宿主 WS。 */
    readerLeaseStop();
    try { post("/api/mem/reader", { on: false }); } catch (e) { }
    return;
  }
  if (!readerState.open || String(readerState.bookId) !== String(bookId)) return;   /* 中途被关/换书 */

 /*：**本机优先**。localStorage 是"我刚在这儿切过的那档"，服务端那份是
     "换台机器也认"的备份 —— 反过来的话，本机刚切完、接口还没回，就会被旧值盖回去。 */
  var mode = readerModeFor(bookId) || readerNormMode(saved.readerMode) || readerState.mode || "vertical";
  readerLastMode = mode;
  /* 服务端有、本机没有（换机器 / 清过缓存）：把服务端那档写回本机，下次开第一帧就对 */
  try { if (!readerModeStored() && mode) localStorage.setItem(READER_MODE_LS, mode); } catch (e) { }
  readerState.title = d.title || "";
  /* 同图多格式去重：00001.jpg 与 00001.webp 是同一张图的两份，后端不去重 */
  var dd = readerDedupePages(d.pages || []);
 /*：给每页补上它在书里的序号（后端只按序号决定要不要缓存）。
     后端返回的 pages 只有 {local}/{arch}/{url}，没有 pg —— 顺序就是页序。 */
  dd.pages.forEach(function (p, i) { if (p && p.pg == null) p.pg = i; });
  setReaderPages(dd.pages);
  readerPageMap = dd.map;
  setReaderMode(mode);
  readerState.note = d.note || "";
  readerState.pageUrl = d.pageUrl || "";
  readerState.source = d.source || "";
  readerState.local = !!(localBook || cloudBook);
  readerState.cloud = !!cloudBook;
  readerState.fallback = [];
  /* READERLOAD_217：远端书回填后仍需等图 → loading 保持 true；本地/云包直接 false */
  readerState.loading = !!(readerState.pages.length && !readerState.pages[0].local
                             && !readerState.pages[0].arch && readerState.pages[0].url);
  var mine = (saved.progress || {})[bookId] || {};
  var pg = parseInt(mine.page, 10);
  /* 旧进度是按**去重前**的页号记的（68 页那本），换到去重后的页号才对得上。
     readerPageMap[旧号] = 新号；没记录（没去重）就原样用。
     READ-02：只有当保存时的 total 与当前去重后页数**不一致**（即旧版未去重的进度）
     才查表映射；若已一致说明存的就是去重后页号，再查表会把偶数页折半（4→2）。 */
  var curTotal = readerState.total || (readerState.pages && readerState.pages.length) || 0;
  var savedTotal = parseInt(mine.total, 10);
  if (isFinite(pg) && pg > 0 && readerPageMap && readerPageMap[pg] != null
      && !(isFinite(savedTotal) && savedTotal === curTotal)) {
    pg = readerPageMap[pg];
  }
  if (isFinite(pg) && pg > 0 && pg < readerState.total) setReaderCur(pg);
 /* .9 合集换卷：方向决定从哪一页开始（向后=第一页；向前=最后一页）。
     ⚠ 必须放在"恢复上次进度"之后 —— 否则换到新卷会跳回它上次读到的一半。 */
  if (readerForcePage === "last") setReaderCur(Math.max(0, readerState.total - 1));
  else if (readerForcePage === 0) setReaderCur(0);
  readerForcePage = null;

  readerRender();                       /* ② wasOpen=true → 不重播进场，只换内容 */
  readerSaveProgress();
  if (localBook || cloudBook) readerWarmNetworkPages(bookId);
  readerPrefetchStart();
}

var readerCloseSeq = 0;

/* ---------------------------------------------------------------- 在线源
   「这些在线源阅读的你用我都阅读器不就行了吗？这是什么很难的事情吗。」

   以前 online-src.js 自己搭了一套浮层（#onReader）：黑底 + 一条顶栏 + 一列 <img>，
   没有缩放、没有双页、没有进度条、没有键盘、没有全屏 —— 同一台软件两套阅读器，
   用户当然会问"为什么不用那个"。

   现在这里是唯一的入口：把在线源的页数组原样交给内置阅读器。
   opts = {
     key:    稳定标识（源 key + 漫画 id + 话 id），用来存本地阅读进度
     title:  顶栏标题（"书名 · 第 N 话"）
     pages:  [{ url, ck, resolve, decrypt }]   见文件头
     serial: 该源的取图必须按顺序（ehentai 的 nl 链）
     onClose: 关掉阅读器之后去哪（回在线源详情页；不传就按老规矩回漫画）
   }
   ⚠ 不写 /api/progress：那是本地书库的账本，塞进去会让书架的「继续阅读」冒出
     一堆不存在的书。在线源的进度只存 localStorage，按 key 分开记。 */
var readerOnlineClose = null;
var readerOnlineProgress = null;

async function readerOpenRemote(opts) {
  opts = opts || {};
  readerSetBodyOpen(true);
  var pages = (opts.pages || []).slice();
  var key = String(opts.key || ("online:" + (opts.title || "")));
  var ch = opts.chapters;
  if (ch && Array.isArray(ch.items) && ch.items.length > 1) {
    readerSetCtx = {
      remote: true,
      unit: ch.unit || "话",
      set: { id: key, name: ch.title || opts.title || "" },
      keys: ch.items.map(function (it) { return String(it.id); }),
      members: ch.items.map(function (it) {
        return { id: it.id, key: String(it.id), title: it.title || "", book: null };
      }),
      idx: (typeof ch.idx === "number" && ch.idx >= 0) ? ch.idx : 0,
      onSwitch: (typeof ch.onSwitch === "function") ? ch.onSwitch : null
    };
  } else {
    readerSetCtx = null;
  }
  readerVolTipHide();
  if (typeof readerVolPopShow === "function") readerVolPopShow(false);
  readerPreRemote = true;
  /* 在线切章 / 换话：先清上一章的 blob，别让签名过期的 key 占着 LRU */
  readerByteClear();
  resetReaderState({
    bookId: key, title: opts.title || "", pages: [], total: 0, cur: 0,
    mode: readerModeFor(key) || readerNormMode(readerLastMode) || "vertical",
    open: true, note: opts.note || "", pageUrl: "", source: "online",
    zoom: 1, panX: 0, panY: 0,
    sizes: (readerSizeCache[key] = readerSizeCache[key] || {}),
    local: false, cloud: false, fallback: [],
    loading: !!pages.length, online: true, serial: !!opts.serial
  });
  readerOnlineClose = (typeof opts.onClose === "function") ? opts.onClose : null;
  readerOnlineProgress = (typeof opts.onProgress === "function") ? opts.onProgress : null;
  /* 在线源也是阅读器会话：同样报告 + 续租（否则看书时会被当成"没人用"回收） */
  try { post("/api/mem/reader", { on: true }); } catch (e) { }
  readerLeaseStart();
  readerRender();                       /* ① 先摆空壳：点击立刻有反馈 */
  readerApplyBg(readerPref.bg);
  /* 同本地书：设置项开着就先挂层再进真全屏 */
  if (readerPref.full) { try { readerEnterFull(); } catch (e) { } }
  if (!readerState.open) return;        /* 中途被关掉 */
  setReaderPages(pages);
  readerState.note = opts.note || "";
  readerState.loading = pages.length > 0;
  /* 起始页优先消费换章方向 readerForcePage，其次用历史 initialPage，最后回退 localStorage */
  var pg = 0;
  if (readerForcePage === "last") {
    pg = Math.max(0, pages.length - 1);
    readerForcePage = null;
  } else if (typeof readerForcePage === "number") {
    pg = Math.max(0, Math.min(pages.length - 1, readerForcePage));
    readerForcePage = null;
  } else if (typeof opts.initialPage === "number" && opts.initialPage > 0) {
    pg = opts.initialPage;
  } else {
    try { pg = parseInt(localStorage.getItem("readerOnlinePage:" + key), 10) || 0; } catch (e) { pg = 0; }
  }
  if (pg > 0 && pg < pages.length) setReaderCur(pg);
  readerRender();                       /* ② 回填内容，不重播进场 */
  readerSyncVolUI();
  readerVolPlayAnim();
  readerSaveProgress();
  readerPrefetchStart();
}

function readerClose() {
  readerState.open = false;
  /* 阅读器会话结束 → 放开内存回收（回收线程会等到真空闲再收，不会在退场这 180ms 里抢） */
  readerLeaseStop();
  try { post("/api/mem/reader", { on: false }); } catch (e) { }
 /* .9 合集：关掉就把卷上下文清干净，别让下一本普通书顶着上一套的「卷 2/4」 */
  readerSetCtx = null;
  readerVolPending = null;
  readerForcePage = null;
  readerVolTipHide();
 /* .9a：卷选择浮层与沉浸状态一起收干净（沉浸偏好留在 localStorage 里，下次沿用） */
  readerVolPopShow(false);
  readerVolPopOpen = false;
 /* .9：条漫跳页的补间一起收掉（免得对着已经拆掉的 DOM 继续写 scrollTop） */
  if (typeof readerScrollCancel === "function") readerScrollCancel();
 /* 退出阅读器即退出全屏（与网页版一致：浏览器先退出全屏，阅读器层在普通窗口上淡出）。
     在淡出开始时就发 mh_set_fullscreen(false)：窗口先还原，阅读器层照常 230ms 淡出
     露出书库；不再等淡出完才还原（那会闪一下"全屏形态的书库"）。 */
  if (readerAutoFull || readerFullOn) {
    readerAutoFull = false;
    try {
      var _fsa = readerFullApi();
      if (_fsa && typeof _fsa.mh_set_fullscreen === "function") _fsa.mh_set_fullscreen(false);
    } catch (e) { }
    try { readerFullSync(false); } catch (e) { }
    readerShellRefresh();
  }
  [readerProgressTimer, readerPreloadTimer, readerTapTimer, readerChromeTimer].forEach(function (t) {
    if (t) clearTimeout(t);
  });
  readerProgressTimer = readerPreloadTimer = readerTapTimer = readerChromeTimer = null;
  readerPrefetchStop();
  readerLazyStop();
 /*：左栏「继续阅读」得跟着这本变 —— 等 POST 回来再刷。
     失败也刷（后端挂了至少把能拿到的显示出来，不是留着旧的装没事）。 */
  var rrSaved = readerSaveProgress();
  readerOnlineProgress = null;
  var finishReaderClose = function () {
    if (window.MHRESUME) MHRESUME.reload();
    if (window.MHSYNC && typeof window.MHSYNC.flushSync === 'function') window.MHSYNC.flushSync();
  };
  if (rrSaved && rrSaved.then) { rrSaved.then(finishReaderClose, finishReaderClose); }
  else finishReaderClose();
 /*：在线源关掉之后回它的详情页（用户就是从那进来的），
     不能像本地书那样"退出就切回漫画" —— 那等于把在线源整层踢掉。 */
  var backOnline = readerOnlineClose;
  readerOnlineClose = null;
  var layer = readerEl("readerLayer");
  var seq = ++readerCloseSeq;
  var done = function () {
    if (seq !== readerCloseSeq || readerState.open) return;   /* 又被打开了，别误删新层 */
    readerSetBodyOpen(false);
    var l = readerEl("readerLayer");
    if (l && l.parentNode) l.parentNode.removeChild(l);

    /* READERLOAD_217：加载层连同定时器一起清掉 */
    readerLoadRemove();
    /* PREFETCH_215：关掉就把 blob 全撤了（内存 / blob 归零） */
    readerByteClear();
  };
  /* ANIM_215：反向 230ms 淡出后再 remove（原来直接 remove = 硬切）。
     这一段与窗口无关：淡出期间窗口尺寸一帧都不动（全屏复原延后到 done），
     所以 230ms + easeOutCubic 能完整看见 —— 用户实测唯一满意的观感。
     switchBack 与淡出同时开始：底层已经是最终画面，淡出露出来的就是它。 */
  var switchBack = function () {
    if (backOnline) { try { backOnline(); } catch (e) { } }
    else readerBackToLib();
  };
  /* 窗口态退出完全不碰窗口，230ms 淡出全程可见。 */
  if (layer) {
    layer.dataset.closing = "1";
    layer.style.pointerEvents = "none";
  }
  if (layer && window.ANIM && window.ANIM.flipClose) {
    window.ANIM.flipClose(layer, readerEl("readerBody"), done);
  } else {
    done();
  }
  switchBack();
}

/* 退出阅读后回到「漫画库」：
   「我经常习惯直接点击软件的退出键，你只用将退出键在阅读器的作用看成
     回到漫画而不是直接关闭就行了」。

   网页侧能做到的部分：阅读器一关，**页签切回漫画**（而不是停在原页），
   并把它刷到最新（进度可能刚写过）。
   ⚠ 窗口标题栏那个 ✕ 属于系统窗口按钮，关闭事件由窗口壳处理；
     网页侧拦不住，只能尽量把「关闭后回到哪」做好。 */
function readerBackToLib() {
  try {
    var body = document.body;
    var already = body && body.dataset && body.dataset.tab === 'lib';
    if (typeof gotoTab === 'function') gotoTab('lib');
    if (typeof loadLibrary === 'function' && !already) loadLibrary();
  } catch (e) { /* 阅读器不该因为切页失败而报错 */ }
}

