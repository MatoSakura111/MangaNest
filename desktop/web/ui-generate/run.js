async function pickArchiveFiles() {
  try {
    toast('请在弹窗里选压缩包（.zip/.rar/.tar）或 PDF，可连续选多个，点取消结束');
    const r = await post('/api/browse', {
      initial: $('folder').value.trim(), multi: true, files: true,
    });
    let paths = (r && r.paths) || [];
    if (!paths.length) { toast('没有选择压缩包/PDF'); return; }
    await rememberFolder(paths[paths.length - 1]);
    await preflightArchive(paths);
 // 重传保护（.8）
    const added = await window.DedupD1.queueAdd(paths);
    if (!added) return;
    paths = added.list;
    const res = added.res;
    toast(res.added ? ('已加入 ' + res.added + ' 个压缩包/PDF，开始处理…')
                    : '这些压缩包/PDF 已经在队列里了，这就把队列跑起来…');
    await queueStartRun(paths);
    if (window.ensureQueuePolling) window.ensureQueuePolling();
    pollQueue();
    // 拖拽入口由别处实现；这里顺口提一句，省得用户每次都去找按钮
    setTimeout(() => toast('提示：拖拽压缩包/PDF 进窗口也能直接加入队列', 5000), 1200);
  } catch (e) {
    toast('加入压缩包/PDF 失败：' + e.message, 4500);
  }
}
window.pickArchiveFiles = pickArchiveFiles;

/** 连接自检。
 *
 *  有两项**故意不给用户看**（服务端标了 hidden）：
 *    · 图片真的能取回来 —— 术语一多反而说不清，出问题让他去设置页看 Worker 地址
 *    · Telegraph 访问令牌 —— 可留空、会自动回填，摆出来只会让人以为必须自己搞一个
 *  它们仍会把整体判失败（error 级），所以这里只显示"另有 N 处细节" + 去设置页的入口。
 */
async function runSelfTest() {
 /* .10：结果不再插在书单下面那块 .panel 里（#selfTest 已删）。
     原因就是用户截图里那条：它出现在书单下方、位置在视口外，底部批量条又压着它，
     点了闪电图标"什么也看不见"。现在统一走右侧抽屉，与队列/合集同一套壳。 */
  if (typeof PANEL === 'undefined') return;
  PANEL.open('selftest', {
    title: '连接自检',
    badge: '检查中…',
    html: '<p class="afload">' + dotsHtml() + '<em>正在逐项检查…</em></p>',
  });
  try {
    const d = await api('/api/selftest');
    const all = d.checks || [];
    const vis = all.filter(c => !c.hidden);
    const visBad = vis.filter(c => !c.ok).length;
    const hidBad = all.filter(c => c.hidden && !c.ok).length;
    const rows = vis.map(c =>
      `<tr><td>${c.ok ? (window.ICON ? ICON.svg('checkCircle', 16) : '') : (window.ICON ? ICON.svg('xCircle', 16) : '')}</td><td>${c.name}</td><td class="muted">${c.detail || ''}</td></tr>`).join('');
    const title = (!visBad && !hidBad) ? '全部就绪'
      : (visBad ? '有项目未通过' : '基本就绪（另有 ' + hidBad + ' 处细节）');
    const cls = (!visBad && !hidBad) ? 'result-ok' : (visBad ? 'result-bad' : '');
    const html = `<b class="${cls}">${title}</b>
      <div class="hint">${d.hint || ''}</div><table class="rtable">${rows}</table>`
      + (hidBad ? `<div class="hint">有 ${hidBad} 处细节需要你自己确认一下
          <button class="ghost small" id="selfTestGoSet">去设置里看</button></div>` : '');

    // 检查期间用户可能已经把抽屉收起来了：那就别再往里写（下次打开会重跑）
    if (!PANEL.isOpen('selftest')) return;
    PANEL.setBody(html, function (host) {
      const go = host.querySelector('#selfTestGoSet');
      if (!go) return;
      go.onclick = () => {
        const b = document.querySelector('nav button[data-tab="set"]');
        if (b) b.click();
        /* 点了就该看到设置页 —— 抽屉还开着会把它右边 372px 全遮住 */
        if (typeof PANEL !== 'undefined') PANEL.close();
      };
    });
    PANEL.setBadge(visBad ? (visBad + ' 项未通过')
      : (hidBad ? '基本就绪' : '全部通过'));
  } catch (e) {
    if (!PANEL.isOpen('selftest')) return;
    PANEL.setBody('<b class="result-bad">自检失败：</b>'
      + (typeof escText === 'function' ? escText(e.message) : e.message));
    PANEL.setBadge('自检失败');
  }
}

