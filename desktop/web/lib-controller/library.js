'use strict';

/* ---------------- 目录体检 / 对齐目录 ---------------- */
async function checkStale() {
  var box = get('libStale');
  if (!box) return;
  try {
    var d = await api('/api/library/stale');
    var recs = (d && d.records) || [], ents = (d && d.entries) || [];
    var n = recs.length + ents.length;
    // 软件自己的解包临时目录残留（data/split_open/<sha1>）：目录早就删了，上传记录还挂在
    // 索引里 —— 这不是用户搬过东西，不能混进「目录被移动」里吓人。后端给 leftovers 才显示。
    var leftovers = (d && d.leftovers) || [];
    // 后端另有 protected（红线 5 保护的 split 上传凭证）：**前端一概不理会** ——
    // 不做说明、也不让它撑出空壳（实测：说明行删掉后只剩一个空框）。
    /* R6FIX_218：与 alignLib 用**同一条判据**。
       /api/library/stale 会把 data/split_open 下、目录已不存在的分卷上传记录
       也列进 records（实测 4 条），而 relocate 把它们归入 skipped「找不到内容
       相符的目录」—— 于是点「对齐目录」只会弹「没有需要对齐的目录」。
       这里先把这类记录剔掉，剩下的才是真的「用户搬过目录」。*/
    recs = recs.filter(function (r) {
      return !/split_open/i.test(String((r && r.old) || ''));
    });
    n = recs.length + ents.length;
    if (!n && !leftovers.length) { box.hidden = true; box.innerHTML = ''; return; }
    /* 「先不管」要记住（「每次更新都点次先不管」）：
       按数量签名存进 PREF，指纹不变就不再弹；真有新搬动（数量变了）才重新提示。*/
    var _sig = (recs.length + ents.length) + ':' + leftovers.length;
    try {
      if (typeof PREF !== 'undefined' && PREF.staleDismissed === _sig) {
        box.hidden = true; box.innerHTML = ''; return;
      }
      box.dataset.sig = _sig;
    } catch (e) { }
    box.hidden = false;
    var html = '';
    if (n) {
      html += '<div class="libstalerow"><span>发现 ' + n + ' 处目录可能被移动（上传记录 '
        + recs.length + ' 条 / 库条目 ' + ents.length + ' 个）</span>'
        + '<span class="libstaleacts">'
        + '<button id="libStaleHide" class="ghost small" type="button">先不管</button>'
        + '<button id="libStaleFix" class="primary small" type="button">对齐目录</button>'
        + '</span></div>';
    }
    if (leftovers.length) {
      var lfiles = leftovers.reduce(function (s, x) { return s + (Number(x && x.files) || 0); }, 0);
      html += '<div class="libstalerow"><span>另有 ' + leftovers.length
        + ' 处是软件自己的临时目录残留（共 ' + lfiles + ' 条上传记录），可一键清理</span>'
        + '<span class="libstaleacts">'
        + '<button id="libStalePurge" class="ghost small" type="button">清理残留</button>'
        + '</span></div>';
    }
    box.innerHTML = html;
    var hide = get('libStaleHide');
    if (hide) hide.onclick = function () {
      box.hidden = true;
      /* R6FIX_218：记住这次的数量签名，重开窗口不再弹 */
      try { if (typeof PREF !== 'undefined' && box.dataset.sig) PREF.staleDismissed = box.dataset.sig; } catch (e) { }
    };
    var fix = get('libStaleFix');
    if (fix) fix.onclick = function () { alignLib(); };
    var purge = get('libStalePurge');
    if (purge) purge.onclick = function () { purgeLeftovers(); };
  } catch (e) { box.hidden = true; }
}

/** 清掉软件自己的解包临时目录残留（data/split_open 下、目录已不存在的上传记录）。
 *  只删后端明确列进 leftovers 的那些；落盘前后端会自己备份 data。 */
