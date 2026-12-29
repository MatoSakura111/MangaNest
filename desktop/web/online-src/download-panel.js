/** 在线下载子模块：download-panel.js — 下载弹层、待续任务会话持久化与统一批次执行。 */
window.MHONLINE_DL_PANEL = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var RUN, chapterLabel, chapterListOf, cloneChap, defaultCheckedIndexes, findSub, isBatchRunning, isChapterDownloaded, isWebClient, loadSubsDoc, pickChapters, realDeps, recordManualDownload, reduceRemainingChapters, refreshShelf, requestCancel, runChapters, setStatusBar, syncDownloadedSets;

  var SESSION_PENDING_KEY = 'mhOnlineDlPending';
  /* FE-14: single visibilitychange handler + timer owned at module level, cleaned on close. */
  var panelTimer = null;
  var visHandler = null;
  function stopPanelTimer() {
    if (panelTimer) { clearInterval(panelTimer); panelTimer = null; }
  }
  function unbindPanelVis() {
    if (visHandler) {
      try { document.removeEventListener('visibilitychange', visHandler); } catch (e) { console.warn('[download-panel] remove visibilitychange failed', e); }
      visHandler = null;
    }
    stopPanelTimer();
  }

  /* ---------------- 待续任务会话持久化 ---------------- */
  function savePendingSession(batch) {
    if (!batch) return;
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.setItem(SESSION_PENDING_KEY, JSON.stringify({
          source: batch.source,
          comicId: batch.comicId,
          comicTitle: batch.comicTitle,
          destDir: batch.destDir || '',
          total: batch.total || 0,
          picked: (batch.picked || []).map(cloneChap),
        }));
      }
    } catch (e) { }
  }

  function loadPendingSession() {
    try {
      if (typeof window === 'undefined' || !window.sessionStorage) return null;
      var raw = window.sessionStorage.getItem(SESSION_PENDING_KEY);
      if (!raw) return null;
      var b = JSON.parse(raw);
      if (b && Array.isArray(b.picked) && b.picked.length) return b;
    } catch (e) { }
    return null;
  }

  function clearPendingSession() {
    unbindPanelVis();
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) window.sessionStorage.removeItem(SESSION_PENDING_KEY);
    } catch (e) { }
  }

  /* ---------------- 弹层 ---------------- */

  function dialogHtml(comicTitle, dir, list) {
    return ''
      + '<div class="ondlbox">'
      + '<p class="hint">书名：<b>' + O.esc0(comicTitle) + '</b></p>'
      + '<div class="ondl-tools">'
      + '<button type="button" class="ghost small" id="ondlAll">全选</button>'
      + '<button type="button" class="ghost small" id="ondlUndl">只看未下载</button>'
      + '<span class="sp"></span>'
      + '<span class="hint" id="ondlPickN"></span>'
      + '</div>'
      + '<div class="ondl-list" id="ondlList"></div>'
      + '<div class="ondl-dest"><span class="hint">落点</span><code id="ondlDir"></code>'
      + '<button type="button" class="ghost small" id="ondlChangeDir">更改</button></div>'
      + '<div class="ondl-foot">'
      + '<button type="button" class="primary small" id="ondlGo">开始下载</button>'
      + '<button type="button" class="ghost small" id="ondlStop" disabled>停止</button>'
      + '<span class="hint" id="ondlProg"></span>'
      + '</div></div>';
  }

  function progressText() {
    if (RUN.status === 'listing') return '准备下载…';
    if (RUN.status === 'finishing') return '正在打包「' + (RUN.curChapter || '') + '」…';
    if (RUN.status === 'downloading') {
      if (RUN.pageTotal > 0) {
        return '正在下载「' + (RUN.curChapter || '') + '」第 ' + RUN.pageDone + '/' + RUN.pageTotal
          + ' 页（' + RUN.chapterIndex + '/' + RUN.chapterTotal + ' 话）';
      }
      return RUN.lastMsg || '正在下载…';
    }
    return RUN.lastMsg || '';
  }

  /** 统一批次执行：弹层与「继续下载」共用同一段状态机/收尾逻辑。 */
  async function startBatchRun(batch, opts) {
    opts = opts || {};
    var token = { cancelled: false };
    RUN.cancelToken = token;
    RUN.token = token;
    RUN.status = 'listing';
    RUN.comicTitle = batch.comicTitle || '';
    RUN.title = batch.comicTitle || '';
    RUN.source = batch.source || '';
    RUN.comicId = batch.comicId || '';
    RUN.destDir = batch.destDir || '';
    RUN.taskId = '';
    RUN.chapterIndex = 0;
    RUN.chapterTotal = (batch.picked || []).length;
    RUN.pageDone = 0;
    RUN.pageTotal = 0;
    RUN.curChapter = '';
    RUN.lastMsg = '';
    RUN.batch = {
      source: batch.source,
      comicId: batch.comicId,
      comicTitle: batch.comicTitle,
      destDir: batch.destDir || '',
      picked: (batch.picked || []).map(cloneChap),
      inst: batch.inst || null,
    };
    savePendingSession(RUN.batch);
    setStatusBar('下载《' + RUN.comicTitle + '》：准备中…', true, false);
    var deps = opts.deps || realDeps(function (ch, page, total) {
      RUN.pageDone = page;
      RUN.pageTotal = total;
      RUN.curChapter = chapterLabel(ch);
      var text = '正在下载「' + chapterLabel(ch) + '」第 ' + page + '/' + total + ' 页（' + RUN.chapterIndex + '/' + RUN.chapterTotal + ' 话）';
      RUN.lastMsg = text;
      setStatusBar('下载《' + RUN.comicTitle + '》：' + page + '/' + total + ' 页', true, false);
    }, async function (jobId) {
      RUN.status = 'finishing';
      RUN.taskId = jobId;
    });
    var ctx = {
      inst: batch.inst,
      source: batch.source,
      comicId: batch.comicId,
      comicTitle: batch.comicTitle,
      destDir: batch.destDir || '',
      cancelToken: token,
    };
    var out = await runChapters(batch.picked || [], ctx, deps, function (ev) {
      if (ev.phase === 'chapter-start') {
        RUN.chapterIndex = ev.index + 1;
        RUN.status = 'downloading';
        RUN.curChapter = chapterLabel(ev.chapter);
        RUN.lastMsg = '开始「' + chapterLabel(ev.chapter) + '」（' + (ev.index + 1) + '/' + ev.total + '）…';
        setStatusBar('下载《' + RUN.comicTitle + '》…', true, false);
      }
    });
    var okCount = out.ok.length;
    var total = (batch.picked || []).length;
    var remaining = reduceRemainingChapters(batch.picked || [], out.ok);
    var summary;
    var resumable = false;
    if (out.paused) {
      RUN.status = 'paused';
      summary = '已限流暂停（完成 ' + okCount + '/' + total + ' 话，进度已保留）';
      resumable = remaining.length > 0;
    } else if (token.cancelled) {
      RUN.status = 'cancelled';
      summary = '已取消：本次完成 ' + okCount + ' 话，进度已保留';
      remaining = [];
      clearPendingSession();
    } else if (out.conflict) {
      RUN.status = 'error';
      summary = '下载冲突：' + ((out.failed[0] && out.failed[0].error) || '其它下载任务占用');
      clearPendingSession();
    } else {
      RUN.status = out.failed.length ? 'error' : 'done';
      summary = '已入库 ' + okCount + ' 话'
        + (out.failed.length ? '（失败 ' + out.failed.length + ' 话）' : '')
        + (out.stoppedEarly ? '（连续网络错误，提前停止）' : '');
      resumable = remaining.length > 0 && (out.failed.length > 0 || out.stoppedEarly);
    }
    RUN.lastMsg = summary;
    if (resumable) {
      RUN.pendingBatch = Object.assign({}, RUN.batch, { picked: remaining });
      savePendingSession(RUN.pendingBatch);
      setStatusBar(summary, false, true);
    } else {
      RUN.pendingBatch = null;
      if (RUN.status === 'done') clearPendingSession();
      setStatusBar(summary, false, false);
    }
    toast(summary, 6000);
    if (out.failed.length && !out.conflict) {
      toast('失败原因：' + out.failed.slice(0, 3).map(function (f) {
        return chapterLabel(f.chapter) + '：' + f.error;
      }).join('；'), 8000);
    }
    if (okCount) {
      try { await recordManualDownload(ctx, out.ok); } catch (e) { }
      await refreshShelf();
      try { await syncDownloadedSets({ title: batch.comicTitle, dir: ctx.destDir || '' }); } catch (e) { }
    }
    return { out: out, summary: summary, remaining: remaining };
  }

  async function openDownloadDialog(targetComic) {
    if (isWebClient() || !O || !O.S) return;
    var d = null;
    if (targetComic && targetComic.id !== undefined && targetComic.id !== null) {
      var inst0 = O.S.inst;
      if (!inst0 || !inst0.comic || typeof inst0.comic.loadInfo !== 'function') { toast('当前源不可用', 2500); return; }
      toast('正在读取章节列表…', 1800);
      try {
        var info0 = await inst0.comic.loadInfo(targetComic.id);
        d = info0 || {};
      } catch (e0) {
        toast('读取章节失败：' + ((e0 && e0.message) || e0), 4000);
        return;
      }
      if (d.id === undefined) d.__id = targetComic.id;
      if (!d.title) d.title = targetComic.title || '未命名';
      d.chList = O.flatChapters(d.chapters || []);
    } else {
      d = O.S.detail;
      if (!d) { toast('先打开一本在线漫画', 3000); return; }
    }
    var comicId = (d.id !== undefined) ? d.id : d.__id;
    var comicTitle = d.title || '未命名';
    var list = chapterListOf(d);
    if (!list.length) { toast('这个源没有章节列表，暂时不能下载入库', 3600); return; }
    var curIdx = 0;
    if (!targetComic) {
      list.forEach(function (c) { if (c.id != null && String(c.id) === String(O.S.ep)) curIdx = c.index; });
    }

    var subsDoc = null;
    try { subsDoc = await loadSubsDoc(); } catch (e) { subsDoc = null; }
    var sub = null;
    if (subsDoc) {
      var subId = String(O.S.cur) + ':' + String(comicId);
      sub = findSub(subsDoc, subId);
    }
    list.forEach(function (c) {
      c.ledgerDone = sub ? isChapterDownloaded(sub, c) : false;
    });

    var curDir = '';
    async function runCheck(destDir) {
      var body = {
        source: O.S.cur,
        comicTitle: comicTitle,
        chapters: list.map(function (c) {
          return { id: c.id == null ? '' : c.id, title: c.title, index: c.index, chapterNo: c.no != null ? c.no : '' };
        }),
      };
      if (destDir) body.destDir = destDir;
      var res = await post('/api/online/dl/check', body);
      if (!res || !res.ok) throw new Error((res && res.error) || '检查失败');
      var byIdx = {};
      (res.chapters || []).forEach(function (r) { byIdx[String(r.index)] = r; });
      list.forEach(function (c) {
        var r = byIdx[String(c.index)] || {};
        c.exists = !!r.exists;
        c.bytes = r.bytes || 0;
        c.name = r.name || '';
      });
      curDir = res.dir || curDir || '';
    }
    try { await runCheck(''); } catch (e) {
      toast('下载检查失败：' + ((e && e.message) || e), 5000);
      return;
    }
    if (typeof PANEL === 'undefined' || !PANEL || typeof PANEL.open !== 'function') {
      toast('面板组件还没就绪', 3000);
      return;
    }

    var checked = {};
    defaultCheckedIndexes(list, curIdx).forEach(function (i) { checked[String(i)] = true; });

    PANEL.open('ondl', {
      title: '下载入库',
      badge: list.length + ' 话',
      html: dialogHtml(comicTitle, curDir, list),
      onMount: function () {
        var listBox = document.getElementById('ondlList');
        var go = document.getElementById('ondlGo');
        var stop = document.getElementById('ondlStop');
        var prog = document.getElementById('ondlProg');
        var dirEl = document.getElementById('ondlDir');
        var pickEl = document.getElementById('ondlPickN');

        function renderRows() {
          if (!listBox) return;
          listBox.innerHTML = list.map(function (c) {
            var doneTxt = c.exists ? '已下载（本地已有 zip）' : (c.ledgerDone ? '账本已记录' : '未下载');
            var on = !!checked[String(c.index)] && !c.exists;
            return '<label class="ondl-ch' + (c.exists ? ' ex' : '') + '">'
              + '<input type="checkbox" data-dlid="' + c.index + '"' + (c.exists ? ' disabled' : (on ? ' checked' : '')) + '>'
              + '<span class="ondl-ch-t">' + O.esc0(chapterLabel(c)) + '</span>'
              + '<em>' + O.esc0(doneTxt) + '</em></label>';
          }).join('');
          var n = 0;
          list.forEach(function (c) { if (checked[String(c.index)] && !c.exists) n++; });
          if (pickEl) pickEl.textContent = '已选 ' + n + ' 话';
          if (dirEl) dirEl.textContent = curDir;
          Array.prototype.forEach.call(listBox.querySelectorAll('input[data-dlid]'), function (cb) {
            cb.onchange = function () {
              var k = cb.getAttribute('data-dlid');
              checked[String(k)] = cb.checked;
              if (pickEl) {
                var m = 0;
                list.forEach(function (c) { if (checked[String(c.index)] && !c.exists) m++; });
                pickEl.textContent = '已选 ' + m + ' 话';
              }
            };
          });
        }

        function syncButtons(running) {
          if (go) go.disabled = !!running;
          if (stop) stop.disabled = !running;
        }

        function setProg(t) {
          if (prog) prog.textContent = t || '';
        }

        function syncFromRun() {
          if (!prog || !document.body.contains(prog)) { unbindPanelVis(); return; }
          if (typeof PANEL !== 'undefined' && PANEL && typeof PANEL.isOpen === 'function' && !PANEL.isOpen('ondl')) {
            unbindPanelVis();
            return;
          }
          var running = isBatchRunning();
          syncButtons(running);
          var t = progressText();
          if (t) setProg(t);
        }

        /* 页面隐藏即暂停弹层同步轮询；恢复可见即续上，弹层已关仍由 syncFromRun 内部收口 */
        unbindPanelVis();
        visHandler = function () {
          if (document.hidden) { stopPanelTimer(); }
          else if (!panelTimer) panelTimer = setInterval(syncFromRun, 300);
        };
        try {
          document.addEventListener('visibilitychange', visHandler);
        } catch (e) {
          console.warn('[download-panel] bind visibilitychange failed', e);
        }

        function setCheckedFn(fn) {
          list.forEach(function (c) {
            if (!c.exists) checked[String(c.index)] = !!fn(c);
          });
          renderRows();
        }

        renderRows();
        if (go) go.onclick = async function () {
          if (isBatchRunning()) {
            toast('已有在线下载任务进行中：' + (RUN.comicTitle || RUN.title || '') + '（' + progressText() + '），请等它完成或先取消', 5000);
            return;
          }
          var idxs = [];
          list.forEach(function (c) { if (checked[String(c.index)]) idxs.push(Number(c.index)); });
          var picked = pickChapters(list, idxs);
          if (!picked.length) { toast('没有勾选要下载的新话', 3000); return; }
          await startBatchRun({
            source: O.S.cur,
            comicId: comicId,
            comicTitle: comicTitle,
            destDir: curDir,
            picked: picked,
            inst: O.S.inst,
          });
          syncFromRun();
        };
        if (stop) stop.onclick = function () {
          requestCancel();
          stop.disabled = true;
          setProg('正在停止（当前页落盘完成后停下，已下进度保留）…');
        };
        var allBtn = document.getElementById('ondlAll');
        var undlBtn = document.getElementById('ondlUndl');
        var changeBtn = document.getElementById('ondlChangeDir');
        if (allBtn) allBtn.onclick = function () { setCheckedFn(function (c) { return !c.exists; }); };
        if (undlBtn) undlBtn.onclick = function () { setCheckedFn(function (c) { return !c.exists && !c.ledgerDone; }); };
        if (changeBtn) changeBtn.onclick = async function () {
          if (typeof window.pickFolder !== 'function') { toast('目录选择器不可用', 3000); return; }
          try {
            var pickedDir = await window.pickFolder(curDir);
            if (!pickedDir) return;
            var prevDir = curDir;
            await runCheck(pickedDir);
            checked = {};
            defaultCheckedIndexes(list, curIdx).forEach(function (i) { checked[String(i)] = true; });
            renderRows();
            if (!curDir || curDir === prevDir) setProg('已更新落点');
          } catch (e) {
            toast('落点不可用：' + ((e && e.message) || e), 5000);
          }
        };
        // 打开弹层时就同步当前后台任务状态（停止按钮 / 进度），关闭后自动清理自己的 timer
        syncFromRun();
        if (!prog || !document.body.contains(prog)) {
          var t0 = progressText();
          if (t0) setProg(t0);
          if (isBatchRunning()) syncButtons(true);
        }
        stopPanelTimer();
        panelTimer = setInterval(syncFromRun, 300);
      },
    });
  }

  return {
    clearPendingSession: clearPendingSession,
    dialogHtml: dialogHtml,
    loadPendingSession: loadPendingSession,
    openDownloadDialog: openDownloadDialog,
    progressText: progressText,
    savePendingSession: savePendingSession,
    startBatchRun: startBatchRun,
    _wire: function () {
      RUN = D.RUN; chapterLabel = D.chapterLabel; chapterListOf = D.chapterListOf; cloneChap = D.cloneChap; defaultCheckedIndexes = D.defaultCheckedIndexes; findSub = D.findSub; isBatchRunning = D.isBatchRunning; isChapterDownloaded = D.isChapterDownloaded; isWebClient = D.isWebClient; loadSubsDoc = D.loadSubsDoc; pickChapters = D.pickChapters; realDeps = D.realDeps; recordManualDownload = D.recordManualDownload; reduceRemainingChapters = D.reduceRemainingChapters; refreshShelf = D.refreshShelf; requestCancel = D.requestCancel; runChapters = D.runChapters; setStatusBar = D.setStatusBar; syncDownloadedSets = D.syncDownloadedSets;
    },
  };
};