/* ============================ 生成 ============================ */
function startClock(t0) {
  stopClock();
  clockTimer = setInterval(() => {
    if (document.hidden) return;
    const s = Math.round((Date.now() - t0) / 1000);
    $('timer').textContent = '已用 ' + (s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒');
  }, 1000);
}
function stopClock() { if (clockTimer) { clearInterval(clockTimer); clockTimer = null; } }

/** 秒数 → "3 分 12 秒" */
function humanSec(s) {
  s = Math.max(0, Math.round(s));
  if (s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return m + ' 分 ' + r + ' 秒';
  return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
}


/* ============================ 卡片右键菜单 ============================ */
let ctxTarget = null;      // 当前右键指向的那本书

function hideCtxMenu() {
  const m = $('ctxMenu');
  if (m) MHMOTION.hideMenu(m);
  ctxTarget = null;
}

function showCtxMenu(x, y, book, rowEl) {
  const m = $('ctxMenu');
  if (!m || !book) return;
  const openMenu = () => {
    ctxTarget = book;
    const inQueue = (queueItems || []).some(it => it.path === book.path);
    const exists = !!book.localExists;

    const items = [
      { id: 'reveal', label: '打开所在文件夹', icon: 'folderOpen', disabled: !exists,
        title: exists ? '' : '本地文件夹不存在' },
      { id: 'copyPath', label: '复制路径', icon: 'clipboard' },
      { id: 'sep' },
      { id: 'use', label: '用这本上传（填入上面的路径框）', icon: 'play' },
      { id: 'toQueue', label: inQueue ? '已在队列中' : '加入队列', icon: inQueue ? 'check' : 'plus', disabled: inQueue },
      { id: 'rescan', label: '重新扫描这本', icon: 'refresh' },
      { id: 'sep' },
   /* .9 合集：把这一本并进已有的合集（新建一套请用勾选 + 底部「组成合集」） */
      { id: 'addSet', label: '加入已有合集…', icon: 'plus' },
    ];
    m.innerHTML = items.map(it => it.id === 'sep'
      ? '<div class="sep"></div>'
      : `<button data-id="${escAttr(it.id)}" ${it.disabled ? 'disabled' : ''} title="${escAttr(it.title || '')}">${it.icon && window.ICON ? ICON.svg(it.icon, 15) + ' ' : ''}${escText(it.label)}</button>`
    ).join('');

    // 定位（防止超出窗口）
    MHMOTION.showMenu(m);
    const w = m.offsetWidth, h = m.offsetHeight;
    const maxX = window.innerWidth - w - 8;
    const maxY = window.innerHeight - h - 8;
    m.style.left = Math.max(6, Math.min(x, maxX)) + 'px';
    m.style.top = Math.max(6, Math.min(y, maxY)) + 'px';
    m.__menuAnchor = { x: x, y: y };

    m.querySelectorAll('button[data-id]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        hideCtxMenu();
        await runCtxAction(id, book, rowEl);
      };
    });
  };
  if (window.MHMOTION && MHMOTION.menuRequest) {
    MHMOTION.menuRequest(m, 'gen:' + book.path, openMenu, () => hideCtxMenu());
  } else {
    openMenu();
  }
}

