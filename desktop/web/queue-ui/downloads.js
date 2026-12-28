/** 下载与队列子模块：downloads.js（独立主标签 #tab-dl 的下载列表渲染与事件委托）。 */
window.MHQ_DOWNLOADS = function (C) {
  'use strict';

  C = C || {};

  function getEl(id) {
    try { return (typeof C.$ === 'function') ? C.$(id) : null; } catch (e) { return null; }
  }

  function escH(s) {
    var v = (s == null) ? '' : String(s);
    if (typeof esc === 'function') return esc(v);
    if (typeof window !== 'undefined' && typeof window.esc === 'function') return window.esc(v);
    return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtB(n) {
    if (typeof fmtBytes === 'function') return fmtBytes(n);
    if (typeof window !== 'undefined' && typeof window.fmtBytes === 'function') return window.fmtBytes(n);
    var v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var i = -1;
    do { v = v / 1024; i++; } while (v >= 1024 && i < units.length - 1);
    return v.toFixed(1) + ' ' + units[i];
  }

  function showToast(msg, ms) {
    try {
      if (typeof toast === 'function') { toast(msg, ms); return; }
      if (typeof window !== 'undefined' && typeof window.toast === 'function') window.toast(msg, ms);
    } catch (e) { /* 忽略提示失败 */ }
  }

  function askConfirm(msg) {
    try {
      if (typeof appConfirm === 'function') return appConfirm(msg);
      if (typeof window !== 'undefined' && typeof window.appConfirm === 'function') return window.appConfirm(msg);
    } catch (e) { /* 忽略确认失败 */ }
    return Promise.resolve(false);
  }

  function postApi(url, body) {
    try {
      if (typeof post === 'function') return Promise.resolve(post(url, body));
      if (typeof window !== 'undefined' && typeof window.post === 'function') return Promise.resolve(window.post(url, body));
    } catch (e) { return Promise.reject(e); }
    return Promise.reject(new Error('post 不可用'));
  }

  function setText(el, val) {
    if (el && el.textContent !== val) el.textContent = val;
  }

  function setHidden(el, hidden) {
    var h = !!hidden;
    if (el && el.hidden !== h) el.hidden = h;
  }

  var pendingBtDel = {};         // 已点删除、尚未到期的 BT 任务 hash：先隐藏，撤回即恢复
  var lastManga = '';
  var lastMangaActs = '';
  var lastOnline = '';
  var lastAnime = '';

  var DL_TEXT = { pending: '排队中', running: '正在下载', done: '已完成',
    error: '失败', cancelled: '已取消' };
  var BT_STATE = { initializing: '准备中', live: '下载中', paused: '已暂停',
    error: '出错' };
  var RUN_TEXT = { listing: '读取章节中', downloading: '正在下载', finishing: '正在打包',
    paused: '已暂停', done: '已完成', error: '失败', cancelled: '已取消' };

  function readUploads() {
    try {
      if (typeof queueItems !== 'undefined' && queueItems) return queueItems;
    } catch (e) { /* 未初始化 */ }
    return [];
  }

  function mangaAll() {
    try {
      var a = (window.MHDL && window.MHDL.items) || [];
      return (a && typeof a.filter === 'function') ? a : [];
    } catch (e) { return []; }
  }

  function rawAni() {
    try {
      var a = (window.ANIDL && window.ANIDL.items) || [];
      return (a && typeof a.filter === 'function') ? a : [];
    } catch (e) { return []; }
  }

  function onlineRun() {
    try {
      if (window.ONLINE && typeof window.ONLINE.downloadRun === 'function') {
        return window.ONLINE.downloadRun();
      }
    } catch (e) { /* 在线模块未加载 */ }
    return null;
  }

  function bucketOf(st, doneFlag) {
    if (doneFlag || st === 'done' || st === 'skipped') return 'done';
    if (st === 'error' || st === 'cancelled') return 'error';
    return 'live';
  }

  function btBucket(t) {
    if (t && t.done) return 'done';
    if (t && t.state === 'error') return 'error';
    return 'live';
  }

  function runBucket(run) {
    var s = run && run.status;
    if (s === 'done') return 'done';
    if (s === 'error' || s === 'cancelled') return 'error';
    return 'live';
  }

  function orderRows(list, bucketFn, filterVal) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var b = bucketFn(item);
      if (filterVal !== 'all' && filterVal !== b) continue;
      out.push({ item: item, b: b, i: i });
    }
    var rank = { live: 0, error: 1, done: 2 };
    out.sort(function (a, c) { return (rank[a.b] - rank[c.b]) || (a.i - c.i); });
    return out;
  }

  function mangaPct(it) {
    if (it.status === 'done') return 100;
    var n = Number(it.pages) || 0;
    if (n > 0) {
      var d = Number(it.done) || 0;
      return Math.max(0, Math.min(100, Math.round(d / n * 100)));
    }
    return 0;
  }

  function mangaRow(it, bucket) {
    it = it || {};
    var pct = mangaPct(it);
    var statusText = DL_TEXT[it.status] || it.status || '';
    var pages = Number(it.pages) || 0;
    var done = Number(it.done) || 0;
    var fmtName = !it.format ? '' : (it.format === 'folder' ? '目录' : String(it.format).toUpperCase());
    var meta = (fmtName ? fmtName + ' · ' : '')
      + (pages > 0 ? done + '/' + pages + ' 页' : '')
      + (it.error ? ' · ' + it.error : '');
    if (!meta) meta = statusText;
    var out = it.out || '';
    var titleRaw = it.title || '';
    var btn = out
      ? '<button type="button" class="ghost small" data-dl-act="open-path" data-path="' + escH(out) + '">打开位置</button>'
      : '';
    var html = '<div class="dlh-row' + (bucket === 'error' ? ' is-error' : '') + '">'
      + '<div class="dlh-row-t"><b title="' + escH(titleRaw) + '">' + escH(it.title || '未命名') + '</b>'
      + '<span class="dlh-badge ' + bucket + '">' + escH(statusText) + '</span>'
      + '<div class="dlh-row-acts">' + btn + '</div></div>';
    if (bucket !== 'done') {
      html += '<div class="dlh-prog"><div class="dlh-bar"><i style="width:' + pct + '%"></i></div>'
        + '<span class="dlh-pct">' + pct + '%</span></div>';
    }
    html += '<div class="dlh-sub2"' + (out ? ' title="' + escH(out) + '"' : '') + '>'
      + escH(meta) + '</div></div>';
    return html;
  }

  function btLine(t) {
    if (t.done) return '已完成 · ' + fmtB(t.size);
    var bits = [];
    if (t.speed) bits.push(fmtB(t.speed) + '/s');
    else bits.push(BT_STATE[t.state] || '等引擎调度');
    if ((t.engine || '') !== 'librqbit') {
      bits.push('做种 ' + (Number(t.seeds) || 0) + '/' + (Number(t.swarm) || 0));
      if (Number(t.availability) > 0) {
        bits.push('可用性 ' + Number(t.availability).toFixed(2));
      }
    }
    if (Number(t.left) > 0) bits.push('剩余 ' + fmtB(t.left));
    return bits.join(' · ');
  }

  function animeRow(t) {
    t = t || {};
    var bucket = btBucket(t);
    var pct = Math.max(0, Math.min(100, Math.round((Number(t.progress) || 0) * 100)));
    var stuck = !t.done && !Number(t.speed)
      && (t.engine || '') !== 'librqbit' && !Number(t.seeds);
    var badgeText;
    if (t.done) badgeText = '已完成';
    else if (t.state === 'error') badgeText = '出错';
    else badgeText = BT_STATE[t.state] || '等引擎调度';
    var path = t.path || '';
    var acts = '';
    if (path) {
      acts += '<button type="button" class="ghost small" data-dl-act="open-path" data-path="'
        + escH(path) + '">打开目录</button>';
    }
    if (!t.done) {
      var paused = t.state === 'paused';
      acts += '<button type="button" class="ghost small btps" data-btps="' + escH(t.hash || '')
        + '" data-paused="' + (paused ? '1' : '0') + '" title="暂停或继续（已下字节保留）">'
        + (paused ? '继续' : '暂停') + '</button>';
    }
    acts += '<button type="button" class="ghost small danger-act btdel" data-btdel="'
      + escH(t.hash || '') + '" title="删除任务（含已下载文件）">删除</button>';
    var cls = 'dlh-row dl-bt' + (stuck ? ' is-stall' : '') + (bucket === 'error' ? ' is-error' : '');
    var html = '<div class="' + cls + '">'
      + '<div class="dlh-row-t"><b title="' + escH(t.name || '') + '">' + escH(t.name || '') + '</b>'
      + '<span class="dlh-badge ' + bucket + '">' + escH(badgeText) + '</span>'
      + '<div class="dlh-row-acts">' + acts + '</div></div>';
    if (!t.done) {
      html += '<div class="dlh-prog"><div class="dlh-bar"><i style="width:' + pct + '%"></i></div>'
        + '<span class="dlh-pct">' + pct + '%</span></div>';
    }
    html += '<div class="dlh-sub2" title="' + escH(path) + '">' + escH(btLine(t)) + '</div></div>';
    return html;
  }

  function onlinePct(run) {
    var n = Number(run.pageTotal) || 0;
    var d = Number(run.pageDone) || 0;
    if (!(n > 0)) {
      n = Number(run.chapterTotal) || 0;
      d = Number(run.chapterIndex) || 0;
    }
    if (!(n > 0)) return 0;
    return Math.max(0, Math.min(100, Math.round(d / n * 100)));
  }

  function onlineCard(run, bucket) {
    var title = escH(run.comicTitle || run.title || '在线漫画下载');
    var statusText = escH(RUN_TEXT[run.status] || run.status || '');
    var pct = onlinePct(run);
    var bits = [];
    if (run.curChapter) bits.push(String(run.curChapter));
    if (Number(run.chapterTotal) > 0) {
      bits.push('第 ' + (Number(run.chapterIndex) || 0) + '/' + Number(run.chapterTotal) + ' 话');
    }
    if (Number(run.pageTotal) > 0) {
      bits.push('本话 ' + (Number(run.pageDone) || 0) + '/' + Number(run.pageTotal) + ' 页');
    }
    if (run.lastMsg) bits.push(String(run.lastMsg));
    var detail = escH(bits.join(' · '));
    var btns = '';
    if (bucket === 'live') {
      if (run.status === 'paused') {
        btns += '<button type="button" class="ghost small" data-dl-act="online-resume">继续下载</button>';
      }
      btns += '<button type="button" class="ghost small" data-dl-act="online-cancel">取消批次</button>';
    }
    var html = '<div class="dlh-onl-h"><b>' + title + '</b>'
      + '<span class="dlh-badge ' + bucket + '">' + statusText + '</span>'
      + '<div class="dlh-row-acts">' + btns + '</div></div>';
    if (bucket !== 'done') {
      html += '<div class="dlh-prog"><div class="dlh-bar"><i style="width:' + pct + '%"></i></div>'
        + '<span class="dlh-pct">' + pct + '%</span></div>';
    }
    html += '<div class="dlh-sub2">' + detail + '</div>';
    return html;
  }

  function render() {
    var rawManga = mangaAll();
    var rawBtAll = rawAni();
    var aniVisible = rawBtAll.filter(function (t) { return t && !pendingBtDel[t.hash]; });
    var filterVal = 'all';
    try {
      if (typeof C.getFilter === 'function') filterVal = C.getFilter() || 'all';
    } catch (e) { filterVal = 'all'; }

    var mhdlRunning = false;
    var dest = '';
    try {
      mhdlRunning = !!(window.MHDL && window.MHDL.running);
      dest = (window.MHDL && window.MHDL.dest) || '';
    } catch (e) { /* 模块未加载 */ }

    /* ---------- 漫画本地下载 ---------- */
    var mangaOrder = orderRows(rawManga, function (it) {
      return bucketOf(it && it.status);
    }, filterVal);
    var mangaHtml = mangaOrder.map(function (row) {
      return mangaRow(row.item, row.b);
    }).join('');
    if (mangaHtml !== lastManga) {
      lastManga = mangaHtml;
      var listEl = getEl('dlMangaList');
      if (listEl) listEl.innerHTML = mangaHtml;
    }

    var actsHtml = '';
    if (mhdlRunning) {
      actsHtml += '<button type="button" class="ghost small" data-dl-act="manga-stop">停止下载</button>';
    }
    var canClear = false;
    for (var i = 0; i < rawManga.length; i++) {
      var ms = rawManga[i] && rawManga[i].status;
      if (ms === 'done' || ms === 'error' || ms === 'cancelled') { canClear = true; break; }
    }
    if (canClear) {
      actsHtml += '<button type="button" class="ghost small" data-dl-act="manga-clear">清除</button>';
    }
    if (actsHtml !== lastMangaActs) {
      lastMangaActs = actsHtml;
      var actsEl = getEl('dlMangaActs');
      if (actsEl) actsEl.innerHTML = actsHtml;
    }

    var destEl = getEl('dlMangaDest');
    var destPathEl = getEl('dlMangaDestPath');
    if (dest) {
      setHidden(destEl, false);
      if (destPathEl) {
        setText(destPathEl, dest);
        if (destPathEl.title !== dest) destPathEl.title = dest;
      }
    } else {
      setHidden(destEl, true);
    }

    /* ---------- 在线漫画批次 ---------- */
    var run = onlineRun();
    var runActive = !!(run && run.status && run.status !== 'idle');
    var rBucket = runActive ? runBucket(run) : '';
    var onlineShow = runActive && (filterVal === 'all' || filterVal === rBucket);
    var onlineBox = getEl('dlOnlineBox');
    setHidden(onlineBox, !onlineShow);
    if (!onlineShow) {
      if (lastOnline !== '') {
        lastOnline = '';
        if (onlineBox) onlineBox.innerHTML = '';
      }
    } else {
      var onlineHtml = onlineCard(run, rBucket);
      if (onlineHtml !== lastOnline) {
        lastOnline = onlineHtml;
        if (onlineBox) onlineBox.innerHTML = onlineHtml;
      }
    }

    /* ---------- 动画 BT 下载 ---------- */
    var animeOrder = orderRows(aniVisible, btBucket, filterVal);
    var animeHtml = animeOrder.map(function (row) {
      return animeRow(row.item);
    }).join('');
    if (animeHtml !== lastAnime) {
      lastAnime = animeHtml;
      var alistEl = getEl('dlAnimeList');
      if (alistEl) alistEl.innerHTML = animeHtml;
    }

    /* ---------- 计数、空态、目的地 ---------- */
    setText(getEl('dlMangaCount'), String(rawManga.length));
    var mangaEmpty = (mangaHtml === '' && !onlineShow);
    setHidden(getEl('dlMangaEmpty'), !mangaEmpty);
    setText(getEl('dlMangaEmptyTitle'),
      ((rawManga.length > 0 || runActive) && filterVal !== 'all') ? '当前筛选下没有任务' : '暂无漫画下载');

    setText(getEl('dlAnimeCount'), String(aniVisible.length));
    setHidden(getEl('dlAnimeEmpty'), !(animeHtml === ''));
    setText(getEl('dlAnimeEmptyTitle'),
      (aniVisible.length > 0 && filterVal !== 'all') ? '当前筛选下没有任务' : '暂无动画下载');

    /* ---------- 全局汇总 ---------- */
    if (typeof C.onSummary === 'function') {
      var live = 0, done = 0, error = 0;
      var j, b;
      for (j = 0; j < rawManga.length; j++) {
        b = bucketOf(rawManga[j] && rawManga[j].status);
        if (b === 'live') live++; else if (b === 'done') done++; else error++;
      }
      for (j = 0; j < aniVisible.length; j++) {
        b = btBucket(aniVisible[j]);
        if (b === 'live') live++; else if (b === 'done') done++; else error++;
      }
      var ups = readUploads();
      for (j = 0; j < ups.length; j++) {
        b = bucketOf(ups[j] && ups[j].status);
        if (b === 'live') live++; else if (b === 'done') done++; else error++;
      }
      try { C.onSummary({ live: live, done: done, error: error }); } catch (e) { /* 忽略汇总失败 */ }
    }
  }

  function onClick(ev) {
    if (!ev) return;
    var target = ev.target;
    function closest(sel) {
      if (target && typeof target.closest === 'function') return target.closest(sel);
      return null;
    }

    /* 1) 暂停 / 继续 BT 任务 */
    var ps = closest('[data-btps]');
    if (ps) {
      ev.preventDefault();
      ev.stopPropagation();
      var ph = ps.getAttribute('data-btps') || '';
      if (!ph) return;
      var to = ps.getAttribute('data-paused') !== '1';
      ps.disabled = true;
      postApi('/api/anime/task/pause', { hash: ph, paused: to }).then(function (r) {
        if (!r || r.ok === false) {
          ps.disabled = false;
          showToast('没切过来：' + ((r && r.error) || '未知原因'), 4200);
          return;
        }
        ps.disabled = false;
        try {
          var arr = (window.ANIDL && window.ANIDL.items) || [];
          for (var k = 0; k < arr.length; k++) {
            if (arr[k] && String(arr[k].hash) === String(ph)) {
              arr[k].state = to ? 'paused' : 'live';
              if (to) arr[k].speed = 0;
            }
          }
          if (window.ANIDL) {
            window.ANIDL._at = 0;
            if (typeof window.ANIDL.poll === 'function') window.ANIDL.poll();
          }
        } catch (e) { }
        showToast(to ? '已暂停（已下的字节都留着）' : '已继续', 2400);
        render();
      }).catch(function (e) {
        ps.disabled = false;
        showToast('没切过来：' + ((e && e.message) || e), 4200);
      });
      return;
    }

    /* 2) 删除 BT 任务（支持撤回） */
    var b = closest('[data-btdel]');
    if (b) {
      ev.preventDefault();
      ev.stopPropagation();
      var h = b.getAttribute('data-btdel') || '';
      if (!h) return;
      var task = rawAni().filter(function (t) {
        return t && String(t.hash) === String(h);
      })[0] || {};
      var taskName = task.name || h;
      var runRemove = function () {
        b.disabled = true;
        postApi('/api/anime/task/remove', { hash: h, files: true }).then(function (r) {
          if (!r || r.ok === false) {
            b.disabled = false;
            delete pendingBtDel[h];
            render();
            showToast('任务没删掉：' + ((r && r.error) || '未知原因'), 4800);
            return;
          }
          delete pendingBtDel[h];
          showToast('任务已删除（含已下载文件）', 3600);
          render();
          try {
            if (window.ANIDL && typeof window.ANIDL.poll === 'function') window.ANIDL.poll();
          } catch (e) { /* 引擎未就绪 */ }
          try {
            if (typeof window.ANI_RELOAD === 'function') window.ANI_RELOAD();
          } catch (e) { /* 未加载 */ }
        }).catch(function (e) {
          b.disabled = false;
          delete pendingBtDel[h];
          render();
          showToast('任务没删掉：' + ((e && e.message) || e), 4800);
        });
      };
      if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
        pendingBtDel[h] = 1;
        render();
        window.MHUNDO.defer({
          msg: '已删除下载任务《' + taskName + '》',
          run: runRemove,
          cancel: function () {
            delete pendingBtDel[h];
            render();
          }
        });
        return;
      }
      Promise.resolve(askConfirm('删除这个下载任务？\n'
        + '· 停止并从下载引擎移除任务\n'
        + '· **已经下到一半的文件也一起删掉**（不进回收站）')).then(function (yes) {
        if (!yes) return;
        pendingBtDel[h] = 1;
        render();
        runRemove();
      });
      return;
    }

    /* 3) 各数据块动作 */
    var el = closest('[data-dl-act]');
    if (!el) return;
    var act = el.getAttribute('data-dl-act') || '';

    if (act === 'open-path') {
      var p = el.getAttribute('data-path') || '';
      if (!p) return;
      postApi('/api/reveal', { path: p }).then(function (r) {
        if (r && r.ok === false) showToast('打开失败：' + (r.error || ''), 3600);
      }).catch(function (e) {
        showToast('打开失败：' + ((e && e.message) || e), 3600);
      });
      return;
    }

    if (act === 'open-dest') {
      var dp = '';
      try { dp = (window.MHDL && window.MHDL.dest) || ''; } catch (e) { dp = ''; }
      if (!dp) return;
      postApi('/api/reveal', { path: dp }).then(function (r) {
        if (r && r.ok === false) showToast('打开失败：' + (r.error || ''), 3600);
      }).catch(function (e) {
        showToast('打开失败：' + ((e && e.message) || e), 3600);
      });
      return;
    }

    if (act === 'manga-stop') {
      postApi('/api/download/cancel', {}).then(function (r) {
        showToast((r && r.message) || '正在停止…', 4000);
      }).catch(function () {
        showToast('停止失败：后端没响应', 4000);
      });
      return;
    }

    if (act === 'manga-clear') {
      postApi('/api/download/clear', {}).then(function (r) {
        if (r && r.download) {
          window.MHDL = window.MHDL || {};
          window.MHDL.items = r.download.items || [];
          window.MHDL.running = !!r.download.running;
        }
        lastManga = '';
        lastMangaActs = '';
        render();
        if (typeof C.ensureTick === 'function') C.ensureTick();
      }).catch(function (e) {
        showToast('清除失败：' + ((e && e.message) || e), 4000);
      });
      return;
    }

    if (act === 'online-cancel') {
      try {
        if (window.ONLINE && typeof window.ONLINE.cancelDownload === 'function') {
          window.ONLINE.cancelDownload();
        }
      } catch (e) { /* 在线模块未就绪 */ }
      render();
      return;
    }

    if (act === 'online-resume') {
      try {
        if (window.ONLINE && typeof window.ONLINE.resumeDownload === 'function') {
          window.ONLINE.resumeDownload();
        }
      } catch (e) { /* 在线模块未就绪 */ }
      render();
      return;
    }
  }

  if (C.root && typeof C.root.addEventListener === 'function') {
    C.root.addEventListener('click', onClick, false);
  }

  function sources() {
    return {
      scope: 'all-downloads',
      uploads: readUploads().slice(),
      downloads: mangaAll().slice(),
      bt: rawAni().slice()
    };
  }

  function isActive() {
    try {
      if (window.MHDL && window.MHDL.running) return true;
    } catch (e) { /* 未加载 */ }
    var items = mangaAll();
    for (var i = 0; i < items.length; i++) {
      var s = items[i] && items[i].status;
      if (s === 'pending' || s === 'running') return true;
    }
    var bt = rawAni();
    for (var j = 0; j < bt.length; j++) {
      var t = bt[j];
      if (t && !t.done && t.state !== 'error' && !pendingBtDel[t.hash]) return true;
    }
    var run = onlineRun();
    var rs = run && run.status;
    if (rs === 'listing' || rs === 'downloading' || rs === 'finishing') return true;
    return false;
  }

  window.syncDownloadUI = function () {
    render();
    if (typeof C.ensureTick === 'function') C.ensureTick();
  };

  render();

  return {
    render: render,
    sources: sources,
    isActive: isActive,
    refresh: function () { render(); }
  };
};
