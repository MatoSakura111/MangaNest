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
    var list = (AC.data() && AC.data().series) || [];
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
  /* marquee.js 排在 anime.js 之后（index.html 脚本顺序），DOMContentLoaded 时已就位 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireAniMarquee);
  } else wireAniMarquee();

  /* 底部批量条 */
  var bar = document.getElementById('aniBatchActs');
  if (bar) {
    bar.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-aniop]');
      if (!b) return;
      var op = b.getAttribute('data-aniop');
      var dirs = AC.selDirs();
      if (op === 'all') {
        var all = (AC.data() && AC.data().series || []);
        if (dirs.length === all.length) AC.clearSel();
        else { all.forEach(function (s) { AC.setSel(s.dir, true); }); AC.syncSelUI(); }
      } else if (op === 'clear') {
        AC.clearSel();
      } else if (op === 'block') {
        if (!dirs.length) return;
        var n = dirs.length;
        dirs.forEach(function (d) { AC.blockSeries(d, null); });
        AC.clearSel();
        toast('已排除 ' + n + ' 部，以后不再扫这些目录');
      } else if (op === 'dir') {
        var s = AC.byDir(dirs[0]);
        if (s) AC.reveal(s.dir, s.online);
      } else if (op === 'finish') {
        if (!dirs.length) return;
        AC.setSeriesFinishedBatch(dirs, true);
        AC.clearSel();
      } else if (op === 'unfinish') {
        if (!dirs.length) return;
        AC.setSeriesFinishedBatch(dirs, false);
        AC.clearSel();
      }
    });
  }

  /** 「删除」：先从界面拿掉（人要的是即时反馈），再落盘。
      失败就重新拉一次让它回来 —— 不能让它安静地消失又下次冒出来。 */
  var viewSw = document.getElementById('aniViewSw');
  if (viewSw) {
    viewSw.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('button[data-aview]');
      if (!b) return;
      AC.setView(b.getAttribute('data-aview') === 'card' ? 'card' : 'thumb');
      try { localStorage.setItem('aniView', AC.view()); } catch (e) { /* 存不上不影响 */ }
      /* 和书库 `#viewSw` 走同一个过场（淡出 → 换内容 → 淡回）。
         「这部分能用但是动画根本没有作用」——以前是直接 AC.render，
         同一帧里换掉 DOM，看着就是"啪"地变了。 */
      if (window.ANIM && ANIM.viewSwap) ANIM.viewSwap(body, AC.render);
      else AC.render();
    });
  }

  var sortSw = document.getElementById('aniSortSw');
  if (sortSw) {
    sortSw.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('button[data-asort]');
      if (!b) return;
      var v = b.getAttribute('data-asort');
      AC.setSort((v === 'name' || v === 'count') ? v : 'recent');
      try { localStorage.setItem('aniSort', AC.sort()); } catch (e) { /* 同上 */ }
      if (window.ANIM && ANIM.viewSwap) ANIM.viewSwap(body, AC.render);
      else AC.render();
    });
  }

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
  function onTab() {
    var t = (document.body && document.body.getAttribute('data-tab')) || '';
    if (t === 'anime' && lastTab !== 'anime') {
      if (!AC.data()) AC.load();
      setTimeout(dailyCheck, 400);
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
      badge: n ? ('已选 ' + n + ' 部') : '动画库',
      html: '<div class="anmlist">'
        + '<div class="anmgt">库</div>'
        + '<button class="anmrow" data-am="update" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('download', 17) : '') + '</span>'
        + '<b>追更</b><span class="anmarr">›</span></button>'
        + '<button class="anmrow" data-am="scan" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('refresh', 17) : '') + '</span>'
        + '<b>重新扫描</b><span class="anmarr">›</span></button>'
        + '<div class="anmgt" style="margin-top:14px">显示</div>'
        + '<button class="anmrow" data-am="thumbcols" type="button">'
        + '<span class="anmicobox">' + (window.ICON ? ICON.svg('folder', 17) : '') + '</span>'
        + '<b>每行列数</b><span class="anmarr">›</span></button>'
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
          else if (a === 'thumbcols' && typeof window.libPickThumbCols === 'function') window.libPickThumbCols();
        };
      }
    });
  }

  /* 筛选浮层：悬停在排序控件上时浮出「未看完 / 已看完」，再点一次已选中项回到全部。 */
  var fWrap = document.querySelector('.anifwrap');
  var fPop = document.getElementById('aniFilterPop');
  var fT = 0, fH = 0, fSuppress = false, fEscPop = null;
  function hideFilterPop() {
    if (!fPop || !fPop.classList.contains('show')) return;
    fPop.classList.remove('show');
    if (fEscPop) { var pop = fEscPop; fEscPop = null; pop(); }
  }
  function showFilterPop() {
    if (!fPop || fPop.classList.contains('show')) return;
    fPop.classList.add('show');
    if (!fEscPop) {
      fEscPop = AC.escPush(function () {
        fEscPop = null;
        if (fPop) fPop.classList.remove('show');
      });
    }
  }
  if (fWrap && fPop) {
    fWrap.addEventListener('mouseenter', function () {
      clearTimeout(fH); clearTimeout(fT);
      if (fSuppress) return;
      fT = setTimeout(showFilterPop, 350);
    });
    fWrap.addEventListener('mouseleave', function () {
      clearTimeout(fT); clearTimeout(fH);
      fSuppress = false;
      fH = setTimeout(hideFilterPop, 400);
    });
    fPop.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-afil]');
      if (!b) return;
      var v = b.getAttribute('data-afil') || '';
      AC.setFilter(AC.filter() === v ? '' : v);
      hideFilterPop();
      fSuppress = true;
    });
    document.addEventListener('click', function (ev) {
      if (!fPop.classList.contains('show')) return;
      if (fWrap.contains(ev.target)) return;
      hideFilterPop();
      fSuppress = true;
    });
  }
  AC.syncFilterUI();

  var moreBtn = document.getElementById('aniMore');
  if (moreBtn) moreBtn.addEventListener('click', openAnimeMore);


  function findSeriesForResume(item) {
    if (!item) return null;
    var nk = item.name ? AC.onlineKeyOf(item.name) : '';
    var list = (AC.data() && AC.data().series) || [];
    for (var i = 0; i < list.length; i++) {
      var x = list[i];
      if ((item.dir && x.dir && x.dir === item.dir) || (nk && AC.onlineKeyOf(x.name) === nk)) {
        return x;
      }
    }
    return null;
  }

  /** 从左栏「继续观看」续播在线动画：命中库内卡则复用，否则按续播记录直接进详情并定位到集与秒。 */
  function resumeOnline(item, opts) {
    if (!item || !item.name) return;
    var hit = findSeriesForResume(item);
    var ser = hit ? Object.assign({}, hit) : {
      dir: item.dir || '',
      folder: item.name,
      name: item.name,
      tag: '',
      count: Number(item.count) || 0,
      bytes: 0,
      latest: 0,
      eps: [],
      online: true,
      sites: [],
      score: 0
    };
    ['sid', 'source', 'cover', 'year', 'kind', 'status', 'desc', 'subject'].forEach(function (k) {
      if (!ser[k] && item[k]) ser[k] = item[k];
    });
    var ep = Number((opts && opts.ep) || item.ep) || 1;
    var startSec = (opts && typeof opts.start === 'number')
      ? Math.max(0, Math.floor(opts.start))
      : ((item.nextUp || item.done) ? 0 : Math.floor(Number(item.pos) || 0));
    AC.openDetail(ser, { autoPlay: !(opts && opts.noAutoPlay), resumeEp: ep, resumeStart: startSec });
  }

  /** 从左栏「继续观看」直接打开对应番剧详情页（本地与在线通用）。 */
  function openSeries(item) {
    if (!item) return;
    var hit = findSeriesForResume(item);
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
    resumeOnline: resumeOnline, openSeries: openSeries, checkAndFill: checkAndFill,
    openBangumi: openBangumi
  };
};