async function runCtxAction(id, book, rowEl) {
  if (id === 'reveal') {
    try {
      const r = await post('/api/reveal', { path: book.path });
      if (r && r.ok) toast('已在资源管理器中打开');
      else toast('打不开：' + ((r && r.error) || '未知原因'), 4000);
    } catch (e) { toast('打不开：' + e.message, 4000); }
  } else if (id === 'copyPath') {
    const ok = await copyText(book.path);
    toast(ok ? '路径已复制' : '复制失败，请手动选择');
  } else if (id === 'use') {
    $('folder').value = book.path;
    await rememberFolder(book.path);
    toast('已填入：' + book.name);
  } else if (id === 'toQueue') {
    try {
 // 重传保护（.8）
      if (typeof reupGuard === 'function') {
        const okPaths = await reupGuard([book.path]);
        if (!okPaths || !okPaths.length) return;
      }
      const r = await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
        paths: [book.path],
      });
      toast(r.added ? '已加入队列' : '已经在队列里了');
      renderQueue(r.queue);
    } catch (e) { toast('加入失败：' + e.message, 4000); }
  } else if (id === 'addSet') {
 /* 并进已有的合集。.10：实现抽到 SETVIEW.addToExisting —— 漫画库右键
       也要同一件事，两处各写一份必然走样（卷序重排口径就会分叉）。 */
    if (typeof SETVIEW === 'undefined' || typeof LIBSET === 'undefined') return;
    await SETVIEW.addToExisting(SETVIEW.keyOf(book), book.title || book.name || '');
  } else if (id === 'rescan') {
    try {
      const r = await post('/api/scan-one', { path: book.path });
      if (r && r.ok) {
        const cnt = r.count | 0;
        const cntEl = rowEl && rowEl.querySelector('.cnt');
        if (cntEl) cntEl.textContent = cnt + ' 张';
        book.count = cnt;
        toast(`《${book.name}》现在是 ${cnt} 张` + (r.nested ? '（含子目录）' : ''));
      } else {
        toast('扫描失败：' + ((r && r.error) || '未知'), 4000);
      }
    } catch (e) { toast('扫描失败：' + e.message, 4000); }
  }
}

/* ============================ 卡片右键菜单结束 ============================ */

/** 先出链接：链接一生成就显示出来并复制，不等整本传完。
 * .10：原来显示在正文里那块 #earlyLink（.panel.earlylink），
 *  与自检一样改成右侧抽屉 —— 上传页不该有两种"弹出来的东西"。 */
async function showPublishedEarly(url) {
  if (typeof PANEL !== 'undefined') {
    const safeUrl = resultSafeUrl(url);
    const html = `<b>链接已就绪，可以先去看了</b>
      <div class="hint">图片还在后台继续传。页面末尾会显示传输进度，传完自动变成干净的纯图页。</div>
      <div class="earlyurl">
        ${safeUrl ? `<a href="${escAttr(safeUrl)}" target="_blank" rel="noreferrer">${escText(safeUrl)}</a>` : `<span class="muted">${escText(url)}</span>`}
        <button class="ghost mini" id="earlyCopy">复制链接</button>
        <button class="ghost mini" id="earlyOpen">打开看看</button>
      </div>`;
    PANEL.open('early', {
      title: '先出链接',
      badge: '图片还在后台传',
      html: html,
      onMount: function (host) {
        const cp = host.querySelector('#earlyCopy');
        if (cp) cp.onclick = async () => {
          const ok = await copyText(url);
          toast(ok ? '链接已复制' : '复制失败，请手动选中');
        };
        const op = host.querySelector('#earlyOpen');
        if (op) op.onclick = () => { if (safeUrl) openExternal(safeUrl); };
      },
    });
  }
  toast('链接已生成，可以先去看了', 3200);
}

function renderProgress(s, elapsedMs) {
  const stageName = { upload: '上传', verify: '校验', telegraph: '建页',
                      telegram: '发频道', start: '准备' }[s.stage] || '';
  const done = s.done || 0;
  const total = s.total || 0;
  const el = elapsedMs / 1000;

  // 阶段 + 本阶段百分比
  if (total > 0 && stageName) {
    const pct = Math.min(100, Math.round(done / total * 100));
    $('stageInfo').textContent = `${stageName} ${done}/${total}（${pct}%）`;
  } else if (stageName) {
    $('stageInfo').textContent = stageName;
  } else {
    $('stageInfo').textContent = '';
  }

  // 速率 + ETA：只在真的有进度时算，避免数字乱跳
  const parts = [];
  if (done > 0 && el > 1) {
    const speed = done / el;                       // 张/秒 或 页/秒
    const unit = (s.stage === 'telegraph') ? '页' : '张';
    parts.push(`${speed.toFixed(2)} ${unit}/秒`);
    if (total > done && s.running && s.mode !== 'pause') {
      parts.push(`预计还需 ${humanSec((total - done) / speed)}`);
    }
  }
  const rate = s.rate || {};
  if (rate.interval) {
    let t = `发帖间隔 ${Number(rate.interval).toFixed(1)}s`;
    if (rate.rateLimitHits) t += `（限流 ${rate.rateLimitHits} 次）`;
    if (rate.backingOff) t += ' · 正在退避';
    parts.push(t);
  }
  $('rateInfo').textContent = parts.join('　·　');
}

