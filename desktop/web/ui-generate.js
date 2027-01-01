/* ============================================================================
   上传页：扫描目录、书卡片、环形进度、连接自检、任务进度与结果。
依赖 core.js（分类筛选与请求封装都在那边）。
   —— 由 app.js 拆分而来（内容未改，只是搬了位置）。
   加载顺序见 index.html 末尾的 <script> 标签。
   ============================================================================ */

/* ============================ 扫描 / 选择 ============================ */
let books = [];
const selected = new Set();
// 当前选中的分类（'' = 全部）。分类由服务端从磁盘目录结构算出来：
// <漫画根目录>\<分类>\<书名> 的第一段。上传页与漫画库各存一份。
let scanCategory = '';
/* 上传页这份书单「该重扫了」的标记。
   为什么需要：`books` 是上一次 scan() 的快照，而删分类 / 搬书 / 拖入这些动作只刷新了
   漫画那一份（loadLibrary），没人通知这里 —— 于是切回上传页还挂着已经删掉的书。
    的原话：「我在漫画删除了用于测试的 1 分类标签，怎么上传页还有？」
   （查证：盘上和 /api/manga 都已经是 35 本 / 5 个分类，页面上那 4 本是删除前的快照。）
   规则：loadLibrary(true)（= 磁盘真的变了）置脏；切到上传页时取一次就清。 */
let scanDirty = false;
function scanMarkDirty() { scanDirty = true; }
function scanTakeDirty() { const d = scanDirty; scanDirty = false; return d; }
/* 「仅看未上传」开关：书多了只想看没传完的。
   判据与卡片上的环形进度**同一口径**：uploaded < count 就算没传完（count=0 的空目录也算）。 */
let scanOnlyNew = false;
/* 左栏搜索词（第十轮）：与漫画库的 LIB.setQuery 同一个语义 —— 按书命中，
   判据走 core.js 的 bookHit。上传页这边由 setScanQuery() 收口，列表用 genFilter 过滤。 */
let scanQuery = '';

function bookDone(b) {
  /* 归档书（b.archiveFile）没有「张」的概念：count 恒为 0 → 上面那条「张」判据对它们恒假，
     传完了也永远算「没传完」。C5 口径改判：已传过至少 1 个（= 整包入库）就算完成，
     并吃后端给的 full（pending == 0，同一件事的服务端口径）。
     **图集那一支一字不变** —— 它是主力场景。 */
  if (b && b.archiveFile) return Number((b && b.uploaded) || 0) >= 1 || !!(b && b.full);
  const tot = Number((b && b.count) || 0);
  return tot > 0 && Number((b && b.uploaded) || 0) >= tot;
}

/** 归档书的「文件个数」：优先 uploadedTotal（后端契约字段），退回 archiveCount
 *  （散装归档书的归档文件个数，恒 1）。缺字段/为 0 一律按 1 —— 一个归档包就是一个文件。
 *  **单位是「个文件」，不是「张」**（与 lib-view.js 的 archKindText 同一口径）。 */
function archTotalOf(b) {
  return Number((b && (b.uploadedTotal != null ? b.uploadedTotal : b.archiveCount)) || 1) || 1;
}

/** 归档卡的环比例：uploaded / progressTotal。
 *  progressTotal 是后端新增字段（归档包内部的总数）；拿不到就退回 archiveImages，
 *  **再拿不到就维持现状**（整包入库 = 1）—— 绝不能让环退回「传完了还是空着」。
 *  图集那一支仍走 ringRatio，一个字都不动。 */
function archRingRatio(b) {
  var tot = Number((b && (b.progressTotal || b.archiveImages)) || 0);
  if (!(tot > 0)) return bookDone(b) ? 1 : 0;
  var up = Number((b && b.uploaded) || 0);
  return Math.max(0, Math.min(1, up / tot));
}

