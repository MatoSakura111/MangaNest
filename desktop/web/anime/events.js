/** 动画库子模块：events.js（从 anime.js 拆分）：事件绑定、筛选/每日追更与继续观看入口。 */
window.MHANIME_EVENTS = function (AC) {
  'use strict';
  var body = AC.body;
  var lastClick = null;   // {dir, was, at} —— Shift 范围选择的锚点
  var clickT = 0;         // 单击延迟定时器（等一下看是不是双击）

  /* ---------------------------------------------------------------- 事件 */
  body.addEventListener('click', function (ev) {
    var maskBtn = ev.target.closest && ev.target.closest('[data-aniact]');
    if (maskBtn) {
      ev.stopPropagation();
      var mdir = maskBtn.getAttribute('data-dir');
      var ms = AC.byDir(mdir);
      if (!ms) return;
      var mact = maskBtn.getAttribute('data-aniact');
      if (mact === 'more') {
        var mr = maskBtn.getBoundingClientRect();
        AC.showCtx(mr.right - 4, mr.bottom + 4, mdir);
      } else if (mact === 'detail') {
        AC.openDetail(ms);
      } else if (mact === 'play') {
        AC.playFirst(ms);
      }
      return;
    }
    if (ev.target.closest('input, a')) return;        // 勾选框自己那条路
    var act = ev.target.closest && ev.target.closest('[data-ani]');
    if (act) {
      var ania = act.getAttribute('data-ani');
      if (ania === 'pick') {
        if (typeof browseFolder === 'function') browseFolder();
        else AC.startScan();
      } else if (ania === 'scan') AC.startScan();
      else if (ania === 'find') {
        var fb = document.getElementById('aniFind');
        if (fb) fb.click();
      } else if (ania === 'clearfilter') AC.setFilter('');
      return;
    }
    var cell = ev.target.closest && ev.target.closest('[data-dir]');
    if (!cell || !AC.data()) return;
    /* 单击 = 勾选切换（和漫画库一模一样）；Shift = 从这里到刚才那本全选。 */
    var dir = cell.getAttribute('data-dir');
    var was = !!AC.SELSET[dir];
    if (ev.shiftKey && lastClick && AC.byDir(lastClick.dir)) {
      rangeTo(lastClick.dir, dir);
      AC.syncSelUI();
      return;
    }
 /* ★ （「双击依旧在第一次会有勾选」）：
       以前单击立刻 toggle，双击的第二下才回滚 —— 中间那一下勾选框已经亮了，
       看得见。现在**延迟再勾**：如果期间来了第二下（dblclick），把定时器取消，
       一次都不勾。这是浏览器区分单击/双击的标准做法，代价是单击慢一点点。
 （「对了改150ms」）：200 → 150。
 （「怎么感觉150ms居然有点快？改185ms吧」）：150 → 185，他的体感值，
       别再自己调 —— 单击手感就靠这一个数。
       ⚠ 185ms 只是"快到能算双击"的下限，不是所有人的双击间隔。手速一般的
 两下差 200~300ms，第一下照样先勾上 —— 这就是 他说的「双击动画
       退出来发现居然勾选上了」。所以 `lastClick` 要记 `was`，双击时再兜一层撤销。 */
    clearTimeout(clickT);
    clickT = setTimeout(function () {
      AC.setSel(dir, !was);
      lastClick = { dir: dir, was: was, at: Date.now() };
      AC.syncSelUI();
    }, 185);
  });

  /* 双击 = 进详情页（漫画库双击进阅读器；动画对应的是"看这一部是什么"）。
     ⚠ 别换成右侧抽屉： 说的「我不要侧边栏而是详情页」。 */
  body.addEventListener('dblclick', function (ev) {
    if (ev.target.closest('input, a, button')) return;
    var cell = ev.target.closest && ev.target.closest('[data-dir]');
    if (!cell || !AC.data()) return;
    ev.preventDefault();
    var dir = cell.getAttribute('data-dir');
    /* 把"第一下导致的延迟勾选"取消掉 —— 单击是延迟 150ms 才执行的，
       双击时它还没跑，这里清掉就一次都不会勾。 */
    clearTimeout(clickT);
    /* 兜底：定时器已经跑过（间隔 >150ms）就撤销那一下 —— 恢复成"点之前"的样子。
       详情页盖在上面，看不见中间闪的那一下；关掉回来是干净的。
       600ms 是系统双击阈值的量级，超过它就不认，免得撤掉几百年前的单击。 */
    if (lastClick && lastClick.dir === dir && Date.now() - lastClick.at < 600) {
      AC.setSel(dir, !!lastClick.was);
      AC.syncSelUI();
      lastClick = null;
    }
    var s = AC.byDir(dir);
    if (s) AC.openDetail(s);
  });

  body.addEventListener('contextmenu', function (ev) {
    var cell = ev.target.closest && ev.target.closest('[data-dir]');
    if (!cell) return;
    ev.preventDefault();
    AC.showCtx(ev.clientX, ev.clientY, cell.getAttribute('data-dir'));
  });

  /* 勾选框：和漫画库一样走 capture，避免冒泡里再触发一次单击切换 */
  body.addEventListener('click', function (ev) {
    var cb = ev.target.closest && ev.target.closest('input[data-asel]');
    if (!cb) return;
    ev.stopPropagation();
    var cell = cb.closest('.anicell');
    if (!cell) return;
    AC.setSel(cell.getAttribute('data-dir'), cb.checked);
    AC.syncSelUI();
  }, true);

  function rangeTo(a, b) {
    var list = (typeof AC.visibleSeries === 'function')
      ? AC.visibleSeries() : ((AC.data() && AC.data().series) || []);
    var ia = -1, ib = -1;
    list.forEach(function (s, i) {
      if (s.dir === a) ia = i;
      if (s.dir === b) ib = i;
    });
    if (ia < 0 || ib < 0) return;
    var lo = Math.min(ia, ib), hi = Math.max(ia, ib);
    for (var i = lo; i <= hi; i++) AC.setSel(list[i].dir, true);
  }

  /* 框选：**直接复用漫画库那一套**（marquee.js 的 window.MARQUEE，挂在同一个 #aniBody）。
     以前这里是自造的一套"按住左键划过去"：只能从卡片上起笔、列表视图 `.librow`
     根本划不到、空白处不起作用 —— 和漫画库是两套手感。现在同一份引擎、同一份规则：
     起点卡为锚点、矩形碰到即处理、空白起笔取最近卡、带边缘自动滚动、拖完吞 click。
     选中真相仍是 AC.SELSET，DOM 只是投影（漫画库 SEL 是唯一真相，同一口径）。 */
  function wireAniMarquee() {
    if (!window.MARQUEE || !window.MARQUEE.attach) return;
    var pending = [], pendT = 0;

    /* 拖动中的预览按 90ms 节流落进 AC.SELSET（漫画库同样节流：写一次会同步外围 chrome） */
    function flush() {
      pendT = 0;
      var list = pending; pending = [];
      for (var i = 0; i < list.length; i++) {
        var d = list[i].el.getAttribute('data-dir');
        if (!d) continue;
        if (list[i].on) AC.SELSET[d] = true; else delete AC.SELSET[d];
      }
      AC.syncSelUI();
    }

    window.MARQUEE.attach(body, '.anicell, .librow', {
      /* 起点判定只读 DOM 的 .sel：拖动中 AC.SELSET 会被预览写动，读它会判错取消模式 */
      isOn: function (el) { return el.classList.contains('sel'); },
      set: function (el, on) {
        el.classList.toggle('sel', on);
        var cb = el.querySelector('input[data-asel]');
        if (cb) cb.checked = on;
        if (!el.getAttribute('data-dir')) return;
        pending.push({ el: el, on: on });
        if (!pendT) pendT = setTimeout(flush, 90);
      },
      /* 松手收尾：清掉还没落地的预览，再按拖动结果一次性写进 AC.SELSET。
         只认 list、不读 DOM —— 否则"松手少几部"。 */
      commit: function (list) {
        if (pendT) { clearTimeout(pendT); pendT = 0; }
        pending = [];
        (list || []).forEach(function (it) {
          var d = it.el.getAttribute('data-dir');
          if (!d) return;
          if (it.on) AC.SELSET[d] = true; else delete AC.SELSET[d];
        });
        AC.syncSelUI();
      }
    });
  }
  /* 挂载只归当前活动页：切页由 core/nav.js 的 gotoTab 统一重挂，启动时不再无条件抢占单实例。 */
  function currentTabName() {
    try {
      var b = document.body;
      if (!b) return '';
      return (b.dataset && b.dataset.tab) || (b.getAttribute && b.getAttribute('data-tab')) || '';
    } catch (e) { return ''; }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (currentTabName() === 'anime') wireAniMarquee();
    });
  } else if (currentTabName() === 'anime') wireAniMarquee();

  /* 底部批量条 */
  var bar = document.getElementById('aniBatchActs');
  if (bar) {
    bar.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-aniop]');
      if (!b) return;
      var op = b.getAttribute('data-aniop');
      var dirs = AC.selDirs();
      if (op === 'all') {
        var vis = (typeof AC.visibleSeries === 'function')
          ? AC.visibleSeries() : ((AC.data() && AC.data().series) || []);
        var onMap = {};
        dirs.forEach(function (d) { onMap[d] = 1; });
        var allOn = vis.length > 0 && vis.every(function (s) { return !!onMap[s.dir]; });
        if (allOn) AC.clearSel();
        else { vis.forEach(function (s) { AC.setSel(s.dir, true); }); AC.syncSelUI(); }
      } else if (op === 'clear') {
        AC.clearSel();
      } else if (op === 'block') {
        if (!dirs.length) return;
        var n = dirs.length;
        dirs.forEach(function (d) { AC.blockSeries(d, null); });
        AC.clearSel();
        toast('已排除 ' + n + ' 个目录，以后不再扫这些目录');
      } else if (op === 'finishToggle') {
        if (!dirs.length) return;
        var allDone = dirs.every(function (d) {
          var s = AC.byDir ? AC.byDir(d) : null;
          if (!s) return false;
          var ci = AC.completionInfo ? (AC.completionInfo(s) || {}) : null;
          return ci ? !!ci.done : !!(AC.isDone && AC.isDone(s));
        });
        var targetDone = !allDone;
        var finBtn = document.getElementById('aniFinishToggle') || b;
        if (finBtn) finBtn.disabled = true;
        var p = Promise.resolve(AC.setSeriesFinishedBatch(dirs, targetDone));
        AC.clearSel();
        var finish = function () {
          if (finBtn) finBtn.disabled = false;
          if (AC.syncSelUI) AC.syncSelUI();
        };
        p.then(finish, finish);
      }
    });
  }

  /** 「删除」：先从界面拿掉（人要的是即时反馈），再落盘。
      失败就重新拉一次让它回来 —— 不能让它安静地消失又下次冒出来。 */
  /** 视图/排序分段控件：点击当帧更新选中态与滑块，再走统一 paneIn 过场。 */
  function bindSegPref(sw, attr, key, setter, getter) {
    if (!sw) return;
    sw.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('button[' + attr + ']');
      if (!b) return;
      var v = b.getAttribute(attr);
      setter(v);
      try { localStorage.setItem(key, getter()); } catch (e) { /* 存不上不影响 */ }
      Array.prototype.forEach.call(sw.querySelectorAll('button[' + attr + ']'), function (x) {
        x.classList.toggle('on', x.getAttribute(attr) === getter());
      });
      try { if (window.SEG && window.SEG.sync) window.SEG.sync(sw); } catch (e) { /* 单页调试 */ }
      AC.render();
      if (window.ANIM && ANIM.paneIn) ANIM.paneIn(body, { axis: 'y', dir: 1 });
    });
  }
  bindSegPref(document.getElementById('aniViewSw'), 'data-aview', 'aniView',
    function (v) { AC.setView(v === 'card' ? 'card' : 'thumb'); }, AC.view);
  bindSegPref(document.getElementById('aniSortSw'), 'data-asort', 'aniSort',
    function (v) { AC.setSort((v === 'name' || v === 'count') ? v : 'recent'); }, AC.sort);

  /** 把两个 `.seg` 的选中态摆到存下来的偏好上（`SEG` 会在点击时自己移 thumb，
      但首次渲染时节点是静态的，得手动对一次）。 */
  function syncSwitches() {
    [['aniViewSw', 'data-aview', AC.view() === 'card' ? 'card' : 'thumb'],
     ['aniSortSw', 'data-asort', AC.sort()]].forEach(function (t) {
      var box = document.getElementById(t[0]);
      if (!box) return;
      Array.prototype.forEach.call(box.querySelectorAll('button[' + t[1] + ']'), function (b) {
        b.classList.toggle('on', b.getAttribute(t[1]) === t[2]);
      });
      try { if (window.SEG && window.SEG.sync) window.SEG.sync(box); } catch (e) { /* 单页调试 */ }
    });
  }

  /* ---------------------------------------------------------------- 每日追更检查
     「每天首次进入动画页时后台自动检测启动追更的静默功能，
     完成后在状态条提供是否加入的提示」。检查一天只跑一次（后端落盘），
     前端只负责"进动画页时问一次 + 把结果摆到状态条"。 */
  var DAY = { done: false, tries: 0 };

  function noticeText(items) {
    var eps = items.reduce(function (n, x) {
      return n + ((x.missing || []).length || 0);
    }, 0);
    if (items.length === 1) {
      return esc(items[0].name) + ' 有 ' + eps + ' 集更新';
    }
    return esc(items[0].name) + ' 等 ' + items.length + ' 部有更新 · 共 ' + eps + ' 集';
  }

  function showNotice(r) {
    var box = document.getElementById('aniNotice');
    if (!box) return;
    var items = (r && r.items) || [];
    if (!items.length || (r && r.dismissed)) {
      box.hidden = true; box.innerHTML = '';
      return;
    }
    box.innerHTML = '<span class="sbn-t">' + noticeText(items) + '</span>'
      + '<button class="mini" type="button" data-anotice="join">加入</button>'
      + '<button class="mini ghost" type="button" data-anotice="skip">忽略</button>';
    box.hidden = false;
  }

  function dailyCheck() {
    if (DAY.done) return;
    /* 索引还没建好时先别查：season_updates 读的是 anime_index.json，
       空索引会让这一天的缓存变成"没有更新"，以后都不再查了。 */
    if (AC.data() && (AC.data().scanning || AC.data().age < 0) && DAY.tries < 20) {
      DAY.tries++;
      setTimeout(function () { DAY.done = false; dailyCheck(); }, 3000);
      return;
    }
    DAY.done = true;
    api('/api/anime/updates').then(function (r) {
      if (r && r.ok && (r.items || []).length) showNotice(r);
    }).catch(function () { /* 静默：查不到就不打扰，明天再试 */ });
  }

  var NOTICE = document.getElementById('aniNotice');
  if (NOTICE) {
    NOTICE.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-anotice]');
      if (!b) return;
      var act = b.getAttribute('data-anotice');
      NOTICE.hidden = true;
      if (act === 'join') AC.openUpdates();
      else if (act === 'skip') post('/api/anime/updates/dismiss', {}).catch(function () {});
    });
  }

  var lastTab = '';
  /* ---------------- 详情预热（列表悬停 + 首屏可见卡片 idle 预热） ----------------
     全部单委托、零内存泄漏：只在总容器 body 上挂一次 pointerover；不每卡挂监听。 */
  var prewarm = (typeof AC.prewarm === 'function') ? AC.prewarm : null;
  if (prewarm && body && body.addEventListener) {
    var hoverT = 0, hoverDir = '';
    var clearHover = function () { if (hoverT) { clearTimeout(hoverT); hoverT = 0; } };
    body.addEventListener('pointerover', function (ev) {
      try {
        if (document.hidden) return;
        var cell = ev.target && ev.target.closest && ev.target.closest('[data-dir]');
        if (!cell) { clearHover(); hoverDir = ''; return; }
        var rel = ev.relatedTarget;
        if (rel && cell.contains && cell.contains(rel)) return;   // 卡片内子元素来回，忽略
        var dir = cell.getAttribute('data-dir');
        if (!dir || dir === hoverDir) return;
        hoverDir = dir;
        clearHover();
        hoverT = setTimeout(function () {
          hoverT = 0;
          if (document.hidden) return;
          var s = AC && AC.byDir && AC.byDir(dir);
          if (s) { try { prewarm(s, 'hover'); } catch (e) { } }
        }, 120);
        if (hoverT && hoverT.unref) hoverT.unref();
      } catch (e) { /* 预热不打扰交互 */ }
    });
    body.addEventListener('pointerleave', function () { clearHover(); hoverDir = ''; });
  }
  /* 首次渲染完成后：idle 时串行预热首屏最多 12 张可见卡的封面 + aired（间隔 ≥250ms），
     一次性 guard 防重复 load 叠加多条预热线；页面隐藏即停。 */
  var idleWarmed = false;
  function idlePrewarmVisible() {
    if (idleWarmed || !prewarm) return;
    if (document.hidden) return;
    var cards = body.querySelectorAll ? body.querySelectorAll('.anicell[data-dir], .librow[data-dir]') : [];
    var dirs = [];
    for (var i = 0; i < cards.length && dirs.length < 12; i++) {
      var d = cards[i].getAttribute && cards[i].getAttribute('data-dir');
      if (d) dirs.push(d);
    }
    if (!dirs.length) return;
    idleWarmed = true;
    var idx = 0;
    var step = function () {
      if (document.hidden) return;
      if (idx >= dirs.length) return;
      var dd = dirs[idx++];
      var s = AC && AC.byDir && AC.byDir(dd);
      if (s) { try { prewarm(s, 'idle'); } catch (e) { } }
      var t = setTimeout(step, 250);
      if (t && t.unref) t.unref();
    };
    if (typeof window !== 'undefined' && window.requestIdleCallback) {
      window.requestIdleCallback(step, { timeout: 3000 });
    } else {
      var rt = setTimeout(step, 800);
      if (rt && rt.unref) rt.unref();
    }
  }
  function onTab() {
    var t = (document.body && document.body.getAttribute('data-tab')) || '';
    if (t === 'anime' && lastTab !== 'anime') {
      if (!AC.data()) AC.load();
      setTimeout(dailyCheck, 400);
      setTimeout(idlePrewarmVisible, 900);
    }
    lastTab = t;
  }
  window.addEventListener('mh:tabchange', onTab);
  onTab();

  var findBtn = document.getElementById('aniFind');
  if (findBtn) findBtn.addEventListener('click', function () { AC.openFinder(''); });
  /** 动画库「更多」：追更 / 重新扫描 / 观看历史。 */
  function openAnimeMore() {
    if (typeof PANEL === 'undefined') return;
    var n = AC.selCount();
    PANEL.open('animemore', {
      title: '更多',
      badge: n ? ('已选 ' + n + ' 部') : '',
      html: '<div class="anmlist">'
        + '<div class="anmgt">库</div>'
        + '<button class="anmrow" data-am="update" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('download', 17) : '') + '</span>'
        + '<b>追更</b><span class="anmarr">' + (window.ICON ? ICON.svg('chevron-right', 16) : '') + '</span></button>'
        + '<button class="anmrow" data-am="scan" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('refresh', 17) : '') + '</span>'
        + '<b>重新扫描</b><span class="anmarr">' + (window.ICON ? ICON.svg('chevron-right', 16) : '') + '</span></button>'
        + '<div class="anmgt">统计</div>'
        + '<button class="anmrow" data-am="stats" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('clock', 17) : '') + '</span>'
        + '<b>观看统计</b><span class="anmarr">' + (window.ICON ? ICON.svg('chevron-right', 16) : '') + '</span></button>'
        + '<div class="anmgt">检查</div>'
        + '<button class="anmrow" data-am="health" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('check', 17) : '') + '</span>'
        + '<b>库体检</b><span class="anmarr">' + (window.ICON ? ICON.svg('chevron-right', 16) : '') + '</span></button>'
        + '</div>',
      onMount: function (box) {
        /* 侧边栏 body 是复用的同一个节点：这里必须用 onclick 覆盖。
           用 addEventListener 会每开一次叠一个监听，点一下追更就开出好几层。 */
        box.onclick = function (ev) {
          var b = ev.target.closest('[data-am]');
          if (!b) return;
          var a = b.getAttribute('data-am');
          PANEL.close();
          if (a === 'update') AC.openUpdates();
          else if (a === 'scan') AC.startScan();
          else if (a === 'stats') {
            if (window.MHSTATS && typeof window.MHSTATS.open === 'function') window.MHSTATS.open('anime');
          }
          else if (a === 'health') {
            if (typeof window.openLibHealth === 'function') window.openLibHealth('anime');
          }
        };
      }
    });
  }
  /* 顶栏 #libMoreBtn 在动画页要复用为「打开这个抽屉」，跨模块走 window。 */
  window.openAnimeMore = openAnimeMore;

  /* 连体分段：筛选档位点击（全部 / 未看完 / 已看完）。三档显式，无需“再点取消”。 */
  var filterSw = document.getElementById('aniFilterSw');
  if (filterSw) {
    filterSw.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('button[data-afil]');
      if (!b || !filterSw.contains(b)) return;
      AC.setFilter(b.getAttribute('data-afil') || '');
    });
  }
  AC.syncFilterUI();


  function normResumePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  /* 解析续播项要打开的 DTO target：显式 opts.target / item.target 优先，其次 rail 合并好的
     playItem（带 sourceKind），最后回落到后端 primaryTarget；旧数据则用 item 自己。 */
  function resumeTargetOf(item, opts) {
    if (opts && opts.target && typeof opts.target === 'object') return opts.target;
    if (!item) return null;
    if (item.target && typeof item.target === 'object') return item.target;
    if (item.sourceKind) return item;
    if (item.primaryTarget && typeof item.primaryTarget === 'object') return item.primaryTarget;
    return item;
  }

  /* 区分在线 / 本地：显式 sourceKind/online 永远优先（防止合并卡里残留的 sid/source
     把用户选中的本地 target 误判成在线；反之在线 target 也不会因同名本地系列被吞掉）。 */
  function resumeIsOnline(item, tgt) {
    if (tgt) {
      if (tgt.sourceKind === 'online' || tgt.online === true) return true;
      if (tgt.sourceKind === 'local' || tgt.online === false) return false;
    }
    if (item) {
      if (item.sourceKind === 'online' || item.online === true) return true;
      if (item.sourceKind === 'local' || item.online === false) return false;
      if (Number(item.onlineEp) > 0) return true;
      if (item.sid || item.source) return true;
    }
    return false;
  }

  function normOnlineTitle(n) {
    if (AC && typeof AC.onlineKeyOf === 'function') return AC.onlineKeyOf(n);
    return String(n || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  /* 只认动画库里的真实在线系列，避免同 bgmSid/同名的本地系列被当成在线系列。 */
  function isCanonicalOnlineSeries(x) {
    if (!x || typeof x !== 'object') return false;
    if (x.sourceKind === 'local' || x.online === false) return false;
    return x.online === true || x.sourceKind === 'online';
  }

  /* 按既有身份口径（key / bgmSid / sid+source / onlineKeyOf(name)）解析 canonical 在线系列。 */
  function findCanonicalOnlineSeries(item, tgt) {
    var list = (AC.data() && AC.data().series) || [];
    var it = item || {};
    var src = tgt || it;
    var key = String(it.key || src.key || '').trim();
    var bgm = Number(it.bgmSid || src.bgmSid) || 0;
    var km = /^bgm:(\d+)$/.exec(key);
    if (!bgm && km) bgm = Number(km[1]) || 0;
    var sid = String(src.sid || it.sid || '').trim();
    var source = String(src.source || it.source || '').trim();
    var name = it.name || it.displayTitle || src.name || '';
    var nk = name ? normOnlineTitle(name) : '';
    var online = list.filter(isCanonicalOnlineSeries);
    var hit;
    if (key && (hit = findIn(online, function (x) { return x.key && String(x.key) === key; }))) return hit;
    if (bgm && (hit = findIn(online, function (x) { return Number(x.bgmSid) === bgm; }))) return hit;
    if (sid && source && (hit = findIn(online, function (x) {
      return String(x.sid || '') === sid && String(x.source || '') === source;
    }))) return hit;
    if (nk && (hit = findIn(online, function (x) {
      return x.name && normOnlineTitle(x.name) === nk;
    }))) return hit;
    return null;
  }

  /* 在线续播唯一解析入口：命中库内真实在线系列时返回其浅拷贝（保留全部字段，不改原对象），
     再用本次 target 的 onlineEp/ep/target/sid/source/key 覆盖；库里没有对应在线系列时
     以 DTO 浅拷贝兜底，不手写最小字段表、不伪造 score/seenLabel 等详情元数据。 */
  function resolveOnlineResumeSeries(item, tgt) {
    var it = item || {};
    var src = tgt || it;
    var canonical = findCanonicalOnlineSeries(it, tgt);
    var ser = {};
    if (canonical) {
      Object.keys(canonical).forEach(function (k) { ser[k] = canonical[k]; });
    } else {
      Object.keys(it).forEach(function (k) { ser[k] = it[k]; });
      if (tgt && tgt !== it) {
        Object.keys(tgt).forEach(function (k) {
          var v = tgt[k];
          if (v != null && v !== '') ser[k] = v;
        });
      }
    }
    var onlineEp = Number(src.onlineEp != null ? src.onlineEp
      : (src.ep != null ? src.ep : it.onlineEp)) || 0;
    if (!Array.isArray(ser.eps)) ser.eps = [];
    ser.online = true;
    ser.sourceKind = 'online';
    ser.onlineEp = onlineEp;
    ser.ep = onlineEp;
    ser.target = src;
    if (it.key || src.key) ser.key = it.key || src.key;
    if (src.sid != null && src.sid !== '') ser.sid = src.sid;
    else if (it.sid != null && it.sid !== '') ser.sid = it.sid;
    if (src.source != null && src.source !== '') ser.source = src.source;
    else if (it.source != null && it.source !== '') ser.source = it.source;
    return ser;
  }

  /* 兼容内部/测试入口：统一走 canonical 解析，不再手写最小对象字段列表。 */
  function buildOnlineResumeSeries(item, tgt) {
    return resolveOnlineResumeSeries(item, tgt);
  }

  function findIn(list, pred) {
    for (var i = 0; i < list.length; i++) { if (pred(list[i])) return list[i]; }
    return null;
  }

  /* 本地系列只按精确身份命中：后端合并 key / bgmSid / dir / path；绝不用标题匹配
     在线项。旧数据（本地且无任何身份字段）才保留标题兜底。 */
  function findLocalSeriesForResume(item, tgt) {
    var src = tgt || item || {};
    var list = (AC.data() && AC.data().series) || [];
    var key = String(item.key || src.key || '');
    var bgm = Number(item.bgmSid || src.bgmSid) || 0;
    var m = /^bgm:(\d+)$/.exec(key);
    if (!bgm && m) bgm = Number(m[1]) || 0;
    var dir = normResumePath(src.dir || item.dir || '');
    var path = normResumePath(src.path || item.path || '');
    var hit;
    if (key && (hit = findIn(list, function (x) { return x.key && String(x.key) === key; }))) return hit;
    if (bgm && (hit = findIn(list, function (x) { return Number(x.bgmSid) === bgm; }))) return hit;
    if (dir && (hit = findIn(list, function (x) { var xd = normResumePath(x.dir || ''); return xd && xd === dir; }))) return hit;
    if (path && (hit = findIn(list, function (x) {
      var xp = normResumePath(x.path || ''), xd = normResumePath(x.dir || '');
      return (xp && xp === path) || (xd && path.indexOf(xd + '/') === 0);
    }))) return hit;
    if (!key && !bgm && !dir && !path && item.name && AC.onlineKeyOf) {
      var nk = AC.onlineKeyOf(item.name);
      if (nk) {
        hit = findIn(list, function (x) { return AC.onlineKeyOf(x.name) === nk; });
        if (hit) return hit;
      }
    }
    return null;
  }

  function findSeriesForResume(item) {
    if (!item) return null;
    var tgt = resumeTargetOf(item);
    if (resumeIsOnline(item, tgt)) return resolveOnlineResumeSeries(item, tgt);
    return findLocalSeriesForResume(item, tgt);
  }

  /* 本地续播定位当前 target 对应的剧集文件：显式 path 优先且须命中本番剧集，
     否则按集号在本番真实剧集里查；数据不足时退回显式 path 或空（安全降级不串番）。 */
  function localResumePathOf(item, tgt, ser) {
    var src = tgt || item || {};
    var want = String(src.path || item.path || '');
    var eps = (ser && Array.isArray(ser.eps)) ? ser.eps
      : (Array.isArray(src.eps) ? src.eps : (Array.isArray(item.eps) ? item.eps : []));
    var all = eps.filter(function (ep) { return ep && ep.path; });
    var hit = null;
    if (want) {
      hit = findIn(all, function (ep) { return String(ep.path) === want; });
      if (hit) return hit.path;
    }
    var epNo = Number(item.ep != null ? item.ep : src.ep) || 0;
    if (epNo > 0) {
      for (var i = 0; i < all.length; i++) {
        var n = Number(all[i].ep || all[i].no || all[i].e);
        if ((isFinite(n) && n > 0 ? n : (i + 1)) === epNo) return all[i].path;
      }
    }
    if (want) return want;
    return all.length ? all[0].path : '';
  }

  /** 从左栏「继续观看」续播：按 target 区分本地/在线，在线只认该 target 的 sid/source/onlineEp。 */
  function resumeOnline(item, opts) {
    if (!item) return;
    opts = opts || {};
    var tgt = resumeTargetOf(item, opts);
    var isOnline = resumeIsOnline(item, tgt);
    var startSec = (typeof opts.start === 'number')
      ? Math.max(0, Math.floor(opts.start))
      : ((item.nextUp || item.done) ? 0 : Math.floor(Number(item.pos) || 0));
    if (!isOnline) {
      var lhit = findLocalSeriesForResume(item, tgt);
      if (lhit) {
        var localEp = Number(item.ep != null ? item.ep : tgt.ep) || 0;
        var localOpts = { resumeEp: localEp, resumeStart: startSec };
        if (!opts.noAutoPlay) {
          var lpath = localResumePathOf(item, tgt, lhit);
          if (lpath) localOpts.autoLocal = lpath;
        }
        AC.openDetail(lhit, localOpts);
        return;
      }
      var lsrc = tgt || item;
      var localSer = Object.assign({}, item, lsrc, {
        dir: lsrc.dir || item.dir || '',
        folder: item.name || lsrc.name || '',
        name: item.name || lsrc.name || '',
        online: false,
        sourceKind: 'local',
        eps: lsrc.eps || item.eps || []
      });
      var fbOpts = {
        resumeEp: Number(item.ep != null ? item.ep : lsrc.ep) || 0,
        resumeStart: startSec
      };
      if (!opts.noAutoPlay) {
        var fbPath = localResumePathOf(item, lsrc, localSer);
        if (fbPath) fbOpts.autoLocal = fbPath;
      }
      AC.openDetail(localSer, fbOpts);
      return;
    }
    var ser = resolveOnlineResumeSeries(item, tgt);
    var onlineEpVal = (tgt && tgt.onlineEp != null) ? tgt.onlineEp
      : (tgt && tgt.ep != null ? tgt.ep : (item.onlineEp != null ? item.onlineEp : item.ep));
    var ep = Number(opts.ep) || Number(onlineEpVal) || 1;
    AC.openDetail(ser, { autoPlay: !opts.noAutoPlay, resumeEp: ep, resumeStart: startSec });
  }

  /** 从左栏「继续观看」直接打开对应番剧详情页（本地与在线通用）。 */
  function openSeries(item) {
    if (!item) return;
    var tgt = resumeTargetOf(item);
    if (resumeIsOnline(item, tgt)) { resumeOnline(item, { noAutoPlay: true }); return; }
    var hit = findLocalSeriesForResume(item, tgt);
    if (hit) { AC.openDetail(hit); return; }
    resumeOnline(item, { noAutoPlay: true });
  }

  /** 从左栏「继续观看」检查并补齐本地缺集。 */
  function checkAndFill(item) {
    if (!item || !item.name || !item.dir || item.online) {
      toast('在线观看番剧无需本地补缺集');
      return;
    }
    var hit = findSeriesForResume(item);
    var haveEps = ((hit && hit.eps) || []).map(function (x) { return Number(x.e) || 0; }).filter(Boolean);
    toast('正在核对「' + item.name + '」的放送集数…', 2600);
    api('/api/anime/aired?q=' + encodeURIComponent(item.name) + '&dir=' + encodeURIComponent(item.dir)).then(function (r) {
      if (!r || !r.ok) { toast('查不到放送集数：' + ((r && r.error) || '未知原因'), 3600); return; }
      var miss = (r.missing || []).filter(function (n) { return haveEps.indexOf(n) < 0; });
      if (!miss.length) { toast('「' + item.name + '」已放送的集数本地已齐', 3000); return; }
      toast('发现缺 ' + miss.length + ' 集，正在匹配 BT 源…', 3400);
      AC.fillMissing(item.name, item.dir, miss, function (res) {
        if (!res.ok) { toast('没补成：' + res.error, 4800); return; }
        toast('已开始补 ' + res.got + ' 集，下好自动进剧集'
          + (res.no.length ? '；暂未找到 ' + res.no.length + ' 集' : ''), 5200);
      });
    }).catch(function (e) { toast('核对失败：' + ((e && e.message) || e), 3800); });
  }

  /** 打开该番剧在 Bangumi 的条目页。 */
  function openBangumi(item) {
    if (!item || !item.name) return;
    api('/api/anime/aired?dir=' + encodeURIComponent(item.dir || '')
      + '&q=' + encodeURIComponent(item.name)).then(function (r) {
      if (r && r.ok && r.url) { AC.openUrl(r.url); return; }
      AC.openSite('bangumi', item.name, null, '');
    }).catch(function () { AC.openSite('bangumi', item.name, null, ''); });
  }

  return {
    wireAniMarquee: wireAniMarquee, syncSwitches: syncSwitches, dailyCheck: dailyCheck,
    openAnimeMore: openAnimeMore, findSeriesForResume: findSeriesForResume,
    resolveOnlineResumeSeries: resolveOnlineResumeSeries,
    resumeOnline: resumeOnline, openSeries: openSeries, checkAndFill: checkAndFill,
    openBangumi: openBangumi
  };
};