async function purgeLeftovers() {
  try {
    var rep = await post('/api/library/relocate', { dryRun: false, purgeLeftovers: true });
    if (rep && rep.error) return toast('清理失败：' + rep.error, 6000);
    // 后端把结果放在 rep.purgeLeftovers 里（键名与请求参数同名，见 api_misc.post_library_relocate），
    // 结构是 {dryRun, backup, removed, dirs, skipped} —— 别再猜 rep.purged（那是另一个名字，恒为 0）。
    var pr = (rep && rep.purgeLeftovers) || {};
    if (pr.error) return toast('清理失败：' + pr.error, 6000);
    var n = Number(pr.removed || 0);
    toast('已清理 ' + n + ' 条残留上传记录' + (pr.backup ? '（已备份）' : ''), 6000);
    await loadLibrary();
  } catch (e) { toast('清理失败：' + ((e && e.message) || e), 6000); }
}

/** 先 dry-run 预览 → 用户确认 → 落盘。**宁可不动也不猜错**（旧实现的口径）。 */
async function alignLib() {
  try {
    var pre = await post('/api/library/relocate', { dryRun: true });
    // 根目录整个改名了（旧根不在了、lastFolder 是新根）→ 走"整根搬迁"，别只报错
    if (pre && pre.reroot) return rerootLib(pre.reroot);
    var recs = (pre && pre.records) || [], ents = (pre && pre.entries) || [];
    // 后端 relocate.find() 的 skipped 是**数组**（元素形如 {old,files,reason,suggest}），
    // 不是数字 —— 以前当数字拼串，界面上就出现「有 [object Object] 处看着像搬动」
    // （现象 6）。这里统一按数组口径处理。
    // 只报"用户真搬过目录"的；软件自己 data/split_open 临时目录那几条既不用处理、也不需要
    // 让用户看见（后端已把它们列进 protected，清理残留也不会动）——要求"近乎无感"。
    // ⚠ 2026-10-28 修：以前这里写的是 `/split[\\/]open/`（split 与 open 之间是**分隔符**），
    //   而真实目录名是 `split_open`（**下划线**）→ 一条都没滤掉，于是点「对齐目录」就弹
    //   「有 4 处不敢确定」+ 一串 data/split_open 临时路径，用户完全不知道在说什么
    //   （2026-10-28：「这两提示十分费解，啥事没有，咋这么说」）。下划线版本才是对的那个。
    var skipped = ((pre && pre.skipped) || []).filter(function (r) {
      return !/split[_-]?open/i.test(String((r && r.old) || ''));
    });
    var skipLine = skipped.length
      ? ('另有 ' + skipped.length + ' 处对不上原来的位置，已跳过（不影响使用）'
         + skipped.slice(0, 3).map(function (r) {
             return '：' + shortPath((r && r.old) || '');
           }).join('、'))
      : '';
    if (!recs.length && !ents.length) {
      return toast(skipLine || '没有需要对齐的目录', 6000);
    }
    var lines = recs.slice(0, 8).map(function (r) {
      return shortPath(r.old) + '  →  ' + shortPath(r.new)
        + (r.reason ? ('（' + r.reason + '）') : '');
    }).join('\n');
    var more = (recs.length + ents.length) > 8 ? '\n…还有 ' + ((recs.length + ents.length) - 8) + ' 处' : '';
    if (!await ask('把 ' + (recs.length + ents.length) + ' 处记录/条目对齐到新位置？\n\n'
      + lines + more + (skipLine ? ('\n\n（' + skipLine + '）') : '')
      + '\n\n落盘前会自动备份 data。')) return;
    var rep = await post('/api/library/relocate', { dryRun: false });
    toast('已对齐 ' + (((rep && rep.records) || []).length + ((rep && rep.entries) || []).length)
      + ' 处' + (rep && rep.backup ? '（已备份）' : ''), 6000);
    await loadLibrary();
  } catch (e) { toast('对齐失败：' + ((e && e.message) || e), 5000); }
}

/** 整根改名：把 library / manifest / 队列 / 索引里的旧根前缀一次搬到新根。
 *  为什么单独一条路：旧根已经不存在，`对齐目录`那套靠"旧目录的文件指纹"匹配，算不出来。
 *  后端 relocate.reroot() 动手前会自动备份 data；已在频道的图不会重传。 */
