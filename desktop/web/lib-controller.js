/* ============================================================================
   漫画 · 控制器（重构版）—— 拉数据 + 绑定 + 启动自检
   ----------------------------------------------------------------------------
   规则：
     · 事件**委托**：`#libContent` 只挂一个 click / 一个 contextmenu，
       靠 `data-id` 反查书 —— 不再"渲染后用下标配对绑一堆 onclick"。
     · 所有绑定集中在 initLibrary() 一张显式清单里，缺 id 只记诊断不中断。
     · 请求都在这一层，视图层不许发请求。
   ============================================================================ */
'use strict';

/* ---------------- 数据 ---------------- */
/** 把一次 `/api/queue` 的结果同步给漫画库。
 *
 *  为什么要有这个函数：卡片上写着「队列中」，右边抽屉
 *  却写着「队列是空的」—— 两边不同源。以前只有 loadLibrary 才会重算这个集合，
 *  队列在抽屉里被清空 / 跑完 / 重启丢队列之后，卡片上那个标就永远撤不下来。
 *  现在谁拿到队列快照（refreshQueueSet 和 ui-queue 的 pollQueue）都走这里。 */
function libApplyQueue(q) {
  try {
    var items = (q && q.items) || [];
    LIB.setQueuedPaths(items.filter(function (it) {
      return it.status === 'pending' || it.status === 'running';
    }).map(function (it) { return it.path; }));
    if (typeof libSyncQTags === 'function') libSyncQTags();
  } catch (e) { /* 队列形状变了也不该拖垮漫画 */ }
}

async function refreshQueueSet() {
  try {
    libApplyQueue(await api('/api/queue'));
  } catch (e) { /* 队列拉不到不影响漫画 */ }
}

/* R7FIX_219：进漫画库只播一次动画。
   实测（r6，真机 127.0.0.1:8765）：点击 tab → switchTab 起翻页动画（360ms）
   → 数据接口 956ms 后才到 → renderLibrary → ANIM.listIn 再给整屏缩略图
   起一次错峰淡入 → 用户看到「先看一次动画，然后又看一次动画」。
   现在两条一起改：① 切页不再 armList（anim.js R7FIX_219）；
   ② 数据没变就不重建表（重建会换掉 DOM、缩略图重新解码，
   看起来同样像一次进场）。 */
var _libSig = '';

/** 只取「会改变画面」的字段做签名：整表重建的唯一理由是数据真的变了。 */
function libRenderSig(books) {
  var a = [], i, b, p0;
  for (i = 0; i < books.length; i++) {
    b = books[i] || {};
    p0 = (b.pages && b.pages[0]) || {};
    a.push(String(LIBPURE.libKey(b.id)) + '~' + (b.uploaded || 0) + '~' + (b.totalImages || 0)
      + '~' + (p0.images || 0) + '~' + (b.state || '') + '~' + (b.full ? 1 : 0) + '~' + (b.diskOnly ? 1 : 0)
      + '~' + (b.storeLabel || '') + '~' + (p0.url || ''));
  }
  return books.length + '#' + a.join(',');
}

/** 排队状态晚到时不重建表，只补/撤 .qtag 小标签。 */
function libSyncQTags() {
  var box = get('libContent');
  if (!box || typeof libMeta !== 'function') return;
  Array.prototype.forEach.call(box.querySelectorAll('.librow, .thumbcell'), function (el) {
    var b = LIB.byId(el.dataset.id);
    if (!b) return;
    var want = !!libMeta(b).queued;
    var tag = el.querySelector('.qtag');
    if (want && !tag) {
      var host = el.querySelector('.tcmeta span:last-child') || el.querySelector('.librmeta');
      if (!host) return;
      tag = document.createElement('b');
      tag.className = 'qtag';
      tag.textContent = '队列中';
      host.appendChild(tag);
    } else if (!want && tag && tag.parentNode) {
      tag.parentNode.removeChild(tag);
    }
  });
}

