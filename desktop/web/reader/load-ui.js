/* ---------------------------------------------------------------- 打开 / 关闭 */

/* ---- 本地优先------------------------------------------------
   库里的书本地还在、而且是个 PDF/ZIP 档案，就直接让服务端从本地档案里渲页
   （/api/reader/arch，实测 30~80ms/页），不再去 Telegraph/Worker 拉 0.9MB 的图
   —— 之前每页 5~30s 的卡顿，根子就是所有页都走网络。
   渲染失败（加密、坏页）时退回云端页一次，见 readerTrackSize 的 error 分支。
   -------------------------------------------------------------------------- */
/* READERFIX_216：/api/library 是全量书目（36 本、每本带 pages 数组），
   是「点开阅读器」这条路上最慢的一环。缓存 60s —— 点书、退出、再点另一本，
   不用每次都重新拉一遍。 */
var readerLibCache = { at: 0, books: null };

async function readerLibBooks() {
  if (readerLibCache.books && (Date.now() - readerLibCache.at) < 60000) return readerLibCache.books;
  var lib = await api("/api/library");
  readerLibCache.books = hydrateBookFields((lib && lib.books) || []);
  readerLibCache.at = Date.now();
  return readerLibCache.books;
}

async function readerLocalBook(bookId) {
  try {
    var books = await readerLibBooks();
    var b = null;
    for (var i = 0; i < books.length; i++) {
      if (String(books[i].id) === String(bookId)) { b = books[i]; break; }
    }
    if (!b || b.localExists === false) return null;
    var p = b.path || "";
    if (!p || !b.archiveFile) return null;
    /* 判据走全局 ARCH_RE（与后端 media.ARCH_SUFFIX 同一套）。
       以前这里按"最后一个点之后"取扩展名，`x.tar.gz` 只会拿到 "gz" —— 认不出来。 */
    if (!ARCH_RE.test(p)) return null;
    var n = Number(b.archiveImages || b.totalImages || 0);
    if (!(n > 0)) return null;
    var pages = [];
    for (var k = 0; k < n; k++) pages.push({ arch: p, idx: k });
    return { title: b.title || "", pages: pages, total: n, source: "local", note: "本地渲染" };
  } catch (e) { return null; }
}

function readerWarmNetworkPages(bookId) {
  try {
    api("/api/reader/book?id=" + encodeURIComponent(bookId)).then(function (net) {
      if (!net || !net.pages || String(readerState.bookId) !== String(bookId)) return;
      readerState.fallback = net.pages.map(function (p) { return (p && p.url) ? p.url : ""; });
    }).catch(function () {});
  } catch (e) { /* 兜底列表拿不到就算了，本地页照样能看 */ }
}

/* CLOUDPACK_213 */
/* ---- 云包----------------------------------------------------
   把书提前打成 zip（云包工具生成、cloudpack.js 登记），阅读时直接从 zip 渲页
   （实测 30~80ms/页），优先于本地档案，更优先于网络页。
   -------------------------------------------------------------------------- */
function readerPageIndex(p) { return (p && p.pg != null) ? p.pg : (p ? p.idx : 0); }

/* ---- 同图多格式去重（.4）----------------------------------------------
   后端 list_images 只排序不去重，库里真实存在 00001.jpg + 00001.webp（同一张图
   的两种格式，7 个目录共 256.9MB），阅读器于是每页显示两遍（68 页的书底栏写 68，
   实际只有 34 张不同的图）。

   ⚠ key 必须用**完整路径**去扩展名，不能只用文件名：多话结构里
     第01话\001.jpg 和 第02话\001.jpg 是两个不同的页，只按 basename 归并会把
     它们合成一页 —— 这是最容易写错的地方。
   留哪张：扩展名优先级 jpg/jpeg > png > gif > webp > bmp。
     依据：库里的 webp 多是 Telegram 转码副本，jpg 才是原始（719KB vs 251KB）。
     但两者体积差 3 倍时留大的那份更保险 —— 所以下面还看一眼 fileSize。
 （avif 不在里面：不解码 avif，它连"图"都不算，见 media.IMAGE_EXTS） */
var READER_EXT_RANK = { jpg: 0, jpeg: 0, png: 1, gif: 2, webp: 3, bmp: 4 };
var readerPageMap = null;      // 去重前页号 → 去重后页号（读旧进度用）

