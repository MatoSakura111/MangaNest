/* ============================================================================
   批量队列：渲染、暂停/继续、重试失败、移除。
依赖 core.js。
   —— 由 app.js 拆分而来（内容未改，只是搬了位置）。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

/* ============================ 批量队列 ============================ */
/** 所有队列动作都从这里走。**失败必须说出来** ——
 *  「这俩右边的两个按键按下去啥用也没用」。真相是
 *  `/api/queue/remove` 没注册、`/api/queue/start` 不看 paths，而这里的
 *  promise 一 reject 就没人管（没有 catch），界面表现就是"按了没反应"。 */
async function queueAction(action, body) {
  let r = null;
  try {
    r = await post('/api/queue/' + action, body || {});
  } catch (e) {
    toast('队列操作失败（' + action + '）：' + ((e && e.message) || e), 4500);
    return null;
  }
  // 没带 queue 的响应（老接口）不许拿去重画：renderQueue(undefined) 会把抽屉藏掉
  if (r && r.queue) renderQueue(r.queue);
  return r;
}

/** 单项「重试」：把这一本从失败改回待跑，再让队列真的跑起来。
 *  已传过的图在索引里命中，秒过不重传；页面会重写一次（链接不变）。 */
async function queueRetryOne(path) {
  const r = await queueAction('start', { paths: [path] });
  if (!r) return;
  if (!r.retried) return toast('这本没有可重试的失败项（可能在跑或已完成）', 3600);
  toast('已重新排队（已传过的图会跳过）', 3200);
  if (!queueTimer) queueTimer = setInterval(pollQueue, 1200);
  pollQueue();
}

/** 单项「移除」：只移出队列，已上传的图 / 账本 / 页面全都不动。 */
async function queueRemoveOne(path) {
  const r = await queueAction('remove', { path: path });
  if (!r) return;
  if (!r.removed) return toast('没删掉：这本可能正在处理中', 3600);
  qSel.delete(path);
}

/** .6：队列的「暂停」必须连**眼前正在传的这一本**一起停。
 *
 *  以前的写法只调 `/api/queue/pause` —— 那个开关只管"还要不要取下一本"，
 *  当前这本会一路传到完。所以用户点完看到进度还在涨，结论就是
 *  「右下角点了停止也没有用」。
 *  现在两个开关一起拨：队列暂停（不再取下一本）+ 运行暂停（在下一张图边界停住）。
 *  ⚠ 这两条是**两套状态**（queue.paused 与 status.mode），缺一条就会出现
 *     "队列停了但书还在传" 或者 "书停了但队列又拉起下一本"。 */
async function queuePauseAll() {
  const r = await queueAction('pause');
  try { await post('/api/pause', {}); } catch (e) { }
  if (!r) return;        // 失败已经 toast 过，别再报"已暂停"
  toast('已暂停：队列和当前这本都会停在下一张图的边界', 4500);
  if (typeof poll === 'function') poll();
}

async function queueResumeAll() {
  const r = await queueAction('resume');
  try { await post('/api/resume', {}); } catch (e) { }
  if (!r) return;
  toast('已继续', 2200);
  if (typeof poll === 'function') poll();
}

/** 「停止这本」= 只中断当前这一本，队列里别的书不动（队列里那本会被标成取消/待跑）。
 *  为什么单独要一颗：队列面板以前只有「暂停」，用户想要的是"把这本停了"。 */
async function queueStopCurrent() {
  let r = null;
  try { r = await post('/api/cancel', {}); }
  catch (e) { return toast('停止失败：' + e.message, 4000); }
  if (r && r.ok === false) toast('现在没有在跑的任务', 4000);
  else toast((r && r.message) || '正在停止这本（停在下一张图的边界）…', 5000);
  if (typeof poll === 'function') poll();
  try { pollQueue(); } catch (e) { }
}

