/* ---- 横向 / 双页：三槽轨道（左右预载，翻页只改 transform，不重建 DOM） ---- */

function readerSlot(role) {
  var track = readerEl("readerTrack");
  return track ? track.querySelector('.rslot[data-role="' + role + '"]') : null;
}

function readerSlotFill(slot, screenIdx) {
  if (!slot) return;
  slot.innerHTML = "";
  var n = readerState.pages.length;
  /* 一屏的页号（页码升序）。**宽页单显时这里只有 1 个元素**，
     所以不能再按「首屏页号 + k」算 —— 见 readerSpreads 的注释。 */
  var idxs = readerScreenPages(screenIdx);
  var per = idxs.length;
 /*：双页模式下这一屏只有一张 = 宽页单显，去掉「每张最多 50%」的限宽
     （见 04-reader.css 的 .rslot.rwide） */
  slot.classList.toggle("rwide", per === 1 && readerIsDouble() && n > 1);
  /* 双页：一屏的两张先装进 .rpair 再放进槽里 ——
     缩放/平移必须作用在整个跨页上，否则两张各绕自身中心 scale，
     内边缘互压、外边缘还会被 .rslot 的 overflow 裁掉 */
  var box = slot;
  if (per > 1) {
    box = document.createElement("div");
    box.className = "rpair";
  }
  /* 右→左双页：同一屏里页码大的在左、小的在右（日漫翻开的顺序） */
  var items = [];
  /* 阅读顺序（眼睛先落到那页先发）：RTL 先右页、LTR 先左页。下面「推迟第二张」要用它，
     不能用 DOM 下标 k —— RTL 时 k===1 恰好是**先读的那页**（见下面 defer 处）。 */
  for (var k = 0; k < per; k++) {
    var pi = idxs[readerIsReverse() ? per - 1 - k : k];
    if (pi < 0 || pi >= n) continue;
    var im = document.createElement("img");
    im.className = "rpage";
    im.dataset.idx = String(pi);
    readerTrackSize(im, readerState.pages[pi]);
    box.appendChild(im);
    /* ★ 2.5.17b：这里原来有一段「远程书第二张延后发，等第一张 load 再放」。
       它是坏的 —— im 是刚 createElement 出来的，**此刻还没有 src**，
       `im.getAttribute('src')` 拿到 null，dataset 把它存成字符串 "null"，
       release 时 `dd.src = "null"` 解析成 `.../null` 的 404 请求。
       表现：双页模式第二张永远是裂图（「双页模式居然强制用回单页」）。
       本地 PDF/ZIP 是 readerIsRemote()=false，不走这段，所以一直没暴露；
       在线源是远程页源，直接踩爆。
       现在删掉：readerSlotAssign 已经按**阅读顺序**排队（readerFillPump 串行发，
       每张等上一张 loadstart 或 120ms），本来就不会两张一起抢带宽。 */
    items.push({ im: im, pi: pi, p: readerState.pages[pi] });
  }
  /* PREFETCH_215：**DOM 仍按版式顺序**（位置不变），但 src 按**阅读顺序**赋值。
 旧代码（.4 515-551）RTL 时 k=0 先拿左页（页码大）并发 src，又把阅读第一页
     removeAttribute('src') 推进 deferred 等别的图 load → 前两个请求必然是 左页→右页，
     和阅读顺序相反。根因就在这两处，已整体删掉。 */
  readerSlotAssign(items, screenIdx);
  if (box !== slot && box.childNodes.length) slot.appendChild(box);
  readerInvalidateFrame();
}

/* 一屏的页号，按**阅读顺序**返回（第一个元素 = 读者最先看到的那一页）。
 直接就是 `readerScreenPages` 的结果（页码升序 = 阅读顺序）：
   RTL 双页同一屏里页码大的在左，但**先读的仍是页码小的**，所以不需要再反转。 */
function readerReadingOrderPages(screenIdx) {
  return readerScreenPages(screenIdx);
}

