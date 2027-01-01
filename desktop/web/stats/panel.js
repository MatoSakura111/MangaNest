'use strict';
/* 阅读与观看统计：纯前端聚合，只读现有 /api/library、/api/progress、
   /api/anime/list、/api/anime/resume，不新增后端接口。 */
(function () {
  var DAY_MS = 86400000;
  var ACTIVE_WINDOW_DAYS = 30;
  var TOP_N = 5;
  var activeShell = null;

  function escHtml(v) {
    if (typeof esc === 'function') {
      try { return esc(String(v == null ? '' : v)); } catch (e) { }
    }
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function num(v) {
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function toTimeMs(v) {
    if (v == null || v === '') return 0;
    if (typeof v === 'number') {
      if (!isFinite(v) || v <= 0) return 0;
      return v < 1e12 ? v * 1000 : v;
    }
    var s = String(v).trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) {
      var n = Number(s);
      if (!isFinite(n) || n <= 0) return 0;
      return n < 1e12 ? n * 1000 : n;
    }
    var t = Date.parse(s);
    return isFinite(t) ? t : 0;
  }

  function dayKey(ts) {
    try { return new Date(ts).toISOString().slice(0, 10); } catch (e) { return ''; }
  }

  /** 近 windowDays 天内按自然日去重后的活跃天数。 */
  function activeDays(ats, nowMs, windowDays) {
    var now = isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    var days = num(windowDays) || ACTIVE_WINDOW_DAYS;
    var cutoff = now - days * DAY_MS;
    var seen = {};
    var count = 0;
    (ats || []).forEach(function (v) {
      var ts = typeof v === 'number' ? v : toTimeMs(v);
      if (!ts || ts < cutoff || ts > now + DAY_MS) return;
      var k = dayKey(ts);
      if (k && !seen[k]) { seen[k] = 1; count += 1; }
    });
    return count;
  }

  function progressMapOf(p) {
    if (!p || typeof p !== 'object') return {};
    if (p.progress && typeof p.progress === 'object' && !Array.isArray(p.progress)) return p.progress;
    return {};
  }

  function progressEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    var page = num(entry.page);
    var total = num(entry.total);
    var at = toTimeMs(entry.at);
    if (page <= 0 && total <= 0 && at <= 0) return null;
    return { page: page, total: total, at: at };
  }

  function classifyProgress(p) {
    if (!p || p.page <= 0) return '';
    if (p.total > 0 && p.page >= p.total) return 'done';
    return 'reading';
  }

  /** 漫画统计：藏书/分类来自 /api/library，阅读状态/页数/活跃天数来自 /api/progress。 */
  function buildMangaStats(payload, nowMs, topN) {
    payload = payload || {};
    var lib = payload.library;
    var books = Array.isArray(lib) ? lib : ((lib && Array.isArray(lib.books)) ? lib.books : []);
    var pmap = progressMapOf(payload.progress);
    var n = num(topN) || TOP_N;
    var read = 0, reading = 0, done = 0;
    var catMap = {};
    var readPages = 0;
    var ats = [];
    var ledgerEntries = 0;
    var keys = Object.keys(pmap);

    keys.forEach(function (k) {
      var p = progressEntry(pmap[k]);
      if (!p) return;
      if (p.page > 0 || p.at > 0) ledgerEntries += 1;
      if (p.page > 0) readPages += (p.total > 0 ? Math.min(p.page, p.total) : p.page);
      if (p.at > 0) ats.push(p.at);
    });

    if (books.length) {
      books.forEach(function (b) {
        if (!b || typeof b !== 'object') return;
        var id = String(b.id == null ? '' : b.id);
        var cat = String(b.category || b.cat || '').trim() || '未分类';
        catMap[cat] = (catMap[cat] || 0) + 1;
        var st = classifyProgress(id ? progressEntry(pmap[id]) : null);
        if (st === 'done') { read += 1; done += 1; }
        else if (st === 'reading') { read += 1; reading += 1; }
      });
    } else {
      keys.forEach(function (k) {
        var st = classifyProgress(progressEntry(pmap[k]));
        if (st === 'done') { read += 1; done += 1; }
        else if (st === 'reading') { read += 1; reading += 1; }
      });
    }

    var totalBooks = books.length;
    var categories = Object.keys(catMap).map(function (name) {
      return {
        name: name,
        count: catMap[name],
        pct: totalBooks > 0 ? Math.round(catMap[name] / totalBooks * 100) : 0
      };
    }).sort(function (a, b) {
      return b.count - a.count || a.name.localeCompare(b.name);
    }).slice(0, n);

    return {
      totalBooks: totalBooks,
      read: read,
      reading: reading,
      done: done,
      unread: totalBooks > 0 ? Math.max(0, totalBooks - read) : 0,
      doneRate: totalBooks > 0 ? Math.round(done / totalBooks * 100) : 0,
      readPages: readPages,
      activeDays: activeDays(ats, nowMs),
      activeWindowDays: ACTIVE_WINDOW_DAYS,
      categories: categories,
      ledgerEntries: ledgerEntries,
      empty: totalBooks === 0 && ledgerEntries === 0
    };
  }

  /** 动画统计：库总量来自 /api/anime/list，集数/在追/看完/活跃天数来自 /api/anime/resume。 */
  function buildAnimeStats(payload, nowMs) {
    payload = payload || {};
    var list = payload.list;
    var series = (list && Array.isArray(list.series)) ? list.series : [];
    var resume = payload.resume;
    var items = (resume && Array.isArray(resume.items)) ? resume.items : [];
    var totalSeries = series.length || (list && num(list.total)) || 0;
    var watchedEpisodes = 0, following = 0, finished = 0;
    var ats = [];

    items.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      var ep = Math.floor(num(it.ep));
      var pos = num(it.pos);
      var done = !!it.done;
      var watched = 0;
      if (done) watched = ep;
      else if (ep > 0) watched = (it.nextUp || pos <= 0) ? Math.max(0, ep - 1) : ep;
      else if (pos > 0) watched = 1;
      watchedEpisodes += watched;
      if (done) finished += 1;
      else if (ep > 0 || pos > 0 || it.nextUp) following += 1;
      var at = toTimeMs(it.at);
      if (at > 0) ats.push(at);
    });

    return {
      totalSeries: totalSeries,
      watchedEpisodes: watchedEpisodes,
      following: following,
      finished: finished,
      activeDays: activeDays(ats, nowMs),
      activeWindowDays: ACTIVE_WINDOW_DAYS,
      resumeCount: items.length,
      empty: totalSeries === 0 && items.length === 0
    };
  }

  function statCard(label, val, sub, meterPct) {
    var meter = '';
    if (meterPct != null) {
      var w = Math.max(0, Math.min(100, Math.round(Number(meterPct) || 0)));
      meter = '<span class="stats-meter"><span class="stats-meter-fill" style="width:' + w + '%"></span></span>';
    }
    return '<div class="stats-card">'
      + '<span class="stats-card-label">' + escHtml(label) + '</span>'
      + '<span class="stats-card-val">' + escHtml(val) + '</span>'
      + (sub ? '<span class="stats-card-sub">' + escHtml(sub) + '</span>' : '')
      + meter
      + '</div>';
  }

  function renderManga(stats, meta) {
    meta = meta || {};
    stats = stats || buildMangaStats({});
    if (stats.empty) {
      var why;
      if (meta.libraryFailed && meta.progressFailed) why = '书库和阅读进度暂时读不到，稍后再试试。';
      else if (meta.libraryFailed || meta.progressFailed) why = '部分数据暂时读不到，稍后再试试。';
      else why = '打开一本书读几页，这里就会记下你的阅读足迹。';
      return window.MHUI.empty({
        icon: 'clock',
        card: true,
        title: '还没有阅读统计',
        desc: why
      });
    }
    var html = '<div class="stats-grid">'
      + statCard('藏书总数', stats.totalBooks + ' 本')
      + statCard('已读', stats.read + ' 本')
      + statCard('在读', stats.reading + ' 本')
      + statCard('已完', stats.done + ' 本')
      + statCard('完成率', stats.doneRate + '%', '已完 / 藏书', stats.doneRate)
      + statCard('已读页数合计', stats.readPages + ' 页')
      + statCard('近 ' + stats.activeWindowDays + ' 天活跃天数', stats.activeDays + ' 天')
      + '</div>';
    html += '<div class="stats-section"><h4 class="stats-section-title">分类分布 Top ' + TOP_N + '</h4>';
    if (stats.categories.length) {
      html += '<div class="stats-cat-list">';
      stats.categories.forEach(function (c) {
        var pct = Math.max(0, Math.min(100, Number(c.pct) || 0));
        html += '<div class="stats-cat-row">'
          + '<span class="stats-cat-name">' + escHtml(c.name) + '</span>'
          + '<span class="stats-cat-count">' + escHtml(c.count + ' 本 · ' + pct + '%') + '</span>'
          + '<span class="stats-cat-bar"><span class="stats-cat-fill" style="width:' + pct + '%"></span></span>'
          + '</div>';
      });
      html += '</div>';
    } else {
      html += '<p class="stats-note">还没有分类信息。</p>';
    }
    html += '</div>';
    if (meta.libraryFailed) html += '<p class="stats-note is-warn">书架数据暂时读不到，以下仅显示阅读进度账本汇总。</p>';
    if (meta.progressFailed) html += '<p class="stats-note is-warn">阅读进度账本暂时读不到，以下仅显示藏书与分类。</p>';
    html += '<p class="stats-note">基于本地阅读进度账本；只统计页数与活跃天数，不估算阅读时长。</p>';
    return html;
  }

  function renderAnime(stats, meta) {
    meta = meta || {};
    stats = stats || buildAnimeStats({});
    if (stats.empty) {
      var why;
      if (meta.listFailed && meta.resumeFailed) why = '动画库和观看进度暂时读不到，稍后再试试。';
      else if (meta.listFailed || meta.resumeFailed) why = '部分数据暂时读不到，稍后再试试。';
      else why = '在动画库里看几集，这里就会记下你的观看足迹。';
      return window.MHUI.empty({
        icon: 'clock',
        card: true,
        title: '还没有动画统计',
        desc: why
      });
    }
    var html = '<div class="stats-grid">'
      + statCard('动画库总部数', stats.totalSeries + ' 部')
      + statCard('已看集数合计', stats.watchedEpisodes + ' 集')
      + statCard('在追部数', stats.following + ' 部')
      + statCard('已看完部数', stats.finished + ' 部')
      + statCard('近 ' + stats.activeWindowDays + ' 天活跃天数', stats.activeDays + ' 天')
      + '</div>';
    if (meta.listFailed) html += '<p class="stats-note is-warn">动画库列表暂时读不到，仅显示观看进度账本汇总。</p>';
    if (meta.resumeFailed) html += '<p class="stats-note is-warn">观看进度暂时读不到，仅显示动画库总数。</p>';
    html += '<p class="stats-note">基于本地观看进度账本；活跃天数按最近观看时间聚合。</p>';
    return html;
  }

  function panelHtml(tab) {
    var cur = tab === 'anime' ? 'anime' : 'manga';
    return '<div class="mhead"><b>阅读与观看统计</b>'
      + '<button class="iconbtn mclose" type="button" data-a="close" title="关闭（Esc）" aria-label="关闭">'
      + (window.ICON && typeof window.ICON.svg === 'function' ? window.ICON.svg('close', 16) : '×')
      + '</button></div>'
      + '<div class="mbody stats-body">'
      + '<div class="stats-tabs seg" role="tablist" aria-label="统计范围">'
      + '<span class="seg-thumb" aria-hidden="true"></span>'
      + '<button type="button" class="' + (cur === 'manga' ? 'on' : '') + '" role="tab" data-stab="manga" aria-selected="' + (cur === 'manga' ? 'true' : 'false') + '">漫画</button>'
      + '<button type="button" class="' + (cur === 'anime' ? 'on' : '') + '" role="tab" data-stab="anime" aria-selected="' + (cur === 'anime' ? 'true' : 'false') + '">动画</button>'
      + '</div>'
      + '<div class="stats-pane" data-stats-pane role="tabpanel">'
      + window.MHUI.loading('正在读取统计…') + '</div>'
      + '</div>';
  }

  function safeApi(url, apiImpl) {
    var fn = apiImpl || (typeof api === 'function' ? api : (window.api || null));
    if (typeof fn !== 'function') return Promise.resolve({ ok: false, data: null });
    var p;
    try { p = fn(url); } catch (e) { return Promise.resolve({ ok: false, data: null }); }
    return Promise.resolve(p).then(function (d) {
      if (d && typeof d === 'object' && d.ok === false) return { ok: false, data: null };
      return { ok: true, data: d };
    }, function () { return { ok: false, data: null }; });
  }

  /** 打开统计弹窗；tab 决定默认页签（'manga' | 'anime'）。 */
  function open(tab, deps) {
    deps = deps || {};
    var cur = tab === 'anime' ? 'anime' : 'manga';
    var ui = deps.ui || window.MHUI;
    if (!ui || typeof ui.modalShell !== 'function') return null;
    if (activeShell) {
      try { activeShell.close(null); } catch (e) { }
      activeShell = null;
    }
    var shell = ui.modalShell({
      className: 'statsdlg',
      html: panelHtml(cur),
      backdrop: true
    });
    if (!shell) return null;
    activeShell = shell;
    var alive = true;
    if (shell.promise && typeof shell.promise.then === 'function') {
      shell.promise.then(function () {
        alive = false;
        if (activeShell === shell) activeShell = null;
      });
    }
    var wrap = shell.wrap;
    var state = { tab: cur, loading: true, manga: null, anime: null, meta: {} };
    var pane = wrap && wrap.querySelector ? wrap.querySelector('[data-stats-pane]') : null;
    var closeBtn = wrap && wrap.querySelector ? wrap.querySelector('[data-a="close"]') : null;
    var segBox = wrap && wrap.querySelector ? wrap.querySelector('.stats-tabs') : null;
    var tabs = (wrap && wrap.querySelectorAll) ? wrap.querySelectorAll('[data-stab]') : [];
    if (closeBtn) {
      closeBtn.onclick = function () {
        alive = false;
        try { shell.close(null); } catch (e) { }
      };
    }
    function syncSeg() {
      if (!segBox) return;
      try {
        if (window.SEG && typeof window.SEG.sync === 'function') window.SEG.sync(segBox);
      } catch (e) { /* 滑块定位失败不影响统计内容 */ }
    }
    function syncTabs() {
      Array.prototype.forEach.call(tabs, function (b) {
        var on = b.getAttribute('data-stab') === state.tab;
        if (b.classList && b.classList.toggle) b.classList.toggle('on', on);
        if (b.setAttribute) b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      syncSeg();
    }
    function paint() {
      if (!pane) return;
      if (state.loading) {
        pane.innerHTML = window.MHUI.loading('正在读取统计…');
        return;
      }
      pane.innerHTML = state.tab === 'anime'
        ? renderAnime(state.anime, state.meta)
        : renderManga(state.manga, state.meta);
    }
    Array.prototype.forEach.call(tabs, function (b) {
      b.onclick = function () {
        var t = b.getAttribute('data-stab');
        if (t !== 'manga' && t !== 'anime') return;
        state.tab = t;
        syncTabs();
        paint();
      };
    });
    syncTabs();
    paint();

    var apiImpl = deps.api || null;
    Promise.all([
      safeApi('/api/library', apiImpl),
      safeApi('/api/progress', apiImpl),
      safeApi('/api/anime/list', apiImpl),
      safeApi('/api/anime/resume', apiImpl)
    ]).then(function (res) {
      if (!alive) return;
      var lib = res[0], prog = res[1], list = res[2], resume = res[3];
      var now = typeof deps.now === 'function' ? deps.now() : Date.now();
      state.manga = buildMangaStats({
        library: lib.ok ? lib.data : null,
        progress: prog.ok ? prog.data : null
      }, now);
      state.anime = buildAnimeStats({
        list: list.ok ? list.data : null,
        resume: resume.ok ? resume.data : null
      }, now);
      state.meta = {
        libraryFailed: !lib.ok,
        progressFailed: !prog.ok,
        listFailed: !list.ok,
        resumeFailed: !resume.ok
      };
      state.loading = false;
      if (alive) paint();
    });
    return shell;
  }

  window.MHSTATS = {
    open: open,
    activeDays: activeDays,
    buildMangaStats: buildMangaStats,
    buildAnimeStats: buildAnimeStats,
    renderManga: renderManga,
    renderAnime: renderAnime,
    panelHtml: panelHtml,
    TOP_N: TOP_N,
    ACTIVE_WINDOW_DAYS: ACTIVE_WINDOW_DAYS
  };
  window.openStatsPanel = function (tab) { return open(tab); };
})();
