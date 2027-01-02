/* 动画库 —— 左栏「动画」页。
   按用户配置的动画主目录 + 附加目录索引 → 按番分组 → 点一集播放。

   口径：
   · 只扫描用户选定的主目录与附加目录，不做全盘自动扫描。
   · 「看视频有没有带汉化组的信息，有基本上就是了」——判定主依据是字幕组标记。
   · 「操作逻辑和漫画一模一样」—— 所以卡片就是 `.thumbcell` 那一套：
     竖版缩略图 + 书名两行窗口 + 信息行，左上角勾选圈，单击选中、双击打开、
     右键菜单、按住拖过去划选、勾选后底部浮出批量条。
     ⚠ 别自创第二套卡片样式（已排除横条卡）。 */
(function () {
  'use strict';

  /** 遮罩按钮统一「图标 + 文字」，与漫画库 .tchover 同一套（图标在左）。 */
  function iconText(name, label) {
    return (window.ICON && ICON.text) ? ICON.text(name, label, 15) : label;
  }

  /* 委托给 core.js 的全局唯一 Esc 分发器 MHESC。 */
  function escPush(fn, opts) {
    if (window.MHESC && typeof window.MHESC.push === 'function') {
      return window.MHESC.push(fn, opts);
    }
    return function () { };
  }

  /* ======================================================================
 划选—— 按住左键划过去，划到哪选到哪；起手落在已选行上 = 取消模式。
     和动画页 / 漫画 `setupDragSelect` 同一手感，用 pointermove + elementFromPoint。
     ★ 全局只挂一组 window 监听（BRUSH.active 指向当前在拖的那个盒子），
       不然每开一次弹层就多一组 window 监听，永远不会释放。
     选中态由调用方自己给（.sel class / 遮罩），这里不画任何框。 */
  var BRUSH = { active: null };
  function wireBrush(box, itemSel, isOn, setOn, clickToggle) {
    if (!box || box.dataset.brush) return;
    if (clickToggle === undefined) clickToggle = true;
    box.dataset.brush = '1';
    box.addEventListener('pointerdown', function (ev) {
      if (ev.pointerType !== 'mouse' || ev.button !== 0) return;
      /* ⚠ 剧集行本身就是 <button> —— 一律排除 button 会让划选在剧集列表上
 完全不启动（实测）。只排除真正的输入控件和行内链接。 */
      if (ev.target.closest && ev.target.closest('input, a, select, textarea')) return;
      var cell = ev.target.closest(itemSel);
      if (!cell) return;
      BRUSH.active = { box: box, sel: itemSel, isOn: isOn, setOn: setOn,
                       startEl: cell, mode: !isOn(cell),
                       x0: ev.clientX, y0: ev.clientY, moved: false };
    });
    box.addEventListener('click', function (ev) {
      if (box._brushSuppress && Date.now() - box._brushSuppress < 300) {
        box._brushSuppress = 0;
        ev.stopPropagation(); ev.preventDefault();
        return;
      }
      if (!clickToggle) return;   // 只要划选、不要单击选中的盒子（动画卡片网格等）
      var cell = ev.target.closest && ev.target.closest(itemSel);
      if (cell) { ev.stopPropagation(); setOn(cell, !isOn(cell)); }
    }, true);
  }
  window.addEventListener('pointermove', function (ev) {
    var a = BRUSH.active;
    if (!a) return;
    if (!a.moved) {
      if (Math.abs(ev.clientX - a.x0) < 5 && Math.abs(ev.clientY - a.y0) < 5) return;
      a.moved = true;
      a.box.classList.add('dragsel');
      ev.preventDefault();
      /* 起点那一行必须一起算：真实抽段测试里第一次 move 位移为 0 被阈值挡掉，
         不补这一下就会出现「从这行起拖，偏偏这行没选上」。 */
      if (a.isOn(a.startEl) !== a.mode) a.setOn(a.startEl, a.mode);
    }
    var el = document.elementFromPoint(ev.clientX, ev.clientY);
    var cell = el && el.closest ? el.closest(a.sel) : null;
    if (cell && a.box.contains(cell) && a.isOn(cell) !== a.mode) a.setOn(cell, a.mode);
  });
  function brushEnd() {
    var a = BRUSH.active;
    if (!a) return;
    BRUSH.active = null;
    a.box.classList.remove('dragsel');
    if (a.moved) a.box._brushSuppress = Date.now();
  }
  window.addEventListener('pointerup', brushEnd);
  window.addEventListener('pointercancel', brushEnd);
  window.addEventListener('blur', brushEnd);

  var body = document.getElementById('aniBody');
  var sum = document.getElementById('aniSum');
  if (!body) return;

  var DATA = null;
  var BUSY = false;
  var LOADSEQ = 0;
  /* 详情弹层当前实例：补的集下完后要能原地重开一次，让它出现在剧集列表里。 */
 /* 详情弹层现在开着没有、开的是哪一部。把弹层拆去 anime-detail.js，
     这份状态留在本文件 —— pollDl 要按当前详情目录判断「下载完的集是不是它的」。 */
  var DSTATE = { close: null, dir: '' };
  var POLL = 0;
  /* BGM 评分是后台一部部补的（anime_scores.rs）。补的过程中每两秒重拉一次列表，
     角标自己长出来；`SCOREPOLL` 只兜次数，别让它变成一台永动的轮询器。 */
  var SCOREPOLL = 0;
  var SELSET = {};        // dir → true（选择集；和漫画的 SEL 平行，互不干扰）
 /* 视图 / 排序：和书库同两个维度，但偏好独立存 ——
     书库切列表不该把动画页也切走。 */
  var VIEW = 'thumb', SORT = 'recent', SORTDIR = 'desc';
  /* 筛选：'' 全部 / 'todo' 未看完 / 'done' 已看完。下次打开沿用上一次。 */
  var FILTER = '';

  /** 各排序字段的自然默认方向：名称升序，其余降序。 */
  function naturalSortDir(v) { return v === 'name' ? 'asc' : 'desc'; }
  function normSort(v) {
    return (v === 'name' || v === 'count' || v === 'score' || v === 'year') ? v : 'recent';
  }
  function normSortDir(d, v) {
    return (d === 'asc' || d === 'desc') ? d : naturalSortDir(normSort(v));
  }
  function initPrefs() {
    try {
      if (localStorage.getItem('aniView') === 'card') VIEW = 'card';
      SORT = normSort(localStorage.getItem('aniSort'));
      SORTDIR = normSortDir(localStorage.getItem('aniSortDir'), SORT);
      var fv = localStorage.getItem('aniFilter');
      FILTER = (fv === 'todo' || fv === 'done') ? fv : '';
    } catch (e) { /* 隐私模式拿不到 localStorage 就按默认 */ }
  }
  initPrefs();

  /** 当前库的筛选计数（全部 / 未看完 / 已看完），菜单每项右侧实时显示。 */
  function filterCounts() {
    var all = [];
    try {
      if (typeof AC !== 'undefined' && AC && typeof AC.data === 'function') {
        var d = AC.data();
        all = (d && d.series) || [];
      }
    } catch (e) { all = []; }
    var done = 0;
    for (var i = 0; i < all.length; i++) {
      var isD = (typeof AC !== 'undefined' && AC && typeof AC.isDone === 'function')
        ? AC.isDone(all[i]) : !!(all[i] && all[i].done);
      if (isD) done++;
    }
    return { all: all.length, todo: all.length - done, done: done };
  }
  function setOptionHint(sel, val, hint) {
    if (!sel || !sel.options) return;
    for (var i = 0; i < sel.options.length; i++) {
      if (String(sel.options[i].value) === String(val)) {
        if (sel.options[i].setAttribute) sel.options[i].setAttribute('data-hint', String(hint));
        return;
      }
    }
  }

  /** 筛选/排序/方向共用同一 body 过场：固定参数，避免不同路径观感分裂。 */
  function animateBody() {
    var ab = document.getElementById('aniBody');
    if (ab && window.ANIM && ANIM.paneIn) ANIM.paneIn(ab, { axis: 'y', dir: 1 });
  }

  /** 切换筛选并就地重画（不重新请求）。'' = 全部。 */
  function setFilter(f) {
    FILTER = (f === 'todo' || f === 'done') ? f : '';
    try { localStorage.setItem('aniFilter', FILTER); } catch (e) { }
    syncFilterUI();
    render();
    animateBody();
  }

  /** 筛选下拉触发态、菜单计数与非默认弱强调。 */
  function syncFilterUI() {
    var btn = document.getElementById('aniFilter');
    if (btn) btn.classList.toggle('on', !!FILTER);
    var sel = document.getElementById('aniFilterSel');
    if (sel) {
      try { sel.value = FILTER; } catch (e) { }
      if (sel.classList) sel.classList.toggle('is-active', !!FILTER);
      var c = filterCounts();
      setOptionHint(sel, '', c.all);
      setOptionHint(sel, 'todo', c.todo);
      setOptionHint(sel, 'done', c.done);
    }
    if (window.CSELECT && typeof window.CSELECT.sync === 'function') {
      try { window.CSELECT.sync('aniFilterSel'); } catch (e) { }
    }
  }

  /** 排序下拉与方向按钮同步；方向按钮 aria 与图标状态共用 SORTDIR 真源。 */
  function syncSortUI() {
    var sel = document.getElementById('aniSortSel');
    if (sel) {
      try { sel.value = SORT; } catch (e) { }
    }
    var btn = document.getElementById('aniSortDir');
    if (btn) {
      var desc = SORTDIR !== 'asc';
      var dirText = desc ? '降序' : '升序';
      var nextText = desc ? '升序' : '降序';
      btn.setAttribute('data-dir', desc ? 'desc' : 'asc');
      btn.setAttribute('aria-pressed', desc ? 'true' : 'false');
      btn.setAttribute('aria-label', '排序方向：' + dirText + '（点击切换' + nextText + '）');
      btn.title = '当前' + dirText + '，点击切换为' + nextText;
    }
    if (window.CSELECT && typeof window.CSELECT.sync === 'function') {
      try { window.CSELECT.sync('aniSortSel'); } catch (e) { }
    }
  }

  /** 切换排序字段：方向重置为该字段自然默认并持久化。 */
  function setSort(v) {
    SORT = normSort(v);
    SORTDIR = naturalSortDir(SORT);
    try {
      localStorage.setItem('aniSort', SORT);
      localStorage.setItem('aniSortDir', SORTDIR);
    } catch (e) { }
    syncSortUI();
    render();
    animateBody();
  }
  function setSortDir(d) {
    SORTDIR = (d === 'asc' || d === 'desc') ? d : (SORTDIR === 'asc' ? 'desc' : 'asc');
    try { localStorage.setItem('aniSortDir', SORTDIR); } catch (e) { }
    syncSortUI();
    render();
    animateBody();
  }
  function toggleSortDir() { setSortDir(SORTDIR === 'asc' ? 'desc' : 'asc'); }
  /* 搜索页当前搜的词：下载时当「番名」交给后端，自动建同名番目录。 */
  var LAST_SEARCH = '';

  var AC = {
    data: function () { return DATA; },
    lastSearch: function () { return LAST_SEARCH; }, iconText: iconText,
    body: body, DSTATE: DSTATE, SELSET: SELSET,
    byDir: byDir, labelOf: labelOf, normPath: window.normPath, insidePath: insidePath, cssEsc: cssEsc,
    view: function () { return VIEW; }, sort: function () { return SORT; },
    sortDir: function () { return SORTDIR; }, filter: function () { return FILTER; },
    setView: function (v) { VIEW = v === 'card' ? 'card' : 'thumb'; },
    setSort: setSort, setSortDir: setSortDir, toggleSortDir: toggleSortDir,
    sum: sum,
    setFilter: setFilter, syncFilterUI: syncFilterUI, syncSortUI: syncSortUI, startScan: startScan,
    load: load,
    escPush: escPush, wireBrush: wireBrush,
    play: play, playFirst: playFirst,
    openDetail: function (s, o) { return openDetail(s, o); },
    refreshDetail: function () { return refreshDetail(); },
    openFinder: function (q, m) { return openFinder(q, m); },
    onsrcRun: function (u, o, c) { return onsrcRun(u, o, c); },
    onsrcByName: function (n, h, b, o) { return onsrcByName(n, h, b, o); },
    onsrcEmbed: function (h, o, b) { return onsrcEmbed(h, o, b); }
  };
  Object.assign(
    AC,
    window.MHANIME_CARDS(AC),
    window.MHANIME_WATCH(AC),
    window.MHANIME_DL(AC),
    window.MHANIME_CTX(AC)
  );
  var isExtraEp = AC.isExtraEp, seriesDoneKey = AC.seriesDoneKey,
      getManualFinished = AC.getManualFinished, isLocalEpFinished = AC.isLocalEpFinished,
      completionInfo = AC.completionInfo, isDone = AC.isDone,
      applySeriesDoneLocal = AC.applySeriesDoneLocal, toggleSeriesFinished = AC.toggleSeriesFinished,
      setSeriesFinishedBatch = AC.setSeriesFinishedBatch, fmtWatchClock = AC.fmtWatchClock,
      onlineKeyOf = AC.onlineKeyOf, isEpDoneClient = AC.isEpDoneClient,
      normalizeOnlineWatch = AC.normalizeOnlineWatch, getOnlineWatch = AC.getOnlineWatch,
      seriesWatchInfo = AC.seriesWatchInfo, epHtml = AC.epHtml;
  var SITES = AC.SITES, openUrl = AC.openUrl, openSite = AC.openSite,
      safeName = AC.safeName, fillMissing = AC.fillMissing,
      openUpdates = AC.openUpdates, afterDl = AC.afterDl,
      openTorrentPick = AC.openTorrentPick, startWatch = AC.startWatch, pollDl = AC.pollDl;
  var ensureCtx = AC.ensureCtx, paintCtx = AC.paintCtx, showCtx = AC.showCtx,
      hideCtx = AC.hideCtx, reveal = AC.reveal, copyText = AC.copyText,
      blockSeries = AC.blockSeries, purgeSeries = AC.purgeSeries;
  var render = AC.render, setSum = AC.setSum, pendLine = AC.pendLine, pendPct = AC.pendPct,
      scoreBadge = AC.scoreBadge, pruneSel = AC.pruneSel, selCount = AC.selCount;

  /* 番名 → 色相，同一部番每次都是同一个颜色 */
  /** 封面加载失败 → 隔几秒重试（最多 4 次）。后台在补，别一失败就放弃。
      每次重试在 URL 上带 `retry=1`（让后端跳过这张图的负缓存）和 `_r`（绕过
      WebView2 对 404 的记忆）。重试期间容器继续跑灰底扫光，不再一失败就露灰块。 */
  window.aniCoverRetry = function (img) {
    var n = parseInt(img.getAttribute('data-try') || '0', 10);
    var box = img.parentNode;
    /* 在线卡远程封面首次失败且有本地目录时，先回落本地目录封面（不闪破图图标） */
    var fbDir = img.getAttribute('data-fbdir') || '';
    if (fbDir && n === 0 && !img.getAttribute('data-fbused')) {
      img.setAttribute('data-fbused', '1');
      var fbW = parseInt(img.getAttribute('data-w') || '0', 10);
      if (!(fbW > 0)) fbW = 108;
      var fu = '/api/anime/cover?dir=' + encodeURIComponent(fbDir) + '&w=' + fbW;
      img.setAttribute('data-src', fu);
      img.src = fu;
      return;
    }
    if (box) {
      box.classList.remove('ok');
      box.classList.add('wait');
    }
    /* 列表行是 img.skel 自带扫光；卡片是容器 ::after。两种情况都让骨架继续跑。 */
    img.classList.remove('skeldone');
    if (!img.classList.contains('skel') && box && box.classList.contains('librthumb')) {
      img.classList.add('skel');
    }
    if (n >= 4) {
      /* 四次都拿不到 → 留一块空灰底（书库同款 .thumbph），**不摆番名首字**。
         ⚠ 不能用 display:none：列表行的 38×38 缩略位会留一块空白。 */
      if (box) {
        box.classList.remove('wait');
        box.classList.add('fail');
        var ph = window.DedupD1.el('span', 'thumbph imgfail', '重试');
        ph.title = '封面暂时取不到，点一下重试';
        ph.onclick = function () {
          var again = document.createElement('img');
          again.className = 'skel';
          again.setAttribute('data-src', img.getAttribute('data-src') || '');
          again.setAttribute('data-try', '0');
          if (img.getAttribute('data-w')) again.setAttribute('data-w', img.getAttribute('data-w'));
          if (fbDir) again.setAttribute('data-fbdir', fbDir);
          again.alt = '';
          again.onload = function () { again.classList.add('skeldone'); box.classList.add('ok'); };
          again.onerror = function () { aniCoverRetry(again); };
          box.classList.remove('fail');
          box.replaceChild(again, ph);
          var raw = img.getAttribute('data-src') || '';
          again.src = raw
            + (raw.indexOf('?') >= 0 ? '&' : '?')
            + 'retry=1&_r=' + Date.now();
        };
        box.replaceChild(ph, img);
      }
      return;
    }
    img.setAttribute('data-try', String(n + 1));
    /* 预烤小档（m/s）在构建时可能缺文件：首次失败回退主档，别让封面永久空白。 */
    if (n === 0) {
      var tierSrc = img.getAttribute('data-src') || img.getAttribute('src') || '';
      if (/\/prebaked\/covers\/(?:m|s)\//.test(tierSrc)) {
        img.setAttribute('data-src', tierSrc.replace(/\/prebaked\/covers\/(?:m|s)\//, '/prebaked/covers/'));
      }
    }
    var src = img.getAttribute('data-src') || img.getAttribute('src') || '';
    if (!src) return;
    /* 有些调用方（搜索卡片）只给了 src，没有 data-src。把第一次的原 URL 记下来，
       否则每轮重试都把上一轮的 `_r` 叠进去，URL 越来越长。 */
    if (!img.getAttribute('data-src')) img.setAttribute('data-src', src);
    setTimeout(function () {
      /* 节点已被重绘移除，或图片已被离屏释放（存在 data-rel-src / src 为空）：
         不再回写 src，避免与离屏释放打架成刷新循环。 */
      if (!img.isConnected) return;
      if (img.getAttribute('data-rel-src') || !img.getAttribute('src')) return;
      img.src = src
        + (src.indexOf('?') >= 0 ? '&' : '?')
        + 'retry=1&_r=' + Date.now();
    }, 3000 * (n + 1));
  };

  function labelOf(ep) {
    if (ep.s && ep.e) return 'S' + pad(ep.s) + 'E' + pad(ep.e);
    if (ep.e) return '第 ' + ep.e + ' 集';
 /*：文件名里没集数就如实说，别拿「—」充数（已排除了这种占位符）。 */
    return '集数未标';
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }

  /* 路径比较统一走全站唯一实现 window.normPath（lib-dom.js），不再本地留副本。 */
  function insidePath(p, dir) {
    p = window.normPath(p); dir = window.normPath(dir);
    return !!dir && (p === dir || p.indexOf(dir + '/') === 0);
  }

  function byDir(dir) {
    return (DATA && DATA.series || []).filter(function (x) { return x.dir === dir; })[0];
  }


  function fail(e) {
    setSum('读取失败', true);
    body.innerHTML = window.MHUI.empty({
      state: 'error',
      icon: 'info',
      title: '列不出动画',
      desc: (e && e.message) || e,
      action: { label: '重试', cls: 'ghost small', attrs: 'data-ani="scan"' }
    });
  }

  function stopPoll() {
    if (POLL) { clearTimeout(POLL); POLL = 0; }
  }

  function load(force) {
    if (BUSY && !force) return Promise.resolve(false);
    BUSY = true;
    var myseq = ++LOADSEQ;
    stopPoll();
    return api('/api/anime/list').then(function (d) {
      if (myseq !== LOADSEQ) return true;
      DATA = d;
      /* 数据一到就把底栏路径刷成服务端实际主目录；用户手输的新路径会被
         DOCK_PATH 保住，不会因为一次轮询被盖回去。 */
      if (typeof syncDockForTab === 'function'
          && typeof currentTab === 'function' && currentTab() === 'anime') {
        syncDockForTab('anime', '', false);
      }
      pruneSel();
      render();
      stopPoll();
      if (d && d.scanning) { POLL = setTimeout(function () { load(); }, 900); return true; }
      /* 评分还在后台补：隔两秒再拉一次，角标自己长出来（最多 8 次）；
         补完了把计数清零，下次进动画页重新算。 */
      var sc = d && d.scores;
      if (sc && (sc.busy || Number(sc.pending || 0) > 0)) {
        if (SCOREPOLL < 8) { SCOREPOLL += 1; POLL = setTimeout(function () { load(); }, 2000); }
      } else {
        SCOREPOLL = 0;
      }
      return true;
    }).catch(function (e) {
      if (myseq !== LOADSEQ) return false;
      fail(e);
      return false;
    }).then(function (v) { if (myseq === LOADSEQ) BUSY = false; return v; });
  }

  /** 列表重载的别名。
      为什么需要：在线看那一页（onsrcRun）里也有一个 `load(sid, title)`，
      在那个作用域里直接写 `load()` 会把**面板**重新加载一遍（sid=undefined），
 而不是刷列表。存完卡要刷列表，只能用这个名字。 */
  function reloadList() { return load(); }

  function startScan(why) {
    if (DATA && DATA.scanning) return Promise.resolve(false);
    if (DATA) DATA.scanning = true;
    render();
    function scanFail(e) {
      if (DATA) DATA.scanning = false;
      render();
      toast('扫描没起来：' + ((e && e.message) || e || '未知原因'), 6000, true);
      return false;
    }
    return post('/api/anime/scan', { why: why || '用户点刷新' })
      .then(function (res) {
        if (res && res.ok === false) {
          throw new Error(res.error || res.message || '扫描接口返回失败');
        }
        return load();
      })
      .then(function (loaded) {
        if (loaded === false) {
          /* 列表刷新失败：load() 已把错误空态画在 #aniBody，这里只解除扫描锁并提示。 */
          if (DATA) DATA.scanning = false;
          toast('扫描没起来：读取动画列表失败', 6000, true);
          return false;
        }
        return true;
      })
      .catch(scanFail);
  }


  /* ---------------------------------------------------------------- 集数面板 */
  /* 本地剧集行的播放键：和在线看共用同一颗三角图标（见 07-flows 的 .epplay）。
     以前这里是一行「播放」文字，在线那边是 .afwchip 文字按钮，两边各长各的。
     「这个在线图标我要求过符合软件前端风格……看起来得像是个
     中空的三角形状，而且比较圆润」—— 实心三角换成**描边 + 圆角**的空心三角。
     又指出「不够圆润、视觉上偏移」：路径挪进 icons.js 的
     `play`（24 格、按面积重心居中、半径 3.2），本地/在线/播放器三处共用一份，
     不再各写一段 SVG 字符串。 */
 /* ---------------- 在线看（AGE 动漫源站 ·) ----------------
 （P2 拆文件第一刀）：这一整块（约 990 行）搬去 web/anime-onsrc.js。
     面板只跟本文件要四样东西 —— Esc 栈（escPush）、存库后刷列表（reloadList）、
     猜下一集要读的 DATA、外加几个全局工具；其余状态它自己带着走。
     下面四个别名就是原来的函数名，调用点一行都没改。 */
  var ONSRC = window.MHANIME_ONSRC({
    esc: esc, escAttr: escAttr, api: api, post: post,
    toast: toast, appConfirm: appConfirm, MHMOTION: MHMOTION,
    escPush: escPush, reloadList: reloadList, wireBrush: wireBrush,
    data: function () { return DATA; }
  });
  var onsrcRun = ONSRC.onsrcRun;
  var onsrcByName = ONSRC.onsrcByName;
  var onsrcEmbed = ONSRC.onsrcEmbed;
  var onsrcTweenScroll = ONSRC.onsrcTweenScroll;
  var onsrcSkeleton = ONSRC.onsrcSkeleton;
  var onsrcScrollToHost = ONSRC.onsrcScrollToHost;
  var onsrcSrcLabel = ONSRC.srcLabelOf;

 /* ---------------- 搜索页（拆去 anime-finder.js） ----------------
     整个弹层（搜索栏 + 季度追番 + 四张榜 + 结果筛选/翻页）都在那边；
     本文件只留一个入口，卡片/右键/详情都照旧调 openFinder()。 */
  var openFinder = window.MHANIME_FINDER({
    esc: esc, escAttr: escAttr, api: api, post: post, toast: toast,
    MHMOTION: MHMOTION, escPush: escPush, render: render, SITES: SITES,
    openTorrentPick: openTorrentPick,
    openSite: openSite, openUrl: openUrl, copyText: copyText,
    onsrcByName: onsrcByName, onsrcEmbed: onsrcEmbed, onsrcSkeleton: onsrcSkeleton,
    data: function () { return DATA; },
    setLast: function (q) { LAST_SEARCH = q; }
  }).openFinder;
 /* ---------------- 详情弹层（拆去 anime-detail.js） ----------------
     双击 / 右键「详情」打开的那张居中卡片整块搬走了；本文件只留一个入口。
     共享的只有 DSTATE（开着没有、开的是哪一部），pollDl 和弹层都读写它。 */
  var DETAIL = window.MHANIME_DETAIL({
    esc: esc, api: api, post: post, toast: toast, appConfirm: appConfirm,
    MHMOTION: MHMOTION, escPush: escPush, state: DSTATE,
    epHtml: epHtml, seriesWatchInfo: seriesWatchInfo, pendLine: pendLine, scoreBadge: scoreBadge, dayStr: dayStr,
    completionInfo: completionInfo, toggleSeriesFinished: toggleSeriesFinished,
    fillMissing: fillMissing, openSite: openSite, openFinder: openFinder,
    reveal: reveal, play: play, load: load, wireBrush: wireBrush, SITES: SITES,
    onsrcByName: onsrcByName, onsrcTweenScroll: onsrcTweenScroll,
    onsrcSkeleton: onsrcSkeleton, onsrcScrollToHost: onsrcScrollToHost,
    onsrcSrcLabel: onsrcSrcLabel,
    removeLocalAnime: ONSRC.removeLocalAnime,
    data: function () { return DATA; },
    setData: function (d) { DATA = d; },
    render: function () { render(); }
  });
  var openDetail = DETAIL.openDetail;
  /* 补集下完要原地重开详情 —— 弹层自己的状态在那边，刷新也归它管 */
  var refreshDetail = DETAIL.refreshDetail;
  /* 列表悬停 / idle 预热的出口（events.js 通过 AC.prewarm 调用）。 */
  AC.prewarm = DETAIL.prewarm;


  /** 时间戳（秒）→ 「2026-11-14」。拿不到就返回空串，不编日期。 */
  function dayStr(ts) {
    var n = Number(ts);
    if (!n) return '';
    var d = new Date(n * 1000);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  var playing = {};

  /* 这一集标成"看过"（不清除同番其他已看集的标记），并立刻广播进度事件刷新左栏与详情页。 */
  function markSeen(row, path) {
    var now = new Date().toISOString();
    if (row) row.classList.add('seen');
    if (DATA) {
      DATA.seen = DATA.seen || {};
      DATA.seen[path] = now;
    }
    try {
      window.dispatchEvent(new CustomEvent('mh:anime-progress', {
        detail: { path: path, at: now }
      }));
    } catch (e) { }
    if (window.MHRESUME && typeof MHRESUME.reload === 'function') MHRESUME.reload();
  }

  window.addEventListener('mh:anime-progress', function (ev) {
    var d = ev && ev.detail;
    if (!d || !DATA) return;
    var at = d.at || new Date().toISOString();
    if (d.path) {
      DATA.seen = DATA.seen || {};
      DATA.seen[d.path] = at;
      if (typeof d.pos === 'number' || typeof d.done === 'boolean') {
        DATA.watch = DATA.watch || {};
        var prev = DATA.watch[d.path] || {};
        var prevPos = Math.max(0, Number(prev.pos) || 0);
        var prevDur = Math.max(0, Number(prev.duration) || 0);
        var inPos = typeof d.pos === 'number' ? Math.max(0, d.pos) : prevPos;
        var inDur = (typeof d.duration === 'number' && d.duration > 0) ? d.duration : prevDur;
        var finalPos = Math.max(prevPos, inPos);
        var finalDone = !!prev.done || !!d.done || isEpDoneClient(finalPos, inDur);
        DATA.watch[d.path] = {
          pos: finalPos,
          duration: inDur,
          done: finalDone,
          at: at
        };
      }
    } else if (d.name && d.ep > 0) {
      DATA.onlineWatch = DATA.onlineWatch || {};
      var key = String(d.key || '').trim() || onlineKeyOf(d.name);
      var rec = DATA.onlineWatch[key] || getOnlineWatch(d.name) || { eps: {} };
      rec.eps = rec.eps || {};
      var epNo = Number(d.ep);
      var prevEp = rec.eps[String(epNo)] || {};
      var epDur = (Number(d.duration) > 0) ? Number(d.duration) : Math.max(0, Number(prevEp.duration) || 0);
      var epPos = Math.max(Math.max(0, Number(prevEp.pos) || 0), Math.max(0, Number(d.pos) || 0));
      var epDone = !!prevEp.done || !!d.done || isEpDoneClient(epPos, epDur);
      rec.eps[String(epNo)] = { pos: epPos, duration: epDur, done: epDone, at: at };
      rec.name = d.name;
      rec.at = at;
      if (Number(d.count) > 0) rec.count = Number(d.count);
      ['cover', 'sid', 'source', 'year', 'subject', 'kind', 'status', 'desc', 'dir'].forEach(function (fk) {
        if (d[fk]) rec[fk] = d[fk];
      });
      normalizeOnlineWatch(rec);
      if (Number(d.maxEp) > Number(rec.ep || 0)) {
        rec.ep = Number(d.maxEp);
        rec.label = d.maxLabel || ('第 ' + rec.ep + ' 集');
        rec.pos = Math.max(0, Number(d.maxPos) || 0);
        rec.duration = Math.max(0, Number(d.maxDuration) || 0);
        rec.done = !!d.maxDone;
      } else if (Number(d.maxEp) > 0 && Number(d.maxEp) === Number(rec.ep || 0)) {
        rec.pos = Math.max(Number(rec.pos) || 0, Math.max(0, Number(d.maxPos) || 0));
        if (Number(d.maxDuration) > 0) rec.duration = Number(d.maxDuration);
        rec.done = !!rec.done || !!d.maxDone;
      }
      DATA.onlineWatch[key] = rec;
    }
  });

  function playInBrowser(path, row, start) {
    playing[path] = 1;
    if (row) row.classList.add('busy');
    post('/api/anime/open', { path: path, start: Number(start) || 0 }).then(function (r) {
      delete playing[path];
      if (row) row.classList.remove('busy');
      if (!r || !r.ok || !r.url) {
        toast('打不开：' + ((r && r.error) || '未知原因'), 6000);
        return;
      }
      var w = window.open(r.url, '_blank');
      if (!w) {
        toast('浏览器拦下了新标签：允许弹窗后重试', 6000);
        return;
      }
      markSeen(row, path);
    }).catch(function (e) {
      delete playing[path];
      if (row) row.classList.remove('busy');
      toast('打不开：' + ((e && e.message) || e), 6000);
    });
  }

  /* 播放：先让播放器面板就位，再把地址与续播起点交给后端；连点换集用 playSeq 丢弃旧响应。 */
  var PLAY_SEQ = 0;
  function play(path, row, start) {
    if (!path) return;
    var hasEmbedded = !!(window.MHPLAYER && window.manganest && window.manganest.api);
    if (window.MH_WEB && !hasEmbedded) {
      if (playing[path]) return;
      playInBrowser(path, row, start);
      return;
    }
    var mySeq = ++PLAY_SEQ;
    if (row) row.classList.add('busy');
    var dock = window.MHPLAYER;
    if (dock && dock.setOnsrc) dock.setOnsrc(null);
    if (dock && dock.clearFail) dock.clearFail();
    (dock ? dock.ensure() : Promise.resolve()).then(function () {
      if (mySeq !== PLAY_SEQ) return null;
      if (dock && dock.setOnsrc) dock.setOnsrc(null);
      if (dock && dock.clearFail) dock.clearFail();
      return post('/api/anime/open', { path: path, start: Number(start) || 0 });
    }).then(function (r) {
      if (row) row.classList.remove('busy');
      if (!r || mySeq !== PLAY_SEQ) return;
      if (!r.ok) {
        var why = '打不开：' + ((r && r.error) || '未知原因')
          + (r && r.needPlayer ? ' · 本机没找到播放器，可在设置里指定 mpv / VLC 路径' : '');
        if (dock && dock.isOpen()) dock.say(why, 6000);
        else toast(why);
        return;
      }
      if (dock && dock.kickTick) dock.kickTick();
      if (r.embedded !== true) toast('已交给 ' + (r.used || '系统默认播放器') + '：' + (r.name || '') + '（外部播放，不计进度）');
      /* PL-08（04:528）：只有内嵌播放器才有进度上报；外置分支不写 seen/watch。 */
      if (r.embedded === true) markSeen(row, path);
    }).catch(function (e) {
      if (row) row.classList.remove('busy');
      if (mySeq !== PLAY_SEQ) return;
      toast('没打开：' + ((e && e.message) || e));
    });
  }

  /* 遮罩「立即播放」：本地有第一集就直放；没有就进详情页并自动走在线第一集。 */
  function playFirst(s) {
    var first = (s.eps && s.eps[0] && s.eps[0].path) || '';
    /* 本地有片也先开详情页，再在详情页里自动播第一集：
       这样播放器会停靠到左侧详情卡，而不是 DOM 里没有宿主时另起独立播放器窗口。 */
    openDetail(s, { autoPlay: true, autoLocal: first || '' });
  }

  function cssEsc(v) { return String(v).replace(/["\\]/g, '\\$&'); }


  Object.assign(AC, window.MHANIME_EVENTS(AC));
  var resumeOnline = AC.resumeOnline, openSeries = AC.openSeries, checkAndFill = AC.checkAndFill,
      openBangumi = AC.openBangumi, findSeriesForResume = AC.findSeriesForResume,
      syncSwitches = AC.syncSwitches;

  /* 切页钩子（core/nav.js）需要调用 AC.wireAniMarquee 幂等重挂单实例 MARQUEE */
  window.AC = AC;

  window.MHANIME = {
    reload: load,
    selCount: selCount,
    scan: startScan,
    resumeOnline: resumeOnline,
    openSeries: openSeries,
    checkAndFill: checkAndFill,
    openBangumi: openBangumi,
    revealDir: reveal,
    findSeries: findSeriesForResume,
    info: function () {
      if (!DATA) return null;
      return {
        root: DATA.root || '',
        sources: (DATA.sources && DATA.sources.length) ? DATA.sources.length : 0,
        series: (DATA.series && DATA.series.length) ? DATA.series.length : 0,
        scanning: !!DATA.scanning
      };
    }
  };


  syncSwitches();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncSwitches);
  }
})();