async function runJob() {
  const folder = $('folder').value.trim();
  if (!folder) return toast('先填/选一个文件夹');
 // 重传保护（.8）：单本起跑同样先看一眼线上是不是已经齐了
  if (typeof reupGuard === 'function') {
    const okPaths = await reupGuard([folder]);
    if (!okPaths || !okPaths.length) return;
  }
  hideResult();
  lastPublishedUrl = '';
  try {
    await post('/api/run', {
      folder,
    });
  } catch (e) { return toast('启动失败：' + e.message); }
  $('runBtn').disabled = true;
  startClock(Date.now());
  if (!pollTimer) pollTimer = setInterval(poll, 700);
  poll();
}

/** 复制文本：先试 execCommand（WebView 里最稳），再退回异步 API */
function copyText(text) {  return new Promise(resolve => {
    let done = false;
    const finish = ok => { if (!done) { done = true; resolve(ok); } };
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) return finish(true);
    } catch (e) { }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        const timer = setTimeout(() => finish(false), 1500);
        navigator.clipboard.writeText(text).then(
          () => { clearTimeout(timer); finish(true); },
          () => { clearTimeout(timer); finish(false); });
        return;
      }
    } catch (e) { }
    finish(false);
  });
}

/* ---------------- 生成结果：.10 起收进右侧抽屉 ----------------
   #result 这个节点本身不动（index.html 里那个），PANEL.open 时整块搬进抽屉、
   关闭时还回原位 —— 所以 renderResult / poll 里那一堆 innerHTML 一行都不用改，
   只有"什么时候显示"这一点从 display 改成了走抽屉。

   ⚠ 顺序很重要：**先写 innerHTML，再 showResult()**。反过来会先弹出一个空抽屉
     再被填满，看起来像闪了一下。 */
function showResult() {
  const box = $('result');
  if (!box) return;
  box.style.display = 'block';
  if (typeof PANEL !== 'undefined') {
    PANEL.open('result', { title: '生成结果', node: box });
  }
}

function hideResult() {
  const box = $('result');
  if (box) box.style.display = 'none';
  if (typeof PANEL !== 'undefined') PANEL.close('result');
}

async function poll() {
  let s;
  try { s = await api('/api/status'); } catch (e) { return; }
  // 任务从"运行中"变成"已结束" → 刷新卡片上的环形进度。
  // 只换环、不重扫目录，否则勾选状态/滚动位置/卡片顺序会全丢。
  if (lastJobRunning && !s.running) {
    try { refreshRings(); } catch (e) { }
    /* 书架也要跟上来：上传完成后卡片上的「已上传几张 / 在哪个库」全靠
       /api/library 重算（「要重启才能看见」）。
       用不带 force 的那条 —— 它不重扫目录，只重拉账本。 */
    try { if (typeof loadLibrary === 'function') loadLibrary(); } catch (e) { }
  }
  lastJobRunning = !!s.running;
  $('barFill').style.width = (s.total ? Math.round(s.done / s.total * 100) : (s.running ? 6 : 0)) + '%';
  const paused = s.running && s.mode === 'pause';
  $('status').textContent = paused ? ('已暂停　' + (s.message || '')) : (s.message || '');
  // 顶上显示"当前在传哪一本"。以前靠日志区看，日志区删掉后必须显式给出来，
  // 否则只剩 40/60 这种数字，看不出是哪本书。
  if ($('curBook')) {
    $('curBook').textContent = s.book ? ('当前：' + s.book) : '';
  }
  try { renderProgress(s, Date.now() - (pollStartedAt || Date.now())); } catch (e) { }

  // 先出链接模式：链接一生成就报给用户并自动复制，不用等整本传完
  if (s.publishedUrl && s.publishedUrl !== lastPublishedUrl) {
    lastPublishedUrl = s.publishedUrl;
    showPublishedEarly(s.publishedUrl);
  }

  // 运行中才显示暂停/取消；暂停时"暂停"变成"继续"
  if ($('pauseBtn')) {
    $('pauseBtn').hidden = !s.running;
    $('pauseBtn').textContent = paused ? '继续' : '暂停';
    $('pauseBtn').classList.toggle('primary', paused);
    $('pauseBtn').classList.toggle('ghost', !paused);
  }
  $('cancelBtn').hidden = !s.running;

  if (!s.running) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    stopClock();
    $('runBtn').disabled = false;
    $('pauseBtn').hidden = true;
    $('cancelBtn').hidden = true;
    if (s.stage === 'cancelled') {
      const r = s.result || {};
      $('result').innerHTML = `<b class="result-bad">已取消</b>
        <div class="hint">已完成 ${Number(r.done) || 0}/${Number(r.total) || 0}。已上传的图都留在本地索引里，
        下次点【上传并生成】会自动跳过它们，只补剩下的。</div>
        <div class="btnline"><button class="primary mini" id="resumeBook">继续跑这本</button></div>`;
      showResult();
      const rb = $('resumeBook');
      if (rb) rb.onclick = () => {
        if (r.folder) $('folder').value = r.folder;
        runJob();
      };
    } else if (s.stage === 'error') {
      /* 错误文本可能来自远端服务（Telegram / Worker / 对象存储），必须转义；
         以前直接拼 innerHTML，一个带标签的回包就能在 WebView 里变成 DOM。 */
      $('result').innerHTML = '<b class="result-bad">失败：</b>' + escText(s.error || s.message)
        + '<div class="hint">修好问题后，点「重新传送失败文件」可以接着跑，不用整本重来。</div>';
      showResult();
    } else if (s.result) {
      renderResult(s.result);
      if (window.ensureQueuePolling) window.ensureQueuePolling();
      pollQueue();
    }
  }
}

