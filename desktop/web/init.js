/* ============================================================================
   绑定与初始化：把所有按钮接上处理函数，并拉取配置。
**必须最后加载** —— 它在加载时就执行绑定，依赖前面所有函数已定义。
   —— 由 app.js 拆分而来（内容未改，只是搬了位置）。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

/* ============================ 绑定与初始化 ============================ */
$('scanBtn').onclick = dockScan;
/* 状态栏路径胶囊：只有点在容器本身空隙（非 input、非按钮、非 1px 分隔线）才触发扫描；
   input 点击用于正常聚焦编辑，按钮自身各走原 onclick，不重复触发。
   扫描中（aria-busy=true，按钮文案为「停止」）点空隙不动作，避免误取消扫描。 */
var sbMain = document.querySelector('.sbp-main');
if (sbMain) sbMain.onclick = function (e) {
  if (e.target !== sbMain && !(e.target.classList && e.target.classList.contains('sbp-div'))) return;
  var b = $('scanBtn');
  if (b && !b.disabled && b.getAttribute('aria-busy') !== 'true') b.click();
};
if ($('onlyNewBtn')) $('onlyNewBtn').onclick = toggleOnlyNew;   // 仅看未上传（第 27 轮）
// 「先看计划」按钮/面板已删——
// 绑定和 showPlan() 一起移除；这里的 on() 改成带守卫，免得以后删元素又把整页脚本打断。
if ($('testBtn')) $('testBtn').onclick = runSelfTest;
// 平台信息：决定藏哪些桌面项、以及「选文件夹」走哪条路（安卓上要 WebView 里选）
(window.MHSTATUS ? MHSTATUS.get() : api('/api/status')).then(s => {
  applyPlatform((s || {}).platform);
  /* 网页版（`mh-server` 起的那个）：没有内嵌播放器，播放交给浏览器。
     用后端报的 `web` 判断，不猜端口 —— 桌面壳跑的是同一个 HTTP 服务。 */
  window.MH_WEB = !!(s && s.web);
 /*：页面重载时如果下载还在跑（后端进程没跟着退），把进度轮询接回来 ——
     否则队列球显示 0，人以为下完了。 */
  if (s && s.download && s.download.running && typeof watchDownload === 'function') {
    MHDL.running = true;
    MHDL.items = s.download.items || [];
    MHDL.message = s.download.message || '';
    dlPublish();
    watchDownload();
  }
}).catch(() => { });
if ($('workerCodeBtn')) $('workerCodeBtn').onclick = copyWorkerCode;
$('saveCfg').onclick = saveConfig;
if ($('saveCfg2')) $('saveCfg2').onclick = saveConfig;
/*：两个目录框的「选择」。根目录是全局唯一的一份（向导 / 这里 / 上传页都读它），
   所以任何一处改完都当场落盘 + 立刻重扫，不留"填了但没保存"的中间态。 */
if ($('mangaRootPick')) {
  $('mangaRootPick').onclick = () => pickRootInto($('mangaRootPick'), 'mangaRoot', 'mangaRootNote', '漫画主目录');
}
if ($('downloadRootPick')) {
  $('downloadRootPick').onclick = () => pickRootInto($('downloadRootPick'), 'downloadRoot', '', '取回目录');
}
/* 2.9：缓存根。选了就保存并立刻搬迁（后端在同一个请求里做完），不用重启。 */
if ($('cacheRootPick')) {
  $('cacheRootPick').onclick = () => pickRootInto($('cacheRootPick'), 'cacheRoot', 'cacheRootNote', '缓存位置');
}
if ($('dismissBar')) $('dismissBar').onclick = () => $('saveBar').classList.remove('show');
/* .10：批量添加的入口合并进「更多」抽屉（ui-panel.js），
   所以这三个直接挂在工具条上的 id 都不存在了 —— 绑定改在
   queue-ui.js 的 mountMore() 里，等模板克隆进抽屉之后再绑。
   原「整个 manga 目录全部加入」(queueWholeRoot) 连同其函数一起删除：
   它会把整库当成一本书，真出过事。 */