function readerPageSrc(p) {
  return String((p && (p.local || p.url || p.path)) || '').split(/[?#]/)[0];
}
function readerPageExt(p) {
  var s = readerPageSrc(p);
  var dot = s.lastIndexOf('.');
  var slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return (dot > slash) ? s.slice(dot + 1).toLowerCase() : '';
}
function readerDedupePages(pages) {
  if (!pages || pages.length < 2) return { pages: pages || [], map: null };
  var rows = [], i, p, src, key, rank;
  for (i = 0; i < pages.length; i++) {
    p = pages[i];
    src = readerPageSrc(p);
    if (!src) { rows.push({ p: p, i: i, k: '#nourl' + i, r: 99, sz: 0 }); continue; }
    rank = READER_EXT_RANK[readerPageExt(p)];
    rows.push({ p: p, i: i, k: src.toLowerCase().replace(/\.[^.\/\\]+$/, ''),
                r: (rank == null ? 9 : rank), sz: Number(p && (p.size || p.bytes)) || 0 });
  }
  /* 先定"同 key 留哪张"：扩展名优先；同扩展名时留大的（大 = 原图，小 = 转码副本） */
  var best = {};
  rows.forEach(function (o) {
    var b = best[o.k];
    if (!b || o.r < b.r || (o.r === b.r && o.sz > b.sz)) best[o.k] = o;
  });
  var keep = [];
  rows.forEach(function (o) { if (best[o.k] === o) keep.push(o); });
  keep.sort(function (a, b) { return a.i - b.i; });     // 回到原页序
  if (keep.length === rows.length) return { pages: pages, map: null };   // 没重复：原样返回
  var map = {}, out = [];
  keep.forEach(function (o, n) { map[o.i] = n; out.push(o.p); });
  return { pages: out, map: map };
}

function readerCloudEntry(bookId) {
  try {
    var m = window.CLOUDPACK;
    if (!m) return null;
    var e = m[String(bookId)];
    return (e && e.parts && e.parts.length) ? e : null;
  } catch (err) { return null; }
}

function readerCloudBook(bookId) {
  var e = readerCloudEntry(bookId);
  if (!e) return null;
  var pages = [], start = 0;
  for (var i = 0; i < e.parts.length; i++) {
    var pt = e.parts[i], cnt = Number(pt.count || 0);
    if (!pt.path || !(cnt > 0)) continue;
    for (var k = 0; k < cnt; k++) {
      pages.push({ arch: pt.path, idx: k, pg: start + k, part: i + 1 });
    }
    start += cnt;
  }
  if (!pages.length) return null;
  return { title: e.title || "", pages: pages, total: pages.length,
           source: "cloudpack", note: "云包渲染" };
}

/* READERLOAD_217 —— 阅读器加载态（E 方案， 拍板）
   ----------------------------------------------------------------------------
 .7**推翻了原来"本地零提示"的分流**：
   「进入阅读器我要求都要有加载动画，以此掩盖加载，但显然没做，
     现在强制都至少 0.4s 的加载动画，至少预载 4 张才允许开始观看」
     · 不论本地 / 云包 / 远程，进门都有这层（黑底 + 三颗跳动圆点 + 进度字），
       最短 0.42s —— 短到不烦人，长到能把"黑一下再啪地出现"盖住；
     · 本地/云包放行门槛 = 首 4 页真的到手（READER_LOAD_PRELOAD）；
       远程仍是 10 页（Telegram 通路慢，4 页进去就断图）；
     · 4 页由 readerLoadPreload() 显式预热，走 readerByteLoad（与翻页/预取共用
       inflight 去重），所以**不会多下一次**，只是把"等图"挪到动画后面；
     · 兜底不变：12s 还没够 → 缩成底部细条放人；4 张全失败 → 立刻放人。
   ⚠ 阈值不是 20 页：Telegram 通路 0.05~0.18MB/s、0.9MB/页，等 20 页要 1.5~3 分钟。
*/
var readerOpenFailed = "";   /* READERLOAD_217c：上一次 readerOpen 的失败原因 */
var READER_LOAD_MIN = 10;        /* 远程书放行阈值（页） */
var READER_LOAD_PRELOAD = 4;     /* .7：本地/云包至少要预载到第 4 页 */
var READER_LOAD_MIN_MS = 420;    /* .7：加载动画的最短时长（约定"至少 0.4s"） */
var READER_LOAD_HARD_MS = 12000; /* 兜底强行放行（原 45s 太长：Worker 不可达时用户干等 45 秒） */
var readerLoadTimer = null, readerLoadTick = null, readerLoadStartAt = 0;
var readerLoadHoldTimer = null;   /* 0.4s 最短时长的收尾定时器 */
/* 显式预热（.7）：只记前 N 页真的到手了，供 readerLoadReadyCount 计数 */
var readerLoadPre = { tok: 0, total: 0, done: 0, fail: 0, idx: {} };

/* READERLOAD_217b —— 点击瞬间就要出 E 方案，不能等数据回来。
 ⚠ .7 起本地书也照挂加载层，这个"预判是不是远程"的结论**只留着备查**
     （readerLoadNeed() 用它决定要 4 页还是 10 页），不再决定挂不挂。 */
var readerPreRemote = false;
/* READERLOAD_217g：判据 = 「有没有本地可渲染来源」。
   云包（window.CLOUDPACK 有这个 id）或本地档案（archiveFile / path 后缀）→ 本地；
   两者都不满足 → 只能走 /api/reader/book 拿网络页 = 远程书，第一帧就要挂加载层。 */
function readerHintFromMeta(m) {
  try {
    if (!m) return false;
    if (window.CLOUDPACK && window.CLOUDPACK[String(m.id)]) return false;
    if (m.localExists === false) return true;
    if (m.archiveFile) return false;
    var pth = String(m.path || m.folder || '');
    if (pth && ARCH_RE.test(pth)) return false;
 /* .23 试玩：本地文件夹书（盘上有文件、没有归档后缀、也没有云端阅读页）。
       旧代码把这类书判成"远程"——点「📖 阅读」第一帧就挂加载层，明明是本地
       却要等首图/等阈值（最长 12s）。后端 /api/reader/book?id=disk:<路径> 直接读盘，
       所以这里就该判成"本地"。
       ⚠ 必须同时要求 m.url 为空：有 Telegraph 阅读页的图集哪怕本地还在，
         阅读器走的也是网络页，硬当本地会把加载层去掉、反而一直空白。 */
    if (m.localExists === true && !m.url) return false;
    return true;
  } catch (e) { }
  return false;
}

function readerHintRemote(bookId) {
  try {
    if (window.CLOUDPACK && window.CLOUDPACK[String(bookId)]) return false;
    if (typeof LIB === 'undefined' || !LIB || !LIB.byId) return false;
    var b = LIB.byId(bookId);
    if (!b) return false;
    return readerHintFromMeta(b);
  } catch (e) { }
  return false;
}

function readerLoadIsRemote() {
  var p = readerState.pages && readerState.pages[0];
  return !!(p && !p.local && !p.arch && p.url);
}

function readerLoadEl() { return readerEl("readerLoad"); }

function readerLoadRemove() {
  if (readerLoadTick) { clearInterval(readerLoadTick); readerLoadTick = null; }
  if (readerLoadTimer) { clearTimeout(readerLoadTimer); readerLoadTimer = null; }
  if (readerLoadHoldTimer) { clearTimeout(readerLoadHoldTimer); readerLoadHoldTimer = null; }
  readerLoadPre.tok++;                 /* .7：预热回调作废，别再往里写 */
  var el = readerLoadEl();
  if (!el) return;
  el.style.transition = "opacity .16s linear";
  el.style.opacity = "0";
  setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 180);
}

/* .7：收尾 —— 先满足「至少 0.4s」，再淡出。
   ⚠ 不能用 setTimeout(readerLoadRemove, 400) 那种一把梭：本地首屏 80ms 就好了，
     定时器到点时如果用户已经退出阅读器，会白留一个定时器。这里每次只挂一个，
     到点自己重新走一遍判定；DOM 没了就直接 return。 */
function readerLoadFinish() {
  if (!readerLoadEl()) return;
  var left = READER_LOAD_MIN_MS - (Date.now() - readerLoadStartAt);
  if (left > 0) {
    if (!readerLoadHoldTimer) {
      readerLoadHoldTimer = setTimeout(function () {
        readerLoadHoldTimer = null;
        readerLoadFinish();
      }, left + 16);
    }
    return;
  }
  readerLoadRemove();
}

/* .7 显式预热：把前 N 页真的抓到手（本地/云包 = 盘上文件，远程 = blob 预热）。
   走 readerByteLoad 是为了和翻页/后台预取**共用 inflight 去重** ——
   同一页绝不会因为"加载层也要一张"而多发一次请求。

   ⚠ 只在**翻页模式**（横向/双页）才显式预热：
     条漫模式 readerRenderBody 会把前 20 页一次性挂成 <img loading=eager>，
     图片自己是直达 URL 的（不经 readerByteLoad）；这条预热再跑一遍，
     同一页就会走"fetch + img"两条路 → 本地档案白解一次压、远端书白下一次图。
     那种情况下"预载 4 张"由 DOM 里那几十张 <img> 自己满足，见 readerLoadReadyCount。 */
function readerLoadPreloadReset() {
  readerLoadPre.tok++;
  readerLoadPre.total = 0;
  readerLoadPre.done = 0;
  readerLoadPre.fail = 0;
  readerLoadPre.idx = {};
}

function readerLoadPreloadStart(n) {
  readerLoadPreloadReset();
  var total = readerState.pages.length || 0;
  n = Math.min(n || READER_LOAD_PRELOAD, total);
  var tok = readerLoadPre.tok;
  var after = function (ok) {
    if (tok !== readerLoadPre.tok) return;
    if (ok) readerLoadPre.done++; else readerLoadPre.fail++;
    readerLoadUpdate();
  };
  for (var i = 0; i < n; i++) {
    (function (i) {
      readerLoadPre.total++;
      var pr;
      try { pr = readerByteLoad(readerState.pages[i]); } catch (e) { pr = null; }
      if (!pr || typeof pr.then !== "function") { after(false); return; }
      pr.then(function (u) {
        if (u) readerLoadPre.idx[i] = 1;
        after(!!u);
      }, function () { after(false); });
    })(i);
  }
}

/* 数已加载完的页（只数 readerLayer 里的 img，远端页就是 <img src=url>） */
function readerLoadReadyCount() {
  /* ⚠ 不能只数 #readerLayer 里的 img：双页模式只挂 3 槽 × 2 = 6 张，
     阈值 10 永远达不到，加载层就永远不消失（实测卡在「正在加载 0 / 19 页」）。
     口径 = 「可见图已解码数」∪「预取队列完成数」∪「显式预热完成数」，
     取三者之和（去重后按页号算）。 */
  var seen = {};
  var n = 0;
  var imgs = document.querySelectorAll("#readerLayer img");
  for (var i = 0; i < imgs.length; i++) {
    if (imgs[i].complete && imgs[i].naturalWidth > 0) {
      var k1 = "i" + (imgs[i].dataset.idx || i);
      if (!seen[k1]) { seen[k1] = 1; n++; }
    }
  }
  /* 预取队列：readerPF2.done 是已取回的页数（远端走 Image 预热，不计入 DOM） */
  if (window.readerPF2 && readerPF2.done > 0) {
    var extra = Math.min(readerPF2.done, (readerState.pages.length || 0));
    for (var j = 0; j < extra; j++) {
      var k2 = "p" + j;
      if (!seen[k2]) { seen[k2] = 1; n++; }
    }
  }
 /* .7：进门那 4 张的显式预热结果（单页模式只挂 3 槽，光数 DOM 永远到不了 4） */
  for (var pi in readerLoadPre.idx) {
    if (!readerLoadPre.idx.hasOwnProperty(pi)) continue;
    var k3 = "p" + pi;
    if (!seen[k3]) { seen[k3] = 1; n++; }
  }
  return Math.min(n, readerState.pages.length || n);
}

/* 前 N 页里有多少张是**明确失败**的（有 src、已 complete、却一个像素都没有）。
   条漫模式不做显式预热，靠这条兜住"坏包/路径不对"——否则用户对着「正在加载 0/N 页」
   干等 12 秒才被放行，而他明明该马上看到"读不到这本书"。 */
function readerLoadDomFail(n) {
  var imgs = document.querySelectorAll("#readerLayer img");
  var seen = {}, fail = 0;
  for (var i = 0; i < imgs.length; i++) {
    var im = imgs[i];
    var idx = parseInt(im.dataset && im.dataset.idx, 10);
    if (!isFinite(idx) || idx >= n || seen[idx]) continue;
    if (typeof im.getAttribute !== "function" || !im.getAttribute("src")) continue;
    if (im.complete && !(im.naturalWidth > 0)) { seen[idx] = 1; fail++; }
  }
  return fail;
}

/* 进门门槛（.7）：本地/云包 = 4 页；远程仍是 min(10, 总页)。
：在线源压到 3 页 —— 它每一页是"源里解析 + 代理取图"两跳，
   按 10 页放行时源站一慢就得对着转圈等半分钟。 */
function readerLoadNeed() {
  var total = readerState.pages.length || 0;
  if (!total) return READER_LOAD_PRELOAD;
  if (readerState.online) return Math.max(1, Math.min(3, total));
  var want = readerLoadIsRemote() ? READER_LOAD_MIN : READER_LOAD_PRELOAD;
  return Math.max(1, Math.min(want, total));
}

/* READERLOAD_218远程书进门门槛先给 3 页。
   原来必须等 10 页图到位才肯放人（Telegram 0.05~0.18MB/s、0.9MB/页 = 40~90 秒），
   体感就是「非等下完才能看」。现在首屏（单页 3 页 / 双页 1 屏 + 1 页）就进门，
   加载层缩成底部细条继续报进度，补齐 READER_LOAD_MIN 页自动收掉；
   没到货的页是 .rpending 骨架（rshimmer 已在 style.css），不是白屏；
   预取队列（20 页 / 并发 8）照跑，翻过去就是到的。
 ⚠ .7：这条"先放人"只留给**远程**——约定本地「至少预载 4 张才允许
     开始观看」，本地如果再 3 页就放人，等于把刚立的规矩自己推翻。 */
var READER_LOAD_ENTER = 3;
var READER_LOAD_MINI_MS = 90000;   /* 细条最长挂 90 秒，别赖着不走 */

/* 放行：加载层缩成底部细条（不挡画面，继续报进度） */
function readerLoadMini() {
  var el = readerLoadEl();
  if (!el || el.classList.contains("rl-mini")) return;
  el.classList.add("rl-mini");
  if (readerLoadTimer) { clearTimeout(readerLoadTimer); readerLoadTimer = null; }
  readerLoadUpdate();
}

function readerLoadUpdate() {
  var el = readerLoadEl();
  if (!el) return;
  var total = readerState.pages.length || 0;
  var need = readerLoadNeed();
  var got = readerLoadReadyCount();
  var num = el.querySelector(".rl-num");

  /* 数据还没回来（页源在路上）→ 只报"正在打开"，等 readerRender 重挂；
     硬兜底照旧，别让后端卡住时对着圆点干等。 */
  if (!total) {
    if (num) num.textContent = "正在打开…";
    if ((Date.now() - readerLoadStartAt) >= READER_LOAD_HARD_MS) readerLoadMini();
    return;
  }

  /* ⚠ 网络挂了不能一直卡着：预取连续失败 3 次且一张都没成功 → 立刻放行，
     让用户看到"图加载失败"的空态，而不是对着转圈干等。
     （实测 Worker 不可达时 done 恒 0、active 恒 8，加载层会一直挂着。） */
  if (window.readerPF2 && readerPF2.fail >= 3 && readerPF2.done === 0) {
    readerLoadFinish();
    return;
  }
 /* .7：进门要的那几张**全失败**（坏包/路径不对）→ 立刻放人去看真实报错页。
     翻页模式看显式预热的结果，条漫模式看 DOM 里那几张 <img> 的 error。 */
  if (readerLoadPre.total && readerLoadPre.fail >= readerLoadPre.total && !readerLoadPre.done) {
    readerLoadFinish();
    return;
  }
  if (!got && readerLoadDomFail(Math.min(need, total)) >= Math.min(need, total)) {
    readerLoadFinish();
    return;
  }

  if (el.classList.contains("rl-mini")) {
    if (num) num.textContent = got + " / " + total + " 页已就绪";
    if (got >= need) { readerLoadFinish(); return; }
    if ((Date.now() - readerLoadStartAt) >= READER_LOAD_MINI_MS) readerLoadRemove();
    return;
  }
  if (num) num.textContent = "正在加载 " + got + " / " + total + " 页";
  /* ① 够了 → 整层收掉，但要先满 0.4s（readerLoadFinish 里兜） */
  if (got >= need) { readerLoadFinish(); return; }
  /* ② 远程：首屏够了先放人（本地不适用，见 READER_LOAD_ENTER 上的说明） */
  if (readerLoadIsRemote() && got >= Math.min(READER_LOAD_ENTER, total)) { readerLoadMini(); return; }
  /* ③ 硬兜底 */
  if ((Date.now() - readerLoadStartAt) >= READER_LOAD_HARD_MS) readerLoadMini();
}

/* readerRender 之后调用：决定这层要不要挂 */
function readerLoadMount() {
  var layer = readerEl("readerLayer");
  if (!layer) return;
  var old = readerLoadEl();
  if (old && old.parentNode) old.parentNode.removeChild(old);
  if (readerLoadTick) { clearInterval(readerLoadTick); readerLoadTick = null; }
  if (readerLoadTimer) { clearTimeout(readerLoadTimer); readerLoadTimer = null; }
  if (readerLoadHoldTimer) { clearTimeout(readerLoadHoldTimer); readerLoadHoldTimer = null; }
  readerLoadPreloadReset();

 /* .7：**不分本地/远程，进门一律挂**（「都要有加载动画」）。
     只有一种情况不挂：页源已经确定是空的（读不到这本书）—— 那时要让人看见
     readerRenderEmpty 里的报错文案，不能被一层转圈盖住。
     ⚠ prefers-reduced-motion 也照挂：只关掉圆点的跳动（CSS 里已经这么干了），
       不能再整层跳过 —— 上一版就是因为这条 return，开了"减少动画"的机器上
       加载层压根不出现。 */
  var total = readerState.pages.length || 0;
  if (!total && !readerState.loading) return;

  var first = readerState.pages[0];
  /* 在线源不拿首图当虚化底：地址是代理接口，多打一次请求；
     nl 链的源（ehentai）还会因此打乱取图顺序。 */
  var rawBg = (first && first.url && !readerState.online) ? String(first.url).trim() : "";
  var bg = /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(rawBg) ? rawBg : "";
  var box = document.createElement("div");
  box.id = "readerLoad";
  if (!bg) box.className = "rl-plain";   /* 本地/云包没有首图可虚化：给一块纯深底 */
  box.innerHTML = '<div class="rl-bg"></div>'
    + '<div class="rl-scrim"></div>'
    + '<div class="rl-wrap"><div class="rl-dots"><i></i><i></i><i></i></div>'
    + '<div class="rl-num">正在加载 0 / ' + (total || "?") + ' 页</div></div>';
  if (bg) {
    var bgEl = box.querySelector(".rl-bg");
    if (bgEl) bgEl.style.backgroundImage = 'url("' + bg.replace(/["\\\r\n]/g, "\\$&") + '")';
  }
  layer.appendChild(box);
  readerLoadStartAt = Date.now();
  /* 4 张先要到手：条漫模式不显式预热（原理见 readerLoadPreloadReset 上的说明），
     它的"4 张"由 readerRenderBody 挂上去的前 20 张 eager <img> 自己满足。
     ⚠ 但归档页/在线源页现在**进门不预置 src**（滚到才取，见 readerPageDeferred），
       那条"eager img 自己满足"的路子就断了 —— 不补显式预热的话，加载层会一直
       显示「0 / 199」直到 12 秒兜底。所以这两种页的条漫照样预载 4 张放行。
：在线源只预热 2 张 —— 它每张都是"本机代理再开一条出站 HTTPS"，
     一进门就抢 4 条会和预取队列一起把连接打满（hang.log 里 42 个线程卡在握手）。 */
  if (total && !readerIsVertical()) {
    readerLoadPreloadStart(readerState.online ? 2 : READER_LOAD_PRELOAD);
  } else if (total && readerPageDeferred(readerState.pages[0])) {
    readerLoadPreloadStart(readerState.online ? 2 : READER_LOAD_PRELOAD);
  }
  readerLoadTick = setInterval(readerLoadUpdate, 250);
  /* 兜底定时器：即使 img 的 load 事件一个都没触发，12s 也必须放行 */
  readerLoadTimer = setTimeout(readerLoadUpdate, READER_LOAD_HARD_MS + 50);
  readerLoadUpdate();
}

function readerIsRemote() {
  var p = readerState.pages && readerState.pages[0];
  return !!(p && !p.local && !p.arch && p.url);
}

/* 打开时的骨架屏：网慢时先给个壳，别让人对着白屏发呆 */