/** 上传页列表的过滤：搜索词 + 仅看未上传（漫画库那边走 LIB.visible，别混）
 * .24：**不再按分类过滤** —— 分类改成书单里的分组（滚动定位），
 *  一页同时显示全部分类（「左侧栏切换标签从换页变成移动到标签所在位置」）。 */
function genFilter(list) {
  const hit = (typeof bookHit === 'function') ? bookHit : function () { return true; };
  return (list || [])
    .filter(b => !scanQuery || hit(b, scanQuery))
    .filter(b => !scanOnlyNew || !libComplete(b));   /* R6FIX_218：统一判据 */
}

/* .9 合集：书单里可能混着"合集卡"（{__set, members}），过滤要按成员判。
   搜索命中任意一卷就显示这张卡；「仅看未上传」下只要还有没传完的卷就显示。
 .24：分类那一条去掉了（同 genFilter），分类只管分组显示。 */
function genFilterItems(items) {
  const hit = (typeof bookHit === 'function') ? bookHit : function () { return true; };
 /* .1：「从库里移除」（屏蔽）现在**上传页也认**。
     「充其量是屏蔽了不想要的漫画，保证刷新刷不出来罢了」——
     以前 ignored 名单只有漫画那一层在用，于是从上传页点「只移出」，
     刷新一下它又原样回来了，看着就像按钮没生效。
     判据：这一格代表的书**全都在**忽略名单里才藏（合集卡里只藏了一本来就还留着）。 */
  const hid = (typeof MHIDDEN !== 'undefined' && MHIDDEN.isLoaded()) ? MHIDDEN : null;
  return (items || []).filter(function (it) {
    var members = it.__set ? it.members : [it];
    if (hid && members.every(function (b) { return b && hid.has(b.path || b.folder); })) return false;
    if (scanQuery && !members.some(function (b) { return hit(b, scanQuery); })) return false;
    if (scanOnlyNew && members.every(function (b) { return libComplete(b); })) return false;
    return true;
  });
}

/** 左栏搜索框的上传页侧收口（rail-tags.js 调它，不直接改 scanQuery）。
 *  决策：只重绘书单，不重扫盘；空的搜索词等于不过滤。 */
function setScanQuery(v) {
  scanQuery = String(v == null ? '' : v).trim().toLowerCase();
  renderBookList();
}

/** 开关「仅看未上传」：切状态 → 重绘列表 → 提示行说清筛掉了多少。 */
function toggleOnlyNew() {
  scanOnlyNew = !scanOnlyNew;
  const btn = $('onlyNewBtn');
  if (btn) {
    btn.classList.toggle('on', scanOnlyNew);
    btn.setAttribute('aria-pressed', String(scanOnlyNew));
  }
  renderBookList();
  const total = (books || []).length;
  const shown = genFilter(books || []).length;
  if ($('scanHint') && total) {
    $('scanHint').textContent = '在 ' + ($('folder').value.trim() || '（漫画主目录）')
      + ' 下找到 ' + total + ' 本'
      + (scanOnlyNew ? (' · 仅看未上传：' + shown + ' 本') : '');
  }
  toast(scanOnlyNew ? ('只看没传完的：' + shown + ' / 共 ' + total + ' 本')
                    : ('显示全部 ' + total + ' 本'), 2500);
}

/* ---------------------------- 分类筛选（两个页面共用） ---------------------------- */

/** 已上传比例（夹到 0..1）。count 为 0 时按 0 处理，不除零。 */
function ringRatio(b) {
  const tot = Number((b && b.count) || 0);
  const up = Number((b && b.uploaded) || 0);
  if (!(tot > 0)) return 0;
  return Math.max(0, Math.min(1, up / tot));
}

/** 任务跑完后刷新卡片上的环形进度。
 *  **只替换 .ring 节点**，不重建卡片 —— 重建会把勾选状态、滚动位置、
 *  卡片顺序全部丢掉。所以这里按 data-path 找到对应卡片再局部更新。 */
