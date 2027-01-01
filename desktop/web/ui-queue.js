/* ============================================================================
   批量队列：渲染、暂停/继续、重试失败、移除。
依赖 core.js。
   —— 由 app.js 拆分而来（内容未改，只是搬了位置）。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

/* ============================ 批量队列 ============================ */
const qPendingRemove = new Set();   // 已点移出、尚未到期的路径：先隐藏，撤回即恢复
let _lastQueueSnap = null;          // 最近一次队列快照（撤回时按它重画）
const QUEUE_POLL_MS = 1200;
/** 队列轮询唯一入口：启动幂等，周期统一；空闲时由 pollQueue 自己停表。 */
function ensureQueuePolling() {
  if (!queueTimer) queueTimer = setInterval(function () { if (!document.hidden) pollQueue(); }, QUEUE_POLL_MS);
}
function stopQueuePolling() {
  if (queueTimer) { clearInterval(queueTimer); queueTimer = null; }
}
window.ensureQueuePolling = ensureQueuePolling;
window.stopQueuePolling = stopQueuePolling;
window.redrawQueueNow = function () {
  if (typeof document !== 'undefined' && document.hidden) return;
  if (_lastQueueSnap) renderQueue(_lastQueueSnap);
  else if (typeof pollQueue === 'function') pollQueue();
};
function queueKick() {
  ensureQueuePolling();
  pollQueue();
}

/** 所有队列动作都从这里走。**失败必须说出来** ——
 *  「这俩右边的两个按键按下去啥用也没用」。真相是
 *  `/api/queue/remove` 没注册、`/api/queue/start` 不看 paths，而这里的
 *  promise 一 reject 就没人管（没有 catch），界面表现就是"按了没反应"。 */
async function queueAction(action, body) {
  let r = null;
  try {
    r = await post('/api/queue/' + action, body || {});
  } catch (e) {
    toast('队列操作失败（' + action + '）：' + ((e && e.message) || e), 4500, true);
    return null;
  }
  // 没带 queue 的响应（老接口）不许拿去重画：renderQueue(undefined) 会把抽屉藏掉
  if (r && r.queue) {
    renderQueue(r.queue);
    if (typeof window.libApplyQueue === 'function') window.libApplyQueue(r.queue);
    try { window.dispatchEvent(new CustomEvent('mh:queueactive')); } catch (e) { }
  }
  return r;
}

/** 单项「重试」：把这一本从失败改回待跑，再让队列真的跑起来。
 *  已传过的图在索引里命中，秒过不重传；页面会重写一次（链接不变）。 */
async function queueRetryOne(path, btn) {
  const r = await queueAction('start', { paths: [path] });
  if (!r) return;
  if (!r.retried) return toast('这本没有可重试的失败项（可能在跑或已完成）', 3600, true);
  if (btn && window.ANIM && typeof window.ANIM.buttonLoading === 'function') {
    window.ANIM.buttonLoading(btn, 'done');
  }
  queueKick();
}

/** 单项「移除」：只移出队列，已上传的图 / 账本 / 页面全都不动。 */
function queueRenderSnap() { if (_lastQueueSnap) renderQueue(_lastQueueSnap); }
function queueAfterRemove() { try { if (typeof window.loadLibrary === 'function') window.loadLibrary(true); } catch (e) { } }
async function queueRemoveOne(path) {
  const item = queueItems.find(it => it.path === path);
  const name = (item && item.name) || String(path || '').split(/[\\/]/).filter(Boolean).pop() || '';
  const wasRunning = !!(item && item.status === 'running');
  if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
    qPendingRemove.add(path);
    qSel.delete(path);
    queueRenderSnap();
    window.MHUNDO.defer({
      msg: '已移出队列《' + name + '》',
      run: async function () {
        const r = await queueAction('remove', { path: path });
        qPendingRemove.delete(path);
        if (!r) { queueRenderSnap(); return; }
        if (!r.removed) { toast('没删掉：这本已经不在队列里了', 3200, true); return; }
        queueAfterRemove();
      },
      cancel: function () {
        qPendingRemove.delete(path);
        queueRenderSnap();
      }
    });
    return;
  }
  const r = await queueAction('remove', { path: path });
  if (!r) return;
  if (!r.removed) return toast('没删掉：这本已经不在队列里了', 3200, true);
  qSel.delete(path);
  toast(wasRunning ? '已移除：正在停止上传并保留已传进度…' : '已移出队列（已上传的图和页面保留）', 3600);
  queueAfterRemove();
}