// 暂停 / 继续
if ($('pauseBtn')) {
  $('pauseBtn').onclick = async () => {
    const cur = $('pauseBtn').textContent.trim();
    const toPause = cur === '暂停';
    try {
      await post(toPause ? '/api/pause' : '/api/resume', {});
      toast(toPause ? '已暂停，点「继续」接着跑' : '已继续');
    } catch (e) { toast('操作失败：' + e.message, 4000); }
    poll();
  };
}
// 取消
if ($('cancelBtn')) {
  $('cancelBtn').onclick = async () => {
    let st = null;
    try { st = await api('/api/status'); } catch (e) { }
    /* 先看一眼到底有没有在跑：空跑结束后状态没刷新时，这个按钮会留在屏幕上，
       点了当然"没有用" —— 与其弹确认框再假装取消，不如当场说明。 */
    if (st && st.running === false) {
      if ($('cancelBtn')) $('cancelBtn').hidden = true;
      return toast('现在没有在跑的任务（刚刚已经结束了）', 4500);
    }
    let done = (st && st.done) || 0;
    if (!await appConfirm('停止这次上传？\n\n已经上传的 ' + done
      + ' 张会保留，之后点「重新传送失败文件」会从没传的接着跑。')) return;
    const btn = $('cancelBtn');
 /* .6：点了必须有反应（「右下角点了停止也没有用」）。
       ① 立刻变「正在停止…」并禁用 —— 以前点完界面什么都不变，看着就像没点着；
       ② 后端回 ok:false = 它根本没在跑（任务早已结束/空跑完了），这时不能再
          谎报"正在收尾"，否则用户会对着一个已经没事的界面等；
       ③ 8 秒看门狗兜底：还不停就明说，并把按钮还回去让人能再点一次。 */
    if (btn) { btn.disabled = true; btn.textContent = '正在停止…'; }
    let r = null;
    try { r = await post('/api/cancel', {}); } catch (e) { toast('取消失败：' + e.message, 4000); }
    if (r && r.ok === false) {
      toast('这个任务其实已经结束了（现在没有在跑）', 5000);
      if (btn) { btn.disabled = false; btn.textContent = '取消'; btn.hidden = true; }
    } else {
      toast((r && r.message) || '已停止：正在停在下一张图的边界…', 5000);
    }
    poll();
    watchCancelStop(btn);
  };
}

/** 停止的看门狗：10 秒内 /api/status 还报 running，就**前端自己收场**。
 *
 *  为什么不能只"再提示一句"（第一次就是这么做的，用户回：「停止也停不下来，
 *  只能关闭软件」）：后端 cancel 只是设个标志，job 要走到下一个 checkpoint 才认；
 *  卡在限流等待（minSendIntervalSec）或某张图的重试里时要等很久。界面上一点变化
 *  都没有，唯一出路就剩关软件 —— 这个不能接受。
 *
 *  超时之后：停轮询、停时钟、收起按钮、状态写明白"已请求停止，界面不再跟踪"，
 *  再留一个 5 秒一次的后台静默检测（只在真停了的时候刷一下库，不打扰人）。 */
function watchCancelStop(btn) {
  let n = 0;
  const t = mhVisibleEvery(async () => {
    n++;
    let s = null;
    try { s = await api('/api/status'); } catch (e) { }
    if (!s || !s.running) {
      clearInterval(t);
      if (btn) { btn.disabled = false; btn.textContent = '取消'; }
      return;
    }
    if (n >= 10) { clearInterval(t); forceStopUI(); }
  }, 1000);
}