async function refreshRings() {
  if (!books || !books.length || !$('bookList')) return;
  let d;
  try { d = await post('/api/index_counts', { paths: books.map(b => b.path) }); }
  catch (e) { return; }
  const counts = d.counts || {};
  books.forEach(b => {
    if (counts[b.path] === undefined) return;
    b.uploaded = counts[b.path];   // 归档书也是这个字段（/api/index_counts 与上传页同一口径）
    const el = $('bookList').querySelector('.book[data-path="'
      + (window.CSS && CSS.escape ? CSS.escape(b.path) : b.path) + '"]');
    if (!el) return;
    const old = el.querySelector('.ringslot');
    if (old) old.remove();
    /* C5：归档书走**图集同款**的绿环 + 对勾，只把 title 的单位换成「个文件」。
       以前这里直接 return 把归档书跳过 → 队列跑完卡片上的环也不更新（永远空着）。
       口径与 bookCard 里的归档支完全一致：B1 起按 uploaded/progressTotal 的真实比例
       画（拿不到 progressTotal 才退回「整包 = 1/1」）。 */
    /* R6FIX_218：统一走 bookRingHtml（完成度判据见 libComplete） */
    const html = bookRingHtml(b);
    /* 第31轮：环位恒占位。归档卡**永远**先建 .ringslot 容器（它占着 grid-column:3），
       未上传时容器里是空的 —— 卡片宽度与相邻卡的对齐都不变。
       以前 ringSvg 返回空串就整个不插节点，环位塌掉、书名被拉宽（实测会错位）。
       ⚠ 图集那一支行为**一字不变**：仍然只在有环可画时插节点。 */
    if (b.archiveFile) {
      const slot = document.createElement('span');
      slot.className = 'ringslot';
      slot.innerHTML = html || '';
      el.appendChild(slot);
    } else if (html) el.insertAdjacentHTML('beforeend', html);
    if (typeof bookFixCnt === 'function') bookFixCnt($('bookList'));   /* R6FIX_218 */
    /* 跑完队列后归档卡**不再重刷 .cnt**（第31轮）：那枚「✓已上传」徽标已删，
       绿环对勾是唯一成功标记；.cnt 文案（分类 · PDF · N 页）扫描后本来就不变。 */
  });
}


/** 卡片右侧的环形进度。返回 '' 表示不画环（一张都没传时保持卡片干净）。
 *  部分已传 = 蓝弧 + 环内百分比；全部已传 = 绿满环 + 对勾。
 *  36px 的环里塞不下 "40/64"，所以环内只放百分比，完整数字放 title 悬停看。
 *  只给两个 circle 加 rotate(-90)，让弧从 12 点开始 —— 这样对勾和文字天然是正的，
 *  不需要再反向旋转（比旋转整个 svg 干净）。 */
/** label 可选：给 title 换一套说法（归档书读作「已入库 1/1 个文件」——归档没有「张」）。
 *  省略时保持原口径「已上传 up/tot 张」，**图集走的永远是这一支，行为一字不变**。 */
function ringSvg(ratio, up, tot, label) {
  if (!(ratio > 0)) return '';
  const R = 15, C = 2 * Math.PI * R;
  const off = C * (1 - ratio);
  const done = ratio >= 0.999;
  const rot = ' transform="rotate(-90 18 18)"';
  const inner = done
    ? '<path class="ringtick" d="M11.5 18.4l2.9 2.9 6.6-6.8"/>'
    : '<text class="ringpct" x="18" y="21.5">' + Math.round(ratio * 100) + '%</text>';
  var head = '<div class="ring' + (done ? ' ok' : '') + '" title="已上传 '
    + Number(up || 0) + '/' + Number(tot || 0) + ' 张">';
  /* 有 label 时**只换 title**：class / svg / 对勾与图集完全同一套，不新造视觉。
     注意 head 的拼接仍保留原字符串字面量（守门人 check_frontend.py 钉着它），
     所以这一改不会动图集的任何输出。 */
  if (label) head = '<div class="ring' + (done ? ' ok' : '') + '" title="' + escAttr(label) + '">';
  return head
    + '<svg viewBox="0 0 36 36" width="36" height="36" aria-hidden="true">'
    + '<circle class="ringtrack" cx="18" cy="18" r="' + R + '"' + rot + '/>'
    + '<circle class="ringarc" cx="18" cy="18" r="' + R + '"' + rot
    + ' stroke-dasharray="' + C.toFixed(2) + '"'
    + ' stroke-dashoffset="' + off.toFixed(2) + '"/>'
    + inner
    + '</svg></div>';
}