async function queueSelected() {
  if (!selected.size) return toast('先勾选要上传的漫画');
  let paths = [...selected];
 // 重传保护（.8）：勾选批量是最常见的入口，先去掉"线上已经齐了"的
  if (typeof reupGuard === 'function') { paths = await reupGuard(paths); if (!paths || !paths.length) return; }
  const res = await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
    paths,
  });
  // 防护：如果选中项里混进了分类目录/根目录，后端会拒绝展开并回报。
  // 必须提示，否则用户会以为"加了却没进去"。
  warnSkippedContainers(res);
  toast('已加入 ' + paths.length + ' 本，开始处理…');
  // 三步（start → queue/resume → /api/resume）都在这一个函数里。
  // 原来只调 start：队列/运行处于暂停时点了没反应（实测踩到）。
  await queueStartRun(paths);
  if (!queueTimer) queueTimer = setInterval(pollQueue, 1200);
  pollQueue();
}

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
        '。它们不是单本漫画，请选到「某一本」那一层再加入', 7000);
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
  var mark = (Number(it.uploaded || 0) >= 1 || it.full) ? ' ✓ 已入库' : '';
  // 传给 archKindText 的键名必须与它读的一致（archImages = **内部页数**）：
  // 传 archCount 会被它当成「文件个数」，把 126 页说成「126 个文件」（单位错，实测踩到）。
  var m = { isArchive: true, archExt: ext, archImages: (n > 0 ? n : null) };
  if (typeof archKindText === 'function') return archKindText(m) + mark;
  var name = ext ? ext.toUpperCase() : '压缩包';
  return name + (n > 0 ? (' · ' + n + ' 页') : ' · 原样入库') + mark;
}

let _lastQueueSig = '';

