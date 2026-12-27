/** 在线下载子模块：download-auto.js — 自动追新执行：源实例化、队列交接、批量追新、手动检查与每日调度。 */
window.MHONLINE_DL_AUTO = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var AUTO, chapterKey, chapterLabel, chapterListOf, downloadOneChapter, filterNewChapters, isConflictError, isNetworkError, isWebClient, joinPath, loadSubsDoc, normPathKey, parseChapterNo, postBinaryPage, refreshShelf, saveSub, schedulePendingCheck, scheduleSetsReconcile, setAutoStatus, sleepMs, sleepOf, syncDownloadedSets, todayKey;

  var DEBOUNCE_MS = 30000;
  var MAX_DAY_TRIES = 3;

  var DAY_KEY = 'mhOnlineDlDay';
  var DAY_TRIES_KEY = 'mhOnlineDlDayTries';

  async function instantiateSource(sourceId) {
    var r = await api('/api/online/sources');
    var meta = ((r && r.sources) || []).filter(function (s) { return String(s.key) === String(sourceId); })[0];
    if (!meta) throw new Error('源不存在：' + sourceId);
    var rs = await Promise.all([
      api('/api/online/src?key=' + encodeURIComponent(sourceId)),
      api('/api/online/data?key=' + encodeURIComponent(sourceId)).catch(function () { return { ok: false, data: {} }; }),
    ]);
    if (!rs[0] || rs[0].ok === false) throw new Error((rs[0] && rs[0].error) || '脚本取不回来');
    var inst = await O.instantiate(sourceId, rs[0].js, meta, (rs[1] && rs[1].data) || {});
    if (inst && inst.__initJob) {
      await new Promise(function (resolve) {
        var done = false;
        var finish = function () { if (done) return; done = true; clearTimeout(timer); resolve(); };
        var timer = setTimeout(finish, 12000);
        Promise.resolve(inst.__initJob).then(finish, finish);
      });
    }
    return inst;
  }

  async function loadSubChapters(sub) {
    var inst = await instantiateSource(sub.sourceId);
    var info = await Promise.resolve(inst.comic.loadInfo(sub.comicId));
    var rawList = O.flatChapters((info && info.chapters) || []);
    var list = chapterListOf({ chList: rawList });
    return { inst: inst, chapters: list, title: (info && info.title) || sub.title };
  }

  function queueZipOk(q) {
    if (q === true) return true;
    if (!q) return false;
    if (q.ok === false) return false;
    if (q.handed === true) return true;
    if (Object.prototype.hasOwnProperty.call(q, 'added') || Object.prototype.hasOwnProperty.call(q, 'already')) {
      return q.ok !== false && ((Number(q.added) || 0) + (Number(q.already) || 0) > 0);
    }
    return q.ok === true;
  }

  async function startQueueRun() {
    try {
      if (typeof window !== 'undefined' && typeof window.callDep === 'function') {
        var pr = window.callDep('queueStartRun');
        if (pr && typeof pr.then === 'function') { await pr; return; }
        if (pr !== null) return;
      }
    } catch (e) { }
    try {
      if (typeof window !== 'undefined' && typeof window.queueStartRun === 'function') {
        await window.queueStartRun();
        return;
      }
    } catch (e) { }
    try { await post('/api/queue/start', {}); } catch (e) { }
    try { await post('/api/queue/resume', {}); } catch (e) { }
    try { await post('/api/resume', {}); } catch (e) { }
  }

  function autoDeps() {
    return {
      loadPages: function (ctx, ch) {
        return O.loadChapterPagesFor(ctx.inst, ctx.source, ctx.comicId, ch.epKey);
      },
      fetchBlob: function (page, opts) {
        if (typeof window.readerFetchPageBlob !== 'function') return Promise.reject(new Error('取页函数未就绪'));
        return window.readerFetchPageBlob(page, opts);
      },
      startJob: function (body) { return post('/api/online/dl/start', body); },
      postPage: postBinaryPage,
      finishJob: function (jobId) { return post('/api/online/dl/finish', { taskId: jobId }); },
      cancelJob: function (jobId) {
        return post('/api/online/dl/cancel', { taskId: jobId, cleanup: false }).catch(function () { });
      },
      saveSub: saveSub,
      queueZip: async function (zipPath, storeKey) {
        var r = null;
        try {
          r = await post('/api/queue/add', { paths: [zipPath], store: storeKey || '', mode: 'pages' });
        } catch (e) {
          return { ok: false, error: (e && e.message) || String(e) };
        }
        if (!r || r.ok === false) return { ok: false, error: (r && r.error) || '加入上传队列失败' };
        var added = Number(r.added) || 0;
        var already = Number(r.already) || 0;
        if (added + already <= 0) {
          var want = normPathKey(String(zipPath || '').split('#')[0]);
          var items = (r.queue && r.queue.items) || [];
          for (var qi = 0; qi < items.length; qi++) {
            var it = items[qi] || {};
            var qp = normPathKey(it.path || it.root || '');
            if (qp && qp === want) { already = 1; break; }
          }
        }
        if (added + already <= 0) return { ok: false, error: '队列未接收该文件', added: added, already: already };
        try { await startQueueRun(); } catch (e) { }
        return { ok: true, handed: true, added: added, already: already, store: r.store };
      },
      sleep: sleepMs,
    };
  }

  async function runAutoFollow(opts) {
    opts = opts || {};
    if (AUTO.running) return { skipped: true };
    AUTO.running = true;
    var summary = {
      subs: 0, downloaded: 0, failed: 0, cloudQueued: 0, cloudRetry: 0,
      errors: [], stoppedEarly: false, paused: false, conflict: false, networkTrouble: false,
    };
    try {
      var doc = await loadSubsDoc();
      var subs = (doc.subs || []).filter(function (s) { return s && s.autoDl === true; });
      summary.subs = subs.length;
      if (!subs.length) {
        AUTO.lastSummary = '';
        return summary;
      }
      var deps = opts.deps || autoDeps();
      var sleep = sleepOf(deps);
      var netStreak = 0;
      var changedTargets = [];
      for (var si = 0; si < subs.length; si++) {
        if (netStreak >= 3) { summary.stoppedEarly = true; break; }
        var sub = subs[si];
        sub.chapters = sub.chapters || {};
        try {
          var loaded = await loadSubChapters(sub);
          var chapters = loaded.chapters;
          // 每轮开头先补传显式 cloudQueued === false 且本地 zip 仍在的记录（不做历史老 zip 补传）
          if (sub.autoCloud) {
            var pendKeys = Object.keys(sub.chapters).filter(function (k) {
              return sub.chapters[k] && sub.chapters[k].cloudQueued === false;
            });
            if (pendKeys.length) {
              var probeChapters = pendKeys.map(function (k, i) {
                var rec = sub.chapters[k] || {};
                return {
                  id: k, title: rec.title || '', index: i + 1,
                  chapterNo: rec.no != null ? rec.no : (parseChapterNo(rec.title, null) || ''),
                };
              });
              var pc = null;
              try {
                pc = await post('/api/online/dl/check', {
                  source: sub.sourceId, comicTitle: sub.title || loaded.title,
                  destDir: sub.destDir || '', chapters: probeChapters,
                });
              } catch (e) { pc = null; }
              var exRow = {};
              if (pc && pc.ok) {
                (pc.chapters || []).forEach(function (r) { if (r.exists) exRow[String(r.index)] = r; });
              }
              for (var pi = 0; pi < pendKeys.length; pi++) {
                var bk = pendKeys[pi];
                var rec0 = sub.chapters[bk];
                var row = (pc && pc.ok) ? exRow[String(pi + 1)] : null;
                if (pc && pc.ok && !row) continue; // 本地 zip 不在了就不补传
                var zpath = rec0.zip || (row && pc && pc.dir && row.name ? joinPath(pc.dir, row.name) : '');
                if (!zpath) continue;
                try {
                  var qz = await deps.queueZip(zpath, sub.storeKey || '');
                  if (queueZipOk(qz)) {
                    rec0.cloudQueued = true;
                    summary.cloudQueued++;
                    var patchQ = {};
                    patchQ[bk] = rec0;
                    await deps.saveSub({ id: sub.id, chapters: patchQ });
                  } else {
                    summary.cloudRetry++;
                  }
                } catch (eq) {
                  summary.cloudRetry++;
                }
              }
            }
          }
          if (chapters.length) {
            var chk = await post('/api/online/dl/check', {
              source: sub.sourceId,
              comicTitle: sub.title || loaded.title,
              destDir: sub.destDir || '',
              chapters: chapters.map(function (c) {
                return { id: c.id == null ? '' : c.id, title: c.title, index: c.index, chapterNo: c.no != null ? c.no : '' };
              }),
            });
            if (!chk || chk.ok === false) {
              var ckErr = new Error((chk && chk.error) || '检查落点失败');
              if (chk && chk.conflict) ckErr.conflict = true;
              throw ckErr;
            }
            var existing = {};
            (chk.chapters || []).forEach(function (r) { if (r.exists) existing[String(r.index)] = true; });
            var news = filterNewChapters(sub, chapters, existing);
            var destDir = chk.dir || sub.destDir || '';
            var ctx = {
              inst: loaded.inst,
              source: sub.sourceId,
              comicId: sub.comicId,
              comicTitle: sub.title || loaded.title,
              destDir: destDir,
              cancelToken: { cancelled: false },
            };
            for (var ci = 0; ci < news.length; ci++) {
              if (netStreak >= 3) { summary.stoppedEarly = true; break; }
              var ch = news[ci];
              try {
                var res = await downloadOneChapter(ctx, ch, deps);
                summary.downloaded++;
                var rec = {
                  title: ch.title || ('第 ' + ch.index + ' 话'),
                  no: ch.no != null ? ch.no : (parseChapterNo(ch.title, null) || String(ch.index)),
                  zip: res.zip || res.path || '',
                  doneAt: Math.floor(Date.now() / 1000),
                };
                if (sub.autoCloud) {
                  rec.cloudQueued = false;
                  if (rec.zip) {
                    try {
                      var q = await deps.queueZip(rec.zip, sub.storeKey || '');
                      if (queueZipOk(q)) { rec.cloudQueued = true; summary.cloudQueued++; }
                      else summary.cloudRetry++;
                    } catch (eq2) { summary.cloudRetry++; }
                  }
                }
                var key = chapterKey(ch);
                sub.chapters[key] = rec;
                var patch = {};
                patch[key] = rec;
                await deps.saveSub({ id: sub.id, chapters: patch });
                delete AUTO.lastErrorBySub[sub.id];
                netStreak = 0;
                var hasTarget = changedTargets.some(function (t) { return t.title === ctx.comicTitle && t.dir === destDir; });
                if (!hasTarget) changedTargets.push({ title: ctx.comicTitle, dir: destDir });
              } catch (e) {
                summary.failed++;
                var msg = (e && e.message) || String(e);
                if (isConflictError(e) || (e && e.conflict)) {
                  summary.conflict = true;
                  summary.stoppedEarly = true;
                  break;
                }
                AUTO.lastErrorBySub[sub.id] = chapterLabel(ch) + '：' + msg;
                summary.errors.push(chapterLabel(ch) + '：' + msg);
                if (e && e.ratePaused) {
                  summary.paused = true;
                  summary.stoppedEarly = true;
                  break;
                }
                if (isNetworkError(msg)) { netStreak++; summary.networkTrouble = true; } else netStreak = 0;
                if (netStreak >= 3) { summary.stoppedEarly = true; break; }
              }
            }
          }
          if (summary.conflict) break;
        } catch (e) {
          var em = (e && e.message) || String(e);
          if (isConflictError(e) || (e && e.conflict)) {
            summary.conflict = true;
            summary.stoppedEarly = true;
            break;
          }
          summary.failed++;
          AUTO.lastErrorBySub[sub.id] = em;
          summary.errors.push((sub.title || sub.id) + '：' + em);
          if (isNetworkError(em)) { netStreak++; summary.networkTrouble = true; } else netStreak = 0;
        }
        if (si + 1 < subs.length && netStreak < 3 && !summary.paused && !summary.conflict) await sleep(2000);
      }
      AUTO.lastSummary = '追新完成：新增 ' + summary.downloaded + ' 话'
        + (summary.failed ? '，失败 ' + summary.failed + ' 话' : '')
        + (summary.cloudQueued ? '，已交传云 ' + summary.cloudQueued + ' 话' : '')
        + (summary.cloudRetry ? '，另有 ' + summary.cloudRetry + ' 话已下载但传云待重试' : '')
        + (summary.paused ? '（遇到限流已暂停）' : (summary.conflict ? '（已有任务在跑，本轮中止）' : (summary.stoppedEarly ? '（连续网络错误，本轮提前停止）' : '')));
      if (summary.downloaded > 0) {
        await refreshShelf();
        for (var ti = 0; ti < changedTargets.length; ti++) {
          try {
            await syncDownloadedSets({ title: changedTargets[ti].title, dir: changedTargets[ti].dir });
          } catch (e) { }
        }
      }
      return summary;
    } finally {
      AUTO.running = false;
      try {
        var k0 = Object.keys(AUTO.lastErrorBySub)[0];
        setAutoStatus(AUTO.lastSummary || (k0 ? AUTO.lastErrorBySub[k0] : '') || '');
      } catch (e) { }
    }
  }

  async function manualAutoCheck(opts) {
    if (isWebClient()) return;
    if (AUTO.running) { toast('正在检查追新，请稍等…', 2400); return; }
    var now = Date.now();
    if (now - AUTO.lastManualAt < DEBOUNCE_MS) {
      toast('刚检查过，请稍候再试', 2600);
      return;
    }
    var guard = null;
    try { guard = await post('/api/online/dl/subs', { action: 'checkManual' }); } catch (e) { guard = null; }
    if (guard && guard.ok === false && guard.cooldown) {
      var wait = Number(guard.retryAfterSec) || 0;
      if (wait > 0) AUTO.lastManualAt = Date.now() - Math.max(0, DEBOUNCE_MS - wait * 1000);
      toast('刚检查过，请稍候再试', 2600);
      return;
    }
    AUTO.lastManualAt = Date.now();
    toast('正在检查追新…', 2000);
    setAutoStatus('正在检查追新…');
    var runOpts = { manual: true };
    if (opts && opts.deps) runOpts.deps = opts.deps;
    var out = await runAutoFollow(runOpts);
    if (out && out.skipped) { toast('已有检查在进行中', 2400); return; }
    if (!out || !out.subs) { toast('还没有开启自动追新的漫画', 3200); setAutoStatus(''); return; }
    toast(AUTO.lastSummary || '追新完成', 6000);
  }

  function readDayState() {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      var raw = window.localStorage.getItem(DAY_TRIES_KEY);
      if (!raw) return null;
      var st = JSON.parse(raw);
      if (st && st.date) return { date: String(st.date), tries: Number(st.tries) || 0 };
    } catch (e) { }
    return null;
  }

  function writeDayState(date, tries) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(DAY_TRIES_KEY, JSON.stringify({ date: date, tries: tries }));
      }
    } catch (e) { }
  }

  function onlineAutoFollowDaily() {
    if (isWebClient() || AUTO.dayDone || AUTO.running) return;
    var today = todayKey();
    try {
      if (typeof window !== 'undefined' && window.localStorage && window.localStorage.getItem(DAY_KEY) === today) {
        AUTO.dayDone = true;
        return;
      }
    } catch (e) { }
    var st = readDayState();
    if (!st || st.date !== today) {
      st = { date: today, tries: 0 };
      AUTO.dayTries = 0;
    } else {
      AUTO.dayTries = st.tries;
    }
    if (AUTO.dayTries >= MAX_DAY_TRIES) {
      AUTO.dayDone = true;
      return;
    }
    if (typeof window !== 'undefined' && typeof window.LIB === 'object' && window.LIB && window.LIB.scanning && (AUTO._scanWait || 0) < 20) {
      AUTO._scanWait = (AUTO._scanWait || 0) + 1;
      setTimeout(onlineAutoFollowDaily, 3000);
      return;
    }
    AUTO._scanWait = 0;
    var tries = (AUTO.dayTries || 0) + 1;
    AUTO.dayTries = tries;
    writeDayState(today, tries);
    runAutoFollow({ daily: true }).then(function (out) {
      if (!out || out.skipped) return;
      if (out.conflict) return; // 冲突中止：不写 dayDone，允许稍后重试
      if (out.downloaded === 0 && out.failed > 0 && out.networkTrouble) return; // 整体网络异常允许有限重试
      AUTO.dayDone = true;
      try { if (window.localStorage) window.localStorage.setItem(DAY_KEY, today); } catch (e) { }
    }).catch(function () { });
  }

  function scheduleDailyAuto() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    setTimeout(onlineAutoFollowDaily, 6000);
    setTimeout(schedulePendingCheck, 4000);
    window.addEventListener('mh:tabchange', function (ev) {
      var t = (ev && ev.detail) || (document.body && document.body.getAttribute('data-tab')) || '';
      if (t === 'lib' || t === 'online') {
        setTimeout(onlineAutoFollowDaily, 800);
        schedulePendingCheck();
        scheduleSetsReconcile();
      }
    });
  }
  scheduleDailyAuto();

  return {
    autoDeps: autoDeps,
    instantiateSource: instantiateSource,
    loadSubChapters: loadSubChapters,
    manualAutoCheck: manualAutoCheck,
    onlineAutoFollowDaily: onlineAutoFollowDaily,
    queueZipOk: queueZipOk,
    readDayState: readDayState,
    runAutoFollow: runAutoFollow,
    scheduleDailyAuto: scheduleDailyAuto,
    startQueueRun: startQueueRun,
    writeDayState: writeDayState,
    _wire: function () {
      AUTO = D.AUTO; chapterKey = D.chapterKey; chapterLabel = D.chapterLabel; chapterListOf = D.chapterListOf; downloadOneChapter = D.downloadOneChapter; filterNewChapters = D.filterNewChapters; isConflictError = D.isConflictError; isNetworkError = D.isNetworkError; isWebClient = D.isWebClient; joinPath = D.joinPath; loadSubsDoc = D.loadSubsDoc; normPathKey = D.normPathKey; parseChapterNo = D.parseChapterNo; postBinaryPage = D.postBinaryPage; refreshShelf = D.refreshShelf; saveSub = D.saveSub; schedulePendingCheck = D.schedulePendingCheck; scheduleSetsReconcile = D.scheduleSetsReconcile; setAutoStatus = D.setAutoStatus; sleepMs = D.sleepMs; sleepOf = D.sleepOf; syncDownloadedSets = D.syncDownloadedSets; todayKey = D.todayKey;
    },
  };
};