async function rerootLib(sug) {
  var msg = '漫画主目录改名了？\n\n旧根：' + sug.old + '\n新根：' + sug.new
    + '\n\n库里有 ' + sug.books + ' 本书、' + sug.records + ' 条上传记录还挂在旧根上。'
    + '\n把它们一起搬到新根吗？（已传过的图不会重传；传到一半的那本会变成"待跑"，可以继续）'
    + '\n\n落盘前会自动备份 data。';
  if (!await ask(msg)) return;
  try {
    var rep = await post('/api/library/relocate',
      { old: sug.old, new: sug.new, dryRun: false });
    if (rep && rep.error) return toast('搬迁失败：' + rep.error, 6000);
    toast('已搬迁：条目 ' + (((rep && rep.books) || []).length) + ' 处 · 记录 '
      + ((rep && rep.index) || 0) + ' 条 · 队列 ' + (((rep && rep.queue) || []).length)
      + ' 项' + (rep && rep.backup ? '（已备份）' : ''), 8000);
    await loadLibrary();
  } catch (e) { toast('搬迁失败：' + ((e && e.message) || e), 6000); }
}

function shortPath(p) {
  p = String(p || '');
  return p.length > 46 ? ('…' + p.slice(-46)) : p;
}

/* ---------------- 生成缺失链接 ---------------- */
var _genTimer = null;

function genMissingBookInfo(b) {
  b = b || {};
  var path = String(b.path || b.folder || '');
  var clean = path.split('#')[0].replace(/\\/g, '/').replace(/\/+$/, '');
  var base = clean ? (clean.split('/').pop() || '') : '';
  var rawTitle = String(b.title || '').trim();
  var opaque = !rawTitle || rawTitle === path || /^cloud:/i.test(rawTitle) || /^\d{8,}$/.test(rawTitle);
  var title = opaque ? (base || rawTitle || '未命名记录') : rawTitle;
  if (/^\d{8,}$/.test(title) && base && !/^\d+$/.test(base)) title = base;
  var count = Number(b.totalImages || b.count || b.uploadedTotal || 0);
  var store = String(b.storeLabel || b.store || '').trim();
  var cloudRec = /^cloud:/i.test(path) || b.cloudOnly === true;
  return { title: title, count: count, store: store, path: path, cloudRec: cloudRec };
}

async function genMissing() {
  var full = missingBooks();
  if (!full.length) return toast('当前没有「已全部上传、但还没生成链接」的书');
  var list = full.slice(0, 8).map(function (b, i) {
    var info = genMissingBookInfo(b);
    var meta = [];
    if (info.count > 0) meta.push(info.count + ' 张');
    if (info.store) meta.push('库：' + info.store);
    return (i + 1) + '. ' + info.title + (meta.length ? ('（' + meta.join(' · ') + '）') : '')
      + '\n   ' + (info.cloudRec ? ('云端记录（本地已不在盘上）：' + info.path) : ('位置：' + (info.path || '未知路径')));
  }).join('\n');
  var more = full.length > 8 ? ('\n…还有 ' + (full.length - 8) + ' 本') : '';
  if (!await ask('为这 ' + full.length + ' 本补建缺失的阅读页链接？\n\n' + list + more
    + '\n\n这些书的图片已全部上传到对应库，本次只在 Telegraph 上补建阅读页链接，不会重传任何图片、不动原图。')) return;
  try {
    var r = await post('/api/library/gen_missing', {
      // **必须用 path**：散装归档书（path 是 .pdf 本身）的 folder 是**父目录**，
      // 传它给 /api/library/gen_missing，后端 run_job(父目录) 会把整个分类
      // 当成一本书跑（实测踩到）。path 才是"这本书是谁"。
      folders: full.map(function (b) { return b.path || b.folder; })
    });
    toast('已开始生成 ' + ((r && r.books) || full.length) + ' 本的阅读页…（跑完漫画会自动更新）', 6000);
    watchGen();
    if (typeof pollQueue === 'function') pollQueue();
  } catch (e) { toast('生成失败：' + ((e && e.message) || e), 6000); }
}

/** 有界轮询：每 8 秒刷一次，直到"没有缺链接的书"或 90 次为止。 */
function watchGen() {
  if (_genTimer) clearInterval(_genTimer);
  var n = 0;
  _genTimer = mhVisibleEvery(async function () {
    n++;
    try {
      await loadLibrary();
      if (!missingBooks().length || n > 90) {
        clearInterval(_genTimer); _genTimer = null;
        if (n <= 90) toast('链接生成完成，列表已更新', 5000);
      }
    } catch (e) {
      if (n > 90) { clearInterval(_genTimer); _genTimer = null; }
    }
  }, 8000);
}