/* 零配置书架降级提示：只在 #libStale 那张横幅里加一行，不新造 DOM 结构。
   ⚠ 调用点必须在 loadLibrary **末尾**（checkStale() 跑完之后）：checkStale() 会整块
     重写 / 清空 #libStale，早挂上去等于白挂。
   只提示一次：loadLibrary 被切页、生成轮询反复调用，每回都挂一遍就成了噪音。 */
var _libDegradedShown = false;

function libDegradedHint(degraded) {
  if (!degraded || _libDegradedShown) return;
  var box = get('libStale');
  if (!box) return;
  _libDegradedShown = true;
  box.hidden = false;
  box.innerHTML += '<div class="libstalerow"><span>这个包不支持零配置书架，'
    + '请在设置里选漫画主目录</span></div>';
}

/* ---------------- 读库看门狗（重做） ----------------

    报「整库的漫画全没了」。查下来数据是好的（36 本，
   localExists 全 true），但 app 的 console.log 里**连 /api/library 这条请求都没有**
   —— 界面却只是空着，不报错、不转圈、什么都不说。

   光"没报错"就够让人以为书被删了。所以这里加一道闸。

   ⚠ 又撞了一次，但这次是**误报**：配置里 mangaRoot 存成了
     `D:\`（整个磁盘），冷扫描 9.1 秒 —— 看门狗 9 秒整弹出「接口没响应」，
     一秒钟后书单自己回来了。所以拆成两段：
       · 3 秒还没内容 → 先给三点动画 + 一句"正在读"，让人知道在干活；
       · 25 秒还没内容 → 才说"没回应"并给重试（扫描一个真的大库也可能到这个量级）。
   真正的盘根误配在 /api/library 就被挡掉了（不扫、回 rootWarn），走不到这里。 */
var _libWatch = null;
var _libWatchSlow = null;
var _libDone = false;

function libWatchArm() {
  _libDone = false;
  if (_libWatch) clearTimeout(_libWatch);
  if (_libWatchSlow) clearTimeout(_libWatchSlow);

  /* 第一段：3 秒还是一片空白 → 三点动画。**不碰已有内容**（哪怕已经画出了
     "拖漫画进来"的空书架，也不能被加载态盖掉）。 */
  _libWatch = setTimeout(function () {
    _libWatch = null;
    if (_libDone) return;
    var c = get('libContent');
    if (!c) return;
    if (c.children.length && !c.querySelector('.libload')) return;
    if (typeof LIB !== 'undefined' && LIB.books && LIB.books.length) return;
    c.innerHTML = '<div class="libload">' + dotsHtml() + '<em>正在读漫画…</em></div>';
  }, 3000);

  /* 第二段：25 秒还没有书 → 说清楚 + 重试。措辞不再吓人（"书没了"这种话
     只在真的确认丢了的时候才配说）。 */
  _libWatchSlow = setTimeout(function () {
    _libWatchSlow = null;
    if (_libDone) return;
    var c = get('libContent');
    if (!c) return;
    if (typeof LIB !== 'undefined' && LIB.books && LIB.books.length) return;
    c.innerHTML = '<div class="libload bad">'
      + '<b>书架还没有回应</b>'
      + '<p>如果漫画主目录很大（几万张图），第一次读取本来就要一会儿；'
      + '一直停在这儿的话，点下面重新加载。</p>'
      + '<button class="btn" id="libWatchRetry" type="button">重新加载</button></div>';
    var b = get('libWatchRetry');
    if (b) b.onclick = function () { loadLibrary(true); };
    try { if (window.BOOT) BOOT.libReady(); } catch (e) { }
  }, 25000);
}

function libWatchDone() {
  _libDone = true;
  if (_libWatch) { clearTimeout(_libWatch); _libWatch = null; }
  if (_libWatchSlow) { clearTimeout(_libWatchSlow); _libWatchSlow = null; }
}

