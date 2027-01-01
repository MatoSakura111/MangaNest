/* 库体检弹窗 UI：全程 createElement / textContent，经 window.LIBHEALTH 复用审计与导出。
   只读分析保持纯函数（audit.js）；所有写操作先经 appConfirm / 现有弹窗确认，失败如实提示。 */
(function () {
  'use strict';

  var LH = window.LIBHEALTH = window.LIBHEALTH || {};
  var _ = LH._ = LH._ || {};
  var PAGE_SIZE = 80;
  var activeShell = null;

  var MANGA_FILTERS = [
    { id: 'all', label: '全部问题' },
    { id: 'missingCover', label: '缺封面' },
    { id: 'missingPages', label: '缺阅读页' },
    { id: 'titleIssue', label: '重复 / 标题异常' },
    { id: 'missingTags', label: '未分类' },
    { id: 'metaIssue', label: '内容 / 路径异常' },
    { id: 'sets', label: '合集建议' }
  ];
  var ANIME_FILTERS = [
    { id: 'all', label: '全部问题' },
    { id: 'missingEpisodes', label: '缺集' },
    { id: 'brokenPath', label: '目录 / 文件失效' },
    { id: 'onlineCard', label: '在线卡' },
    { id: 'duplicate', label: '重复条目' }
  ];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  var say = (typeof _.say === 'function') ? _.say
    : function (msg, ms) { if (typeof window.toast === 'function') window.toast(msg, ms); };

  function appConfirmAsk(msg, opts) {
    if (typeof window.appConfirm === 'function') {
      try { return Promise.resolve(window.appConfirm(msg, opts)); } catch (e) { return Promise.resolve(false); }
    }
    say('确认框尚未就绪，已取消操作', 3200);
    return Promise.resolve(false);
  }

  /* ---------------- 可执行动作（导出到 _ 以便单测） ---------------- */

  function coverRegenUrl(book) {
    var b = book || {};
    var isContainer = !!b.container;
    var u = '';
    if (typeof window.libCoverUrl === 'function') {
      try { u = window.libCoverUrl(b, isContainer, 300) || ''; } catch (e) { u = ''; }
    }
    if (!u) {
      if (b.thumbSource === 'local' && b.id != null) {
        u = '/api/thumb/' + encodeURIComponent(String(b.id)) + '?w=300&fit=cover';
      } else if (b.path) {
        u = '/api/thumbfile?path=' + encodeURIComponent(b.path) + '&w=300&fit=cover';
      }
    }
    if (!u) return '';
    if (!/^\/api\/(?:thumb\/|thumbfile\?|thumbdir\?)/.test(u)) return '';
    return u + (u.indexOf('?') >= 0 ? '&' : '?') + '_r=' + Date.now()
      + Math.random().toString(36).slice(2, 6);
  }

  function regenCoverOne(book) {
    var url = coverRegenUrl(book);
    if (!url) return Promise.reject(new Error('没有可用的本地封面来源'));
    var Img = (typeof window.Image === 'function') ? window.Image : null;
    if (!Img) return Promise.reject(new Error('当前环境无法加载图片'));
    return new Promise(function (resolve, reject) {
      var img = new Img();
      var done = false;
      img.onload = function () {
        if (done) return;
        done = true;
        resolve(url);
      };
      img.onerror = function () {
        if (done) return;
        done = true;
        reject(new Error('封面生成失败'));
      };
      img.src = url;
    });
  }

  function runCoverRegen(books, onDone) {
    var list = (books || []).filter(Boolean);
    if (!list.length) {
      say('没有可重生成封面的条目', 3000);
      return Promise.resolve({ ok: 0, failed: [], cancelled: false });
    }
    var label = list.length > 1
      ? ('重生成 ' + list.length + ' 本书的封面？')
      : ('重生成《' + (list[0].title || list[0].name || '未命名') + '》的封面？');
    return appConfirmAsk(label + '\n\n将调用本地封面生成接口重新读取首图并刷新缩略图缓存。', {}).then(function (yes) {
      if (!yes) return { ok: 0, failed: [], cancelled: true };
      var ok = 0, failed = [];
      var seq = Promise.resolve();
      list.forEach(function (b) {
        seq = seq.then(function () {
          return regenCoverOne(b).then(function () { ok++; }, function (e) {
            failed.push({ book: b, error: (e && e.message) || String(e) });
          });
        });
      });
      return seq.then(function () {
        if (failed.length) {
          say('封面重生成：成功 ' + ok + ' 本，失败 ' + failed.length + ' 本（' + failed[0].error + '）', 5200);
        } else {
          say('已重生成 ' + ok + ' 本书的封面', 3600);
        }
        if (typeof onDone === 'function' && (ok > 0 || failed.length > 0)) {
          try { onDone(); } catch (e) { }
        }
        return { ok: ok, failed: failed, cancelled: false };
      });
    });
  }

  function runGenMissingPages(books, onDone) {
    var list = (books || []).filter(Boolean);
    var folders = [], seen = {};
    list.forEach(function (b) {
      var p = String((b && (b.path || b.folder)) || '').trim();
      if (!p || seen[p]) return;
      seen[p] = 1;
      folders.push(p);
    });
    if (!folders.length) {
      say('没有可补生成阅读页的条目', 3000);
      return Promise.resolve({ ok: false, cancelled: false, error: '没有可用路径' });
    }
    var msg = '为 ' + folders.length + ' 本已上传但缺阅读页链接的书补生成 Telegraph 阅读页？\n\n'
      + '只会补建阅读页链接，不会重新上传图片，也不会改动原图。';
    return appConfirmAsk(msg, {}).then(function (yes) {
      if (!yes) return { ok: false, cancelled: true };
      var postFn = (typeof window.post === 'function') ? window.post : null;
      if (!postFn) {
        say('补生成阅读页失败：请求接口未就绪', 4200);
        return { ok: false, cancelled: false, error: '请求接口未就绪' };
      }
      var ret;
      try { ret = postFn('/api/library/gen_missing', { folders: folders }); }
      catch (e) {
        var err0 = (e && e.message) || String(e);
        say('补生成阅读页失败：' + err0, 5200);
        return { ok: false, cancelled: false, error: err0 };
      }
      return Promise.resolve(ret).then(function (r) {
        var n = Number(r && r.books) || folders.length;
        say('已开始为 ' + n + ' 本书生成阅读页，完成后会自动刷新', 5200);
        try { if (typeof window.watchGen === 'function') window.watchGen(); } catch (e) { }
        try { if (typeof window.pollQueue === 'function') window.pollQueue(); } catch (e) { }
        if (typeof onDone === 'function') { try { onDone(); } catch (e) { } }
        return { ok: true, cancelled: false, books: n };
      }, function (e) {
        var err = (e && e.message) || String(e);
        say('补生成阅读页失败：' + err, 5200);
        return { ok: false, cancelled: false, error: err };
      });
    });
  }

  function runRecategorize(books, onDone) {
    var list = (books || []).filter(Boolean);
    if (!list.length) {
      say('没有可改分类的条目', 3000);
      return Promise.resolve(false);
    }
    if (typeof window.mhRecategorize !== 'function') {
      say('改分类失败：分类选择弹窗尚未加载', 4200);
      return Promise.resolve(false);
    }
    /* 复用现有「更改分类」弹窗：弹窗内选分类并点确认后才会真正移动/复制。 */
    var ret;
    try { ret = window.mhRecategorize(list); }
    catch (e) {
      say('改分类失败：' + ((e && e.message) || e), 4800);
      return Promise.resolve(false);
    }
    return Promise.resolve(ret).then(function () {
      if (typeof onDone === 'function') { try { onDone(); } catch (e) { } }
      return true;
    }, function (e) {
      say('改分类失败：' + ((e && e.message) || e), 4800);
      return false;
    });
  }

  function createSetFromSuggestion(group, onDone) {
    if (!group) return Promise.resolve(null);
    var members = group.members || [];
    var books = members.map(function (m) { return (m && m.rec) ? m.rec.book : null; }).filter(Boolean);
    var keys = [];
    if (window.SETVIEW && typeof window.SETVIEW.keyOf === 'function') {
      books.forEach(function (b) {
        var k = '';
        try { k = window.SETVIEW.keyOf(b); } catch (e) { k = ''; }
        if (k) keys.push(k);
      });
    } else if (Array.isArray(group.keys)) {
      keys = group.keys.slice();
    }
    keys = keys.filter(function (k, i) { return k && keys.indexOf(k) === i; });
    if (keys.length < 2) {
      say('组成合集失败：可用卷数不足 2 卷', 4200);
      return Promise.resolve(null);
    }
    if (typeof window.LIBSET === 'undefined' || typeof window.LIBSET.create !== 'function') {
      say('组成合集失败：合集模块尚未加载', 4200);
      return Promise.resolve(null);
    }
    var name = String(group.name || '').trim() || '合集';
    var msg = '把《' + name + '》的 ' + keys.length + ' 卷组成合集？\n\n'
      + '只写入一条分组关系，不移动、不删除任何文件，也不改变各卷的上传记录与阅读页。';
    return appConfirmAsk(msg, {}).then(function (yes) {
      if (!yes) return null;
      var set = null;
      try { set = window.LIBSET.create(name, keys); }
      catch (e) {
        say('组成合集失败：' + ((e && e.message) || e), 4800);
        return null;
      }
      if (!set) {
        say('组成合集失败：至少需要 2 卷有效条目', 4200);
        return null;
      }
      var label = '已组成合集《' + set.name + '》（' + set.keys.length + ' 卷）';
      function refresh() {
        try {
          if (window.SETVIEW && typeof window.SETVIEW.refreshAll === 'function') window.SETVIEW.refreshAll();
        } catch (e) { }
      }
      refresh();
      if (typeof onDone === 'function') { try { onDone(); } catch (e) { } }
      if (window.MHUNDO && typeof window.MHUNDO.push === 'function') {
        window.MHUNDO.push({
          msg: label,
          label: label,
          duration: 6000,
          undo: function () {
            try {
              if (window.LIBSET && typeof window.LIBSET.remove === 'function') window.LIBSET.remove(set.id);
            } catch (e) { }
            refresh();
            if (typeof onDone === 'function') { try { onDone(); } catch (e) { } }
          }
        });
      } else {
        say(label, 4200);
      }
      return set;
    });
  }

  function fillAnimeMissing(item) {
    var s = (item && item.series) ? item.series : item;
    if (!s) return Promise.resolve(false);
    if (!(window.MHANIME && typeof window.MHANIME.checkAndFill === 'function')) {
      say('补缺集：当前接口不可用，仅提示', 3600);
      return Promise.resolve(false);
    }
    var title = String(item && (item.title || item.name) || s.name || '未命名');
    var msg = '为《' + title + '》检查并补齐缺失剧集？\n\n'
      + '会联网查询放送表并匹配 BT 源，只补缺集，不会删除已有文件。';
    return appConfirmAsk(msg, {}).then(function (yes) {
      if (!yes) return false;
      try {
        var ret = window.MHANIME.checkAndFill(s);
        if (ret && typeof ret.catch === 'function') {
          ret.catch(function (e) { say('补缺集失败：' + ((e && e.message) || e), 5000); });
        }
        return true;
      } catch (e) {
        say('补缺集失败：' + ((e && e.message) || e), 5000);
        return false;
      }
    });
  }

  function animeEmptyCopy(anime) {
    if (!anime || !anime.hasData) {
      return {
        title: '未获取动画库数据',
        desc: '无法读取 /api/anime/list 或动画库尚未加载，可点击「重新体检」重试。'
      };
    }
    if (!anime.total) {
      return {
        title: '动画库暂无条目',
        desc: '请先在动画页扫描本地动画目录，再点击「重新体检」。'
      };
    }
    return {
      title: '动画库未发现明显问题',
      desc: '未发现缺集、目录/文件失效、在线卡或重复条目。'
    };
  }

  _.coverRegenUrl = coverRegenUrl;
  _.regenCoverOne = regenCoverOne;
  _.runCoverRegen = runCoverRegen;
  _.runGenMissingPages = runGenMissingPages;
  _.runRecategorize = runRecategorize;
  _.createSetFromSuggestion = createSetFromSuggestion;
  _.fillAnimeMissing = fillAnimeMissing;
  _.animeEmptyCopy = animeEmptyCopy;

  /* ---------------- 展示与交互 ---------------- */

  function openBookDetail(book) {
    if (!book) return;
    if (typeof window.libShowInfo === 'function') {
      window.libShowInfo(book);
      return;
    }
    say('当前视图暂未加载详情卡片函数', 3000);
  }

  function openBookReader(book) {
    if (!book) return;
    if (typeof window.readerOpen === 'function') {
      var meta = (typeof window.libMeta === 'function') ? window.libMeta(book) : undefined;
      window.readerOpen(book.id, meta);
      return;
    }
    say('阅读器尚未就绪', 3000);
  }

  function openAnimeItem(item) {
    var s = item && item.series ? item.series : item;
    if (!s) return;
    if (window.MHANIME && typeof window.MHANIME.openSeries === 'function') {
      window.MHANIME.openSeries(s);
      return;
    }
    if (window.AC && typeof window.AC.openDetail === 'function') {
      window.AC.openDetail(s);
      return;
    }
    say('动画详情尚未就绪', 3000);
  }

  function severityDotClass(reasons) {
    for (var i = 0; i < reasons.length; i++) {
      if (reasons[i].sev === 'danger') return 'lh-dot is-danger';
    }
    for (var j = 0; j < reasons.length; j++) {
      if (reasons[j].sev === 'warn') return 'lh-dot';
    }
    return 'lh-dot is-info';
  }

  function buildIssueNode(item, ctx) {
    var row = el('div', 'lh-item');
    row.appendChild(el('span', severityDotClass(item.reasons)));

    var main = el('div', 'lh-main');
    var titleRow = el('div', 'lh-title-row');
    titleRow.appendChild(el('span', 'lh-title', item.title));
    if (item.cat) titleRow.appendChild(el('span', 'lh-badge', item.cat));
    main.appendChild(titleRow);

    if (item.path) {
      var pEl = el('div', 'lh-path', item.path);
      pEl.title = item.path;
      main.appendChild(pEl);
    }

    var reasonsWrap = el('div', 'lh-reasons');
    for (var i = 0; i < item.reasons.length; i++) {
      var r = item.reasons[i];
      var cls = r.sev === 'danger' ? 'lh-badge is-danger' : (r.sev === 'warn' ? 'lh-badge is-warn' : 'lh-badge');
      reasonsWrap.appendChild(el('span', cls, r.text));
    }
    main.appendChild(reasonsWrap);
    row.appendChild(main);

    var acts = el('div', 'lh-acts');
    if (typeof window.libShowInfo === 'function') {
      var detailBtn = el('button', 'ghost lh-act-btn', '详情');
      detailBtn.type = 'button';
      detailBtn.addEventListener('click', function () { openBookDetail(item.book); });
      acts.appendChild(detailBtn);
    }
    if (typeof window.readerOpen === 'function') {
      var readBtn = el('button', 'ghost lh-act-btn', '阅读');
      readBtn.type = 'button';
      readBtn.addEventListener('click', function () { openBookReader(item.book); });
      acts.appendChild(readBtn);
    }
    if (item.flags.missingCover && item.book) {
      var coverBtn = el('button', 'ghost lh-act-btn', '重生成封面');
      coverBtn.type = 'button';
      coverBtn.addEventListener('click', function () {
        runCoverRegen([item.book], ctx && ctx.onDone);
      });
      acts.appendChild(coverBtn);
    }
    if (item.flags.missingPages && item.book) {
      var pagesBtn = el('button', 'ghost lh-act-btn', '补生成阅读页');
      pagesBtn.type = 'button';
      pagesBtn.addEventListener('click', function () {
        runGenMissingPages([item.book], ctx && ctx.onDone);
      });
      acts.appendChild(pagesBtn);
    }
    if (item.flags.missingTags && !item.cat && item.book) {
      var catBtn = el('button', 'ghost lh-act-btn', '改分类');
      catBtn.type = 'button';
      catBtn.addEventListener('click', function () {
        runRecategorize([item.book], ctx && ctx.onDone);
      });
      acts.appendChild(catBtn);
    }
    row.appendChild(acts);
    return row;
  }

  function buildGroupNode(group, ctx) {
    var card = el('div', 'lh-group');
    var head = el('div', 'lh-group-head');
    var nameWrap = el('div', 'lh-group-name');
    nameWrap.appendChild(el('span', 'lh-dot is-set'));
    nameWrap.appendChild(el('b', '', group.name));
    var confBadge = el('span', group.confidence === 'high' ? 'lh-badge is-set' : 'lh-badge', '置信度 ' + group.confidenceLabel);
    nameWrap.appendChild(confBadge);
    if (group.partiallyGrouped) {
      nameWrap.appendChild(el('span', 'lh-badge is-warn', '部分已成套'));
    }
    head.appendChild(nameWrap);

    var headActs = el('div', 'lh-group-acts');
    headActs.appendChild(el('span', 'lh-group-meta', group.memberCount + ' 卷候选'));
    var setBtn = el('button', 'ghost lh-act-btn', '组成合集');
    setBtn.type = 'button';
    setBtn.addEventListener('click', function () {
      createSetFromSuggestion(group, ctx && ctx.onDone);
    });
    headActs.appendChild(setBtn);
    head.appendChild(headActs);
    card.appendChild(head);

    var memWrap = el('div', 'lh-members');
    for (var i = 0; i < group.members.length; i++) {
      (function (mem) {
        var mRow = el('div', 'lh-member');
        var info = el('div', 'lh-member-info');
        var tEl = el('span', 'lh-member-title', mem.rec.title);
        tEl.title = mem.rec.path || mem.rec.title;
        info.appendChild(tEl);
        if (mem.marker) info.appendChild(el('span', 'lh-badge', mem.marker));
        if (mem.rec.cat) info.appendChild(el('span', 'lh-member-cat', mem.rec.cat));
        mRow.appendChild(info);

        if (typeof window.libShowInfo === 'function') {
          var btn = el('button', 'ghost lh-act-btn', '详情');
          btn.type = 'button';
          btn.addEventListener('click', function () { openBookDetail(mem.rec.book); });
          mRow.appendChild(btn);
        }
        memWrap.appendChild(mRow);
      })(group.members[i]);
    }
    card.appendChild(memWrap);
    return card;
  }

  function buildAnimeNode(item) {
    var row = el('div', 'lh-item');
    row.appendChild(el('span', severityDotClass(item.reasons)));

    var main = el('div', 'lh-main');
    var titleRow = el('div', 'lh-title-row');
    titleRow.appendChild(el('span', 'lh-title', item.title));
    if (item.online) titleRow.appendChild(el('span', 'lh-badge', '在线卡'));
    main.appendChild(titleRow);

    var dir = item.dir || item.path || '';
    if (dir) {
      var pEl = el('div', 'lh-path', dir);
      pEl.title = dir;
      main.appendChild(pEl);
    }

    var reasonsWrap = el('div', 'lh-reasons');
    for (var i = 0; i < item.reasons.length; i++) {
      var r = item.reasons[i];
      var cls = r.sev === 'danger' ? 'lh-badge is-danger' : (r.sev === 'warn' ? 'lh-badge is-warn' : 'lh-badge');
      reasonsWrap.appendChild(el('span', cls, r.text));
    }
    main.appendChild(reasonsWrap);
    row.appendChild(main);

    var acts = el('div', 'lh-acts');
    if ((window.MHANIME && typeof window.MHANIME.openSeries === 'function')
      || (window.AC && typeof window.AC.openDetail === 'function')) {
      var detailBtn = el('button', 'ghost lh-act-btn', '详情');
      detailBtn.type = 'button';
      detailBtn.addEventListener('click', function () { openAnimeItem(item); });
      acts.appendChild(detailBtn);
    }
    if (!item.online && item.flags.missingEpisodes
      && window.MHANIME && typeof window.MHANIME.checkAndFill === 'function') {
      var fillBtn = el('button', 'ghost lh-act-btn', '补缺集');
      fillBtn.type = 'button';
      fillBtn.addEventListener('click', function () { fillAnimeMissing(item); });
      acts.appendChild(fillBtn);
    } else if (item.online) {
      acts.appendChild(el('span', 'lh-badge', '仅提示'));
    }
    row.appendChild(acts);
    return row;
  }

  function closeLibHealth() {
    if (activeShell) activeShell.close();
  }

  function fetchAnimeData() {
    if (typeof window.api !== 'function') return Promise.resolve(null);
    try {
      return Promise.resolve(window.api('/api/anime/list')).then(function (d) {
        return d || null;
      }, function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function openLibHealth(scope) {
    if (activeShell) closeLibHealth();

    var rawBooks = (typeof window.LIB !== 'undefined' && Array.isArray(window.LIB.books))
      ? window.LIB.books : [];
    var state = {
      audit: LH.audit(rawBooks, { anime: null }),
      animeData: null,
      scope: (scope === 'anime' ? 'anime' : 'manga'),
      filter: 'all',
      query: '',
      limit: PAGE_SIZE
    };

    var shell = MHUI.modalShell({ className: 'libhealth', html: '', backdrop: true });
    activeShell = shell;
    shell.promise.then(function () { if (activeShell === shell) activeShell = null; });
    var wrap = shell.wrap;
    var box = shell.box;

    /* Header */
    var mhead = el('div', 'mhead');
    var hTitle = el('div', 'lh-head-title');
    hTitle.appendChild(el('b', '', '库体检与合集建议'));
    var hSub = el('span', 'lh-head-sub', '离线分析 · 可确认修复 · 耗时 ' + state.audit.elapsedMs + ' ms');
    hTitle.appendChild(hSub);
    mhead.appendChild(hTitle);

    var hActs = el('div', 'lh-head-acts');
    var rescanBtn = el('button', 'ghost small', '重新体检');
    rescanBtn.type = 'button';
    hActs.appendChild(rescanBtn);
    var closeBtn = el('button', 'iconbtn mclose', '');
    closeBtn.type = 'button';
    closeBtn.title = '关闭（Esc）';
    closeBtn.setAttribute('aria-label', '关闭');
    if (window.ICON && typeof window.ICON.svg === 'function') closeBtn.innerHTML = window.ICON.svg('close', 16);
    else closeBtn.textContent = '×';
    hActs.appendChild(closeBtn);
    mhead.appendChild(hActs);
    box.appendChild(mhead);

    /* Summary strip */
    var summary = el('div', 'lh-summary');
    function makeStat(label, valClass) {
      var card = el('div', 'lh-stat');
      var labelEl = el('span', 'lh-stat-label', label);
      card.appendChild(labelEl);
      var val = el('span', 'lh-stat-val' + (valClass ? (' ' + valClass) : ''), '0');
      card.appendChild(val);
      summary.appendChild(card);
      return { labelEl: labelEl, valEl: val };
    }
    var statTotal = makeStat('总条目', '');
    var statIssues = makeStat('待处理问题', 'is-warn');
    var statSets = makeStat('建议合集', 'is-set');
    var statClean = makeStat('健康度', 'is-ok');
    box.appendChild(summary);

    /* Toolbar：第一行固定「范围 .seg + 搜索」，第二行独立 chips 区（超出横向滚动）。
       范围控件与搜索位置不随筛选 chips 数量变化而移动/换行，切换范围时外框像素级不动。 */
    var toolbar = el('div', 'lh-toolbar');
    var toolRow = el('div', 'lh-toolrow');

    var scopeSeg = el('div', 'lh-scope seg');
    scopeSeg.setAttribute('role', 'tablist');
    scopeSeg.setAttribute('aria-label', '体检范围');
    var thumb = el('span', 'seg-thumb');
    thumb.setAttribute('aria-hidden', 'true');
    scopeSeg.appendChild(thumb);
    var scopeBtns = {};
    [['manga', '漫画'], ['anime', '动画']].forEach(function (pair) {
      var b = el('button', pair[0] === state.scope ? 'on' : '', pair[1]);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', pair[0] === state.scope ? 'true' : 'false');
      b.addEventListener('click', function () {
        if (state.scope === pair[0]) return;
        state.scope = pair[0];
        state.filter = 'all';
        state.limit = PAGE_SIZE;
        syncScopeUI();
        renderChips();
        syncSummary();
        renderBody();
      });
      scopeSeg.appendChild(b);
      scopeBtns[pair[0]] = b;
    });
    toolRow.appendChild(scopeSeg);

    var searchInput = el('input', 'lh-search');
    searchInput.type = 'search';
    searchInput.placeholder = '筛选书名 / 路径 / 分类…';
    searchInput.setAttribute('aria-label', '筛选体检结果');
    var searchTimer = 0;
    searchInput.addEventListener('input', function () {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        state.query = String(searchInput.value || '').trim().toLowerCase();
        state.limit = PAGE_SIZE;
        renderBody();
      }, 120);
    });
    toolRow.appendChild(searchInput);
    toolbar.appendChild(toolRow);

    var chipsWrap = el('div', 'lh-chips');
    toolbar.appendChild(chipsWrap);
    box.appendChild(toolbar);

    /* Scrollable body */
    var body = el('div', 'lh-body');
    box.appendChild(body);

    /* Footer */
    var mfoot = el('div', 'mfoot');
    var footNote = el('span', 'lh-foot-note', '');
    mfoot.appendChild(footNote);
    var footActs = el('div', 'lh-foot-acts');
    var copyJsonBtn = el('button', 'ghost small', '复制 JSON 报告');
    copyJsonBtn.type = 'button';
    copyJsonBtn.addEventListener('click', function () {
      _.copyReport(_.buildJsonReport(state.audit), ' JSON 报告');
    });
    var copyMdBtn = el('button', 'ghost small', '复制 Markdown 清单');
    copyMdBtn.type = 'button';
    copyMdBtn.addEventListener('click', function () {
      _.copyReport(_.buildMarkdownReport(state.audit), ' Markdown 清单');
    });
    var doneBtn = el('button', 'ghost small', '关闭');
    doneBtn.type = 'button';
    footActs.appendChild(copyJsonBtn);
    footActs.appendChild(copyMdBtn);
    footActs.appendChild(doneBtn);
    mfoot.appendChild(footActs);
    box.appendChild(mfoot);

    function clearEl(node) {
      while (node.firstChild) node.removeChild(node.firstChild);
    }

    function currentFilters() {
      return state.scope === 'anime' ? ANIME_FILTERS : MANGA_FILTERS;
    }

    function currentCounts() {
      if (state.scope === 'anime') {
        return (state.audit.anime && state.audit.anime.counts) || {};
      }
      return state.audit.counts || {};
    }

    var chipRefs = {};

    function renderChips() {
      clearEl(chipsWrap);
      chipRefs = {};
      var list = currentFilters();
      for (var f = 0; f < list.length; f++) {
        (function (fd) {
          var btn = el('button', 'lh-chip' + (fd.id === state.filter ? ' on' : ''));
          btn.type = 'button';
          btn.appendChild(el('span', 'lh-chip-dot'));
          btn.appendChild(el('span', '', fd.label));
          var cnt = el('span', 'lh-chip-n', '0');
          btn.appendChild(cnt);
          btn.addEventListener('click', function () {
            state.filter = fd.id;
            state.limit = PAGE_SIZE;
            syncChips();
            renderBody();
          });
          chipsWrap.appendChild(btn);
          chipRefs[fd.id] = { btn: btn, cnt: cnt };
        })(list[f]);
      }
      syncChips();
    }

    function syncScopeUI() {
      Object.keys(scopeBtns).forEach(function (k) {
        var on = state.scope === k;
        scopeBtns[k].classList.toggle('on', on);
        scopeBtns[k].setAttribute('aria-selected', on ? 'true' : 'false');
      });
      searchInput.placeholder = state.scope === 'anime'
        ? '筛选动画名 / 目录 / 来源…'
        : '筛选书名 / 路径 / 分类…';
      if (window.SEG && typeof window.SEG.sync === 'function') {
        try { window.SEG.sync(scopeSeg); } catch (e) { }
      }
    }

    function syncSummary() {
      var a = state.audit;
      hSub.textContent = '离线分析 · 可确认修复 · 耗时 ' + a.elapsedMs + ' ms';
      var an = a.anime || { hasData: false, total: 0, issueEntries: 0, counts: {} };
      if (state.scope === 'anime') {
        statTotal.labelEl.textContent = '动画条目';
        statTotal.valEl.textContent = String(an.total);
        statIssues.labelEl.textContent = '问题条目';
        statIssues.valEl.textContent = String(an.issueEntries);
        statIssues.valEl.className = 'lh-stat-val' + (an.issueEntries > 0 ? ' is-warn' : ' is-ok');
        statSets.labelEl.textContent = '缺集';
        statSets.valEl.textContent = String((an.counts && an.counts.missingEpisodes) || 0);
        statSets.valEl.className = 'lh-stat-val' + (((an.counts && an.counts.missingEpisodes) || 0) > 0 ? ' is-warn' : ' is-ok');
        statClean.labelEl.textContent = '在线卡';
        statClean.valEl.textContent = String(an.onlineCount || 0);
        statClean.valEl.className = 'lh-stat-val';
      } else {
        statTotal.labelEl.textContent = '总条目';
        statTotal.valEl.textContent = String(a.total);
        statIssues.labelEl.textContent = '待处理问题';
        statIssues.valEl.textContent = String(a.issueEntries);
        statIssues.valEl.className = 'lh-stat-val' + (a.issueEntries > 0 ? ' is-warn' : ' is-ok');
        statSets.labelEl.textContent = '建议合集';
        statSets.valEl.textContent = String(a.setSuggestions.length);
        statSets.valEl.className = 'lh-stat-val is-set';
        statClean.labelEl.textContent = '健康度';
        statClean.valEl.textContent = a.cleanPct + '%';
        statClean.valEl.className = 'lh-stat-val' + (a.cleanPct >= 90 ? ' is-ok' : (a.cleanPct >= 60 ? ' is-warn' : ''));
      }
      var note = '分析内存中的漫画库条目与动画索引；所有修复操作均需确认，不会静默修改磁盘文件';
      if (an.hasData) {
        note += ' · 动画库 ' + an.total + ' 部（问题 ' + an.issueEntries + '）';
      } else if (a.animeCount > 0) {
        note += ' · 动画库当前 ' + a.animeCount + ' 部';
      }
      footNote.textContent = note;
    }

    function syncChips() {
      var c = currentCounts();
      var list = currentFilters();
      for (var i = 0; i < list.length; i++) {
        var id = list[i].id;
        var ref = chipRefs[id];
        if (!ref) continue;
        ref.btn.classList.toggle('on', state.filter === id);
        ref.cnt.textContent = String(c[id] || 0);
      }
    }

    function renderEmpty(title, desc) {
      var empty = el('div', 'lh-empty');
      empty.appendChild(el('b', '', title));
      empty.appendChild(el('p', '', desc));
      body.appendChild(empty);
    }

    function rescan() {
      var latest = (typeof window.LIB !== 'undefined' && Array.isArray(window.LIB.books))
        ? window.LIB.books : [];
      state.audit = LH.audit(latest, { anime: state.animeData });
      syncSummary();
      syncChips();
      renderBody();
    }

    function actionCtx() {
      return { onDone: rescan };
    }

    function appendMore(remain, unit) {
      if (remain <= 0) return;
      var moreWrap = el('div', 'lh-more-wrap');
      var moreBtn = el('button', 'ghost small', '加载更多（剩余 ' + remain + ' ' + unit + '）');
      moreBtn.type = 'button';
      moreBtn.addEventListener('click', function () {
        state.limit += PAGE_SIZE;
        renderBody();
      });
      moreWrap.appendChild(moreBtn);
      body.appendChild(moreWrap);
    }

    function renderMangaBody() {
      var a = state.audit;
      var q = state.query;
      if (!a.total) {
        renderEmpty('尚未加载本地书库条目', '请先进入漫画库等待书单加载完成，再点击「重新体检」。');
        return;
      }

      if (state.filter === 'sets') {
        var groups = a.setSuggestions;
        if (q) {
          groups = groups.filter(function (g) { return g.searchText.indexOf(q) >= 0; });
        }
        if (!groups.length) {
          renderEmpty(
            q ? '没有匹配的合集建议' : '未发现待归组的多卷系列',
            q ? '试试清空或缩短搜索词。' : '当前书名中未检测到新的同系列多卷候选，或相关条目已归入现有合集。'
          );
          return;
        }
        var gHead = el('div', 'lh-sec-head');
        gHead.appendChild(el('h3', '', '智能多卷合集建议'));
        gHead.appendChild(el('span', '', '共 ' + groups.length + ' 组'));
        body.appendChild(gHead);

        var gList = el('div', 'lh-list');
        var gShow = Math.min(groups.length, state.limit);
        for (var gi = 0; gi < gShow; gi++) {
          gList.appendChild(buildGroupNode(groups[gi], actionCtx()));
        }
        body.appendChild(gList);
        appendMore(groups.length - gShow, '组');
        return;
      }

      var filtered = a.issues.filter(function (it) {
        if (state.filter !== 'all' && !it.flags[state.filter]) return false;
        if (q && it.searchText.indexOf(q) < 0) return false;
        return true;
      });

      if (!filtered.length) {
        renderEmpty(
          q ? '没有匹配的问题条目' : '该分类下没有待处理问题',
          q ? '试试更换筛选条件或清空搜索关键词。' : '所有可见条目在此检查项下均表现正常，可切换「合集建议」查看可归组系列。'
        );
        return;
      }

      var iHead = el('div', 'lh-sec-head');
      iHead.appendChild(el('h3', '', '健康检查结果'));
      var headActs = el('div', 'lh-sec-acts');
      headActs.appendChild(el('span', '', '共 ' + filtered.length + ' 部'));
      if (state.filter === 'missingCover') {
        var batchCover = el('button', 'ghost small', '批量重生成封面（' + filtered.length + '）');
        batchCover.type = 'button';
        batchCover.addEventListener('click', function () {
          runCoverRegen(filtered.map(function (it) { return it.book; }), rescan);
        });
        headActs.appendChild(batchCover);
      } else if (state.filter === 'missingPages') {
        var batchPages = el('button', 'ghost small', '批量补生成阅读页（' + filtered.length + '）');
        batchPages.type = 'button';
        batchPages.addEventListener('click', function () {
          runGenMissingPages(filtered.map(function (it) { return it.book; }), rescan);
        });
        headActs.appendChild(batchPages);
      } else if (state.filter === 'missingTags') {
        var uncat = filtered.filter(function (it) { return !it.cat && it.book; });
        if (uncat.length) {
          var batchCat = el('button', 'ghost small', '批量改分类（' + uncat.length + '）');
          batchCat.type = 'button';
          batchCat.addEventListener('click', function () {
            runRecategorize(uncat.map(function (it) { return it.book; }), rescan);
          });
          headActs.appendChild(batchCat);
        }
      }
      iHead.appendChild(headActs);
      body.appendChild(iHead);

      var list = el('div', 'lh-list');
      var show = Math.min(filtered.length, state.limit);
      for (var ii = 0; ii < show; ii++) {
        list.appendChild(buildIssueNode(filtered[ii], actionCtx()));
      }
      body.appendChild(list);
      appendMore(filtered.length - show, '部');
    }

    function renderAnimeBody() {
      var an = state.audit.anime || { hasData: false, total: 0, issueEntries: 0, counts: {}, issues: [] };
      var q = state.query;
      if (!an.hasData || !an.total) {
        var emptyCopy = animeEmptyCopy(an);
        renderEmpty(emptyCopy.title, emptyCopy.desc);
        return;
      }
      var filtered = (an.issues || []).filter(function (it) {
        if (state.filter !== 'all' && !it.flags[state.filter]) return false;
        if (q && it.searchText.indexOf(q) < 0) return false;
        return true;
      });
      if (!filtered.length) {
        if (q) renderEmpty('没有匹配的动画问题条目', '试试更换筛选条件或清空搜索关键词。');
        else if (state.filter !== 'all') renderEmpty('该分类下没有动画问题条目', '可切换「全部问题」查看其他检查项。');
        else renderEmpty(animeEmptyCopy(an).title, animeEmptyCopy(an).desc);
        return;
      }

      var aHead = el('div', 'lh-sec-head');
      aHead.appendChild(el('h3', '', '动画库体检结果'));
      aHead.appendChild(el('span', '', '共 ' + filtered.length + ' 部'));
      body.appendChild(aHead);

      var list = el('div', 'lh-list');
      var show = Math.min(filtered.length, state.limit);
      for (var ii = 0; ii < show; ii++) {
        list.appendChild(buildAnimeNode(filtered[ii]));
      }
      body.appendChild(list);
      appendMore(filtered.length - show, '部');
    }

    function renderBody() {
      clearEl(body);
      if (state.scope === 'anime') renderAnimeBody();
      else renderMangaBody();
    }

    rescanBtn.addEventListener('click', function () {
      var latest = (typeof window.LIB !== 'undefined' && Array.isArray(window.LIB.books))
        ? window.LIB.books : [];
      fetchAnimeData().then(function (d) {
        if (d) state.animeData = d;
        state.audit = LH.audit(latest, { anime: state.animeData });
        state.limit = PAGE_SIZE;
        syncSummary();
        syncChips();
        renderBody();
        say('已完成重新体检', 2000);
      });
    });

    closeBtn.addEventListener('click', closeLibHealth);
    doneBtn.addEventListener('click', closeLibHealth);

    syncScopeUI();
    renderChips();
    syncSummary();
    renderBody();

    /* 打开后异步拉取动画库索引（不阻塞弹窗首屏），拿到后重算动画部分。 */
    fetchAnimeData().then(function (d) {
      if (activeShell !== shell) return;
      if (!d) return;
      state.animeData = d;
      state.audit = LH.audit(rawBooks, { anime: d });
      syncSummary();
      syncChips();
      renderBody();
    });
  }

  window.openLibHealth = openLibHealth;
  window.closeLibHealth = closeLibHealth;
  LH.open = openLibHealth;
  LH.close = closeLibHealth;
})();
