/* 离线库体检弹窗 UI：全程 createElement / textContent，经 window.LIBHEALTH 复用审计与导出。 */
(function () {
  'use strict';

  var LH = window.LIBHEALTH = window.LIBHEALTH || {};
  var _ = LH._ = LH._ || {};
  var PAGE_SIZE = 80;
  var activeModal = null;
  var activeEscPop = null;

  var FILTERS = [
    { id: 'all', label: '全部问题' },
    { id: 'missingCover', label: '缺封面' },
    { id: 'titleIssue', label: '重复 / 标题异常' },
    { id: 'missingTags', label: '未分类' },
    { id: 'metaIssue', label: '内容 / 路径异常' },
    { id: 'sets', label: '合集建议' }
  ];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function say(msg, ms) {
    if (typeof _.say === 'function') _.say(msg, ms);
    else if (typeof window.toast === 'function') window.toast(msg, ms);
  }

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

  function severityDotClass(reasons) {
    for (var i = 0; i < reasons.length; i++) {
      if (reasons[i].sev === 'danger') return 'lh-dot is-danger';
    }
    for (var j = 0; j < reasons.length; j++) {
      if (reasons[j].sev === 'warn') return 'lh-dot';
    }
    return 'lh-dot is-info';
  }

  function buildIssueNode(item) {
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
    row.appendChild(acts);
    return row;
  }

  function buildGroupNode(group) {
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
    head.appendChild(el('span', 'lh-group-meta', group.memberCount + ' 卷候选'));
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

  function closeLibHealth() {
    var wrap = activeModal;
    if (!wrap) return;
    activeModal = null;
    if (activeEscPop) {
      try { activeEscPop(); } catch (e) { }
      activeEscPop = null;
    }
    if (window.MHMOTION && typeof window.MHMOTION.leave === 'function') {
      window.MHMOTION.leave(wrap, function () {
        if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      });
    } else if (wrap.parentNode) {
      wrap.parentNode.removeChild(wrap);
    }
  }

  function openLibHealth() {
    if (activeModal) closeLibHealth();

    var rawBooks = (typeof window.LIB !== 'undefined' && Array.isArray(window.LIB.books))
      ? window.LIB.books : [];
    var state = {
      audit: LH.audit(rawBooks),
      filter: 'all',
      query: '',
      limit: PAGE_SIZE
    };

    var wrap = el('div', 'modal libhealth');
    var box = el('div', 'modalbox');

    /* Header */
    var mhead = el('div', 'mhead');
    var hTitle = el('div', 'lh-head-title');
    hTitle.appendChild(el('b', '', '库体检与合集建议'));
    var hSub = el('span', 'lh-head-sub', '离线只读 · 耗时 ' + state.audit.elapsedMs + ' ms');
    hTitle.appendChild(hSub);
    mhead.appendChild(hTitle);

    var hActs = el('div', 'lh-head-acts');
    var rescanBtn = el('button', 'ghost small', '重新体检');
    rescanBtn.type = 'button';
    hActs.appendChild(rescanBtn);
    var closeBtn = el('button', 'ghost iconbtn lh-close-btn', '×');
    closeBtn.type = 'button';
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭');
    hActs.appendChild(closeBtn);
    mhead.appendChild(hActs);
    box.appendChild(mhead);

    /* Summary strip */
    var summary = el('div', 'lh-summary');
    function makeStat(label, valClass) {
      var card = el('div', 'lh-stat');
      card.appendChild(el('span', 'lh-stat-label', label));
      var val = el('span', 'lh-stat-val' + (valClass ? (' ' + valClass) : ''), '0');
      card.appendChild(val);
      summary.appendChild(card);
      return val;
    }
    var statTotal = makeStat('总条目', '');
    var statIssues = makeStat('待处理问题', 'is-warn');
    var statSets = makeStat('建议合集', 'is-set');
    var statClean = makeStat('健康度', 'is-ok');
    box.appendChild(summary);

    /* Toolbar */
    var toolbar = el('div', 'lh-toolbar');
    var chipsWrap = el('div', 'lh-chips');
    var chipRefs = {};
    for (var f = 0; f < FILTERS.length; f++) {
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
      })(FILTERS[f]);
    }
    toolbar.appendChild(chipsWrap);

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
    toolbar.appendChild(searchInput);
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
    var doneBtn = el('button', 'primary small', '关闭');
    doneBtn.type = 'button';
    footActs.appendChild(copyJsonBtn);
    footActs.appendChild(copyMdBtn);
    footActs.appendChild(doneBtn);
    mfoot.appendChild(footActs);
    box.appendChild(mfoot);

    wrap.appendChild(box);

    function clearEl(node) {
      while (node.firstChild) node.removeChild(node.firstChild);
    }

    function syncSummary() {
      var a = state.audit;
      hSub.textContent = '离线只读 · 耗时 ' + a.elapsedMs + ' ms';
      statTotal.textContent = String(a.total);
      statIssues.textContent = String(a.issueEntries);
      statIssues.className = 'lh-stat-val' + (a.issueEntries > 0 ? ' is-warn' : ' is-ok');
      statSets.textContent = String(a.setSuggestions.length);
      statClean.textContent = a.cleanPct + '%';
      statClean.className = 'lh-stat-val' + (a.cleanPct >= 90 ? ' is-ok' : (a.cleanPct >= 60 ? ' is-warn' : ''));
      var note = '仅分析内存中的漫画库条目（不会修改磁盘文件）';
      if (a.animeCount > 0) {
        note += ' · 动画库当前 ' + a.animeCount + ' 部（暂未暴露原始列表）';
      }
      footNote.textContent = note;
    }

    function syncChips() {
      var c = state.audit.counts;
      for (var i = 0; i < FILTERS.length; i++) {
        var id = FILTERS[i].id;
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

    function renderBody() {
      clearEl(body);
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
          gList.appendChild(buildGroupNode(groups[gi]));
        }
        body.appendChild(gList);

        if (groups.length > gShow) {
          var gMoreWrap = el('div', 'lh-more-wrap');
          var gMoreBtn = el('button', 'ghost small', '加载更多（剩余 ' + (groups.length - gShow) + ' 组）');
          gMoreBtn.type = 'button';
          gMoreBtn.addEventListener('click', function () {
            state.limit += PAGE_SIZE;
            renderBody();
          });
          gMoreWrap.appendChild(gMoreBtn);
          body.appendChild(gMoreWrap);
        }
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
      iHead.appendChild(el('span', '', '共 ' + filtered.length + ' 部'));
      body.appendChild(iHead);

      var list = el('div', 'lh-list');
      var show = Math.min(filtered.length, state.limit);
      for (var ii = 0; ii < show; ii++) {
        list.appendChild(buildIssueNode(filtered[ii]));
      }
      body.appendChild(list);

      if (filtered.length > show) {
        var moreWrap = el('div', 'lh-more-wrap');
        var moreBtn = el('button', 'ghost small', '加载更多（剩余 ' + (filtered.length - show) + ' 部）');
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', function () {
          state.limit += PAGE_SIZE;
          renderBody();
        });
        moreWrap.appendChild(moreBtn);
        body.appendChild(moreWrap);
      }
    }

    rescanBtn.addEventListener('click', function () {
      var latest = (typeof window.LIB !== 'undefined' && Array.isArray(window.LIB.books))
        ? window.LIB.books : [];
      state.audit = LH.audit(latest);
      state.limit = PAGE_SIZE;
      syncSummary();
      syncChips();
      renderBody();
      say('已完成重新体检', 2000);
    });

    closeBtn.addEventListener('click', closeLibHealth);
    doneBtn.addEventListener('click', closeLibHealth);
    wrap.addEventListener('click', function (ev) {
      if (ev.target === wrap) closeLibHealth();
    });

    syncSummary();
    syncChips();
    renderBody();

    activeModal = wrap;
    activeEscPop = (window.MHESC && typeof window.MHESC.push === 'function')
      ? window.MHESC.push(closeLibHealth, { modal: true }) : null;
    document.body.appendChild(wrap);
  }

  function bindTrigger() {
    if (typeof document === 'undefined' || !document.getElementById) return;
    var btn = document.getElementById('libHealthBtn');
    if (!btn || btn.dataset.lhBound === '1') return;
    btn.dataset.lhBound = '1';
    btn.addEventListener('click', openLibHealth);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading' && document.addEventListener) {
      document.addEventListener('DOMContentLoaded', bindTrigger);
    } else {
      bindTrigger();
    }
  }

  window.openLibHealth = openLibHealth;
  window.closeLibHealth = closeLibHealth;
  LH.open = openLibHealth;
  LH.close = closeLibHealth;
})();
