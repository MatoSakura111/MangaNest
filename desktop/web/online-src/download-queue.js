/** 在线下载子模块：download-queue.js — 下载引擎与章节模型：单话/逐话下载、续传节流限流、失败分类与页列表组装。 */
window.MHONLINE_DL_QUEUE = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var RUN;

  /* 页间固定节流：串行 + 固定 500ms，绝不并发/轰炸源站。 */
  var PAGE_INTERVAL_MS = 500;
  var RATE_RETRY_MS = 10000;
  var PAGE_RETRY_DELAY_MS = 800;
  var PAGE_NET_RETRIES = 2;

  function isBatchRunning() {
    return RUN.status === 'listing' || RUN.status === 'downloading' || RUN.status === 'finishing';
  }

  function isWebClient() {
    if (typeof document !== 'undefined') {
      if (document.body && document.body.classList && document.body.classList.contains('mh-web')) return true;
    }
    return typeof window !== 'undefined' && typeof window.MHWEB === 'object' && !!window.MHWEB;
  }

  function safeName(raw) {
    var s = String(raw == null ? '' : raw);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      var code = s.charCodeAt(i);
      if (code < 32 || code === 127 || '<>:"/\\|?*'.indexOf(ch) >= 0) out += '_';
      else out += ch;
    }
    out = out.trim().replace(/[. ]+$/g, '');
    if (!out) return '未命名';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(out)) return '_' + out;
    return out.slice(0, 60);
  }

  function normNo(v) {
    if (v == null) return null;
    var s = String(v).trim();
    if (!s) return null;
    if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
    var n = Number(s);
    if (!isFinite(n)) return null;
    return String(n);
  }

  /** 解析真实话号：优先「第N话/回/卷」或独立数字 token；解析不到返回 null。 */
  function parseChapterNo(chapterTitle, fallbackStr) {
    var s = String(chapterTitle == null ? '' : chapterTitle);
    if (s) {
      var m = s.match(/第\s*(\d+(?:\.\d+)?)\s*[话話回卷]/);
      if (m) return normNo(m[1]);
      var ms = s.match(/(?:^|[^\d])(\d+(?:\.\d+)?)(?:[^\d]|$)/);
      if (ms) return normNo(ms[1]);
      var pure = s.trim().match(/^0*(\d+(?:\.\d+)?)$/);
      if (pure) return normNo(pure[1]);
    }
    var f = String(fallbackStr == null ? '' : fallbackStr).trim();
    if (f) {
      var fm = f.match(/第\s*(\d+(?:\.\d+)?)\s*[话話回卷]/);
      if (fm) return normNo(fm[1]);
      var fp = f.match(/^0*(\d+(?:\.\d+)?)$/);
      if (fp) return normNo(fp[1]);
    }
    return null;
  }

  function chapterLabel(ch) {
    return (ch && (ch.title || ('第 ' + ch.index + ' 话'))) || '未命名';
  }

  function chapterKey(ch) {
    if (ch && ch.id != null && String(ch.id) !== '') return String(ch.id);
    var no = ch && ch.no != null ? normNo(ch.no) : parseChapterNo(ch && ch.title, null);
    if (no != null) return 'no-' + no;
    return 'no-' + (ch && ch.index != null ? ch.index : 0);
  }

  function cloneChap(c) {
    return {
      id: c && c.id != null ? c.id : null,
      title: (c && c.title) || '',
      index: c && c.index != null ? c.index : 0,
      no: c && c.no != null ? c.no : parseChapterNo(c && c.title, null),
      epKey: c && c.epKey != null ? c.epKey : (c && c.id != null ? c.id : null),
    };
  }

  function pickChapters(list, checkedIndexes) {
    var set = {};
    (checkedIndexes || []).forEach(function (i) { set[String(i)] = true; });
    return (list || []).filter(function (c) {
      return c && !c.exists && set[String(c.index)];
    });
  }

  function chapterSortNo(c) {
    var no = c && c.no != null ? normNo(c.no) : parseChapterNo(c && c.title, null);
    if (no != null) return Number(no);
    return c && c.index != null ? Number(c.index) : 0;
  }

  /** 默认勾选：优先选最近未下载的一话；若全都没下载过则默认勾当前话（绝不满选 500 话）。 */
  function defaultCheckedIndexes(list, currentIndex) {
    var undl = (list || []).filter(function (c) { return c && !c.exists && !c.ledgerDone; });
    if (!undl.length) return [];
    if (undl.length === (list || []).length) {
      var cur = undl.filter(function (c) { return Number(c.index) === Number(currentIndex); })[0];
      return [Number((cur || undl[undl.length - 1]).index)];
    }
    return [Number(undl[undl.length - 1].index)];
  }

  function sleepMs(ms) {
    return new Promise(function (res) { setTimeout(res, ms); });
  }

  function sleepOf(deps) {
    return (deps && typeof deps.sleep === 'function') ? deps.sleep : sleepMs;
  }

  function isNetworkError(msg) {
    return /HTTP\s*(?:429|5\d\d)|timeout|timed out|failed to fetch|networkerror|连不上|abort|network|fetch/i.test(String(msg || ''));
  }

  function isRateLimit(msg) {
    return /\b429\b|限流|rate[\s_-]?limit|too many requests/i.test(String(msg || ''));
  }

  function isConflictError(errOrMsg) {
    if (errOrMsg && errOrMsg.conflict) return true;
    var msg = (errOrMsg && errOrMsg.message) ? errOrMsg.message : String(errOrMsg || '');
    return /该目标正在下载中|已有在线下载任务进行中|已有其它任务在跑|已有任务在跑|正在下载中/.test(msg);
  }

  function hasMoreUploadPages(pages, already, fromIdx) {
    for (var k = fromIdx + 1; k < pages.length; k++) {
      if (!already[k + 1]) return true;
    }
    return false;
  }

  /** 单话下载：与阅读器同一页列表组装 + 原始取页链；支持续传、500ms 节流、429 暂停。 */
  async function downloadOneChapter(ctx, ch, deps) {
    var sleep = sleepOf(deps);
    var built = await deps.loadPages(ctx, ch);
    var pages = (built && built.pages) || [];
    if (!pages.length) throw new Error('这一话没有可读页（可能是付费/登录限制）');
    var started = await deps.startJob({
      source: ctx.source,
      comicId: ctx.comicId,
      comicTitle: ctx.comicTitle,
      chapterId: ch.id == null ? '' : ch.id,
      chapterTitle: chapterLabel(ch),
      chapterIndex: ch.index,
      chapterNo: ch.no != null ? ch.no : (parseChapterNo(ch.title, null) || ''),
      total: pages.length,
      destDir: ctx.destDir || '',
    });
    if (!started || !started.ok || !(started.taskId || started.jobId)) {
      var se = new Error((started && started.error) || '启动下载失败');
      if (started && started.conflict) se.conflict = true;
      throw se;
    }
    var jobId = started.taskId || started.jobId;
    var already = {};
    (started.alreadyDone || []).forEach(function (n) {
      n = Number(n);
      if (n >= 1 && n <= pages.length) already[n] = true;
    });
    var doneCount = Object.keys(already).length;
    try {
      for (var i = 0; i < pages.length; i++) {
        var no = i + 1;
        if (already[no]) continue;
        if (ctx.cancelToken && ctx.cancelToken.cancelled) {
          var ce = new Error('已取消');
          ce.cancelled = true;
          throw ce;
        }
        var page = pages[i];
        var uploadOnce = async function () {
          var blob = await deps.fetchBlob(page, {
            serial: !!(built && built.chained),
            online: true,
            retries: 0,
          });
          if (!blob || !blob.size) throw new Error('第 ' + no + ' 页为空');
          var saved = await deps.postPage(jobId, no, blob);
          if (!saved || saved.ok === false) {
            throw new Error((saved && saved.error) || ('第 ' + no + ' 页保存失败'));
          }
        };
        var donePage = false;
        var netTries = 0;
        while (!donePage) {
          try {
            await uploadOnce();
            donePage = true;
          } catch (e) {
            var em = (e && e.message) || String(e);
            if (isRateLimit(em)) {
              // 外层 429：等 10 秒只重试一次，仍 429 立即暂停（内层 retries=0，不放大请求）
              await sleep(RATE_RETRY_MS);
              try {
                await uploadOnce();
                donePage = true;
              } catch (e2) {
                var em2 = (e2 && e2.message) || String(e2);
                if (isRateLimit(em2)) {
                  var pe = new Error('遇到源站限流（429），已暂停并保留已下载进度');
                  pe.ratePaused = true;
                  throw pe;
                }
                throw e2;
              }
            } else if (isNetworkError(em) && netTries < PAGE_NET_RETRIES) {
              netTries++;
              await sleep(PAGE_RETRY_DELAY_MS);
            } else {
              throw e;
            }
          }
        }
        doneCount++;
        if (deps.onPage) deps.onPage(ch, doneCount, pages.length, jobId);
        if (hasMoreUploadPages(pages, already, i)) await sleep(PAGE_INTERVAL_MS);
      }
      if (deps.beforeFinish) await deps.beforeFinish(jobId);
      var fin = await deps.finishJob(jobId);
      if (!fin || fin.ok === false) throw new Error((fin && fin.error) || '打包失败');
      return fin;
    } catch (e) {
      if (e && e.ratePaused) {
        try {
          if (deps.pauseJob) await deps.pauseJob(jobId);
          else await deps.cancelJob(jobId, false);
        } catch (e3) { }
        throw e;
      }
      try { await deps.cancelJob(jobId, false); } catch (e4) { }
      throw e;
    }
  }

  /** 逐话串行：单话失败继续；连续 3 话网络失败提前停；429 暂停整批；冲突立即停。 */
  async function runChapters(chapters, ctx, deps, onProgress) {
    var ok = [], failed = [];
    var netStreak = 0, stoppedEarly = false, paused = false, conflict = false;
    for (var i = 0; i < chapters.length; i++) {
      var ch = chapters[i];
      if (ctx.cancelToken && ctx.cancelToken.cancelled) {
        failed.push({ chapter: ch, error: '已取消' });
        break;
      }
      if (onProgress) onProgress({ phase: 'chapter-start', chapter: ch, index: i, total: chapters.length });
      try {
        var r = await downloadOneChapter(ctx, ch, deps);
        ok.push({ chapter: ch, result: r });
        netStreak = 0;
        if (onProgress) onProgress({ phase: 'chapter-done', chapter: ch, index: i, total: chapters.length, result: r });
      } catch (e) {
        var msg = (e && e.message) || String(e);
        failed.push({ chapter: ch, error: msg });
        if (isConflictError(e) || (e && e.conflict)) {
          conflict = true;
          stoppedEarly = true;
          if (onProgress) onProgress({ phase: 'chapter-fail', chapter: ch, index: i, total: chapters.length, error: msg });
          break;
        }
        if (e && e.ratePaused) {
          paused = true;
          if (onProgress) onProgress({ phase: 'chapter-pause', chapter: ch, index: i, total: chapters.length, error: msg });
          break;
        }
        netStreak = isNetworkError(msg) ? netStreak + 1 : 0;
        if (onProgress) onProgress({ phase: 'chapter-fail', chapter: ch, index: i, total: chapters.length, error: msg });
        if (netStreak >= 3) { stoppedEarly = true; break; }
      }
    }
    return { ok: ok, failed: failed, stoppedEarly: stoppedEarly, paused: paused, conflict: conflict };
  }

  /** 恢复/暂停归约：剩余话 = 上次选中 - 已完成（按稳定章节 key，不退化成默认 1 话）。 */
  function reduceRemainingChapters(picked, completed) {
    var done = {};
    (completed || []).forEach(function (it) {
      var ch = (it && it.chapter) ? it.chapter : it;
      if (ch) done[chapterKey(ch)] = true;
    });
    return (picked || []).filter(function (c) { return !done[chapterKey(c)]; }).map(cloneChap);
  }

  function postBinaryPage(jobId, no, blob) {
    var url = '/api/online/dl/page?taskId=' + encodeURIComponent(jobId) + '&page=' + encodeURIComponent(String(no));
    return api(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: blob,
    });
  }

  function realDeps(onPage, beforeFinish) {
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
      cancelJob: function (jobId, cleanup) {
        return post('/api/online/dl/cancel', { taskId: jobId, cleanup: !!cleanup }).catch(function () { });
      },
      pauseJob: function (jobId) {
        return post('/api/online/dl/cancel', { taskId: jobId, cleanup: false }).catch(function () { });
      },
      sleep: sleepMs,
      onPage: onPage,
      beforeFinish: beforeFinish,
    };
  }

  function chapterListOf(detail) {
    var list = (detail && detail.chList) || [];
    if (list.length) {
      var mapped = list.map(function (c, i) {
        var title = c.title || ('第 ' + (i + 1) + ' 话');
        var no = c.no != null ? normNo(c.no) : parseChapterNo(title, null);
        return {
          id: c.id,
          title: title,
          index: i + 1,
          no: no,
          epKey: c.id,
        };
      });
      var firstNo = null, lastNo = null;
      for (var i = 0; i < mapped.length; i++) {
        if (mapped[i].no != null) { firstNo = Number(mapped[i].no); break; }
      }
      for (var j = mapped.length - 1; j >= 0; j--) {
        if (mapped[j].no != null) { lastNo = Number(mapped[j].no); break; }
      }
      if (mapped.length >= 2 && firstNo != null && lastNo != null && firstNo > lastNo) {
        mapped.reverse();
        mapped.forEach(function (c, idx) { c.index = idx + 1; });
      }
      return mapped;
    }
    if (detail && detail.single) {
      return [{ id: null, title: '全一话', index: 1, no: null, epKey: null }];
    }
    return [];
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  return {
    chapterKey: chapterKey,
    chapterLabel: chapterLabel,
    chapterListOf: chapterListOf,
    chapterSortNo: chapterSortNo,
    cloneChap: cloneChap,
    defaultCheckedIndexes: defaultCheckedIndexes,
    downloadOneChapter: downloadOneChapter,
    fmtBytes: fmtBytes,
    hasMoreUploadPages: hasMoreUploadPages,
    isBatchRunning: isBatchRunning,
    isConflictError: isConflictError,
    isNetworkError: isNetworkError,
    isRateLimit: isRateLimit,
    isWebClient: isWebClient,
    normNo: normNo,
    parseChapterNo: parseChapterNo,
    pickChapters: pickChapters,
    postBinaryPage: postBinaryPage,
    realDeps: realDeps,
    reduceRemainingChapters: reduceRemainingChapters,
    runChapters: runChapters,
    safeName: safeName,
    sleepMs: sleepMs,
    sleepOf: sleepOf,
    _PAGE_INTERVAL_MS: PAGE_INTERVAL_MS,
    _wire: function () {
      RUN = D.RUN;
    },
  };
};
