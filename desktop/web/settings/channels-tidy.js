/** 设置页频道子模块：channels-tidy.js — 整理 TG 旧仓库弹层、发起整理与进度观察。 */
/* --------------------------- 整理 TG 旧仓库 --------------------------- */

/** 只允许沿用旧仓库的 Bot Token / Worker 地址（换 Bot 会让旧 file_id 失效）。 */
function chanTidyOpen() {
  if (typeof PANEL === 'undefined' || !PANEL || typeof PANEL.open !== 'function') {
    toast('面板组件还没就绪', 3000);
    return;
  }
  const tgs = chanChannels.filter(function (c) { return c.provider === 'telegram' && c.key; });
  if (!tgs.length) {
    toast('先添加并保存一个 Telegram 仓库', 4000);
    return;
  }
  let def = tgs.some(function (c) { return c.key === chanDefaultKey; }) ? chanDefaultKey : tgs[0].key;
  const opts = tgs.map(function (c) {
    return '<option value="' + esc(c.key) + '"' + (c.key === def ? ' selected' : '') + '>'
      + esc(c.label || c.key) + '（' + esc(c.key) + '）</option>';
  }).join('');
  const html = ''
    + '<div class="tidybox" style="display:flex;flex-direction:column;gap:12px">'
    + '<p class="hint">Telegram 早期逐张传的图片存在消息 ID 缺失，软件无法按图片 ID 删除它们。最干净的做法是：新建一个空 Telegram 频道并把你这台 Bot 加为管理员，软件把书按 10 页一相册整整齐齐搬过去，原 Telegraph 阅读页链接保持不变。</p>'
    + '<p class="hint">Telegram 官方 Bot 接口不允许机器人创建新频道，这一步需要你在 Telegram 里手动建一下（约 30 秒）。</p>'
    + '<div class="field"><label>旧仓库（沿用它的 Bot Token 与 Worker 地址）</label>'
    + '<select id="tidyFrom" class="tidy-from">' + opts + '</select></div>'
    + '<div class="field"><label>新仓库名称</label>'
    + '<input id="tidyLabel" type="text" value="TG 相册库" placeholder="TG 相册库"></div>'
    + '<div class="field"><label>新频道 ID</label>'
    + '<input id="tidyChat" type="text" placeholder="-100… 或 @频道名"></div>'
    + '<p class="hint">只支持同一个 Bot 换频道：新仓库会自动沿用旧仓库的 Bot Token 与 Worker 出图地址。旧频道里的早期散图不会自动删除，确认新书与阅读页正常后可自行清理。</p>'
    + '<div class="ws-actbar"><button id="tidyGo" class="primary small" type="button">开始整理</button></div>'
    + '<p class="hint bad" id="tidyErr"></p>'
    + '</div>';
  PANEL.open('tgtidy', {
    title: '整理 TG 旧仓库',
    badge: '同 Bot 换新频道',
    html: html,
    onMount: function () {
      const btn = $('tidyGo');
      if (btn) btn.onclick = chanTidyGo;
    },
  });
}

