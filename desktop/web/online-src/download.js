/** 在线下载薄入口：组合 download-* 子模块，对外仍暴露 window.MHONLINE_DOWNLOAD(O)。 */
window.MHONLINE_DOWNLOAD = function (O) {
  'use strict';

  /** 单任务状态机：idle → listing → downloading → finishing → done | error | cancelled | paused。 */
  var RUN = {
    status: 'idle',
    title: '',
    comicTitle: '',
    source: '',
    comicId: '',
    destDir: '',
    taskId: '',
    chapterIndex: 0,
    chapterTotal: 0,
    pageDone: 0,
    pageTotal: 0,
    curChapter: '',
    token: null,
    cancelToken: null,
    lastMsg: '',
    batch: null,
    pendingBatch: null,
    pendingHint: null,
  };

  var AUTO = {
    dayDone: false,
    dayTries: 0,
    lastManualAt: 0,
    running: false,
    lastSummary: '',
    lastErrorBySub: {},
    _scanWait: 0,
  };

  var D = { O: O, RUN: RUN, AUTO: AUTO };
  var mods = [
    window.MHONLINE_DL_QUEUE(O, D),
    window.MHONLINE_DL_UI(O, D),
    window.MHONLINE_DL_SETS(O, D),
    window.MHONLINE_DL_PANEL(O, D),
    window.MHONLINE_DL_RESUME(O, D),
    window.MHONLINE_DL_LEDGER(O, D),
    window.MHONLINE_DL_AUTO(O, D),
  ];
  mods.forEach(function (m) { Object.assign(D, m); });
  mods.forEach(function (m) { if (m && typeof m._wire === 'function') m._wire(); });

  D.scheduleDailyAuto();

  return {
    safeName: D.safeName,
    parseChapterNo: D.parseChapterNo,
    chapterKey: D.chapterKey,
    chapterListOf: D.chapterListOf,
    pickChapters: D.pickChapters,
    defaultCheckedIndexes: D.defaultCheckedIndexes,
    chapterLabel: D.chapterLabel,
    downloadOneChapter: D.downloadOneChapter,
    runChapters: D.runChapters,
    openDownloadDialog: D.openDownloadDialog,
    requestCancel: D.requestCancel,
    isWebClient: D.isWebClient,
    isConflictError: D.isConflictError,
    normTitle: D.normTitle,
    isChapterDownloaded: D.isChapterDownloaded,
    filterNewChapters: D.filterNewChapters,
    recordManualDownload: D.recordManualDownload,
    bindDetailAuto: D.bindDetailAuto,
    runAutoFollow: D.runAutoFollow,
    manualAutoCheck: D.manualAutoCheck,
    onlineAutoFollowDaily: D.onlineAutoFollowDaily,
    resumePendingDownload: D.resumePendingDownload,
    checkPendingOnStart: D.checkPendingOnStart,
    reduceRemainingChapters: D.reduceRemainingChapters,
    queueZipOk: D.queueZipOk,
    normPathKey: D.normPathKey,
    bookKeyOf: D.bookKeyOf,
    collectKeysFromBooks: D.collectKeysFromBooks,
    collectKeysForDir: D.collectKeysForDir,
    planDownloadedSet: D.planDownloadedSet,
    applyDownloadedSetPlan: D.applyDownloadedSetPlan,
    syncDownloadedSets: D.syncDownloadedSets,
    reconcileDownloadedSets: D.reconcileDownloadedSets,
    loadChannelTarget: D.loadChannelTarget,
    channelTargetText: D.channelTargetText,
    todayKey: D.todayKey,
    _AUTO: AUTO,
    _RUN: RUN,
    _PAGE_INTERVAL_MS: D._PAGE_INTERVAL_MS,
  };
};
