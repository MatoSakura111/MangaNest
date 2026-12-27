/** 在线下载子模块：download-resume.js — 继续下载与启动恢复：待续任务定位、落点过滤与失败提示。 */
window.MHONLINE_DL_RESUME = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var RUN, chapterListOf, clearPendingSession, cloneChap, instantiateSource, isBatchRunning, isWebClient, loadPendingSession, normTitle, setStatusBar, startBatchRun;

  /* ---------------- 继续下载 / 启动恢复 ---------------- */

  function handleResumeFail(source, comicId, msg) {
    toast('继续下载失败：' + msg + '。已尝试打开对应漫画详情，可在详情页重新发起下载', 6000);
    setStatusBar('有未完成的漫画下载', false, true);
    try {
      if (!O || !O.S) return;
      if (O.S.inst && String(O.S.cur) === String(source) && typeof O.openComic === 'function') {
        O.openComic(comicId);
        return;
      }
      if (typeof O.pickSource === 'function' && source) {
        Promise.resolve(O.pickSource(source)).then(function () {
          try {
            if (O.S && O.S.inst && String(O.S.cur) === String(source) && typeof O.openComic === 'function') {
              O.openComic(comicId);
            }
          } catch (e) { }
        }).catch(function () {
          toast('该源站暂时打不开（' + source + '），请切到源站后重试', 4200);
        });
      }
    } catch (e) { }
  }

  async function buildBatchFromBackend(item) {
    var inst = null;
    try {
      if (O && O.S && String(O.S.cur) === String(item.source) && O.S.inst) inst = O.S.inst;
    } catch (e) { }
    if (!inst) inst = await instantiateSource(item.source);
    var info = await Promise.resolve(inst.comic.loadInfo(item.comicId));
    var list = chapterListOf({ chList: O.flatChapters((info && info.chapters) || []) });
    if (!list.length) return null;
    var hit = null;
    if (item.chapterId) hit = list.filter(function (c) { return c.id != null && String(c.id) === String(item.chapterId); })[0];
    if (!hit && item.chapterNo != null && String(item.chapterNo) !== '') {
      hit = list.filter(function (c) { return c.no != null && String(c.no) === String(item.chapterNo); })[0];
    }
    if (!hit && item.chapterTitle) hit = list.filter(function (c) { return normTitle(c.title) === normTitle(item.chapterTitle); })[0];
    if (!hit) hit = list[list.length - 1];
    if (!hit) return null;
    return {
      source: item.source,
      comicId: item.comicId,
      comicTitle: item.comicTitle || item.title || (info && info.title) || '',
      destDir: item.destDir || '',
      picked: [cloneChap(hit)],
      inst: inst,
      total: 1,
    };
  }

  async function filterExistingForResume(batch) {
    if (!batch || !batch.picked || !batch.picked.length) return [];
    try {
      var res = await post('/api/online/dl/check', {
        source: batch.source,
        comicTitle: batch.comicTitle,
        destDir: batch.destDir || '',
        chapters: batch.picked.map(function (c) {
          return { id: c.id == null ? '' : c.id, title: c.title, index: c.index, chapterNo: c.no != null ? c.no : '' };
        }),
      });
      if (res && res.ok) {
        var ex = {};
        (res.chapters || []).forEach(function (r) { if (r.exists) ex[String(r.index)] = true; });
        return batch.picked.filter(function (c) { return !ex[String(c.index)]; });
      }
    } catch (e) { }
    return batch.picked;
  }

  async function resumePendingDownload() {
    if (isWebClient()) return;
    if (isBatchRunning()) { toast('正在下载中，请稍候…', 3000); return; }
    var batch = null;
    if (RUN.pendingBatch && RUN.pendingBatch.picked && RUN.pendingBatch.picked.length) {
      batch = {
        source: RUN.pendingBatch.source,
        comicId: RUN.pendingBatch.comicId,
        comicTitle: RUN.pendingBatch.comicTitle,
        destDir: RUN.pendingBatch.destDir || '',
        picked: RUN.pendingBatch.picked.map(cloneChap),
        inst: RUN.pendingBatch.inst || null,
        total: RUN.pendingBatch.total || RUN.pendingBatch.picked.length,
      };
    } else {
      var sp = loadPendingSession();
      if (sp) batch = sp;
    }
    if (batch) {
      if (!batch.inst) {
        try {
          if (O && O.S && String(O.S.cur) === String(batch.source) && O.S.inst) batch.inst = O.S.inst;
          else batch.inst = await instantiateSource(batch.source);
        } catch (e) {
          handleResumeFail(batch.source, batch.comicId, '找不到原源站实例：' + ((e && e.message) || e));
          return;
        }
      }
    } else {
      var items = null;
      try {
        var r = await api('/api/online/dl/pending');
        items = (r && r.items) || [];
      } catch (e) { items = []; }
      var item = (items || []).filter(function (x) { return x && x.status === 'paused'; })[0]
        || (items || []).filter(function (x) { return x && x.status !== 'running'; })[0] || null;
      if (!item) { setStatusBar('', false, false); toast('没有可继续的下载任务', 3000); return; }
      try {
        batch = await buildBatchFromBackend(item);
      } catch (e) {
        handleResumeFail(item.source, item.comicId, (e && e.message) || String(e));
        return;
      }
      if (!batch || !batch.picked.length) {
        handleResumeFail(item.source, item.comicId, '无法定位暂停的话');
        return;
      }
    }
    var remaining = await filterExistingForResume(batch);
    if (!remaining.length) {
      RUN.pendingBatch = null;
      clearPendingSession();
      setStatusBar('下载已完成', false, false);
      toast('剩余话本地已有 zip，无需继续', 3600);
      return;
    }
    batch.picked = remaining;
    if (!batch.total) batch.total = remaining.length;
    setStatusBar('继续下载《' + (batch.comicTitle || '') + '》…', true, false);
    await startBatchRun(batch);
  }

  var PENDING_CHECK_T = null;
  async function checkPendingOnStart() {
    if (isWebClient()) return;
    if (isBatchRunning() || RUN.status === 'paused') return;
    try {
      var r = await api('/api/online/dl/pending');
      var items = (r && r.items) || [];
      var paused = items.filter(function (x) { return x && x.status === 'paused'; });
      if (!paused.length) return;
      if (isBatchRunning()) return;
      RUN.pendingHint = paused[0];
      if (RUN.status !== 'paused') setStatusBar('有未完成的漫画下载', false, true);
    } catch (e) { }
  }

  function schedulePendingCheck() {
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
    if (PENDING_CHECK_T) return;
    PENDING_CHECK_T = window.setTimeout(function () {
      PENDING_CHECK_T = null;
      checkPendingOnStart().catch(function () { });
    }, 500);
  }

  return {
    buildBatchFromBackend: buildBatchFromBackend,
    checkPendingOnStart: checkPendingOnStart,
    filterExistingForResume: filterExistingForResume,
    handleResumeFail: handleResumeFail,
    resumePendingDownload: resumePendingDownload,
    schedulePendingCheck: schedulePendingCheck,
    _wire: function () {
      RUN = D.RUN; chapterListOf = D.chapterListOf; clearPendingSession = D.clearPendingSession; cloneChap = D.cloneChap; instantiateSource = D.instantiateSource; isBatchRunning = D.isBatchRunning; isWebClient = D.isWebClient; loadPendingSession = D.loadPendingSession; normTitle = D.normTitle; setStatusBar = D.setStatusBar; startBatchRun = D.startBatchRun;
    },
  };
};