/** 后端不肯停 → 前端自己退出运行态（不再等它）。 */
function forceStopUI() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  try { stopClock(); } catch (e) { }
  const b = $('cancelBtn');
  if (b) { b.disabled = false; b.textContent = '取消'; b.hidden = true; }
  const p = $('pauseBtn');
  if (p) p.hidden = true;
  const st = $('status');
  if (st) st.textContent = '已请求停止（界面不再跟踪，后台收尾完就结束）';
  const fill = $('barFill');
  if (fill) fill.style.width = '0%';
  if ($('runBtn')) $('runBtn').disabled = false;
  if ($('curBook')) $('curBook').textContent = '';
  toast('停止请求发出 10 秒了，后台还没停 —— 界面先退出运行态，'
    + '不用关软件；它自己收尾完就没事了', 10000);
  let k = 0;
  const t2 = mhVisibleEvery(async () => {
    k++;
    let s = null;
    try { s = await api('/api/status'); } catch (e) { }
    if (s && !s.running) {
      clearInterval(t2);
      try { loadLibrary(true); } catch (e) { }
      try { if (typeof refreshRings === 'function') refreshRings(); } catch (e) { }
      toast('后台任务已经结束', 4000);
    } else if (k > 60) { clearInterval(t2); }   /* 5 分钟还没停就不再看了 */
  }, 5000);
}
/*：这行删了。`on` 写的是 onclick，init.js 在 lib-controller.js 之后加载
   → 这里一赋值就把控制器那条**覆盖**掉，云端态的刷新分支从来没跑到过。
   现在刷新只有一个入口：lib-controller.js 的 refreshLibrary()（带图标转动 + 淡入 + toast）。 */

initLibrary();   // 漫画：绑定与启动自检都在这一个入口里
/* r12：setupImportBox() 定义在 lib-controller.js，但**全项目从没被调用过** ——
   于是「从 Telegraph 导入」弹层里的 × / 重新预览 / 导入选中 三个按钮一直是死的
   （弹层能打开，但关不掉、也导不进来）。补上这一次调用，功能复活。 */
if (typeof setupImportBox === 'function') setupImportBox();
if ($('verifyUploads')) $('verifyUploads').onchange = markDirty;
/* .9：原来这里绑「同系列分卷合并成一本」勾选框的 onchange（切换后重扫）。
   勾选框已删（多卷改走前端「合集」），绑定随之去掉。 */

// 输入框一改动就提示"还没保存"
CFG_KEYS().forEach(k => {
  const el = $(k);
  if (!el) return;
  el.addEventListener('input', markDirty);
  el.addEventListener('change', markDirty);
});

// 有未保存改动时，关窗口/刷新前提醒
window.addEventListener('beforeunload', e => {
  if (unsavedCount > 0) {
    e.preventDefault();
    e.returnValue = '';
    return '';
  }
});

if ($('queueSelected')) $('queueSelected').onclick = queueSelected;
if ($('makeSet')) $('makeSet').onclick = makeSetFromSelection;
/* .3：回收站是**独立一页**（nav 里 data-tab="recycle"），切换与渲染由 core.js 的
   nav 监听 + gotoTab 负责，这里不用额外绑东西。 */
/* .0：上传页的「删除」回来了（「和漫画库共同的功能咋给这
 单独搞没了呢」）。.1 起**不自己实现**了，直接开同一个删除侧边栏
   （「上传页的删除也是侧边栏啊…这很难和漫画区分吗？」）。 */
if ($('delSelected')) $('delSelected').onclick = openUploadDelete;
/* .9 合集：开页就把 libSets 拉回来（不存在就是空数组）。
   拿到之后**两页都要重画一次** —— 首次渲染时合集还没到，先按"一本一格"画不会错，
   但如果不重画，漫画里就会一直显示成散装（实测踩到：库页先渲染，合集后到）。 */
if (typeof LIBSET !== 'undefined') {
  LIBSET.load().then(function () {
    if (!LIBSET.all().length) return;
    try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
    try { if (typeof renderLibrary === 'function') renderLibrary(); } catch (e) { }
    try { if (typeof renderLibCats === 'function') renderLibCats(); } catch (e) { }
  }).catch(function () { });
}
/* .1：忽略名单（「从库里移除」过的书）**启动就拉一次**。
   以前只有漫画的 loadLibrary 会读它；万一开局落在上传页，上传页那份列表
   就不知道有哪些书被屏蔽过 —— 于是"屏蔽了、刷新又回来"。
   拉到之后补画一次上传页（只在真有书时，空列表重画没意义）。 */