/* 按阅读顺序发 src：**全局串行**——三个槽位共用一条队列。
   为什么不能每个槽各跑各的：readerTrackFill 按「当前屏 → 左槽 → 右槽」依次调用，
   如果每个槽自己立刻发第一页，打开时的请求就会变成 0 → 2 → 4（当前屏第一页 + 两个
   邻屏），当前屏的第二页反而被挤到邻屏后面。改成一条队列后顺序严格是
   当前屏第一页 → 当前屏第二页 → 下一屏第一页 → …，与阅读顺序一致。
   队列里同一页只发一次，且走 readerByteLoad（与后台预取共用 inflight 表）：
   同一页绝不会发两次请求；命中缓存时直接给 blobURL，翻回去 0 网络。 */
var readerFillQ = { tok: 0, list: [], busy: false };

function readerFillReset() {
  readerFillQ.tok++;
  readerFillQ.list = [];
  readerFillQ.busy = false;
}

function readerSlotAssign(items, screenIdx) {
  if (!items.length) return;
  var byPi = {};
  for (var i = 0; i < items.length; i++) byPi[String(items[i].pi)] = items[i];
  var order = readerReadingOrderPages(screenIdx);
  var tok = readerFillQ.tok;
  for (var j = 0; j < order.length; j++) {
    var it = byPi[String(order[j])];
    if (it) readerFillQ.list.push({ tok: tok, it: it });
  }
  readerFillPump();
}

function readerFillFire(it) {
  var im = it.im, p = it.p;
  if (im.dataset.pf === "1") return;
  im.dataset.pf = "1";
  im.dataset.started = "1";          /* 请求一发出就算 started（预取队列据此启程） */
  /* 同步命中优先：翻页收尾会重建槽位（readerTrackSettle → readerTrackFill），
     如果这里走 Promise 链，新 <img> 会有一帧没有 src = 空白闪一下，
     观感就是"翻完页画面跳一下"。命中缓存时直接同步给 src。 */
  var hitNow = readerCachePeek(p);
  if (hitNow) { im.src = hitNow; return; }
  readerByteLoad(p).then(function (u) {
    if (!im.parentNode) return;      /* 槽位已被重填，丢弃这张 */
    if (u) { im.src = u; return; }
 /*：在线源取不回来就给占位图（原来退回 readerSrcOrig 是源站直链，
       没有 Referer 必然 403，屏幕上只剩一个裂图图标）。本地书仍走原路：
       arch 的 error 分支要靠它退云端页。 */
    if (readerState.online) { im.classList.add("rfail"); im.title = "点击重试"; im.style.cursor = "pointer"; im.src = readerFailSrc(); return; }
    /* READ-05：非在线归档页若还有云端兜底，先退回原地址让 render 的 error 回退链接管；
       没有兜底就直接给可点重试的失败占位，不再留一个无反馈的裂图。 */
    if (p.arch && readerState.fallback && readerState.fallback[readerPageIndex(p)]) { im.src = readerSrcOrig(p); return; }
    im.classList.add("rfail"); im.title = "点击重试"; im.style.cursor = "pointer"; im.src = readerFailSrc();
  }, function () {
    if (!im.parentNode) return;
    if (readerState.online) { im.classList.add("rfail"); im.title = "点击重试"; im.style.cursor = "pointer"; im.src = readerFailSrc(); return; }
    /* READ-05：非在线归档页若还有云端兜底，先退回原地址让 render 的 error 回退链接管；
       没有兜底就直接给可点重试的失败占位，不再留一个无反馈的裂图。 */
    if (p.arch && readerState.fallback && readerState.fallback[readerPageIndex(p)]) { im.src = readerSrcOrig(p); return; }
    im.classList.add("rfail"); im.title = "点击重试"; im.style.cursor = "pointer"; im.src = readerFailSrc();
  });
}

function readerFillPump() {
  var q = readerFillQ;
  if (q.busy) return;
  q.busy = true;
  var next = function () {
    var job = null;
    while (q.list.length) {
      var cand = q.list.shift();
      if (cand.tok === q.tok) { job = cand; break; }
    }
    if (!job) { q.busy = false; return; }
    var it = job.it;
    readerFillFire(it);
    /* 还有下一页：等这张真的开始（loadstart/load/error）或 120ms 任一到。
       坏图立刻放行，不能因为一张图把整屏卡住。 */
    var guard = { done: false };
    var go = function () {
      if (guard.done) return;
      guard.done = true;
      next();
    };
    var im = it.im;
    im.addEventListener("loadstart", go, { once: true });
    im.addEventListener("load", go, { once: true });
    im.addEventListener("error", go, { once: true });
    setTimeout(go, READER_ORDER_GAP_MS);
  };
  next();
}