/* ---------------- Tail投梯导入 ---------------- */
/* ---- 从 telegra.ph 链接导入----
 旧版这里调 /api/telegraph/pages（列账号里的页面），那个接口 从没移植过，
   弹层只剩死 DOM、也没有任何按钮能打开它。现在改成"粘链接"：
   不依赖 token 归属，别人给的链接也能导。后端只拆 file_id 写账本，**不下载图片**。 */
function importLinksOf() {
  var ta = get('importLinks');
  return String((ta && ta.value) || '').split(/[\s,，;；]+/).filter(function (x) { return x; });
}

function openImportBox() {
  var box = get('importBox');
  if (!box) { DIAG.add('缺 #importBox（导入弹层）'); return toast('导入弹层缺失，无法打开', 4000); }
  box.hidden = false;
  var tip = get('importTip');
  if (tip) tip.textContent = '一行一个链接，例如 https://telegra.ph/Some-Title-01-01';
  var list = get('importList'); if (list) list.innerHTML = '';
  var sum = get('importSum'); if (sum) sum.textContent = '';
  var ta = get('importLinks');
  if (window.MHFOCUS) window.MHFOCUS.enter(box, ta || undefined);
  if (ta && !(document.body && document.body.classList.contains('mh-mobile'))) {
    setTimeout(function () { ta.focus(); }, 60);
  }
}

function renderImport(items) {
  var box = get('importList');
  if (!box) return;
  var list = items || [];
  box.innerHTML = list.length
    ? list.map(function (it) {
      var ok = !!it.ok;
      var tag = it.added ? '<b class="ok">已导入</b>'
        : (ok ? '<b class="ok">可导入</b>' : '<b class="bad">不可用</b>');
      var sub = ok ? (it.pages + ' 页') : (it.why || '');
      return '<div class="dirrow" title="' + escAttr(it.url || it.link || '') + '">'
        + '<span class="impname">' + escText(it.title || it.path || it.link || '') + '</span>'
        + '<span class="muted">' + escText(sub) + '</span>' + tag + '</div>';
    }).join('')
    : '<div class="muted" style="padding:8px">没有可显示的条目</div>';
  var sum = get('importSum');
  if (sum) {
    var okN = list.filter(function (x) { return x.ok; }).length;
    sum.textContent = '共 ' + list.length + ' 条 · ' + okN + ' 条可导入';
  }
}

async function previewImport() {
  var links = importLinksOf();
  if (!links.length) return toast('先粘 telegra.ph 链接');
  var tip = get('importTip');
  if (tip) tip.textContent = '正在解析 ' + links.length + ' 个页面…';
  try {
    var r = await post('/api/telegraph/import', { links: links, apply: false });
    if (!r || !r.ok) throw new Error((r && r.error) || '解析失败');
    if (tip) tip.textContent = '解析完成。确认无误后点「导入书库」。';
    renderImport(r.items || []);
  } catch (e) {
    if (tip) tip.textContent = '解析失败：' + ((e && e.message) || e);
  }
}

var _importTimer = null;

/** 搬运进度轮询（copy 模式）：一个链接一个后台任务。 */
function startImportPoll(jobs) {
  var tip = get('importTip');
  var sum = get('importSum');
  if (_importTimer) clearInterval(_importTimer);
  _importTimer = mhVisibleEvery(async function () {
    var lines = [], left = 0;
    for (var i = 0; i < jobs.length; i++) {
      var j = jobs[i], st = {};
      try {
        var d = await api('/api/telegraph/import/status?job=' + encodeURIComponent(j.job));
        st = (d && d.job) || {};
      } catch (e) { st = { state: 'err', note: '查询失败' }; }
      if (st.state === 'run') left++;
      lines.push(escText((st.title || j.title || '') + '：'
        + (st.done || 0) + '/' + (st.total || j.pages || 0)
        + (st.failed ? '（失败 ' + st.failed + '）' : ''))
        + (st.state === 'ok' ? ' ' + (window.ICON ? ICON.svg('check', 15) : '')
          : (st.state === 'err' ? ' ' + (window.ICON ? ICON.svg('circleX', 15) : '') + ' ' + escText(st.note || '') : '')));
    }
    if (tip) tip.innerHTML = lines.join('<br>');
    if (sum) sum.textContent = left ? ('还剩 ' + left + ' 本在搬…') : '全部完成';
    if (!left) {
      clearInterval(_importTimer); _importTimer = null;
      loadLibrary();
      toast('搬运完成，去漫画看看', 6000);
    }
  }, 1200);
}

