/** 队列抽屉子模块：mirror.js（从 queue-ui.js 拆分）：第 4 节 数字与环形进度镜像。 */
window.MHQ_MIRROR = function (C) {
  'use strict';
  /* ======================= 4. 数字与进度镜像 ======================= */

  var CIRC = 2 * Math.PI * 19.5; // #qrArc 的 r=19.5
  var last = { num: -1, head: '', empty: null, pct: -1, dl: '' };
  var pendingBtDel = {};         // 已点删除、尚未到期的 BT 任务 hash：先隐藏，撤回即恢复

  /** queueItems 是 core.js 里的全局快照，可能还没初始化 —— 一律兜成空数组 */
  function readItems() {
    try {
      if (typeof queueItems !== 'undefined' && queueItems && queueItems.length) return queueItems;
    } catch (e) { /* 未初始化 */ }
    return [];
  }

 /* ---------- 4.1 下载到本地 ----------
     「下载应当使用队列球显示进度」。以前下载和这个球毫无关系：
     只有一条 toast 和一次读错字段的轮询（它读 /api/status.running，那是**上传**的开关，
     下载时恒为 false，第一轮就收工）—— 界面上等于什么都没发生。
     数据源是 lib-download.js 的 MHDL（它每 700ms 读一次 /api/status.download）。 */
  var dlBox = C.$('dlBox');
 /* 队列里的 BT 任务删除。库里的「移除」只是屏蔽，任务还在下 ——
     用户要一个能直接停掉并清理的出口。事件委托挂在容器上，重画不会丢。 */
  if (dlBox) dlBox.addEventListener('click', function (ev) {
    var ps = ev.target.closest && ev.target.closest('[data-btps]');
    if (ps) {
      ev.preventDefault();
      ev.stopPropagation();
      var ph = ps.getAttribute('data-btps') || '';
      if (!ph) return;
      /* data-paused 是**当前**状态，点一下翻到另一头 */
      var to = ps.getAttribute('data-paused') !== '1';
      ps.disabled = true;
      post('/api/anime/task/pause', { hash: ph, paused: to }).then(function (r) {
        if (!r || !r.ok) {
          ps.disabled = false;
          toast('没切过来：' + ((r && r.error) || '未知原因'), 4200);
          return;
        }
        last.dl = '';                 // 强制下一次重画（状态变了，别被摘要挡掉）
        try {
          if (window.ANIDL && window.ANIDL.poll) {
            window.ANIDL._at = 0;     // 2.5 秒节流：立刻取一次真状态
            window.ANIDL.poll();
          }
        } catch (e) { /* 引擎还没起来 */ }
        toast(to ? '已暂停（已下的字节都留着）' : '已继续', 2400);
      }).catch(function (e) {
        ps.disabled = false;
        toast('没切过来：' + ((e && e.message) || e), 4200);
      });
      return;
    }
    var b = ev.target.closest && ev.target.closest('[data-btdel]');
    if (!b) return;
    ev.preventDefault();
    ev.stopPropagation();
    var h = b.getAttribute('data-btdel') || '';
    if (!h) return;
    var task = aniAll().filter(function (t) { return t && String(t.hash) === String(h); })[0] || {};
    var taskName = task.name || h;
    var runRemove = function () {
      b.disabled = true;
      post('/api/anime/task/remove', { hash: h, files: true }).then(function (r) {
        if (!r || !r.ok) {
          b.disabled = false;
          delete pendingBtDel[h];
          last.dl = '';
          tick();
          toast('任务没删掉：' + ((r && r.error) || '未知原因'), 4800);
          return;
        }
        delete pendingBtDel[h];
        toast('任务已删除（含已下载文件）', 3600);
        last.dl = '';
        try { if (window.ANIDL && window.ANIDL.poll) window.ANIDL.poll(); } catch (e) { }
        try { if (window.ANI_RELOAD) window.ANI_RELOAD(); } catch (e) { }
      }).catch(function (e) {
        b.disabled = false;
        delete pendingBtDel[h];
        last.dl = '';
        tick();
        toast('任务没删掉：' + ((e && e.message) || e), 4800);
      });
    };
    if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
      pendingBtDel[h] = 1;
      last.dl = '';
      tick();
      window.MHUNDO.defer({
        msg: '已删除下载任务《' + taskName + '》',
        run: runRemove,
        cancel: function () { delete pendingBtDel[h]; last.dl = ''; tick(); }
      });
      return;
    }
    appConfirm('删除这个下载任务？\n'
      + '· 停止并从下载引擎移除任务\n'
      + '· **已经下到一半的文件也一起删掉**（不进回收站）').then(function (yes) {
      if (!yes) return;
      pendingBtDel[h] = 1;
      last.dl = '';
      tick();
      runRemove();
    });
  });

  function dlAll() {
    try { return (window.MHDL && window.MHDL.items) || []; } catch (e) { return []; }
  }
 /**：动画下载由内置引擎跑（`window.ANIDL` 由 anime.js 维护，poll 自带 2.5 秒
      节流）。「下载信息在这个球代表的侧边栏显示」—— 所以两类任务
      进同一个面板、同一个球的数字，不另开一套。 */
  function aniAll() {
    try { return (window.ANIDL && window.ANIDL.items) || []; } catch (e) { return []; }
  }
  function dlRunning() {
    try { return !!(window.MHDL && window.MHDL.running); } catch (e) { return false; }
  }
  function curTab() {
    try { return (document.body && document.body.dataset && document.body.dataset.tab) || 'lib'; }
    catch (e) { return 'lib'; }
  }
  function isAniScope() { return curTab() === 'anime'; }
  /** 当前页签范围内的可见下载：漫画库显示漫画「下载到本地」，动画库显示动画 BT；
      已完成的（done）不再渲染行，因此标题/计数/空态都与可见行严格一致。 */
  function dlScoped() {
    return isAniScope() ? [] : dlAll().filter(function (i) { return i && i.status !== 'done'; });
  }
  function aniScoped() {
    return isAniScope()
      ? aniAll().filter(function (t) { return t && !t.done && !pendingBtDel[t.hash]; })
      : [];
  }
  /** 还没结束的（done / error / cancelled 都算结束） */
  function dlLive() {
    return dlAll().filter(function (i) {
      var s = i && i.status;
      return s !== 'done' && s !== 'error' && s !== 'cancelled';
    });
  }
  function dlPagePct(it) {
    if (!it) return 0;
    if (it.status === 'done') return 100;
    var n = Number(it.pages || 0), d = Number(it.done || 0);
    return n > 0 ? Math.max(0, Math.min(100, Math.round(d / n * 100))) : 0;
  }
  /** 整批的页进度：球上那个环在"只有下载在跑"时显示它 */
  function dlPct() {
    var all = dlAll(), pages = 0, done = 0;
    for (var i = 0; i < all.length; i++) {
      pages += Number(all[i].pages || 0);
      done += Number(all[i].done || 0);
    }
    if (pages > 0) return Math.max(0, Math.min(100, Math.round(done / pages * 100)));
    return dlRunning() ? 0 : (all.length ? 100 : 0);
  }

  var DL_TEXT = { pending: '排队中', running: '正在下载', done: '已完成',
    error: '失败', cancelled: '已取消' };
  /* 内置 librqbit 的状态翻人话（initializing / live / paused / error）。
     它不提供 swarm 明细：`seeds/peers/swarm` 在后端恒 0，只能表示"未知"——
     界面不许拿 0 当"没种"，也不许据此判任务卡住。 */
  var BT_STATE = { initializing: '准备中', live: '下载中', paused: '已暂停',
    error: '出错' };

  function btLine(t) {
    if (t.done) return '已完成 · ' + fmtBytes(t.size);
    var bits = [];
    if (t.speed) bits.push(fmtBytes(t.speed) + '/s');
    else bits.push(BT_STATE[t.state] || '等引擎调度');
    /* 只有 qB 那套老任务才有 swarm 明细；librqbit 不编造做种数 */
    if ((t.engine || '') !== 'librqbit') {
      bits.push('做种 ' + (Number(t.seeds) || 0) + '/' + (Number(t.swarm) || 0));
      if (Number(t.availability) > 0) {
        bits.push('可用性 ' + Number(t.availability).toFixed(2));
      }
    }
    if (Number(t.left) > 0) bits.push('剩余 ' + fmtBytes(t.left));
    return bits.join(' · ');
  }

  function renderDl() {
    if (!dlBox) return;
    var all = dlScoped();
    var ani = aniScoped();
    if (!all.length && !ani.length) {
      if (last.dl !== '') { last.dl = ''; dlBox.hidden = true; dlBox.innerHTML = ''; }
      return;
    }
    /* 同一份内容不重画：这块每 700ms 被 tick() 喊一次，重画会打断按钮的按下态。
       摘要变了才动 DOM（标题/状态/第几页/落点都在摘要里）。 */
    var digest = (isAniScope() ? 'A|' : 'L|') + all.map(function (i) {
      return [i.title, i.status, i.done, i.pages, i.out].join('\u0001');
    }).join('\u0002') + '|' + (dlRunning() ? '1' : '0')
      + '|' + ((window.MHDL && window.MHDL.dest) || '')
      + '|bt:' + ani.map(function (t) {
        return [t.hash, t.name, t.state, t.progress, t.speed, t.done ? 1 : 0,
          t.seeds, t.peers, t.swarm, t.availability, t.left].join('\u0001');
      }).join('\u0002');
    if (digest === last.dl) return;
    last.dl = digest;
    dlBox.hidden = false;
    var rows = all.map(function (it) {
      var pct = dlPagePct(it);
      var st = DL_TEXT[it.status] || it.status || '';
      var n = Number(it.pages || 0), d = Number(it.done || 0);
      var meta = st + (n ? (' · ' + d + '/' + n + ' 页') : '')
        + (it.error ? (' · ' + it.error) : '');
      return '<div class="dlrow dl-' + esc(it.status || '') + '">'
        + '<div class="dlrow-t"><b>' + esc(it.title || '') + '</b>'
        + '<span class="muted">' + esc(String(it.format || '').toUpperCase()) + '</span></div>'
        + '<div class="qbar' + (it.status === 'error' ? ' qbar-err' : '') + '">'
        + '<i style="width:' + pct + '%"></i></div>'
        + '<div class="dlrow-s muted" title="' + esc(it.out || '') + '">' + esc(meta) + '</div>'
        + '</div>';
    }).join('');
    /* 内置引擎的 BT 任务：进度 / 速度 / 剩余。名字长的靠 CSS 截断，别在 JS 里砍字。 */
    var btRows = ani.map(function (t) {
      var pct = Math.max(0, Math.min(100, Math.round((Number(t.progress) || 0) * 100)));
      var stuck = !t.done && !Number(t.speed)
        && (t.engine || '') !== 'librqbit' && !Number(t.seeds);
      return '<div class="dlrow dl-bt'
        + (stuck ? ' dl-stall' : '') + '">'
        + '<div class="dlrow-t"><b>' + esc(t.name || '') + '</b>'
        + '<span class="muted">BT · ' + pct + '%</span>'
        /* `data-paused` 记**当前**状态，点击按它取反；已下完的没有这一对。 */
        + (t.done ? '' : '<button class="mini btps" type="button" data-btps="' + esc(t.hash || '')
            + '" data-paused="' + (t.state === 'paused' ? '1' : '0') + '"'
            + ' title="' + (t.state === 'paused' ? '接着下' : '暂停（已下的保留）') + '">'
            + (t.state === 'paused' ? '继续' : '暂停') + '</button>')
        + '<button class="mini btdel" type="button" data-btdel="' + esc(t.hash || '')
        + '" title="删除任务（含已下载文件）">删除</button></div>'
        + '<div class="qbar"><i style="width:' + pct + '%"></i></div>'
        + '<div class="dlrow-s muted" title="' + esc(t.path || '') + '">'
        + esc(btLine(t)) + '</div></div>';
    }).join('');
    var head = '';
    if (all.length) {
      head += '<div class="dlhead"><b>下载到本地</b>'
        + '<span class="muted">' + esc((window.MHDL && window.MHDL.dest) || '') + '</span>'
        + '<span class="sp"></span>'
        + (dlRunning() ? '<button class="mini" id="dlStop">停止</button>' : '')
        + '<button class="mini" id="dlClear">清除</button></div>';
    }
    if (ani.length) {
      /* `dlhead-bt` 的顶边线只用于两段之间的分隔；只有 BT 一段时不加，
         否则会在标题下多出一根悬空的分隔线。 */
      head += '<div class="dlhead' + (all.length ? ' dlhead-bt' : '') + '"><b>动画下载</b>'
        + '<span class="muted">内置 BT 引擎</span></div>';
    }
    dlBox.innerHTML = head + rows + btRows;
    var stop = C.$('dlStop'), clr = C.$('dlClear');
    if (stop) stop.onclick = function () {
      post('/api/download/cancel', {}).then(function (r) {
        toast((r && r.message) || '正在停止…', 4000);
      }).catch(function () { toast('停止失败：后端没响应', 4000); });
    };
    if (clr) clr.onclick = function () {
      post('/api/download/clear', {}).then(function (r) {
        if (r && r.download) {
          window.MHDL = window.MHDL || {};
          window.MHDL.items = r.download.items || [];
          window.MHDL.running = !!r.download.running;
        }
        last.dl = '';           // 强制下一次重画（否则同内容被"值没变"挡掉）
        renderDl();
        tick();
      }).catch(function (e) { toast('清除失败：' + ((e && e.message) || e), 4000); });
    };
  }

  /** 给 lib-download.js 用：起任务 / 每次轮询回来都喊一下，界面立刻跟手 */
  window.syncDownloadUI = function () { renderDl(); tick(); };

  function tick() {
    var items = isAniScope() ? [] : readItems();
    var total = 0, done = 0, bad = 0, i, it;
    for (i = 0; i < items.length; i++) {
      it = items[i] || {};
      total++;
      if (it.status === 'done') done++;
      else if (it.status === 'error') bad++;
    }
    var live = total - done - bad; // 未完成条数
    var dl = dlScoped();
    var aniLiveArr = aniScoped();
    var dlLiveN = dl.filter(function (i) { var s = i.status; return s !== 'error' && s !== 'cancelled'; }).length;
 /*：先刷一次动画下载（poll 自带 2.5 秒节流），再把它们的未完成数并进球的
       数字 —— 要的"球上那个数 = 还有多少事在跑"，分两处看等于没有。 */
    try { if (window.ANIDL && window.ANIDL.poll) window.ANIDL.poll(); } catch (e) { /* 未加载 */ }
    var btLiveN = aniLiveArr.length;
    var liveAll = live + dlLiveN + btLiveN;

    if (C.qballNum && liveAll !== last.num) {
      last.num = liveAll;
      C.qballNum.textContent = String(liveAll);
    }

    var btN = aniLiveArr.length;
    /* 空态不写字：下面已经有一块居中的空状态，标题行只留标题。
       统计只拼**真有的**那几段 —— 全零的段落在窄抽屉里会把整行截成省略号。 */
    var bits = [];
    if (total) bits.push('共 ' + total + ' 本 · 完成 ' + done + ' · 失败 ' + bad);
    if (dl.length) {
      bits.push('下载 ' + dl.length + (dlLiveN ? ('（' + dlLiveN + ' 在跑）') : ''));
    }
    if (btN) bits.push('BT ' + btN);
    var head = bits.join(' · ');
    if (C.qdCount && head !== last.head) {
      last.head = head;
      C.qdCount.textContent = head;
    }

    var emptyDisp = (total === 0 && dl.length === 0 && btN === 0) ? '' : 'none';
    if (C.qdEmpty && emptyDisp !== last.empty) {
      last.empty = emptyDisp;
      C.qdEmpty.style.display = emptyDisp;
    }

    renderDl();

    // 环形进度：上传在跑就照旧只读 #barFill（形如 "42%"），
    // 否则看下载这一批（页进度），两者都没有就是 0
    var pct = 0;
    var fill = C.$('barFill');
    if (live > 0 && fill && fill.style) {
      var w = parseFloat(fill.style.width || '0');
      pct = isFinite(w) ? Math.max(0, Math.min(100, w)) : 0;
    } else if (dl.length) {
      pct = dlPct();
    }
    if (pct !== last.pct) {
      last.pct = pct;
      if (C.qrArc && C.qrArc.style) {
        C.qrArc.style.strokeDasharray = CIRC + ' ' + CIRC;
        C.qrArc.style.strokeDashoffset = String(CIRC * (1 - pct / 100));
      }
    }
    var active = (live > 0) || dlRunning() || btN > 0 || (C.drawer && C.drawer.classList.contains('open'));
    return active;
  }

  var _tickTimer = 0;
  function stopTick() {
    if (_tickTimer) { clearInterval(_tickTimer); _tickTimer = 0; }
  }
  function ensureTick() {
    if (document.hidden) return;
    var active = tick();
    if (active && !_tickTimer) {
      _tickTimer = setInterval(function () {
        if (document.hidden || !tick()) stopTick();
      }, 700);
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stopTick();
    else ensureTick();
  });
  window.addEventListener('mh:queueactive', ensureTick);
  window.addEventListener('mh:tabchange', function () { last.dl = ''; tick(); ensureTick(); });
  ensureTick();
  return { ensureTick: ensureTick, stopTick: stopTick, tick: tick, renderDl: renderDl };
};