async function chanTidyGo() {
  const btn = $('tidyGo');
  const errEl = $('tidyErr');
  const from = $('tidyFrom') ? $('tidyFrom').value : '';
  const label = $('tidyLabel') ? String($('tidyLabel').value || '').trim() : '';
  const chatId = $('tidyChat') ? String($('tidyChat').value || '').trim() : '';
  if (errEl) errEl.textContent = '';
  if (!from) { if (errEl) errEl.textContent = '请选择旧仓库'; return; }
  if (!chatId) { if (errEl) errEl.textContent = '请填写新频道 ID'; return; }
  if (btn) { btn.disabled = true; btn.textContent = '正在校验新频道…'; }
  try {
    const res = await post('/api/channels/tg_tidy', {
      from: from, label: label || 'TG 相册库', chatId: chatId,
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '整理启动失败');
    if (typeof PANEL !== 'undefined' && PANEL && typeof PANEL.close === 'function') PANEL.close('tgtidy');
    const total = Number(res.total) || 0;
    const added = Number(res.added) || 0;
    const skipped = Number(res.skipped) || 0;
    const newLabel = res.label || label;
    const msg = '已新建仓库「' + newLabel + '」并加入整理队列：' + added + ' / ' + total + ' 本'
      + (skipped ? '（' + skipped + ' 本已在队列中，跳过）' : '')
      + (res.defaultStore || res.defaultChanged ? '；默认上传库已切到新仓库「' + newLabel + '」' : '')
      + ((res.started || (res.queue && res.queue.running)) ? '，正在后台搬家。' : '，队列当前未启动，请到队列抽屉点继续。');
    toast(msg, 6000);
    chanNote('ok', msg);
    try { await chanLoad(); } catch (e) { }
    if (res.paths && res.paths.length) chanTidyWatch(res.paths, res.label || label, total, res.storeKey || '');
  } catch (e) {
    if (errEl) errEl.textContent = '失败：' + ((e && e.message) || e);
    toast('整理失败：' + ((e && e.message) || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '开始整理'; }
  }
}

/** 只看本次入队的 path 列表是否全部落定（不拿全局 running/pending 卡无关任务）。 */
function chanTidyWatch(paths, label, total, storeKey) {
  chanTidyStopWatch();
  const token = chanTidyToken;
  const want = {};
  paths.forEach(function (p) { want[String(p)] = true; });
  const started = Date.now();
  const MAX_MS = 60 * 60 * 1000;
  const schedule = function (ms) {
    if (token !== chanTidyToken) return;
    chanTidyTimer = setTimeout(function () {
      chanTidyTimer = 0;
      if (token !== chanTidyToken) return;
      tick();
    }, ms);
  };
  const finish = async function (items, timedOut) {
    if (token !== chanTidyToken) return;
    let okN = items.filter(function (it) { return it.status === 'done'; }).length;
    try {
      const lib = await api('/api/library');
      if (lib && Array.isArray(lib.books)) {
        const matched = lib.books.filter(function (b) {
          return want[String(b.path)] && b.store === storeKey;
        });
        if (matched.length > okN) okN = matched.length;
      }
    } catch (e) { }
    if (token !== chanTidyToken) return;
    const badN = Math.max(0, total - okN);
    const tail = '。旧频道里的早期散图因 Telegram 接口限制未自动删除，软件已不再引用它们——你确认新书与阅读页正常后，可在 Telegram 里自行删除旧频道（或清空旧频道聊天记录）。';
    if (timedOut) {
      const t = '整理观察已超时（最长 60 分钟）：当前已落定 ' + okN + ' / ' + total
        + ' 本，其余请到队列抽屉查看进度或重试' + tail;
      toast(t, 12000);
      chanNote('bad', t);
      return;
    }
    let summary = '已整理到「' + label + '」' + okN + ' / ' + total + ' 本';
    if (badN > 0) {
      summary += '（' + badN + ' 本失败或未入队/未搬完，可在队列里查看并重试；未搬成的书仍留在原库）';
    } else {
      summary += '，原阅读页链接已全部保留';
    }
    summary += tail;
    toast(summary, 12000);
    chanNote(badN ? 'bad' : 'ok', summary);
  };
  const tick = async function () {
    if (token !== chanTidyToken) return;
    try {
      if (typeof currentTab === 'function' && currentTab() !== 'set') { chanTidyStopWatch(); return; }
    } catch (e) { }
    let snap = null;
    try { snap = await api('/api/queue'); } catch (e) { snap = null; }
    if (token !== chanTidyToken) return;
    const timedOut = Date.now() - started > MAX_MS;
    if (!snap) {
      if (timedOut) return finish([], true);
      schedule(2000);
      return;
    }
    const items = (snap.items || []).filter(function (it) { return want[String(it.path)]; });
    const byPath = {};
    items.forEach(function (it) { byPath[String(it.path)] = it; });
    const allSettled = paths.every(function (p) {
      const it = byPath[String(p)];
      if (!it) return true;          // 已经不在队列（移出 / 清掉）也算落定
      return it.status === 'done' || it.status === 'error'
        || it.status === 'cancelled' || it.status === 'skipped';
    });
    if (!allSettled && !timedOut) { schedule(2000); return; }
    finish(items, timedOut && !allSettled);
  };
  schedule(1500);
}