async function applyImport() {
  var links = importLinksOf();
  if (!links.length) return toast('先粘 telegra.ph 链接');
  var copy = !!(get('importCopy') && get('importCopy').checked);
  var msg = copy
    ? ('把这 ' + links.length + ' 个页面的图**下载并上传到你的库**？\n\n'
       + '· 逐张下载 → 转 JPEG → 上传，每页都算一次流量\n'
       + '· 283 页大约几分钟，别关窗口\n'
       + '· 已经导过的会跳过')
    : ('把这 ' + links.length + ' 个页面导进书库？\n\n'
       + '· 只登记，不下载图片（快）\n'
       + '· 图必须指向你自己的库，否则读不了 —— 那种请勾上「搬进我的库」');
  if (!await ask(msg)) return;
  try {
    var r = await post('/api/telegraph/import', { links: links, apply: true, copy: copy });
    if (!r || !r.ok) throw new Error((r && r.error) || '导入失败');
    renderImport(r.items || []);
    if (copy && r.jobs && r.jobs.length) {
      var tip = get('importTip');
      if (tip) tip.textContent = '已开始搬运 ' + r.jobs.length + ' 本，进度见下…';
      startImportPoll(r.jobs);
      return;
    }
    toast('导入完成：' + (r.added || 0) + ' 本'
      + (r.skipped ? '，跳过 ' + r.skipped + ' 本（已导过）' : '')
      + (r.failed ? '，' + r.failed + ' 条不可用' : ''), 7000);
    loadLibrary();
  } catch (e) { toast('导入失败：' + ((e && e.message) || e), 5000); }
}

/* 导入弹层统一退出：隐藏 + 焦点回触发按钮。Esc 由 base.js backAction 走同一 hide/leave。 */
function closeImportBox() {
  var b = get('importBox');
  if (!b) return;
  MHMOTION.hide(b);
  if (window.MHFOCUS) window.MHFOCUS.leave(b);
}

function setupImportBox() {
  on('importClose', closeImportBox);
  on('importReload', previewImport);
  on('importApply', applyImport);
  var box = get('importBox');
  if (box) box.onclick = function (ev) { if (ev.target === box) closeImportBox(); };
  var btn = get('chanImport');
  if (btn) btn.onclick = openImportBox;
}

/* ---------------- 右键菜单 ---------------- */
var _ctxBook = null;

function showLibCtx(x, y, book) {
  var m = get('ctxMenu');
  if (!m) { DIAG.add('缺 #ctxMenu'); return; }
  if (!book) return;
  var openMenu = function () {
    _ctxBook = book;
    var items = actionsFor(book, { context: true });
    m.innerHTML = items.map(function (it) {
      return '<button data-libact="' + it.id + '"' + (it.disabled ? ' disabled' : '')
        + ' title="' + escAttr(it.title || '') + '">'
        + (typeof ICON !== 'undefined' && it.icon ? ICON.svg(it.icon, 15) : '')
        + '<span>' + escText(it.label) + '</span></button>';
    }).join('');
    MHMOTION.showMenu(m);
    var w = m.offsetWidth, h = m.offsetHeight;
    m.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 8)) + 'px';
    m.style.top = Math.max(6, Math.min(y, window.innerHeight - h - 8)) + 'px';
    m.__menuAnchor = { x: x, y: y };
  };
  if (window.MHMOTION && MHMOTION.menuRequest) {
    MHMOTION.menuRequest(m, 'lib:' + book.id, openMenu, function () { hideLibCtx(); });
  } else {
    openMenu();
  }
}

function hideLibCtx() {
  _ctxBook = null;
  var m = get('ctxMenu');
  if (m) MHMOTION.hideMenu(m);
}

/* 书库框选只有一个入口：lib-view.js 的 wireLibMarquee（MARQUEE）。
   这里不再保留第二套 pointer 划选 —— 两套同时挂在 #libContent 上，
   起点基准与提交顺序会互相污染（pointerup 早于 mouseup）。 */