/* ---------------- 刷新 ----------------
   「刷新功能一定要能看出刷新，确实是刷新了，但戏得做足，
                    但是这一块用最简单的方式达成就好没必要复杂」。
   三处反馈，全是不花钱的：
     1. 按钮原位 spinner→对勾（快任务不闪圈，自动锁宽）—— 点下去立刻有回音，不用等网络
     2. 书单淡入（`.libflash`，340ms）—— 看得见"内容被换过一次"
     3. 完成一句 toast（「已刷新 · 34 部」）—— 说清结果，而不是默默结束
   ⚠ 只有**手动点**才走这套。上传/删除之后的 loadLibrary(true) 不经过这里，
     否则干完活还要被提示刷了一次，那才是噪音。
   ⚠ 云端态的「刷新」= 重新列一遍桶（丢缓存），不是重扫本机书架 —— 两件事在
     用户眼里都叫"刷新"，做错那个就毫无反应。
   ⚠ init.js 里原来还有一句 `$('reloadLib').onclick = function(){loadLibrary(true)}`。
     `on()` 写的是 onclick，init.js 在后 → **覆盖掉**上面这个绑定，云端态那条一直
     没接上。已删那行，现在只有这一个入口。 */
async function refreshLibrary() {
  var btn = document.getElementById('reloadLib');
  var bodyEl = document.body;
  var curTab = bodyEl ? (bodyEl.dataset ? bodyEl.dataset.tab : (bodyEl.getAttribute ? bodyEl.getAttribute('data-tab') : '')) : '';
  if (!curTab && bodyEl && bodyEl.getAttribute) curTab = bodyEl.getAttribute('data-tab') || '';
  var isAnime = curTab === 'anime';
  if (isAnime) {
    /* 动画页：重拉动画列表（force 绕过 BUSY，后台 scanning 的轮询照旧由 anime.js 自己接力） */
    var abox = document.getElementById('aniBody');
    if (btn && window.ANIM && ANIM.buttonLoading) ANIM.buttonLoading(btn, 'loading');
    else if (btn) { btn.classList.add('spin'); setTimeout(function () { btn.classList.remove('spin'); }, 750); }
    var aok = false;
    try {
      var reload = window.MHANIME && typeof window.MHANIME.reload === 'function' ? window.MHANIME.reload : null;
      if (reload) {
        var res = await reload(true);
        aok = !!res;
      }
    } catch (e) {
      aok = false;
    } finally {
      if (abox) {
        abox.classList.remove('libflash');
        void abox.offsetWidth;
        abox.classList.add('libflash');
        setTimeout(function () { abox.classList.remove('libflash'); }, 380);
      }
      if (btn && window.ANIM && ANIM.buttonLoading) ANIM.buttonLoading(btn, aok ? 'done' : 'idle');
      else if (btn) btn.classList.remove('spin');
    }
    var an = null;
    try {
      var ad = window.AC && typeof window.AC.data === 'function' ? window.AC.data() : null;
      if (ad && ad.series && typeof ad.series.length === 'number') an = ad.series.length;
    } catch (e2) { an = null; }
    if (aok) toast(an != null ? '已刷新 · ' + an + ' 部' : '动画库已刷新', 1400);
    else toast('刷新失败，请重试', 2400, true);
    return;
  }
  var box = document.getElementById('libContent');
  if (btn && window.ANIM && ANIM.buttonLoading) ANIM.buttonLoading(btn, 'loading');
  else if (btn) { btn.classList.add('spin'); setTimeout(function () { btn.classList.remove('spin'); }, 750); }
  var okDone = false;
  try {
    if (LIB.cloudMode) {
      /* 刷新按钮 = 强制真列一遍桶（绕过后端那 6 小时缓存），旧画面留着直到新数据回来 */
      await renderCloudList(mustGet('libContent'), true);
    } else {
      await loadLibrary(true);
    }
    okDone = true;
  } finally {
    if (box) {
      box.classList.remove('libflash');
      void box.offsetWidth;
      box.classList.add('libflash');
      setTimeout(function () { box.classList.remove('libflash'); }, 380);
    }
    if (btn && window.ANIM && ANIM.buttonLoading) ANIM.buttonLoading(btn, okDone ? 'done' : 'idle');
    else if (btn) btn.classList.remove('spin');
  }
  var n = (LIB.books || []).length;
  toast('已刷新' + (LIB.cloudMode ? '' : ' · ' + n + ' 部'), 1400);
}