var DOCK_PATH = { lib: '', anime: '', run: '' };
var SCAN_BUSY = false;

/** 切页时把底栏路径换成该页自己的目录。
 *  `prev` 是切页前的页签（用来保存用户刚输入的值）；`force` = 数据刚回来，
 *  用服务端的实际根目录覆盖（扫描完成 / 首次加载都走这个）。 */
function syncDockForTab(name, prev, force) {
  var folder = $('folder');
  var pathBox = document.querySelector('.sbpathbox');
  var extra = $('dockExtra');
  if (!folder) return;
  var tab = name || (typeof currentTab === 'function' ? currentTab() : '');
  if (!force && prev && prev !== tab && DOCK_PATH[prev] !== undefined) {
    DOCK_PATH[prev] = (folder.value || '').trim();
  }
  var show = (tab === 'lib' || tab === 'run' || tab === 'anime');
  if (pathBox) {
    pathBox.hidden = !show;
    /* 05-workspace.css 的 `.statusbar .sbpathbox{display:flex}` 在 02-library.css 之后，
       会盖过 `[hidden]`；设置/回收站要真隐藏只能用行内样式。 */
    pathBox.style.display = show ? '' : 'none';
  }
  /* #dockExtra 在 .sbpathbox 外，非库/非动画/非上传页必须一并隐藏，别残留进度文字 */
  if (!show) {
    if (extra) extra.hidden = true;
    return;
  }

  var info = (tab === 'anime' && window.MHANIME && MHANIME.info) ? MHANIME.info() : null;
  var meta = {
    lib: ['漫画主目录，例如 F:\\manga', '漫画库扫描的根目录（回车或点击右侧「扫描」胶囊扫描此路径）'],
    anime: ['动画主目录，例如 D:\\Anime', '动画库扫描的主目录；附加目录不计入这里（回车或点击右侧「扫描」胶囊扫描此路径）'],
    run: ['漫画文件夹，例如 F:\\manga\\某本书', '上传页只扫这一本书的目录（回车或点击右侧「扫描」胶囊扫描此路径）'],
  }[tab];
  var value = tab === 'lib'
    ? ((window.__mhRootPath || '').trim() || DOCK_PATH.lib || '')
    : (tab === 'anime' ? ((info && info.root ? String(info.root) : '').trim() || DOCK_PATH.anime || '') : (DOCK_PATH.run || ''));
  folder.placeholder = meta[0];
  folder.title = meta[1];
  if (force || DOCK_PATH[tab] === '' || folder.value.trim() === '') {
    folder.value = value;
  } else {
    folder.value = DOCK_PATH[tab];
  }
  DOCK_PATH[tab] = folder.value.trim();

  if (extra) {
    var n = (tab === 'anime' && info && info.sources) ? Number(info.sources) : 0;
    var tip = n ? ('另有 ' + n + ' 个附加目录，不在这里逐条显示') : '';
    setDockExtra(n ? ('+' + n + ' 个附加') : '', tip);
    if (n) extra.setAttribute('data-tip', tip);
    else extra.removeAttribute('data-tip');
  }
  var btn = $('scanBtn');
  if (btn) btn.title = tab === 'anime' ? '按这个主目录重扫动画库' : '按这个路径扫描';
}
window.syncDockForTab = syncDockForTab;

