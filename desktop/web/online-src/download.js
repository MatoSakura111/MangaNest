window.MHONLINE_DOWNLOAD = function (O) {
  'use strict';

  /* 页间固定节流：串行 + 固定 500ms，绝不并发/轰炸源站。 */
  var PAGE_INTERVAL_MS = 500;
  var RATE_RETRY_MS = 10000;
  var PAGE_RETRY_DELAY_MS = 800;
  var PAGE_NET_RETRIES = 2;
  var DEBOUNCE_MS = 30000;
  var MAX_DAY_TRIES = 3;
  var SESSION_PENDING_KEY = 'mhOnlineDlPending';
  var DAY_KEY = 'mhOnlineDlDay';
  var DAY_TRIES_KEY = 'mhOnlineDlDayTries';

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

  /* ---------------- 状态栏后台进度投影（关弹层不中断、不新造悬浮球） ---------------- */
  function ensureStatusBarNodes() {
    if (typeof document === 'undefined' || !document.getElementById) return null;
    var bar = document.getElementById('statusBar');
    if (!bar) return null;
    var host = bar.querySelector('.statusbar-in') || bar;
    var box = document.getElementById('onlineDlStatus');
    if (!box) {
      box = document.createElement('span');
      box.id = 'onlineDlStatus';
      box.style.display = 'none';
      var cont = document.createElement('button');
      cont.type = 'button';
      cont.id = 'onlineDlStatusContinue';
      cont.className = 'ghost small';
      cont.textContent = '继续下载';
      cont.style.display = 'none';
      cont.onclick = function () { resumePendingDownload(); };
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'onlineDlStatusCancel';
      btn.className = 'ghost small';
      btn.textContent = '取消';
      btn.style.display = 'none';
      btn.onclick = function () { requestCancel(); };
      host.appendChild(box);
      host.appendChild(cont);
      host.appendChild(btn);
    }
    return box;
  }

  function setStatusBar(text, canCancel, canContinue) {
    if (typeof document === 'undefined' || !document.getElementById) return;
    var box = ensureStatusBarNodes();
    var btn = document.getElementById('onlineDlStatusCancel');
    var cont = document.getElementById('onlineDlStatusContinue');
    if (box) {
      box.textContent = text || '';
      box.style.display = text ? 'inline' : 'none';
    }
    if (cont) cont.style.display = canContinue ? 'inline-flex' : 'none';
    if (btn) {
      btn.style.display = canCancel ? 'inline-flex' : 'none';
      if (!canCancel) btn.textContent = '取消';
    }
  }

  function requestCancel() {
    if (RUN.cancelToken) RUN.cancelToken.cancelled = true;
    if (RUN.token) RUN.token.cancelled = true;
    var btn = (typeof document !== 'undefined' && document.getElementById) ? document.getElementById('onlineDlStatusCancel') : null;
    if (btn) btn.textContent = '正在取消…';
  }

  function setAutoStatus(text) {
    if (typeof document === 'undefined' || !document.getElementById) return;
    var el = document.getElementById('onAutoStat');
    if (el) el.textContent = text || '';
  }

  async function refreshShelf() {
    try {
      if (typeof window.loadLibrary === 'function') await window.loadLibrary(true);
      else if (typeof window.refreshLibrary === 'function') await window.refreshLibrary(true);
    } catch (e) { }
  }

  function refreshShelfUI() {
    try {
      if (typeof window !== 'undefined' && window.SETVIEW && typeof window.SETVIEW.refreshAll === 'function') {
        window.SETVIEW.refreshAll();
        return;
      }
    } catch (e) { }
    try {
      if (typeof window !== 'undefined' && typeof window.renderLibrary === 'function') window.renderLibrary();
    } catch (e) { }
  }

  function joinPath(dir, name) {
    var d = String(dir || '');
    var sep = d.indexOf('\\') >= 0 ? '\\' : '/';
    return d.replace(/[\\/]+$/, '') + sep + name;
  }

  /* ---------------- 合集自动登记（下载入库后折成书名合集卡） ---------------- */

  function normPathKey(p) {
    return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function pathDirOf(p) {
    var n = normPathKey(p);
    var idx = n.lastIndexOf('/');
    return idx > 0 ? n.slice(0, idx) : '';
  }

  function fileNameOf(p) {
    var s = String(p == null ? '' : p).replace(/\\/g, '/');
    var idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function normTitle(s) {
    return String(s == null ? '' : s).toLowerCase()
      .replace(/[\s\-_:：·.。!！?？()（）\[\]【】]/g, '');
  }

  function bookKeyOf(b) {
    if (!b) return '';
    try {
      if (typeof window !== 'undefined' && window.SETVIEW && typeof window.SETVIEW.keyOf === 'function') {
        var sk = window.SETVIEW.keyOf(b);
        if (sk) return String(sk);
      }
    } catch (e) { }
    if (b.key) return String(b.key);
    var p = b.path || b.folder || '';
    if (!p) return '';
    var norm = normPathKey(p);
    var isFile = !!b.archiveFile || /\.(?:zip|cbz|pdf|rar|7z|tar|gz|cbr)$/i.test(norm);
    return (isFile ? 'p:' : 'f:') + norm;
  }

  function collectKeysFromBooks(books) {
    var rows = [];
    (books || []).forEach(function (b) {
      var key = bookKeyOf(b);
      if (!key) return;
      var p = String(b.path || b.folder || '');
      var label = String(b.title || b.name || fileNameOf(p));
      var no = parseChapterNo(label, p);
      rows.push({ key: key, no: no, label: label });
    });
    rows.sort(function (a, b) {
      var na = a.no != null ? Number(a.no) : NaN;
      var nb = b.no != null ? Number(b.no) : NaN;
      if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
      if (!isNaN(na) && isNaN(nb)) return -1;
      if (isNaN(na) && !isNaN(nb)) return 1;
      var c = a.label.localeCompare(b.label, 'zh-Hans-CN', { numeric: true });
      return c !== 0 ? c : a.key.localeCompare(b.key);
    });
    var out = [], seen = {};
    rows.forEach(function (r) { if (!seen[r.key]) { seen[r.key] = 1; out.push(r.key); } });
    return out;
  }

  function collectKeysForDir(books, dir) {
    var nd = normPathKey(dir);
    if (!nd) return [];
    var scoped = (books || []).filter(function (b) {
      var p = String(b.path || b.folder || '');
      if (!p) return false;
      var isFile = !!b.archiveFile || /\.(?:zip|cbz|pdf|rar|7z|tar|gz|cbr)$/i.test(p);
      if (!isFile) return false;
      return pathDirOf(p) === nd;
    });
    return collectKeysFromBooks(scoped);
  }

  function sameKeyList(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /** 纯函数：给定本次这组书的 keys 与已有 sets，算应更新/新建的合集（幂等、不重复同名）。 */
  function planDownloadedSet(title, bookKeys, existingSets) {
    var keys = [], seen = {};
    (bookKeys || []).forEach(function (k) {
      var s = String(k == null ? '' : k).trim();
      if (!s || seen[s]) return;
      seen[s] = 1;
      keys.push(s);
    });
    var name = String(title || '').trim() || '合集';
    var sets = Array.isArray(existingSets) ? existingSets : [];
    if (!keys.length) return { action: 'none', keys: keys };
    var overlap = [];
    sets.forEach(function (s) {
      var sk = (s && Array.isArray(s.keys)) ? s.keys.map(String) : [];
      var n = 0;
      keys.forEach(function (k) { if (sk.indexOf(k) >= 0) n++; });
      if (n > 0) overlap.push({ s: s, n: n });
    });
    overlap.sort(function (a, b) { return b.n - a.n; });
    var sameName = sets.filter(function (s) {
      return s && String(s.name || '').trim().toLowerCase() === name.toLowerCase();
    })[0] || null;
    var target = overlap.length ? overlap[0].s : sameName;
    if (!target) {
      if (keys.length < 2) return { action: 'none', keys: keys };
      return { action: 'create', name: name, keys: keys };
    }
    var oldKeys = (Array.isArray(target.keys) ? target.keys : []).map(String);
    var merged = oldKeys.slice();
    keys.forEach(function (k) { if (merged.indexOf(k) < 0) merged.push(k); });
    if (merged.length < 2) return { action: 'none', keys: merged };
    if (sameKeyList(merged, oldKeys)) return { action: 'none', setId: target.id, keys: merged };
    var keepName = String(target.name || '').trim() || name;
    return { action: 'update', setId: target.id, name: keepName, keys: merged };
  }

  function applyDownloadedSetPlan(plan, api) {
    if (!plan || plan.action === 'none' || !api) return false;
    if (plan.action === 'create') {
      if (typeof api.create !== 'function') return false;
      return !!api.create(plan.name, plan.keys);
    }
    if (plan.action === 'update') {
      if (typeof api.setKeys !== 'function') return false;
      var ok = api.setKeys(plan.setId, plan.keys);
      if (plan.name && typeof api.byId === 'function' && typeof api.rename === 'function') {
        var cur = api.byId(plan.setId);
        if (cur && String(cur.name || '') !== String(plan.name)) {
          try { api.rename(plan.setId, plan.name); } catch (e) { }
        }
      }
      return !!ok;
    }
    return false;
  }

  async function syncDownloadedSets(opts) {
    opts = opts || {};
    var api = opts.setsApi || (typeof window !== 'undefined' && window.LIBSET) || (typeof LIBSET !== 'undefined' ? LIBSET : null);
    if (!api || typeof api.all !== 'function') return false;
    if (typeof api.load === 'function') {
      try { await api.load(); } catch (e) { }
    }
    var books = opts.books || ((typeof window !== 'undefined' && window.LIB && window.LIB.books) || []);
    var title = opts.title || '';
    var dir = opts.dir || '';
    var keys = opts.keys ? opts.keys.slice() : (dir ? collectKeysForDir(books, dir) : []);
    var plan = planDownloadedSet(title, keys, api.all());
    var changed = applyDownloadedSetPlan(plan, api);
    if (changed && !opts.noRefresh) refreshShelfUI();
    return changed;
  }

  var RECON_T = null;
  async function reconcileDownloadedSets() {
    if (isWebClient()) return false;
    if (isBatchRunning()) return false;
    try {
      if (typeof window === 'undefined' || !window.LIBSET || typeof window.LIBSET.all !== 'function') return false;
      var books = (window.LIB && window.LIB.books) || [];
      if (!books.length) return false;
      var doc = await loadSubsDoc();
      var subs = doc.subs || [];
      var changed = false;
      for (var i = 0; i < subs.length; i++) {
        var sub = subs[i];
        if (!sub || !sub.chapters) continue;
        var recZips = {};
        Object.keys(sub.chapters).forEach(function (k) {
          var z = sub.chapters[k] && sub.chapters[k].zip;
          if (z) recZips[normPathKey(z)] = true;
        });
        var nd = normPathKey(sub.destDir || '');
        var scoped = books.filter(function (b) {
          var p = normPathKey(b.path || b.folder || '');
          if (!p) return false;
          if (recZips[p]) return true;
          if (nd && p.indexOf(nd + '/') === 0) return true;
          return false;
        });
        if (scoped.length < 2) continue;
        var keys = collectKeysFromBooks(scoped);
        var plan = planDownloadedSet(sub.title, keys, window.LIBSET.all());
        if (applyDownloadedSetPlan(plan, window.LIBSET)) changed = true;
      }
      if (changed) refreshShelfUI();
      return changed;
    } catch (e) { return false; }
  }

  function scheduleSetsReconcile() {
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
    if (RECON_T) return;
    RECON_T = window.setTimeout(function () {
      RECON_T = null;
      reconcileDownloadedSets().catch(function () { });
    }, 900);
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
        var timer = null;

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
          if (!prog || !document.body.contains(prog)) { if (timer) { clearInterval(timer); timer = null; } return; }
          if (typeof PANEL !== 'undefined' && PANEL && typeof PANEL.isOpen === 'function' && !PANEL.isOpen('ondl')) {
            if (timer) { clearInterval(timer); timer = null; }
            return;
          }
          var running = isBatchRunning();
          syncButtons(running);
          var t = progressText();
          if (t) setProg(t);
        }

        /* 页面隐藏即暂停弹层同步轮询；恢复可见即续上，弹层已关仍由 syncFromRun 内部收口 */
        try {
          document.addEventListener('visibilitychange', function () {
            if (document.hidden) { if (timer) { clearInterval(timer); timer = null; } }
            else if (!timer) timer = setInterval(syncFromRun, 300);
          });
        } catch (e) { }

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
        timer = setInterval(syncFromRun, 300);
      },
    });
  }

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

  /* ---------------- 追新账本（C2） ---------------- */

  var AUTO = {
    dayDone: false,
    dayTries: 0,
    lastManualAt: 0,
    running: false,
    lastSummary: '',
    lastErrorBySub: {},
    _scanWait: 0,
  };

  function todayKey() {
    var d = new Date();
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
  }

  function isChapterDownloaded(sub, ch) {
    var chs = (sub && sub.chapters) || {};
    var key = ch && ch.id != null ? String(ch.id) : '';
    if (key && chs[key]) return true;
    var wantNo = ch && ch.no != null ? normNo(ch.no) : parseChapterNo(ch && ch.title, null);
    if (wantNo == null) return false;
    for (var k in chs) {
      if (!Object.prototype.hasOwnProperty.call(chs, k)) continue;
      var rec = chs[k] || {};
      var recNo = rec.no != null ? normNo(rec.no) : parseChapterNo(rec.title, null);
      if (recNo != null && normNo(recNo) === normNo(wantNo)) return true;
    }
    return false;
  }

  function filterNewChapters(sub, chapters, existingByIndex) {
    var out = [];
    (chapters || []).forEach(function (c) {
      if (isChapterDownloaded(sub, c)) return;
      if (existingByIndex && existingByIndex[String(c.index)]) return;
      out.push(c);
    });
    out.sort(function (a, b) {
      return chapterSortNo(a) - chapterSortNo(b) || Number(a.index) - Number(b.index);
    });
    return out;
  }

  async function loadSubsDoc() {
    var r = await api('/api/online/dl/subs');
    var doc = (r && r.doc) || {};
    if (!Array.isArray(doc.subs)) doc.subs = [];
    if (!doc.version) doc.version = 1;
    return doc;
  }

  async function saveSub(sub) {
    var r = await post('/api/online/dl/subs', { sub: sub });
    if (r && r.ok === false) throw new Error(r.error || '保存追新账本失败');
    return sub;
  }

  function findSub(doc, id) {
    return (doc.subs || []).filter(function (s) { return String(s.id) === String(id); })[0] || null;
  }

  async function loadChannelTarget() {
    try {
      var d = await api('/api/channels');
      var rows = (d && d.channels) || [];
      var def = String((d && d.defaultKey) || '');
      var row = rows.filter(function (c) { return String(c.key) === def; })[0] || rows[0] || null;
      return {
        key: def || (row && row.key) || '',
        name: (row && (row.label || row.name || row.key)) || def || '',
        workersBase: (row && row.workersBase) || '',
        rows: rows,
      };
    } catch (e) {
      return { key: '', name: '', workersBase: '', rows: [] };
    }
  }

  function channelTargetText(info, pinnedKey) {
    var rows = (info && info.rows) || [];
    var k = String(pinnedKey || (info && info.key) || '');
    var row = rows.filter(function (c) { return String(c.key) === k; })[0] || null;
    var name = (row && (row.label || row.name || row.key)) || k || '默认库';
    var tg = !row || row.provider !== 's3';
    var note = '';
    if (tg) note = (row && row.workersBase) ? '（已配阅读页 Worker，会生成阅读页）' : '（未配阅读页 Worker，只传图不生成阅读页）';
    return '传至库：' + name + note;
  }

  async function ensureSubFromDetail(detail, comicId) {
    var srcKey = O.S.cur;
    var id = String(srcKey) + ':' + String(comicId);
    var doc = await loadSubsDoc();
    var sub = findSub(doc, id);
    var chapters = chapterListOf(detail);
    var res = await post('/api/online/dl/check', {
      source: srcKey,
      comicTitle: detail.title || '未命名',
      chapters: chapters.map(function (c) {
        return { id: c.id == null ? '' : c.id, title: c.title, index: c.index, chapterNo: c.no != null ? c.no : '' };
      }),
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '检查下载目录失败');
    if (!sub) {
      sub = {
        id: id,
        sourceId: String(srcKey),
        comicId: String(comicId),
        title: detail.title || '未命名',
        destDir: res.dir || '',
        autoDl: false,
        autoCloud: false,
        storeKey: '',
        makeLink: true,
        chapters: {},
      };
    }
    if (!sub.destDir && res.dir) sub.destDir = res.dir;
    sub.chapters = sub.chapters || {};
    (res.chapters || []).forEach(function (r) {
      if (!r.exists) return;
      var key = String(r.id == null || r.id === '' ? ('no-' + (r.chapterNo != null ? r.chapterNo : r.index)) : r.id);
      if (!sub.chapters[key]) {
        sub.chapters[key] = {
          title: r.title || ('第 ' + r.index + ' 话'),
          no: r.chapterNo != null ? normNo(r.chapterNo) : parseChapterNo(r.title, null),
          zip: joinPath(res.dir || sub.destDir || '', r.name),
          doneAt: Math.floor(Date.now() / 1000),
        };
      }
    });
    if (!sub.storeKey) {
      var info = await loadChannelTarget();
      if (info.key) sub.storeKey = info.key;
    }
    return { doc: doc, sub: sub };
  }

  async function bindDetailAuto(cid, detail) {
    if (isWebClient()) return;
    var tgl = document.getElementById('onAutoTgl');
    var cloud = document.getElementById('onAutoCloud');
    var nowBtn = document.getElementById('onAutoNow');
    var cloudTxt = document.getElementById('onAutoCloudTxt');
    if (!tgl || !cloud) return;
    var subId = String(O.S.cur) + ':' + String(cid);
    var chanInfo = await loadChannelTarget();
    var refresh = async function () {
      try {
        var doc = await loadSubsDoc();
        var sub = findSub(doc, subId);
        tgl.classList.toggle('on', !!(sub && sub.autoDl));
        cloud.checked = !!(sub && sub.autoCloud);
        if (cloudTxt) cloudTxt.textContent = channelTargetText(chanInfo, sub && sub.storeKey);
        var n = sub && sub.chapters ? Object.keys(sub.chapters).length : 0;
        var err = AUTO.lastErrorBySub[subId] || '';
        setAutoStatus(err ? ('最近错误：' + err) : (sub && sub.autoDl ? ('已开启 · 已记录 ' + n + ' 话') : (n ? ('已记录 ' + n + ' 话（未开启自动追新）') : '')));
      } catch (e) { setAutoStatus(''); }
    };
    tgl.onclick = async function () {
      try {
        var pair = await ensureSubFromDetail(detail, cid);
        pair.sub.autoDl = !pair.sub.autoDl;
        await saveSub(pair.sub);
        tgl.classList.toggle('on', !!pair.sub.autoDl);
        await refresh();
        toast(pair.sub.autoDl ? '已开启自动追新（每天最多自动检查一次）' : '已关闭自动追新', 3200);
      } catch (e) { toast('自动追新设置失败：' + ((e && e.message) || e), 4500); }
    };
    cloud.onchange = async function () {
      try {
        chanInfo = await loadChannelTarget();
        var pair = await ensureSubFromDetail(detail, cid);
        if (!pair.sub.storeKey && chanInfo.key) pair.sub.storeKey = chanInfo.key;
        pair.sub.autoCloud = !!cloud.checked;
        await saveSub(pair.sub);
        if (cloud.checked) {
          var row = (chanInfo.rows || []).filter(function (c) { return String(c.key) === String(pair.sub.storeKey); })[0];
          var isTg = !row || row.provider !== 's3';
          if (isTg && !(row && row.workersBase)) {
            toast('已开启自动传云：当前库未配置阅读页 Worker 地址，图会传入库但不会生成 Telegraph 阅读页', 6500);
          } else {
            toast('已开启自动传云：' + channelTargetText(chanInfo, pair.sub.storeKey), 4200);
          }
        }
        await refresh();
      } catch (e) {
        cloud.checked = !cloud.checked;
        toast('保存失败：' + ((e && e.message) || e), 4500);
      }
    };
    if (nowBtn) nowBtn.onclick = function () { manualAutoCheck(); };
    await refresh();
  }

  async function recordManualDownload(ctx, okList) {
    var id = String(ctx.source) + ':' + String(ctx.comicId);
    var doc = await loadSubsDoc();
    var sub = findSub(doc, id);
    var isNew = !sub;
    if (!sub) {
      sub = {
        id: id,
        sourceId: String(ctx.source),
        comicId: String(ctx.comicId),
        title: ctx.comicTitle || '未命名',
        destDir: ctx.destDir || '',
        autoDl: false,
        autoCloud: false,
        storeKey: '',
        makeLink: true,
        chapters: {},
      };
    }
    if (!sub.destDir && ctx.destDir) sub.destDir = ctx.destDir;
    sub.title = ctx.comicTitle || sub.title;
    sub.chapters = sub.chapters || {};
    var now = Math.floor(Date.now() / 1000);
    var patch = {};
    (okList || []).forEach(function (it) {
      var ch = it.chapter;
      var res = it.result || {};
      var rec = {
        title: ch.title || ('第 ' + ch.index + ' 话'),
        no: ch.no != null ? ch.no : (parseChapterNo(ch.title, null) || String(ch.index)),
        zip: res.zip || res.path || '',
        doneAt: now,
      };
      if (sub.autoCloud) rec.cloudQueued = false;
      sub.chapters[chapterKey(ch)] = rec;
      patch[chapterKey(ch)] = rec;
    });
    if (isNew) {
      sub.chapters = patch;
      await saveSub(sub);
    } else {
      await saveSub({ id: sub.id, chapters: patch });
    }
    return sub;
  }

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
    safeName: safeName,
    parseChapterNo: parseChapterNo,
    chapterKey: chapterKey,
    chapterListOf: chapterListOf,
    pickChapters: pickChapters,
    defaultCheckedIndexes: defaultCheckedIndexes,
    chapterLabel: chapterLabel,
    downloadOneChapter: downloadOneChapter,
    runChapters: runChapters,
    openDownloadDialog: openDownloadDialog,
    isWebClient: isWebClient,
    isConflictError: isConflictError,
    normTitle: normTitle,
    isChapterDownloaded: isChapterDownloaded,
    filterNewChapters: filterNewChapters,
    recordManualDownload: recordManualDownload,
    bindDetailAuto: bindDetailAuto,
    runAutoFollow: runAutoFollow,
    manualAutoCheck: manualAutoCheck,
    onlineAutoFollowDaily: onlineAutoFollowDaily,
    resumePendingDownload: resumePendingDownload,
    checkPendingOnStart: checkPendingOnStart,
    reduceRemainingChapters: reduceRemainingChapters,
    queueZipOk: queueZipOk,
    normPathKey: normPathKey,
    bookKeyOf: bookKeyOf,
    collectKeysFromBooks: collectKeysFromBooks,
    collectKeysForDir: collectKeysForDir,
    planDownloadedSet: planDownloadedSet,
    applyDownloadedSetPlan: applyDownloadedSetPlan,
    syncDownloadedSets: syncDownloadedSets,
    reconcileDownloadedSets: reconcileDownloadedSets,
    loadChannelTarget: loadChannelTarget,
    channelTargetText: channelTargetText,
    todayKey: todayKey,
    _AUTO: AUTO,
    _RUN: RUN,
    _PAGE_INTERVAL_MS: PAGE_INTERVAL_MS,
  };
};