try {
  if (typeof MHIDDEN !== 'undefined' && MHIDDEN.load) {
    MHIDDEN.load().then(function () {
      try {
        if (typeof books !== 'undefined' && books && books.length
          && typeof renderBookList === 'function') renderBookList();
      } catch (e) { }
    }).catch(function () { });
  }
} catch (e) { }
if ($('browseBtn')) $('browseBtn').onclick = browseFolder;
// 漫画库 dock 上的「取消选择」（B3 底部批量条）。
// SEL.clear() 内部会 sync() 一次 → renderLibSel → dock 自己隐藏，不用再管这里。
if ($('libClearSel')) {
  $('libClearSel').onclick = () => {
    if (typeof SEL !== 'undefined' && SEL && SEL.clear) SEL.clear();
  };
}
/** 「只补缺失页」—— 入口在「更多」抽屉（工具条那颗 ↻ 让位给「切换传到哪个库」）。
    语义一个字没改：**把失败的那些统一重试**，不是整本重传。
    调用方：queue-ui.js 的 mountMore()（抽屉里的 #retryMissing）。 */
async function retryMissing() {
  // 队列里有失败的书 → 优先重试它们（跨整条队列，不看你路径框填的是哪本）；
  // 队列没失败项 → 退回"按路径框补这一本缺失的图/页"的老行为。
  const bad = (queueItems || []).filter(i => i.status === 'error').length;
  if (bad) return retryFailedInQueue();
  const folder = $('folder').value.trim();
 /* .6 第二次返工：判据改成**按扫描结果逐本算**。
     第一次只算"输入框里那一本"—— 可真实用法是扫完整个根目录再点，
     这时输入框里是**根目录**，按路径找那本必然落空，预检静默退化成老行为，
     一本不落地交给 /api/retry(根目录) → 后端把整个目录当一本书跑 = 空跑。
     用户第二次的原话：「就不能先看看有没有需要重传的再能用这个功能呢」。 */
  const pick = (typeof retryPick === 'function') ? await retryPick() : null;
  /* 判据要读漫画库（阅读页覆盖数）。库数据没拿到就**说不知道**，
     绝不拿索引条数去猜 —— 索引条数会缺（认领/对齐目录/换库都会少行），
     猜出来的结果就是"明明传完了还说缺 62 张"。 */
  if (pick && pick.scanned && !pick.libReady) {
    return toast('漫画数据还没加载出来，判断不出哪几本缺图 —— 先点一下「刷新」再来', 7000);
  }
  if (pick && pick.scanned) {
    if (!pick.need.length) {
      /* 一本都不缺 —— 这里就是要拦住"空跑"的地方 */
      if (pick.pages) {
        return toast('扫描到的 ' + pick.total + ' 本图都传完了，其中 ' + pick.pages
          + ' 本只差阅读页 —— 用工具栏的「生成缺失链接」', 9000);
      }
      return toast('扫描到的 ' + pick.total + ' 本都已经齐了，没有要补的', 6000);
    }
    const tot = pick.need.reduce((a, x) => a + x.missing, 0);
    const head = pick.need.slice(0, 6).map(function (x) {
      return '· ' + (x.book.title || x.book.name || x.book.folder) + '（缺 ' + x.missing + ' 张）';
    }).join('\n');
    const more = pick.need.length > 6 ? ('\n…还有 ' + (pick.need.length - 6) + ' 本') : '';
    const rest = pick.okN ? ('\n\n另外 ' + pick.okN + ' 本已经齐了，不会动它们。') : '';
    if (!await ask('这 ' + pick.need.length + ' 本还没传完，共缺 ' + tot + ' 张：\n\n'
      + head + more + rest + '\n\n只补这些，传过的自动跳过。')) return;
    const paths = pick.need.map(function (x) { return x.book.path || x.book.folder; });
    hideResult();
    try {
      const res = await post('/api/queue/add', {
    store: (window.RUNSTORE ? RUNSTORE.key() : ''),
        paths: paths,
      });
      toast(res.added ? ('已加入 ' + res.added + ' 本，开始补 ' + tot + ' 张（传过的跳过）…')
                      : '这些已经在队列里了，这就把队列跑起来…', 5000);
      await queueStartRun(paths);
      if (!pollTimer) pollTimer = setInterval(poll, 700);
      if (window.ensureQueuePolling) window.ensureQueuePolling();
      poll(); pollQueue();
    } catch (e) { toast('补缺失页失败：' + ((e && e.message) || e), 6000); }
    return;
  }
  if (!folder) return toast('队列里没有失败的书，先填/选一个文件夹');
  /* 没扫描过（手填单本路径）→ 仍然先算缺多少再决定起不起任务。
     后端 /api/retry 没有这个预检，已全齐的书也会跑一圈。 */
  const lack = (typeof bookShortfall === 'function') ? bookShortfall(folder) : null;
  /* 兜底最狠的一种：既没有扫描结果、这个路径也不是某一本书（多半是根目录或分类目录）。
     这时**任何判断都做不了**——而后端 run_job(目录) 会把整个目录当一本书跑，
     几乎注定空跑。与其让它跑，不如先把话说清楚。 */
  if (!lack && !await ask('还没扫描过这个目录，判断不出哪几本缺图。\n\n'
    + '现在直接补的话，后端会把整个目录当成一本书（多半是空跑一圈）。\n\n'
    + '建议先点「扫描目录」，我再按每本缺多少来补。仍然要直接补吗？')) return;
  if (lack && !lack.missing) {
    if (lack.book && lack.book.full === true) {
      return toast('这本的图已经全传完了，缺的是阅读页 —— 请点工具栏的「生成缺失链接」', 8000);
    }
    return toast('这本已经齐了（已上传 ' + lack.uploaded + '/' + lack.total
      + '），没有要补的', 6000);
  }
  if (lack && lack.missing > 0) {
    toast('还缺 ' + lack.missing + ' 张（已传 ' + lack.uploaded + '/' + lack.total
      + '），只补这些，传过的跳过…', 5000);
  }
  hideResult();   // .10：#result 现在住在右侧抽屉里，必须走这个（见 ui-generate.js）
  try {
    // 自定义书名框已删不再传 title，书名一律取文件夹名
    await post('/api/retry', { folder });
    if ($('runBtn')) $('runBtn').disabled = true;   // 按钮第 27 轮已删，留着兼容旧缓存
    startClock(Date.now());
    if (!pollTimer) pollTimer = setInterval(poll, 700);
    poll();
    toast('正在补这一本缺失的图和页…');
  } catch (e) { toast('启动失败：' + e.message, 4000); }
}