/** 只更新扫描钮内部文字 span，保留图标；无 span 时回退改按钮文字。 */
function setScanBtnText(btn, text) {
  var t = btn.querySelector('.sbp-go-t');
  if (t) t.textContent = text; else btn.textContent = text;
}

/** 扫描按钮的忙碌态：禁用 + 文案 + aria-busy。全部页签共用。 */
function setScanBusy(on, label) {
  SCAN_BUSY = !!on;
  var btn = $('scanBtn');
  var browse = $('browseBtn');
  if (btn) {
    btn.disabled = !!on;
    setScanBtnText(btn, on ? (label || '扫描中') : '扫描');
    btn.setAttribute('aria-busy', on ? 'true' : 'false');
  }
  if (browse) browse.disabled = !!on;
}

/* 底栏扫描的提示与网页版进度 / 停止。
   ⚠ `#scanHint` 是旧上传页的节点，现版 index.html 里已经没有它 ——
   直接 `$('scanHint').textContent = ...` 会抛异常，把整个扫描流程打断在
   `setScanBusy(true)` 之后，按钮就永远停在「扫描中」且什么都不发生。
   所以提示统一走 setScanHint()：有节点就写，没有就只靠 toast。 */
var WEB_SCAN = { active: false, cancelReq: false, timer: 0 };

function setScanHint(text) {
  var el = $('scanHint');
  if (el) el.textContent = text;
}

function setDockExtra(text, title) {
  var el = $('dockExtra');
  if (!el) return;
  el.textContent = text || '';
  el.title = title || '';
  el.hidden = !text;
}

function isWebApp() {
  return !!(typeof window !== 'undefined' && window.MHWEB && window.MHWEB.virtualApi);
}

/** 网页版扫描跑在页面里：轮询 /api/library/scan 把阶段 / 已找到数量写到按钮旁。 */
async function pollWebScan() {
  if (document.hidden) return;
  if (!WEB_SCAN.active) return;
  var st = null;
  try { st = await api('/api/library/scan'); } catch (e) { st = null; }
  if (!WEB_SCAN.active || !st || !st.running) return;
  var bits = [];
  if (st.books) bits.push('已找到 ' + st.books + ' 本');
  if (st.dirs) bits.push(st.dirs + ' 个目录');
  var txt = (WEB_SCAN.cancelReq ? '正在停止…' : (st.phase || '扫描中…'))
    + (bits.length ? ' · ' + bits.join(' · ') : '');
  setDockExtra(txt, st.current ? ('正在读取：' + st.current) : '');
}