/** .6：队列的「暂停」必须连**眼前正在传的这一本**一起停。
 *
 *  以前的写法只调 `/api/queue/pause` —— 那个开关只管"还要不要取下一本"，
 *  当前这本会一路传到完。所以用户点完看到进度还在涨，结论就是
 *  「右下角点了停止也没有用」。
 *  现在两个开关一起拨：队列暂停（不再取下一本）+ 运行暂停（在下一张图边界停住）。
 *  ⚠ 这两条是**两套状态**（queue.paused 与 status.mode），缺一条就会出现
 *     "队列停了但书还在传" 或者 "书停了但队列又拉起下一本"。 */
async function queuePauseResume(action, endpoint, msg, ms) {
  const r = await queueAction(action);
  try { await post(endpoint, {}); } catch (e) { }
  if (!r) return;
  if (action !== 'resume') toast(msg, ms);
  if (typeof poll === 'function') poll();
}
async function queuePauseAll() {
  return queuePauseResume('pause', '/api/pause', '已暂停：队列和当前这本都会停在下一张图的边界', 4500);
}

async function queueResumeAll() {
  return queuePauseResume('resume', '/api/resume', '已继续', 2200);
}

/** 「停止全部」= 取消整个队列（已传进度保留，点继续可续传）。
 *  注意它不是"只停当前这一本"——按钮文案必须说清楚。 */
async function queueStopAll() {
  let r = null;
  try { r = await post('/api/cancel', {}); }
  catch (e) { return toast('停止失败：' + e.message, 4000, true); }
  if (r && r.ok === false) toast('现在没有在跑的任务', 4000, true);
  else toast('正在停止上传并保留已传进度…', 5000);
  if (typeof poll === 'function') poll();
  try { pollQueue(); } catch (e) { }
}

/** 当前默认上传库 key（单一真源 config.defaultStore → RUNSTORE.defaultKey / key）。 */
function queueDefaultStoreKey() {
  if (!window.RUNSTORE) return '';
  if (typeof RUNSTORE.defaultKey === 'function') return RUNSTORE.defaultKey() || '';
  if (typeof RUNSTORE.key === 'function') return RUNSTORE.key() || '';
  return '';
}

async function queueSelected() {
  if (!selected.size) return toast('先勾选要上传的漫画', 2200, true);
  let paths = [...selected];
 // 重传保护（.8）：勾选批量是最常见的入口，先去掉"线上已经齐了"的
  if (typeof reupGuard === 'function') { paths = await reupGuard(paths); if (!paths || !paths.length) return; }
  const res = await post('/api/queue/add', {
    store: queueDefaultStoreKey(),
    paths,
  });
  // 防护：如果选中项里混进了分类目录/根目录，后端会拒绝展开并回报。
  // 必须提示，否则用户会以为"加了却没进去"。
  warnSkippedContainers(res);
  // 三步（start → queue/resume → /api/resume）都在这一个函数里。
  // 原来只调 start：队列/运行处于暂停时点了没反应（实测踩到）。
  await queueStartRun(paths);
  queueKick();
}

/* 页面隐藏暂停轮询；恢复可见先恢复定时器再补拉，单次拉取失败不会断掉后续轮询。 */
try {
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      stopQueuePolling();
    } else {
      queueKick();
    }
  });
} catch (e) { }