// Only allow http(s) / same-origin relative URLs in href (blocks javascript:/data:).
function queueSafeUrl(u) {
  if (typeof resultSafeUrl === 'function') return resultSafeUrl(u);
  try {
    const url = new URL(String(u || ''), window.location.origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : '';
  } catch (e) { return ''; }
}

function renderQueue(q) {
  const box = $('queueBox');
  queueItems = (q && q.items) || [];      // 右键菜单要判断"是否已在队列"
  if (!q || !q.items || !q.items.length) { box.hidden = true; qSel.clear(); _lastQueueSig = ''; return; }
  // 已不在队列里的路径要从勾选集合里剔掉（否则计数虚高、删除时白跑一趟）
  const live = new Set(queueItems.map(i => i.path));
  [...qSel].forEach(p => { if (!live.has(p)) qSel.delete(p); });
  const sig = JSON.stringify([
    !!q.running, !!q.paused, q.error || 0, q.current || '', qSel.size,
    q.items.map(it => [it.path, it.status, it.uploaded || 0, it.count || 0, (it.pages || []).length, it.note || '', it.error || '']),
  ]);
  if (sig === _lastQueueSig) { box.hidden = false; return; }
  _lastQueueSig = sig;
  box.hidden = false;
  const state = {
    pending: ['·', '待跑'], running: ['▶', '进行中'], done: ['✓', '完成'],
    error: ['✗', '失败'], skipped: ['–', '跳过'],
  };
  const rows = q.items.map(it => {
    const st = state[it.status] || ['?', it.status];
    const pages = (it.pages || []).length;
    const first = queueSafeUrl((it.pages || [])[0] || '');
    const enc = encodeURIComponent(it.path);
    // 重启后未完成的项：显示"已传 n/m"，这样能看出进度其实被保存了
    // （上传记录每张都落 SQLite，进程被杀也不丢）
    const up = Number(it.uploaded || 0);
    const cnt = Number(it.count || 0);
    const prog = (up > 0 && it.status !== 'done' && cnt > 0)
      ? ` <span class="muted">已传 ${up}/${cnt}</span>` : '';
    // 每行自己的进度条：看得出这一本传到哪了（顶上的总进度条只管"当前这一本"）。
    // 数据来源：queue.snapshot() 对 pending/running/error 已经算好 uploaded；
    // done 视为 100%；其余按 uploaded/count。
    const pct = it.status === 'done' ? 100
      : (cnt > 0 ? Math.max(0, Math.min(100, Math.round(up / cnt * 100))) : 0);
    const barCls = it.status === 'error' ? 'qbar qbar-err' : 'qbar';
    // 归档项（it.archiveFile）没有「张」的概念 → 不写「N 张」，文案走 archQueueText。
    // B1：归档项的 count 已由后端改成真实总数，所以归档行**也画进度条** ——
    // 算法与图集是同一份（上面的 pct，up/cnt），不另算一套口径。
    const metaCell = (it.archiveFile ? archQueueText(it) : `${it.count} 张${prog}`)
      + `<div class="${barCls}" title="${pct}%"><i style="width:${pct}%"></i></div>`;
    // 正在跑的那本不给勾选（后端也会跳过，避免删到一半状态错乱）
    const canPick = it.status !== 'running';
    const box = canPick
      ? `<input type="checkbox" class="qPick" data-p="${enc}"${qSel.has(it.path) ? ' checked' : ''}>`
      : '<span class="muted" title="正在处理中，不能移除">处理中</span>';
    return `<tr>
      <td>${box}</td>
      <td>${st[0]}</td>
      <td>${esc(it.name)}</td>
      <td class="muted">${metaCell}</td>
      <td class="muted">${esc(st[1])}${pages ? ' · ' + pages + ' 页' : ''}${it.note ? ' · ' + esc(it.note) : ''}${it.error ? ' · ' + esc(it.error) : ''}</td>
      <td>${first ? `<a href="${esc(first)}" target="_blank" rel="noreferrer">打开</a> ` : ''}
          ${it.status === 'error' ? `<button class="mini retryOne" data-p="${enc}">重试</button> ` : ''}
          <button class="mini rmOne" data-p="${enc}">移除</button></td>
    </tr>`;
  }).join('');
  box.innerHTML = `
    <div class="queue-head">
      <span style="flex:1"></span>
      <button class="mini" id="qSelAll">全选</button>
      <button class="mini" id="qDelSel">删除选中（${qSel.size}）</button>
      ${q.error ? `<button class="mini primary" id="qRetryFail">重试失败（${q.error}）</button>` : ''}
      ${q.running && !q.paused ? '<button class="mini" id="qPause">暂停</button>'
                               : '<button class="mini" id="qStart">继续</button>'}
      ${q.running ? '<button class="mini" id="qStop">停止这本</button>' : ''}
      <button class="mini" id="qClear">清除已完成</button>
    </div>
    ${q.current ? `<div class="hint">正在处理：${esc(q.current)}</div>` : ''}
    <table class="rtable">${rows}</table>`;

  const bind = (sel, fn) => box.querySelectorAll(sel).forEach(b => b.onclick = fn);
  if ($('qPause')) $('qPause').onclick = () => queuePauseAll();
  if ($('qStart')) $('qStart').onclick = () => queueResumeAll();
  if ($('qStop')) $('qStop').onclick = () => queueStopCurrent();
  // 一键重试队列里失败的书（后端把它们重置为待跑后重新开跑；
  // 每本内部已传过的图走索引秒过，只补真正失败的那几张）
  if ($('qRetryFail')) $('qRetryFail').onclick = () => retryFailedInQueue();
  $('qClear').onclick = () => queueAction('clear');
  bind('.rmOne', e => queueRemoveOne(decodeURIComponent(e.target.dataset.p)));
  bind('.retryOne', e => queueRetryOne(decodeURIComponent(e.target.dataset.p)));
  // 勾选：状态记在 qSel 里，跨轮询渲染保持（renderQueue 会重建 DOM）
  box.querySelectorAll('.qPick').forEach(cb => {
    cb.onchange = () => {
      const p = decodeURIComponent(cb.dataset.p);
      if (cb.checked) qSel.add(p); else qSel.delete(p);
      const btn = $('qDelSel');
      if (btn) btn.textContent = `删除选中（${qSel.size}）`;
    };
  });
  if ($('qSelAll')) {
    $('qSelAll').onclick = () => {
      const pickable = q.items.filter(i => i.status !== 'running');
      const allOn = pickable.length > 0 && pickable.every(i => qSel.has(i.path));
      qSel.clear();
      if (!allOn) pickable.forEach(i => qSel.add(i.path));
      renderQueue(q);        // 立刻反映勾选状态
    };
  }
  if ($('qDelSel')) {
    $('qDelSel').onclick = async () => {
      if (!qSel.size) return toast('先勾选要删除的条目');
      const n = qSel.size;
      // 以前这里是**裸 confirm()**（不是 window.confirm），上一轮"全换掉"漏了它，
      // 连守卫也只盯 window.confirm 跟着漏。现在统一走 appConfirm（守卫已加强）。
      if (!await appConfirm(`确定从队列删除这 ${n} 本吗？\n（只是移出队列，已上传的图和已建页面都保留）`)) return;
      const res = await queueAction('remove_many', { paths: [...qSel] });
      if (!res) return;
      /* 勾选集合由 renderQueue 顶部按"还在队列里"自动清理（正在跑的那本会留下），
         这里不再 clear() —— 那会把没删掉的也一起清空。 */
      toast(`已删除 ${res.removed} 本（图、账本、页面都还在）`, 3200);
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
    if (!q.running && !q.pending && queueTimer) {
      clearInterval(queueTimer); queueTimer = null;
      if (q.done || q.error) toast(`队列结束：完成 ${q.done}，失败 ${q.error}`);
    }
  } catch (e) { }
}