function setScanBtnState(text, title, busy) {
  var btn = $('scanBtn');
  if (!btn) return;
  /* 扫描中这颗按钮就是「停止」：保持可点，点它取消这次扫描 */
  btn.disabled = false;
  if (text) setScanBtnText(btn, text);
  btn.title = title;
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function startWebScanUi() {
  if (!isWebApp() || WEB_SCAN.active) return;
  WEB_SCAN.active = true;
  WEB_SCAN.cancelReq = false;
  setScanBtnState('停止', '停止扫描', true);
  var browse = $('browseBtn');
  if (browse) browse.disabled = true;
  setDockExtra('正在扫描…', '');
  pollWebScan();
  WEB_SCAN.timer = setInterval(pollWebScan, 400);
}

function stopWebScanUi() {
  if (WEB_SCAN.timer) { clearInterval(WEB_SCAN.timer); WEB_SCAN.timer = 0; }
  WEB_SCAN.active = false;
  setScanBtnState('', '按这个路径扫描', false);
  setDockExtra('', '');
}

async function cancelWebScan() {
  if (!WEB_SCAN.active || WEB_SCAN.cancelReq) return;
  WEB_SCAN.cancelReq = true;
  setDockExtra('正在停止扫描…', '');
  if (typeof toast === 'function') toast('正在停止扫描…', 2500);
  try { await post('/api/library/scan/cancel', {}); } catch (e) { }
}

async function scan() {
  if (SCAN_BUSY) return;
  setScanBusy(true, '扫描中…');
  setScanHint('扫描中…');
  try {
 /* .9：merge 固定 0 —— 「同系列分卷合并成一本」已删除。
       那个参数让后端把父文件夹当一本书（子目录的图相加），带出三个问题：
       标题只剩目录名、封面 /api/thumbdir 404（目录下没有图）、
       书库里没有对应 key（所以挂「库里已无这本」）。
       多卷现在由前端「合集」负责，后端一律按一本一格返回。 */
    const merge = 0;
    // **路径以输入框为准**（为空才回退服务端的 mangaRoot）。
    //
    // 以前这里只发 merge，服务端读的是**设置页的 mangaRoot**；而手机上用户是用
    // 「选择文件夹」选的路径（存在 lastFolder），mangaRoot 却是空的 ——
    // 于是"选完了、点扫描、说没找到"，可单独填输入框却能扫出 39 张（那会儿还有个「先看计划」走的也是这条路，现已删）。
    // 真机实测：两条路径根本不是同一个来源。/api/manga 本来就支持 ?root=。
    const f = ($('folder').value || '').trim();
    const d = await api('/api/manga?merge=' + merge
      + (f ? '&root=' + encodeURIComponent(f) : ''));
    books = d.books || [];
 /* .3：上传页同一个出口 —— 滤掉云包容器（<mangaRoot>\.cloudpack）。
       两个出口都要滤：漫画读 /api/library、上传页读 /api/manga，
       是两条独立的数据源，只滤一处会在另一处看到一本「.cloudpack · 0 张」的假书。 */
    if (typeof LIBPURE !== 'undefined' && LIBPURE.isHiddenEntry) {
      books = books.filter(function (b) { return !LIBPURE.isHiddenEntry(b); });
    }
    /* 这里**故意不再按 MHIDDEN（忽略名单）过滤**。
       上传页要回答的是"盘上有、库里还没有"，而忽略名单的语义是"从漫画移出"：
       把它套到上传页，等于用户"不删本地只移出库"之后就再也找不到这本书，
       连重新上传的入口都没了。漫画那边（lib 那条出口）该怎么滤还怎么滤。 */
    const keepSelected = new Set(selected);      // 先抄一份，下面要清空
    selected.clear();
 /*：重扫不再无条件清空勾选。
       切页触发的脏刷新也会走到这里，把用户已经勾好的书静默清掉是实打实的损失
       （勾了 20 本、切去漫画删个分类、回来全没了）。只保留**还在列表里**的 ——
       被删/被搬走的书本来也不该继续勾着。 */
    books.forEach(function (b) { if (keepSelected.has(b.path)) selected.add(b.path); });
    // 重扫/切换「合并系列」后，原先选中的分类可能已经不存在了 → 退回「全部」。
    // （不这么做的话会停在一个空列表上，看起来像"扫不到了"。）
    if (scanCategory && !books.some(b => (b.category || '') === scanCategory)) {
      scanCategory = '';
    }
    renderScanCats();
    const shown = genFilter(books);
    const box = $('bookList');
    box.innerHTML = '';
    if (!books.length) {
      // 路径为空时别再渲染成「在下没找到…」（真机截图里就是这句，读着莫名其妙）
      syncRunEmpty();
      const where = (d.root || '').trim();
      setScanHint(where
        ? ('在 ' + where + ' 下没找到含图片的文件夹。可以点左下角文件夹图标，或直接粘贴路径。')
        : '还没选目录：先点左下角文件夹图标，或把路径粘到上面那个框里。');
      syncBatchBar();
      return;
    }
    const merged = books.filter(b => b.merged).length;
    setScanHint('在 ' + d.root + ' 下找到 ' + books.length + ' 本'
      + (merged ? '（其中 ' + merged + ' 本是把多个分卷合并的）' : '')
      + '。勾选可批量跑，点书名填入单个路径：');
    // 渲染当前分类的书（renderBookList 内部按 scanCategory 过滤并重绘）
    renderBookList();
    syncBatchBar();
  } catch (e) {
    setScanHint('扫描失败：' + e.message);
  } finally {
    setScanBusy(false);
  }
}


async function dockScan() {
  /* 网页版扫描中再点这颗按钮 = 停止扫描（按钮文案此时是「停止」） */
  if (WEB_SCAN.active) { await cancelWebScan(); return; }
  if (SCAN_BUSY) return;
  var tab = (typeof currentTab === 'function') ? currentTab() : 'lib';
  if (tab === 'anime') return dockScanAnime();
  if (tab !== 'lib') return;
  var f = ($('folder').value || '').trim();
  if (!f) {
    setScanHint('还没有填漫画主目录：先点左侧文件夹图标选择目录，或把路径填进输入框后回车/点「扫描」。');
    if (typeof toast === 'function') toast('先选一个漫画主目录再扫描', 4200);
    return;
  }
  setScanBusy(true, '扫描中');
  setScanHint('正在扫描漫画库…');
  if (isWebApp()) startWebScanUi();
  try {
    /* 只在漫画库这一页生效：把用户选的目录**真正落盘**成 mangaRoot。
       上传页的「选择」仍然只改 folder（一本书的目录），不会误改库根。 */
    await post('/api/config', { mangaRoot: f });
    if (typeof rememberFolder === 'function') await rememberFolder(f);
    await loadLibrary(true);
    if (WEB_SCAN.cancelReq) {
      setScanHint('已停止扫描。');
      if (typeof toast === 'function') toast('已停止扫描，保留当前书单', 4200);
      return;
    }
    if (typeof syncDockForTab === 'function') syncDockForTab('lib', '', true);
    /* 桌面后端 /api/library 是 stale-while-revalidate，扫描刚触发时先回旧书单，
       900ms 后才补真数据；这里的 N 只作参考，准确数字以书架为准。 */
    var n = (typeof LIB !== 'undefined' && LIB && LIB.books) ? LIB.books.length : 0;
    setScanHint('已保存漫画主目录 ' + f + '，扫描完成；书架会自动刷新。');
    if (typeof toast === 'function') toast('漫画库扫描完成' + (n ? ' · ' + n + ' 本' : ''), 5200);
  } catch (e) {
    setScanHint('扫描失败：' + ((e && e.message) || e));
    if (typeof toast === 'function') toast('扫描失败：' + ((e && e.message) || e), 5200);
  } finally {
    stopWebScanUi();
    setScanBusy(false);
  }
}

/** 动画库这一页的扫描：主目录 = animeRoot，附加目录只由后端 sources 管。 */
async function dockScanAnime() {
  var info = (window.MHANIME && MHANIME.info) ? MHANIME.info() : null;
  var f = ($('folder').value || '').trim() || (info && info.root ? String(info.root) : '').trim();
  if (!f) {
    if (typeof toast === 'function') toast('先选一个动画主目录再扫描', 4200);
    return;
  }
  setScanBusy(true, '扫描中…');
  try {
    await post('/api/config', { animeRoot: f });
    if (window.MHANIME && MHANIME.scan) {
      var ok = await MHANIME.scan('底栏扫描');
      var after = MHANIME.info ? MHANIME.info() : null;
      var n = (after && after.series) ? after.series : 0;
      if (typeof toast === 'function') {
        toast(ok === false ? '动画库正在扫描中…' : ('动画库扫描完成：' + n + ' 部'), 5200);
      }
    }
    if (typeof syncDockForTab === 'function') syncDockForTab('anime', '', true);
  } catch (e) {
    if (typeof toast === 'function') toast('动画扫描失败：' + ((e && e.message) || e), 5200);
  } finally {
    setScanBusy(false);
  }
}

/** 渲染上传页的分类筛选条。切分类只重绘列表，不再扫盘。 */
function renderScanCats() {
  renderCats('scanCats', books, scanCategory, (c) => {
    scanCategory = c;
    renderScanCats();
    renderBookList();
  });
}