/** 只让 http(s) / 同源相对地址进 href，挡掉 javascript:、data: 这类协议。 */
function resultSafeUrl(u) {
  try {
    const url = new URL(String(u || ''), window.location.origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : '';
  } catch (e) { return ''; }
}

function renderResult(res) {
  const b = res.book || {};
  const pages = b.pages || [];
  const list = pages.map(p => {
    const url = resultSafeUrl(p.url);
    return `
    <div class="pagerow">
      <div class="pt">第 ${escText(p.num)} 页 · ${escText(p.images)} 张 · ${escText(p.contentBytes)} 字节</div>
      <a href="${escAttr(url)}" target="_blank" rel="noreferrer">${escText(url)}</a>
      <div class="btnline"><button class="ghost mini copybtn" data-url="${escAttr(url)}">复制链接</button></div>
    </div>`;
  }).join('');
  const tg = res.telegram || {};
  const tgLine = (tg.sent && tg.sent.length)
    ? `<div class="result-ok">已发送 ${escText(tg.sent.length)} 条到频道</div>`
    : (tg.note ? `<div class="hint">${escText(tg.note)}</div>` : '');
  $('result').innerHTML = `
    <div class="result-ok">完成：${escText(b.title || '')}　共 ${escText(pages.length)} 页</div>
    ${b.singlePage ? '<div class="hint">单页到底：正文没有导航文字，Telegram 预览会显示漫画画面。</div>' : ''}
    ${tgLine}
    <div class="pagelist">${list}</div>`;
  showResult();
  $('result').querySelectorAll('.copybtn').forEach(btn => {
    btn.onclick = async () => {
      const ok = await copyText(btn.dataset.url);
      toast(ok ? '已复制' : '复制失败，请手动选择');
    };
  });
}

/* 用户手动改底栏路径时，先按当前页记下来 —— 否则后台轮询刷新列表时，
   会把刚输入的新目录当成“还没填”又覆盖回旧根目录。 */
(function bindDockPath() {
  function init() {
    var f = $('folder');
    if (!f || f.__mhDockBound) return;
    f.__mhDockBound = true;
    f.addEventListener('input', function () {
      var tab = (typeof currentTab === 'function') ? currentTab() : '';
      if (DOCK_PATH[tab] !== undefined) DOCK_PATH[tab] = (f.value || '').trim();
    });
    var tab = (typeof currentTab === 'function') ? currentTab() : '';
    if (tab === 'lib' || tab === 'anime' || tab === 'run') syncDockForTab(tab, '', false);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