/** 提示被拒绝的容器目录（防止误把整个漫画库加入队列） */
function warnSkippedContainers(res) {
  const sk = (res && res.skippedContainers) || [];
  if (!sk.length) return;
  const lines = sk.map(s => {
    const name = (s.path || '').split(/[\\/]/).filter(Boolean).pop() || s.path;
    return `${name}（会展开成 ${s.books} 本 / ${s.count} 张）`;
  });
 // .10：「整个 manga 目录全部加入」按钮已删（它会把整库当成一本书），
  // 提示里不能再让用户去找它。
  toast('已忽略 ' + sk.length + ' 个目录：' + lines.join('、') +
        '。它们不是单本漫画，请选到「某一本」那一层再加入', 7000, true);
}

/** 归档项的「张数」格文案：归档书 count 恒为 0 ——「0 张 + 0% 进度条」是误报。
 *  文案优先复用 lib-view.js 的 archKindText（同页加载，index.html:485 在前），
 *  拿不到就内联一份等价兜底（口径不许分叉成第二套）。 */
function archQueueText(it) {
  it = it || {};
  var ext = String(it.archiveExt || '').toLowerCase();
  if (!ext) {
    var mm = String(it.path || '').match(/\.([A-Za-z0-9]+)$/);
    if (mm) ext = mm[1].toLowerCase();
  }
  var n = Number(it.archiveImages || 0);
  /* C5：已入库的归档项补一个绿勾。归档包的「已传」就是整包入库，
     口径与上传页 bookDone 的归档支一致：uploaded >= 1 或 full（后端 pending == 0）。 */
  var mark = (Number(it.uploaded || 0) >= 1 || it.full) ? ' 已入库' : '';
  // 传给 archKindText 的键名必须与它读的一致（archImages = **内部页数**）：
  // 传 archCount 会被它当成「文件个数」，把 126 页说成「126 个文件」（单位错，实测踩到）。
  var m = { isArchive: true, archExt: ext, archImages: (n > 0 ? n : null) };
  if (typeof archKindText === 'function') return archKindText(m) + mark;
  var name = ext ? ext.toUpperCase() : '压缩包';
  return name + (n > 0 ? (' · ' + n + ' 页') : ' · 原样入库') + mark;
}

let _lastQueueSig = '';
let _lastUpEmptyHtml = '';

function paintQueueEmpty(html) {
  const el = $('dlUpEmpty');
  if (!el || _lastUpEmptyHtml === html) return;
  _lastUpEmptyHtml = html;
  el.innerHTML = html;
}