/* 槽位与阅读方向绑定：物理左槽永远装"往后读会露出来的那一屏"。
   左→右 = 左槽装上一屏、右槽装下一屏；右→左 = 反过来（阅读向左推进）。
   ⚠ 这一条与 readerTrackPlace 的位移方向是**一对契约**：位移决定"哪个槽滑进视野"，
   槽位决定"那个槽里装的是谁"。只镜像一边，翻页动画就会先闪出一张错页再跳回正轨
   。 */
function readerSlotScreen(role) {
  var s = readerScreenOf(readerState.cur);
  var last = readerScreenCount() - 1;
  return Math.min(last, Math.max(0, s + (readerIsReverse() ? -role : role)));
}

function readerTrackFill() {
  /* PREFETCH_215：当前屏先填（打开时前两个请求 = 当前屏的阅读顺序），
     再补邻屏；三个槽共用一条发 src 的队列，邻屏不会抢队头。 */
  readerFillReset();
  readerSlotFill(readerSlot(0), readerSlotScreen(0));
  readerSlotFill(readerSlot(-1), readerSlotScreen(-1));
  readerSlotFill(readerSlot(1), readerSlotScreen(1));
}

function readerTrackPlace(anim, dir) {
  var track = readerEl("readerTrack");
  if (!track) return;
  if (anim) {
    track.style.transition = "transform " + READER_ANIM_MS + "ms var(--ease-out)";
    /* 右→左镜像：往后读（dir>0）时新页从左侧进入，而不是从右侧 */
    track.style.transform = "translateX(" + (-33.3333 + dir * (readerIsReverse() ? 33.3333 : -33.3333)) + "%)";
  } else {
    track.style.transition = "none";
    track.style.transform = "translateX(-33.3333%)";
  }
}

function readerTrackSettle(dir) {
  var track = readerEl("readerTrack");
  if (!track) return;
  track.style.transition = "none";
  track.style.transform = "translateX(-33.3333%)";
  /* READERFIX_216「翻页闪烁」：旧版 settle 一进来就 readerTrackFill()，
     那是把**三个槽的 innerHTML 全部清空重建** —— 正中间那一屏的 <img> 被销毁又新建，
     即使 src 是 blobURL 同步给上，浏览器也要重新解码一帧，人眼看到的就是「闪一下」。
     现在改成**搬节点**：把已经滑到中间的槽里的 DOM 原样搬到中心槽，
     中心槽的旧节点搬到它该去的邻槽，只重建空出来的那个槽。
     节点是同一批，图片不会重新解码 → 不再闪。 */
  if (dir && readerTrackRotate(dir)) return;
  readerTrackFill();
}

/* 把一屏的 DOM 从一个槽搬到另一个槽（先清目标，再移子节点，不重建） */
function readerSlotMove(from, to) {
  if (!from || !to || from === to) return false;
  while (to.firstChild) to.removeChild(to.firstChild);
  while (from.firstChild) to.appendChild(from.firstChild);
  return true;
}

/* 翻页收尾的换位：中心槽 ← 刚滑进来的槽；旧的当前屏 → 它对应的邻槽；
   空出来的那个槽再按需填。dir 与 readerTrackPlace 用的是同一个。 */
function readerTrackRotate(dir) {
  var rIn = readerIsReverse() ? -dir : dir;     /* 翻页时滑到中间的那个槽 */
  var s0 = readerSlot(0), sIn = readerSlot(rIn), sOther = readerSlot(-rIn);
  if (!s0 || !sIn || !sOther) return false;
  if (!sIn.firstChild || !s0.firstChild) return false;   /* DOM 状态不认识就退回整块重建 */
  var hold = document.createElement("div");
  while (s0.firstChild) hold.appendChild(s0.firstChild);   /* 旧的当前屏先寄存 */
  readerSlotMove(sIn, s0);                                 /* 新当前屏 → 中心 */
  readerSlotMove(hold, sOther);                            /* 旧的当前屏 → 邻槽 */
  readerFillReset();
  readerSlotFill(sIn, readerSlotScreen(rIn));              /* 只补空出来的那个槽 */
  readerInvalidateFrame();
  return true;
}