/** 统一重试失败的那些（不是整本重传）。
 *  后端同时读失败登记表（精确到哪一张图）和队列里失败的书；
 *  已传过的图在索引里命中，秒过、不发请求。 */
async function retryFailedInQueue() {
  hideResult();   // .10：结果面板已收进右侧抽屉，统一走这个
  try {
    const r = await post('/api/queue/retry_failed', {});
    if (!r.retried) return toast(r.note || '没有失败的记录');
    startClock(Date.now());
    if (!pollTimer) pollTimer = setInterval(poll, 700);
    if (window.ensureQueuePolling) window.ensureQueuePolling();
    poll(); pollQueue();
    const img = r.images ? ('，其中 ' + r.images + ' 张图登记为失败') : '';
    toast('正在重试 ' + r.retried + ' 本失败的书' + img + '（已传过的会自动跳过）');
  } catch (e) { toast('重试失败：' + e.message, 4000); }
}
// 双击输入框打开原生文件夹选择器
if ($('folder')) $('folder').ondblclick = browseFolder;


/* 内存卫生共享模块兜底加载：index.html 未挂 mem-opt.js 时在 DOM 就绪后补一次（幂等，已加载则跳过） */
(function () {
  function ensureMemOpt() {
    if (window.MemOpt && window.MemOpt.__memoptReady) return;
    if (document.querySelector('script[src*="mem-opt.js"]')) return;
    var s = document.createElement('script');
    s.src = '/mem-opt.js';
    (document.head || document.documentElement).appendChild(s);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensureMemOpt, { once: true });
  else ensureMemOpt();
})();