// Only allow http(s) / same-origin relative URLs in href (blocks javascript:/data:).
function queueSafeUrl(u) {
  if (typeof resultSafeUrl === 'function') return resultSafeUrl(u);
  try {
    const url = new URL(String(u || ''), window.location.origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : '';
  } catch (e) { return ''; }
}

function queueLocalOpenIcon() {
  if (typeof ICON !== 'undefined' && ICON && typeof ICON.svg === 'function'
      && typeof ICON.has === 'function' && ICON.has('folder')) {
    return ICON.svg('folder', 14);
  }
  return (window.ICON ? ICON.svg('folder', 14) : '');
}

function renderQueue(q) {
  const box = $('queueBox');
  _lastQueueSnap = q || null;
  const allItems = (q && q.items) || [];
  const items = allItems.filter(it => !qPendingRemove.has(it.path));
  queueItems = items;      // 右键菜单要判断"是否已在队列"
  // 已不在队列里的路径要从勾选集合里剔掉（否则计数虚高、删除时白跑一趟）
  const live = new Set(queueItems.map(i => i.path));
  [...qSel].forEach(p => { if (!live.has(p)) qSel.delete(p); });
  const flt = (typeof window !== 'undefined' && window.MHDLPAGE && typeof window.MHDLPAGE.filter === 'function') ? window.MHDLPAGE.filter() : 'all';
  const bucketOf = (st) => (st === 'error' ? 'error' : (st === 'done' || st === 'skipped') ? 'done' : 'live');
  const viewItems = flt === 'all' ? items : items.filter(it => bucketOf(it.status || 'pending') === flt);
  const dlUpCount = $('dlUpCount');
  const dlUpEmpty = $('dlUpEmpty');
  if (dlUpCount) dlUpCount.textContent = String(items.length);
  if (!q || !items.length) {
    box.hidden = true; qSel.clear(); _lastQueueSig = '';
    paintQueueEmpty(window.MHUI.empty({
      icon: 'upload', title: '上传队列为空',
      desc: '把漫画加入上传队列后，传输进度与失败重试会集中显示在这里',
      action: { label: '去书库选漫画', cls: 'ghost small', attrs: 'data-dl-act="go-lib"' }
    }));
    if (dlUpEmpty) dlUpEmpty.hidden = false;
    return;
  }
  box.hidden = false;
  if (dlUpEmpty) dlUpEmpty.hidden = (viewItems.length > 0);
  if (viewItems.length === 0) {
    paintQueueEmpty(window.MHUI.empty({
      icon: 'funnel', title: '当前筛选下没有任务',
      desc: '换个筛选条件查看其它上传任务',
      action: { label: '查看全部任务', cls: 'ghost small', attrs: 'data-dl-act="clear-filter"' }
    }));
  }
  const sig = JSON.stringify([
    flt, !!q.running, !!q.paused, q.error || 0, q.done || 0, qSel.size, [...qSel].sort().join(','),
    items.map(it => [it.path, it.status, it.uploaded || 0, it.count || 0, (it.pages || []).length, it.note || '', it.error || '']),
  ]);
  if (sig === _lastQueueSig) { box.hidden = false; return; }
  _lastQueueSig = sig;
  box.hidden = false;
  box.setAttribute('data-scope', 'all-downloads');
  const state = {
    pending: ['pending', '排队中'], running: ['running', '进行中'], done: ['done', '已完成'],
    error: ['error', '失败'], skipped: ['skipped', '跳过'],
  };
  const rows = viewItems.map(it => {
    const status = it.status || 'pending';
    const st = state[status] || ['?', status];
    const first = queueSafeUrl((it.pages || [])[0] || '');
    const enc = encodeURIComponent(it.path);
    const up = Number(it.uploaded || 0);
    const cnt = Number(it.count || 0);
    const pct = status === 'done' ? 100
      : (cnt > 0 ? Math.max(0, Math.min(100, Math.round(up / cnt * 100))) : 0);
    let stateText = st[1];
    if (status === 'running' && cnt > 0) stateText += ' · 已传 ' + up + '/' + cnt + ' 张';
    else if (status === 'pending' && cnt > 0 && up > 0) stateText += ' · 已传 ' + up + '/' + cnt + ' 张';
    else if (it.archiveFile && status !== 'done' && status !== 'error') stateText += ' · ' + archQueueText(it);
    const stIcon = status === 'done' ? (window.ICON ? ICON.svg('check', 13) : '') : '';
    const meta = `<span class="qstate st-${st[0]}">${stIcon}${stIcon ? ' ' : ''}${esc(stateText)}</span>`;
    const barCls = status === 'error' ? 'qbar qbar-err' : 'qbar';
    const progRow = (status !== 'done' && cnt > 0)
      ? `<div class="qprog"><span class="${barCls}"><i style="width:${pct}%"></i></span>`
        + `<span class="qpct">${pct}%</span></div>`
      : '';
    const pick = `<input type="checkbox" class="qPick" data-p="${enc}" aria-label="选择 ${esc(it.name || '')}"${qSel.has(it.path) ? ' checked' : ''}>`;
    const openBtn = first
      ? `<button class="ghost small openLink" type="button" data-u="${esc(first)}">打开</button>`
      : (it.path ? `<button class="ghost iconbtn openPath" type="button" data-p="${enc}" title="在资源管理器里打开本地位置" aria-label="打开本地位置">${queueLocalOpenIcon()}</button>` : '');
    const retryBtn = status === 'error'
      ? `<button class="ghost small retryOne" type="button" data-p="${enc}">重试</button>` : '';
    const rmBtn = `<button class="ghost small rmOne" type="button" data-p="${enc}">移除</button>`;
    const detail = [it.note, it.error].filter(Boolean).map(esc).join(' · ');
    const noteRow = detail
      ? `<div class="qnote${status === 'error' ? ' qerr' : ''}">${detail}</div>` : '';
    return `<div class="qitem qrow-${st[0]}">
      ${pick}
      <b class="qname" title="${esc(it.name || '')}">${esc(it.name || '')}</b>
      <div class="qacts">${openBtn}${retryBtn}${rmBtn}</div>
      <div class="qmeta">${meta}</div>
      ${progRow}
      ${noteRow}
    </div>`;
  }).join('');
  const pendingN = items.filter(i => i.status === 'pending').length;
  const canResume = !!(q.running || pendingN > 0 || q.paused);
  const doneN = items.filter(i => i.status === 'done').length;
  box.innerHTML = `
    <div class="qhead">
      ${q.error ? `<button class="ghost small" id="qRetryFail" type="button">重试失败（${q.error}）</button>` : ''}
      ${q.running && !q.paused ? '<button class="ghost small" id="qPause" type="button">暂停</button>'
        : `<button class="ghost small" id="qStart" type="button"${canResume ? '' : ' disabled'}>继续</button>`}
      ${q.running ? '<button class="ghost small" id="qStop" type="button">停止全部</button>' : ''}
      <span class="sp"></span>
      <button class="ghost small" id="qSelAll" type="button">全选</button>
      <button class="ghost small" id="qDelSel" type="button"${qSel.size ? '' : ' hidden'}>删除选中(${qSel.size})</button>
      ${doneN > 0 ? '<button class="ghost small" id="qClear" type="button">清除已完成</button>' : ''}
    </div>
    <div class="qlist">${rows}</div>`;

  const bind = (sel, fn) => box.querySelectorAll(sel).forEach(b => b.onclick = fn);
  const btnOf = (e, sel) => {
    const t = e && e.target;
    if (!t) return null;
    if (typeof t.closest === 'function') return t.closest(sel);
    return t.dataset ? t : null;
  };
  [['qPause', queuePauseAll], ['qStart', queueResumeAll], ['qStop', queueStopAll],
   ['qRetryFail', retryFailedInQueue], ['qClear', () => queueAction('clear')]].forEach(function (p) {
    var b = $(p[0]);
    if (b) b.onclick = p[1];
  });
  bind('.rmOne', e => {
    const btn = btnOf(e, '.rmOne');
    const p = btn ? decodeURIComponent(btn.dataset.p || '') : '';
    if (p) queueRemoveOne(p);
  });
  bind('.retryOne', e => {
    const btn = btnOf(e, '.retryOne');
    const p = btn ? decodeURIComponent(btn.dataset.p || '') : '';
    if (p) queueRetryOne(p, btn);
  });
  bind('.openLink', e => {
    const btn = btnOf(e, '.openLink');
    const u = queueSafeUrl((btn && btn.dataset && btn.dataset.u) || '');
    if (!u) return;
    if (typeof openExternal === 'function') openExternal(u);
    else try { window.open(u, '_blank', 'noopener,noreferrer'); } catch (err) { }
  });
  bind('.openPath', async e => {
    const btn = btnOf(e, '.openPath');
    const p = btn ? decodeURIComponent(btn.dataset.p || '') : '';
    if (!p) return;
    try {
      const r = await post('/api/reveal', { path: p });
      if (r && r.ok === false) toast('打开失败：' + (r.error || ''), 3600, true);
    } catch (err) { toast('打开失败：' + ((err && err.message) || err), 3600, true); }
  });
  // 勾选：状态记在 qSel 里，跨轮询渲染保持（renderQueue 会重建 DOM）
  box.querySelectorAll('.qPick').forEach(cb => {
    cb.onchange = () => {
      const p = decodeURIComponent(cb.dataset.p);
      if (cb.checked) qSel.add(p); else qSel.delete(p);
      const btn = $('qDelSel');
      if (btn) {
        btn.hidden = !qSel.size;
        btn.textContent = `删除选中(${qSel.size})`;
      }
    };
  });
  if ($('qSelAll')) {
    $('qSelAll').onclick = () => {
      const pickable = viewItems.slice();
      const allOn = pickable.length > 0 && pickable.every(i => qSel.has(i.path));
      qSel.clear();
      if (!allOn) pickable.forEach(i => qSel.add(i.path));
      renderQueue(q);        // 立刻反映勾选状态
    };
  }
  if ($('qDelSel')) {
    $('qDelSel').onclick = async () => {
      if (!qSel.size) return toast('先勾选要移出队列的条目', 2200, true);
      const n = qSel.size;
      const paths = [...qSel];
      if (window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
        paths.forEach(p => qPendingRemove.add(p));
        qSel.clear();
        queueRenderSnap();
        window.MHUNDO.defer({
          msg: `已移出队列 ${n} 本`,
          run: async function () {
            const res = await queueAction('remove_many', { paths: paths });
            paths.forEach(p => qPendingRemove.delete(p));
            if (!res) { queueRenderSnap(); return; }
            queueAfterRemove();
          },
          cancel: function () {
            paths.forEach(p => qPendingRemove.delete(p));
            paths.forEach(p => qSel.add(p));
            queueRenderSnap();
          }
        });
        return;
      }
      if (!await appConfirm(`确定从队列移出这 ${n} 本吗？\n（只是移出队列，已上传的图和已建页面都保留）`)) return;
      const res = await queueAction('remove_many', { paths });
      if (!res) return;
      /* 勾选集合由 renderQueue 顶部按"还在队列里"自动清理（正在跑的那本会留下），
         这里不再 clear() —— 那会把没删掉的也一起清空。 */
      toast(`已移出 ${res.removed} 项（已上传的图和页面保留）`, 3200);
      queueAfterRemove();
    };
  }
}

/** 上一轮队列里还有没有活（用来抓"刚跑完"这一瞬间）。 */
let _qWasLive = false;

/** 有人把队列跑起来了 —— 结束后必须重拉一次书架（见 pollQueue 里那条）。
 *  所有"开跑"的入口最后都走 queueStartRun，所以旗子插在那里，别各入口各写一遍。
 *  先插旗的理由：动作很快的书（盘上就有、几秒传完）可能在第一次轮询前就结束了，
 *  只靠"上一轮还活着"会漏掉这一次。 */
function queueArmRefresh() { _qWasLive = true; }

async function pollQueue() {
  try {
    const q = await api('/api/queue');
    renderQueue(q);
    /* 卡片上的「队列中」标必须跟抽屉走同一条数据（截图：
       卡片写队列中、抽屉写队列是空的）。renderQueue 只看抽屉，这里补一次同步。 */
    if (typeof libApplyQueue === 'function') libApplyQueue(q);
    const live = !!(q.running || q.pending);
    /* 队列一跑完就重拉一次书架（「有概率成功一次但是要重启
       才能看见」）。搬家的库标签、上传后的「已上传几张」都只活在 /api/library
       的返回里 —— 不重拉，卡片就一直挂着旧状态，看着像没生效。 */
    if (_qWasLive && !live) {
      try { if (typeof loadLibrary === 'function') await loadLibrary(); } catch (e) { }
    }
    _qWasLive = live;
    if (!live) {
      const had = !!queueTimer;
      stopQueuePolling();
      if (had && (q.done || q.error)) toast(`队列结束：完成 ${q.done}，失败 ${q.error}`, 2200, q.error ? true : undefined);
    } else {
      ensureQueuePolling();
    }
  } catch (e) { }
}