/** stale 之后的一次补取：900ms 足够后台扫完常见规模的库；
    没扫完就再来一轮（后端仍标 stale），扫完自然停。
    后端报 refreshError 时**不再自动补取** —— 否则扫描一直失败，这里会永远转。 */
function libRevalidateSoon() {
  if (window.__mhStaleTimer) return;
  window.__mhStaleTimer = setTimeout(function () {
    window.__mhStaleTimer = null;
    loadLibrary(false);
  }, 900);
}

/* 书单请求代次：切页 / 手动刷新 / 900ms 补取会并发，只有最后发出的那一份
   允许落到界面。没有这道闸时，较慢的旧响应会把新结果盖回去。 */
var _libLoadSeq = 0;

var _libInflight = null;
var _libInflightForce = false;

async function loadLibrary(force) {
  if (_libInflight && (!force || _libInflightForce)) return _libInflight;
  _libInflightForce = !!force;
  _libInflight = _loadLibraryImpl(force).finally(function () {
    _libInflight = null;
    _libInflightForce = false;
  });
  return _libInflight;
}

async function _loadLibraryImpl(force) {
  var seq = ++_libLoadSeq;
  libWatchArm();
 /*：force = 磁盘真的变了（删分类 / 搬书 / 拖入 / 手动刷新）。
     顺手通知上传页"该重扫了" —— 它那份 books 是独立快照，没人通知就一直挂着
     已经删掉的书。 */
  if (force && typeof scanMarkDirty === 'function') scanMarkDirty();
  try { await refreshQueueSet(); } catch (e) { /* 队列拉不到不影响漫画 */ }
  if (seq !== _libLoadSeq) return;
  /* 书源接口降级（老宿主 / 打包器不给这条路）→ 末尾挂一次说明。 */
  var degraded = false;
 /* .0：这两条**并行**发。
     「拖入文件，等了小会才跳出来」—— 这里原来是串行
     （/api/library 走完才去问 /api/mh/sources），而后者对登记书还要扫一遍目录，
     两段串起来就是那"小会"。并行之后总耗时 ≈ 较慢的那一个。 */
  var _srcP = null;
  try { _srcP = api('/api/mh/sources'); } catch (e) { _srcP = null; }
  try {
    /* 手动刷新额外带 retry=1：后台扫描刚失败过时，允许立刻再试，
       不必干等 60 秒冷却。普通进页/自动补取不带，避免失败时无限重试。 */
    var d = await api('/api/library?swr=1' + (force ? '&retry=1' : ''));
    if (seq !== _libLoadSeq) return;
    /* 网页版扫描被用户停止：保留当前书架（不拿空结果覆盖），看门狗收掉即可。 */
    if (d && d.cancelled) {
      libWatchDone();
      try { if (window.BOOT) BOOT.libReady(); } catch (e) { }
      return;
    }
    var books = hydrateBookFields((d && d.books) || []);
    /* 盘符 / 主目录当根（老配置里可能存着 `D://`，那时候没人挡）：
       后端回 needConfirm，前端弹**一个问句**（modal，和「只看哪个库」同一套）——
       「要用这个根目录吗？」，点「就用它」才扫，取消就留在空页上。
       以前这里是一条 9 秒 toast（"漫画根目录不能是…改成…"），
       明确否掉：「纯粹是误人子弟」。见 askRootConfirm()。 */
    window.__mhRootWarn = (d && d.rootWarn) || '';
    window.__mhRootPath = (d && d.root) || '';
    /* 首次进库 / 换根之后把底栏路径换成服务端真实根目录；只在输入框还空着时做，
       避免后台刷新把用户正在输入的新路径盖掉。 */
    if (typeof syncDockForTab === 'function'
        && typeof currentTab === 'function' && currentTab() === 'lib') {
      var dockF = document.getElementById('folder');
      if (!dockF || !String(dockF.value || '').trim()) {
        syncDockForTab('lib', '', false);
      }
    }
    window.__mhRootNeed = !!(d && d.needConfirm);
 /*：根目录下的一级子目录（含**空**分类）。左栏「分类」面板靠它把刚新建的
       空分类显示出来 —— 只从书单推分类的话，新建完什么都不出现，看着像没生效。 */
    if (typeof LIB !== 'undefined' && LIB) { LIB.cats = (d && d.cats) || []; LIB.root = (d && d.root) || ''; }
 /*：盘上"认得出、读不了"的包（.rar / .7z …）。后端扫描时跳过它们，
       名单带回来给书架顶上那条提示用 —— 不说一声，用户只会以为"软件没认出我的文件"。 */
    if (typeof LIB !== 'undefined' && LIB) LIB.ignored = (d && d.ignoredArchives) || [];
    /* 登记式书源：用户在任意位置的书登记后直接进库，**不复制、也不要求先设漫画根目录**。
       /api/mh/sources 只回「库外登记」的那些，但两边口径可能重叠（同一本既被扫进
       根目录、又被登记过），所以以 /api/library 为权威建 have 表去重 —— 它那份带
       上传记录、缩略图等全套字段，sources 只是补位。
       顺序同理：先 library 的、再补 sources 的，列表不会因为多了个接口整体重排。
       位置放在 MHIDDEN 过滤**之前**：登记的书也得受「移出漫画」约束。 */
    try {
      var src = _srcP ? await _srcP : await api('/api/mh/sources');
      if (seq !== _libLoadSeq) return;
      degraded = !!(src && src.degraded === true);
      var extra = (src && src.books) || [];
      if (extra.length) {
        var np = function (x) {
          return (typeof LIBPURE !== 'undefined' && LIBPURE.normPath)
            ? LIBPURE.normPath(x) : String(x || '').toLowerCase();
        };
        var have = {};
        books.forEach(function (b) { have[np(b.path || b.folder)] = 1; });
        extra.forEach(function (b) {
          var k = np(b.path || b.folder);
          if (!k || have[k]) return;      // library 已有 → 跳过（权威那份字段更全）
          have[k] = 1;
          books.push(b);
        });
      }
    } catch (e) { /* 老宿主没有这条路由：当没有登记书，不影响 /api/library */ }
 /* .3：滤掉云包容器（<mangaRoot>\.cloudpack）。
       云包必须放在漫画根目录里，否则 /api/reader/arch 的路径守卫会 403；
       代价是后端会把它当一本 count=0 的书返回，这里是最靠近数据源的出口。 */
    if (typeof LIBPURE !== 'undefined' && LIBPURE.isHiddenEntry) {
      books = books.filter(function (b) { return !LIBPURE.isHiddenEntry(b); });
    }
 /* 「移出书架」的本机忽略名单（MHIDDEN）：只过滤书架展示，盘上的文件、
    上传账本记录与云端内容都不动（存 config.json 的 hiddenBooks）。
    注意不能再对有上传记录的书只删账本不加忽略名单，否则扫描器与云同步会把书拉回来。 */
    if (typeof MHIDDEN !== 'undefined') {
      try { if (!MHIDDEN.isLoaded()) await MHIDDEN.load(); } catch (e) { }
      if (seq !== _libLoadSeq) return;
      books = books.filter(function (b) {
        return !MHIDDEN.has(b.path || b.folder);
      });
    }
    var sig = libRenderSig(books);
    var same = (_libSig === sig) && mustGet('libContent').children.length > 0;
    LIB.setBooks(books);
    _libSig = sig;
    /* 后端给的是"旧书单 + 后台正在重扫"（stale-while-revalidate）：
       先照常画出来，隔一拍再取一次真数据。只挂一次，不会自己套自己。
       刷新失败时后端会回 refreshError —— 这时停掉自动补取，否则会永远请求。 */
    if (d && d.stale) {
      if (d.refreshError) {
        if (window.__mhStaleTimer) {
          clearTimeout(window.__mhStaleTimer);
          window.__mhStaleTimer = null;
        }
        if (!window.__mhStaleErrShown) {
          window.__mhStaleErrShown = 1;
          toast('书库后台刷新失败，已显示上次的书单：' + d.refreshError, 7000);
        }
      } else {
        libRevalidateSoon();
      }
    } else {
      window.__mhStaleErrShown = 0;
    }
    if (same && !force) {
      libSyncQTags();
      if (typeof syncSelUI === 'function') syncSelUI();
      if (typeof syncGenBtn === 'function') syncGenBtn();
    } else {
      renderLibCats();
      renderLibrary();
    }
  } catch (e) {
    if (seq !== _libLoadSeq) return;
 /*：RangeError（栈溢出）只说一句 "Maximum call stack size exceeded" 没法定�� ——
       手机上又没有 DevTools。这里把**栈的第一帧**（哪个函数炸的）一起画出来，
       用户截一张图我们就能定位；不是 RangeError 时不多话。 */
    var why = (e && e.message) || e;
    if (e && e.name === 'RangeError' && e.stack) {
      var frame = String(e.stack).split('\n')[1] || '';
      frame = frame.replace(/^\s*at\s*/, '').trim();
      if (frame) why += ' @ ' + frame;
    }
    mustGet('libContent').innerHTML = '<p class="hint">读取漫画失败：' + escText(why) + '</p>';
  }
  if (seq !== _libLoadSeq) return;
  /* 有结果了（成功或失败并画了错误行）→ 撤掉看门狗 */
  libWatchDone();
  /* 根目录是盘符 / 主目录：弹一句确认（自动只弹一次；取消后页面上留占位，
     点「选择根目录…」还能再打开）。见 askRootConfirm()。 */
  if (window.__mhRootNeed && typeof window.__mhRootAsk === 'function') {
    setTimeout(window.__mhRootAsk, 80);
  }
  /* r11：库画完了（或明确失败并画了错误行）→ 告诉启动过场可以翻页了。
     读失败也照样放行：让人看到错误提示，比停在加载页上强。

     ⚠ 先等目录体检 checkStale() 跑完再放行（最多等 600ms）：它可能把上方那条
     「发现 N 处目录可能被移动」的横幅显示出来，而 #libStale 是 #libContent 的**前一个
     兄弟**，横幅一出现整张网格就整体往下让位。要是过场已经结束才让位，观感就是
     「漫画集体跳一下」—— 和落定动画那个 7px 是同一类毛病（布局在动画结束后才变）。
     体检接口慢也不能把启动页挂在那儿，所以给 600ms 上限。 */
  var _staleDone = function () { try { if (window.BOOT) BOOT.libReady(); } catch (e) { } };
  try {
    await Promise.race([checkStale(), new Promise(function (r) { setTimeout(r, 600); })]);
    if (seq !== _libLoadSeq) return;
    _staleDone();
  } catch (e) {
    if (seq !== _libLoadSeq) return;
    _staleDone();
  }
  /* ⚠ 放在 checkStale 之后：横幅是它整块重写的，先挂就被它擦掉。 */
  libDegradedHint(degraded);
 /* .3：刷库后顺带刷新回收站数据（节流，无角标） */
  try { if (typeof RECYCLE !== 'undefined' && typeof RECYCLE.refresh === 'function') RECYCLE.refresh(); } catch (e) { }
}

