function syncRunEmpty() {
  const el = $('runEmpty');
  if (!el) return;
  el.hidden = !!(books && books.length);
}

/** 只重绘上传页的书卡片列表（按当前分类过滤）—— 不重新扫盘、不重新请求接口。 */
function renderBookList() {
  const box = $('bookList');
  if (!box) return;
  /* 重绘会把卡片整个换掉。光标底下的卡片被**移除**时，Chromium 不一定补发
     mouseleave —— 于是悬停浮层就留在屏幕上不走了（ 截图报的
     那个"移开不消失"）。列表要重画时先主动收一次。 */
  if (typeof peekHide === 'function') peekHide();
 /* .9：先把"属于同一合集的书"折成一张卡，再过滤。
     顺序不能反 —— 先过滤会把合集拆散（某卷落在另一个分类里就单独冒出来一格）。 */
  const items = (typeof SETVIEW !== 'undefined')
    ? SETVIEW.uploadItems(books)
    : books;
  const shown = genFilterItems(items);
  box.innerHTML = '';
  if (!shown.length && (scanQuery || books.length)) {
    // 搜索命中 0 本时给一句话，别让书单区空着一片（过"搜索完全用不了"）
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = scanQuery
      ? ('没有书名含「' + scanQuery + '」的漫画（左栏搜索框可以清空）')
      : (scanOnlyNew ? '全部书都传完了，没有未上传的。' : '这个目录下没有书。');
    box.appendChild(p);
  }

 /* .24：分类搬到卡片外面。
     分组 = 按分类；组内保持扫描顺序（书名序），未分类排最后。
     排序只影响**显示**，不动 books 本身 —— 队列/批量动作拿的还是原数组。 */
  const groups = [], byCat = Object.create(null);
  shown.forEach(function (it) {
    // 合集卡归到**第一卷的分类**（与 SETVIEW.uploadItems 的折叠口径一致）
    const first = it && it.__set ? (it.members[0] || {}) : (it || {});
    const cat = String(first.category || '').trim();
    let g = byCat[cat];
    if (!g) { g = byCat[cat] = { cat: cat, items: [], n: 0 }; groups.push(g); }
    g.items.push(it);
    g.n += it && it.__set ? (it.members || []).length : 1;   // 标题里的「N 本」按**书**数，不按卡片数
  });
  groups.sort(function (a, b) {
    if (!a.cat !== !b.cat) return a.cat ? -1 : 1;            // 未分类永远最后
    // 与左栏**同一个排法**（core.js 的 catList：本数多的在前，同数按名字）——
    // 两边顺序不一样的话，点左栏第 2 个分类却滚到页面第 4 组，看着就像坏了。
    return (b.n - a.n) || a.cat.localeCompare(b.cat, 'zh');
  });

  groups.forEach(function (g) {
    const wrap = document.createElement('div');
    wrap.className = 'bookgrp';
    wrap.dataset.cat = g.cat;                                // 左栏点分类 → 滚到这里
    const head = document.createElement('div');
    head.className = 'bookgrphead';
    const rawCatColor = String(catColorOf(g.cat) || '').trim();
    const safeCatColor = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(rawCatColor)
      || /^(?:rgb|hsl)a?\([\d.,\s%\/+-]+\)$/i.test(rawCatColor)
      || /^var\(--[a-z0-9-]+\)$/i.test(rawCatColor)
      ? rawCatColor : 'var(--accent)';
    head.innerHTML = (g.cat
        ? '<b class="catdot" style="background:' + escAttr(safeCatColor) + '"></b>' : '')
      + '<b>' + escText(g.cat || '未分类') + '</b>'
      + '<span>' + g.n + ' 本</span>';
    const grid = document.createElement('div');
    grid.className = 'bookgrid';
    g.items.forEach(function (it) {
      if (it && it.__set) {
        grid.appendChild(SETVIEW.setCard(it, { books: books, isDone: libComplete }));
      } else {
        grid.appendChild(bookCard(it));
      }
    });
    wrap.appendChild(head);
    wrap.appendChild(grid);
    box.appendChild(wrap);
  });

  syncRunEmpty();
  wireBookMarquee();          // 框选：每次重绘后挂一次（attach 内部按 dataset.mq 去重）
  if (typeof bookFixCnt === 'function') bookFixCnt(box);   /* R6FIX_218 */
  updateSelCount();
  /* R6FIX_218：首次渲染时库数据可能还没拉到（完成度与「库里还有没有」
     都要用它）—— 拉完再重绘一次，不轮询、不死循环。 */
  if (typeof r6LoadLib === 'function') {
    var _needLib = !Object.keys(_r6lib.byKey).length && !Object.keys(_r6lib.byTitle).length;
    if (_needLib) r6LoadLib(false, function () { renderBookList(); });
  }
}

/** 全选 / 全不选（上传页）。只作用于**当前看得见**的书（列表可能被分类筛过）。
 *
 *  这里以前是两处会出错的地方，加了分类筛选后都会真的踩到：
 *    ① 用 books[i] 按 DOM 顺序索引**全局数组** —— 一旦列表被过滤，
 *       勾上的就是"全局第 i 本"，也就是**别的分类的书**；
 *    ② 开头那句 selected.clear() 会把**别的分类已经勾好的静默清掉**。
 *  现在：可见的数组用来配对，且只增删可见的那些，其它分类的勾选原样保留。
 *
 * .9：DOM 里的卡片有两种（书 / 合集卡），不能再拿"可见数组的下标"去配 DOM 下标
 *  —— 那样加进合集的书会配错人。改成**按卡片自己的路径集合**操作：
 *  每张卡在 dataset 里就写清了自己代表哪几个 path，全选只照它做。
 *
 *：从 init.js 的 onclick 里抽出来，条上那颗按钮和 Ctrl+A 共用这一份。 */
function scanSelectAll() {
  const cells = $('bookList').querySelectorAll('.book');
  const pathsOf = el => String(el.dataset.setpath || el.dataset.path || '')
    .split('\n').filter(Boolean);
  let anyOff = false;
  cells.forEach(el => { if (!pathsOf(el).every(p => selected.has(p))) anyOff = true; });
  cells.forEach(el => {
    const paths = pathsOf(el);
    const cb = el.querySelector('input[type=checkbox]');
    if (cb) cb.checked = anyOff;
    paths.forEach(p => { if (anyOff) selected.add(p); else selected.delete(p); });
  });
  updateSelCount();
}

function updateSelCount() {
  const el = $('selCount');
  if (el) el.textContent = selected.size;
  syncBatchBar();
}

/** 上传页的批量条：**有勾选才浮现**。
 *
 *  「悬浮条永远不隐藏总会挡住最后一行，我认为进行勾选操作的时候再浮现吧」。
 * 以前它只要扫到书就常驻（.18 为了让"全选"有个落脚点），结果列表最后一行
 *  永远被它压着 —— 而绝大多数时候人只是翻列表，根本没勾东西。
 *
 *  ⚠ 全选现在不在条上了（条不出现就点不到），所以补了 Ctrl+A ——
 *    见 init.js 里那条 keydown，行为与漫画库的 Ctrl+A 一致（只作用于当前可见的卡）。
 */
function syncBatchBar() {
  const bar = $('batchBar');
  if (!bar) return;
  const on = selected.size > 0 && books.length > 0;
  const was = bar.style.display !== 'none';
  bar.style.display = on ? 'flex' : 'none';
  // 它的显隐会改变抽屉的可用高度（D 方案：抽屉底边停在它上沿）
  if (on !== was) {
    try { if (typeof window.syncDrawerLock === 'function') window.syncDrawerLock(); } catch (e) { }
  }
}

/*：`hideSelectedBooks` 删掉了。上传页的列表就是磁盘扫描结果，
   "从列表移除"没有可落的语义（忽略名单只管漫画），而真正的删除
   已经收敛到漫画的「删除…」（只移出 / 连文件一起删到回收站）。 */

/** 左栏点分类 → 滚到那一组（.24）。
 *  为什么不筛选了：分类已经挂到每组标题上，一页显示全部分类才看得出"分了组"；
 *  筛选只会把别的组抽走，那跟以前换页没区别。
 *  ⚠ 滚动容器是 `main`，**不是 window**（.stage 锁死高度、main 自己 overflow-y:auto）。
 * .24 写成 window.scrollTo，于是「全部」点了没反应 —— 报的就是这个。
 *  ⚠ 空名字 = 「全部」→ 回到顶部，而不是去找一个 data-cat="" 的分组（那是未分类）。 */
function scrollToScanCat(name) {
  const cat = String(name == null ? '' : name);
  const sc = document.querySelector('.stage > main') || document.querySelector('main');
  if (!cat) {
    if (sc) { try { sc.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { sc.scrollTop = 0; } }
    else { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); } }
    return;
  }
  const box = $('bookList');
  if (!box) return;
  let el = null;
  Array.prototype.forEach.call(box.querySelectorAll('.bookgrp'), function (g) {
    if (!el && g.dataset.cat === cat) el = g;
  });
  if (!el) {
    toast('「' + cat + '」这一组现在没在书单里（可能被搜索或「仅看未上传」筛掉了）', 3000);
    return;
  }
  /* 自己算偏移，不用 scrollIntoView：它可能连**横向**一起滚（main 一旦被横向滚走，
     整页会左移一截）；这里只动 scrollTop。
     分组条 2026-10-29 起不吸顶了（「这种玩意会跟着往下走懂了吗？」），
     所以**不再减它的高度** —— 减了会把标题顶出视口。 */
  if (sc) {
    const top = el.offsetTop - 6;
    try { sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' }); }
    catch (e) { sc.scrollTop = Math.max(0, top); }
  } else {
    try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { el.scrollIntoView(); }
  }
}

/* ---------------- 组成合集（.9） ----------------
   用户：「上传页就应该可以自行选择哪些漫画想以这种方式"合并"的」。
   入口：底部批量条（勾 2 本以上就会浮出来）+ 卡片右键菜单。
   卷序：默认按书名自然序（卷2 在 卷10 前面），之后可在右侧抽屉里拖拽调整。
   ⚠ 这里**不动任何书**：只写一条分组到 config.json 的 libSets。 */
async function makeSetFromSelection() {
  if (typeof LIBSET === 'undefined' || typeof SETVIEW === 'undefined') return;
  var paths = Array.from(selected);
  if (paths.length < 2) return toast('至少勾 2 本才构成一套');

  var keyTitle = {}, keys = [], selBooks = [];
  paths.forEach(function (p) {
    var b = (books || []).find(function (x) { return x.path === p; });
    if (!b) return;
    var k = SETVIEW.keyOf(b);
    if (!k) return;
    keyTitle[k] = b.title || b.name || k;
    keys.push(k); selBooks.push(b);
  });
  if (keys.length < 2) return toast('这几本还没拿到库标识，先重新扫描一次');

  var ordered = LIBSET.sortKeysByTitle(keys, function (k) { return keyTitle[k] || k; });
  var byKey = {};
  selBooks.forEach(function (b) { byKey[SETVIEW.keyOf(b)] = b; });
  var orderedBooks = ordered.map(function (k) { return byKey[k]; }).filter(Boolean);

  var set = await SETVIEW.composeDialog(ordered, orderedBooks);
  if (!set) return;
  selected.clear();
  updateSelCount();
  renderBookList();
  toast('已组成合集《' + set.name + '》· ' + set.keys.length + ' 卷（每卷仍各自上传）', 5000);
}

/* ---------------- 框选（.7）----------------
   用户："上传页无法长按左键框取想要的漫画"。
   在书单空白处按下拖一个矩形，框住的全选中；拖动中只改 DOM，
   松手才一次性写回 selected（逐格写会重绘整表，几十本会卡）。 */
function wireBookMarquee() {
  var box = $('bookList');
  if (!box || typeof MARQUEE === 'undefined') return;
  MARQUEE.attach(box, '.book', {
    isOn: function (el) {
      var cb = el.querySelector('input[type=checkbox]');
      return !!(cb && cb.checked);
    },
    /* 拖动中只改勾选框（这就是用户看得到的"选中"），不再自己加描边 */
    set: function (el, on) {
      var cb = el.querySelector('input[type=checkbox]');
      if (cb) cb.checked = on;
    },
    /* 松手一次性写回 selected。**只认拖动过程算出来的结果**（list），
       不再回头读 DOM —— 中途任何一次重绘都会让"读了 DOM 再写"对不上。
 .9：合集卡有多个 path（dataset.setpath 换行分隔），框到它要整组一起选中，
       否则会变成"框了合集却只勾了第一卷"。 */
    commit: function (list) {
      (list || []).forEach(function (it) {
        var raw = it.el.dataset.setpath || it.el.dataset.path || '';
        if (!raw) return;
        String(raw).split('\n').forEach(function (p) {
          if (!p) return;
          if (it.on) selected.add(p); else selected.delete(p);
        });
      });
      updateSelCount();
    },
  });
}

async function browseFolder() {
  // 桌面走系统对话框，安卓走系统选择器 —— 都在 pickFolder 里分派
  const picked = await pickFolder($('folder').value.trim());
  if (picked) {
    $('folder').value = picked;
    /* 漫画库这一页的「选择」不是选一本待上传的书，而是选库根目录：
       落盘 + 重扫，别让用户选完只看到上传页的 books 变了、库里还是 0 部。 */
    if (typeof currentTab === 'function' && currentTab() === 'lib') {
      await dockScan();
      return;
    }
    /* 动画库的「选择」也是换主目录，不是选一本书：落盘 animeRoot 后重扫。 */
    if (typeof currentTab === 'function' && currentTab() === 'anime') {
      await dockScan();
      return;
    }
    await rememberFolder(picked);
 /* ⚠ 删掉了"顺手把 mangaRoot 补成所选目录"那一段。
       本意是好的（新装机器上根目录多半空着），但后果是：用户挑的其实是一**本书**的
       目录，书库根目录就被悄悄改成了那本书；更狠的是在手机存储根上点「用这个文件夹」，
       整块存储都成了书库，几百个目录全被当成书 —— 的原话
       「直接把整个手机给算进去了」。
       根目录只由「漫画根目录」那一处改（设置页 / 向导），这里只提示，不动配置。 */
    if ($('mangaRoot') && !$('mangaRoot').value.trim()) {
      toast('提示：漫画主目录还没设，去设置页「漫画主目录」选一下（上传分类要用）', 6000);
    }
    toast('已选择文件夹');
    // 选完立刻列出来 —— 手机用户的预期是"选完就看到"，而不是再去找「扫描目录」
    await scan();
  }
}

/** 连续选多个文件夹 → 全部加进队列并开始（批量上传） */
/** 加入队列后**确保真的跑起来** —— 三步缺一不可。
 *
 *   /api/queue/start  → 让后台开始跑（queue.start()）
 *   /api/queue/resume → 清掉队列自己的「暂停」（光 start 不会自动继续）
 *   /api/resume       → 清掉「运行暂停」（上传页那个「继续」按钮调的就是它）
 *
 * 为什么单独抽出来：这五处入口原来各写一遍，写法还不一样 ——
 * 「加入队列并开始（N 本）」只调了 start，于是队列/运行处于暂停时点了**没反应**，
 * 用户得自己再按一次「继续」（历史 bug，实测踩到）。
 * paths 传了就 reset 这些路径；不传就是"把现有队列跑起来"。
 */
async function queueStartRun(paths) {
  /* 开跑就插旗：跑完（不管多快）pollQueue 那边都会重拉一次书架 ——
     不插的话"几秒就传完"的书会在第一次轮询前结束，卡片停在旧状态
     （「有概率成功一次但是要重启才能看见」）。 */
  queueArmRefresh();
  await post('/api/queue/start', (paths && paths.length) ? { paths } : {});
  await post('/api/queue/resume', {});
  await post('/api/resume', {});
}

/** 把若干**归档文件**（.zip/.cbz/.pdf）直接加进队列并开始 —— 拖拽入口的唯一实现。
 *
 * 为什么单独抽出来：index.html 与按钮的 title 一直写着"拖压缩包进窗口也能加入"，
 * 但 init.js 的 drop 处理只把路径填进输入框，没有任何入队代码 —— 拖了没反应，
 * 用户只会以为拖拽坏了。这里把它做成真的。
 *
 * 与「选压缩包/PDF」按钮走同一条链路（预检 → 入队 → 三步起跑），
 * 只是路径来自拖拽而不是系统对话框。
 */
async function queueArchivePaths(paths) {
  let list = (paths || []).filter(Boolean);
  if (!list.length) return;
  try {
    await preflightArchive(list);
 // 重传保护（.8）：线上已齐的先问一句，不然会在频道里多出一份
    if (typeof reupGuard === 'function') { list = await reupGuard(list); if (!list || !list.length) return; }
    const res = await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
      paths: list,
    });
    const names = list.map(p => p.split(/[\\/]/).pop()).join('、');
    toast(res.added ? ('已加入 ' + res.added + ' 个归档：' + names + '，开始处理…')
                    : ('这些已经在队列里了：' + names + '，这就把它跑起来…'), 5000);
    await queueStartRun(list);
    await scan();
    pollQueue();
  } catch (e) {
    toast('加入失败：' + ((e && e.message) || e), 6000);
  }
}

/** 拖进来的文件夹已经复制进库了，这里把它们加进**上传队列**（默认不自动开始）。
 *
 * .5：以前拖入只入库、不上传，用户以为"拖进来就能传"—— 确实该能。
 *  为什么不复用 queueArchivePaths：那条路是给 zip/pdf 的（先做归档预检，加完
 *  立刻开跑）。文件夹没有归档可预检；而且"真往频道传图"必须用户自己点开始
 *  （方案 D3：拖错文件夹就真传上去了，撤不回来）。
 *
 *  ⚠ 默认 autoStart=false。要改成拖完就跑，把这里或调用方的 autoStart 传 true
 *    —— 但那等于给一个不可撤销的动作上了手滑开关，先别。
 */
async function queueAddFolders(paths, opts) {
  opts = opts || {};
  let list = (paths || []).filter(Boolean);
  if (!list.length) return;
  try {
    // 重传保护：线上已经齐全的先问一句（和 zip/pdf 那条路同一套判断）
    if (typeof reupGuard === 'function') { list = await reupGuard(list); if (!list || !list.length) return; }
    const res = await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
      paths: list,
    });
    toast(res.added
      ? ('已加入上传队列 ' + res.added + ' 本，去「上传」页点开始')
      : '这些书已经在队列里了，去「上传」页点开始', 6500);
    if (typeof addExternalBooks === 'function') addExternalBooks(list);
    if (opts.autoStart) { try { await queueStartRun(list); } catch (e) { } }
    if (typeof pollQueue === 'function') {
      if (!queueTimer) queueTimer = setInterval(pollQueue, 1200);
      pollQueue();
    }
    try { await scan(); } catch (e) { }
  } catch (e) {
    toast('加入上传队列失败：' + ((e && e.message) || e), 6000);
  }
}

/** 把「书单外」的目录补进上传页书单（.10）
 *
 *  背景：「选文件夹批量加入能不能直接加入非已选定目录的
 *  漫画而不出问题？」—— 能，后端只认路径，跨盘也不管。但有两个副作用：
 *    · 加完书单里看不见它们（它们不在当前扫描结果里），进度只能去队列抽屉看；
 *    · 没有分类（分类是从 <mangaRoot>\<分类>\<书名> 推的）。
 *  这里解决第一条：用 /api/scan-one 把每本的张数取回来，标 external 挂到 books 末尾。
 *  ⚠ 只影响**本次显示**：不写任何索引，重扫一次就清掉（它本来就不在扫描目录下）。
 *  ⚠ 这是"锦上添花"，任何一本取不到元数据都不能阻断入队 —— 调用方故意不 await。 */
async function addExternalBooks(paths) {
  var list = paths || [];
  var added = 0, failed = 0;
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    if (!p) continue;
    var exists = (books || []).some(function (x) { return x.path === p; });
    if (exists) continue;                       // 已经在书单里（比如本来就在扫描目录下）
    var name = String(p).split(/[\\/]/).filter(Boolean).pop() || p;
    var meta = null;
    try { meta = await post('/api/scan-one', { path: p }); } catch (e) { meta = null; }
    var ok = !!(meta && meta.ok);
    if (!ok) failed++;
    books.push({
      name: name, title: name, path: p, folder: p,
      count: (ok && Number(meta.count)) || 0,
      images: (ok && Number(meta.count)) || 0,
      uploaded: 0, category: '', localExists: true, external: true,
    });
    added++;
  }
  if (added) {
    /* 分类筛选正开着的话，这些书（category='')会被 catFilter 滤掉 —— 先切回「全部」，
       否则界面看到的是"提示说补进去了，书单里没有"。 */
    if (scanCategory) {
      scanCategory = '';
      if (typeof renderScanCats === 'function') renderScanCats();
    }
    renderBookList();
    toast('已把这 ' + added + ' 本补进书单（带「书单外」标）；重扫目录会清掉它们'
      + (failed ? ('。其中 ' + failed + ' 本没取到张数，进度请去队列里看') : ''),
      6500);
  }
  return { added: added, failed: failed };
}

/** 「批量添加」的选择框（.12）
 *
 *   看完第一版就说：「这个框太丑太小了」—— 说的是 appChoose 那个
 *  560px 宽的框里只有一行小字 + 三个挤在右下角的小按钮（而且弹窗底色同样被
 *  --glass-alpha 洗成了半透明，字压在书卡上）。
 *  这里不再借 appChoose：卡片竖排、整块可点、标题 + 说明两级，取消单独沉底。 */
function chooseAddKind() {
  return new Promise(function (resolve) {
    var wrap = document.createElement('div');
    wrap.className = 'modal addkind';
    wrap.innerHTML =
      '<div class="modalbox" style="width:min(500px,92vw)">'
      + '<div class="mhead"><b>批量添加到队列</b></div>'
      + '<div class="mbody">'
      + '<p class="akhint">系统选择器一次只能选一种类型，先选这次要加什么。</p>'
      + '<button class="akcard" data-v="dir" type="button">'
      + '<b>选文件夹…</b><span>连续选多个目录，每个目录展开成一本</span>'
      + '</button>'
      + '<button class="akcard" data-v="file" type="button">'
      + '<b>选压缩包 / PDF…</b><span>zip · rar · tar · pdf，原样进队列</span>'
      + '</button>'
      + '</div>'
      + '<div class="mfoot"><button class="ghost" data-v="cancel" type="button">取消</button></div>'
      + '</div>';

    var done = false;
    function close(v) {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      MHMOTION.leave(wrap);
      resolve(v);
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); close('cancel'); }
    }
    wrap.querySelectorAll('[data-v]').forEach(function (el) {
      el.onclick = function () { close(el.dataset.v); };
    });
    wrap.onclick = function (e) { if (e.target === wrap) close('cancel'); };
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
  });
}

/** 「批量添加」—— 抽屉里唯一的入口（.11）
 *
 * 看完 .10后原话：「选压缩包不是说功能并入上面那个吗，
 *  而且改名，你没做好」。上一版把两条并列摆着，看起来还是两件事；现在只有一条，
 *  名字改成「批量添加…」，点开再问一次类型。
 *
 *  ⚠ 为什么点开还要再选一次（这一步省不掉）：
 *     Windows 的系统选择器一次只认一种类型 —— FOS_PICKFOLDERS 下文件根本点不了；
 *     后端 /api/browse 也只有「文件夹」和「文件」两种对话框，没有混选这种模式。
 *     所以**入口**能合成一个，**这一次类型选择**没法省。 */
async function addAny() {
  var pick = await chooseAddKind();
  if (pick === 'dir') return pickMultiFolders();
  if (pick === 'file') return pickArchiveFiles();
}

async function pickMultiFolders() {
  try {
    toast('请在弹窗里选文件夹，可连续选多个，点取消结束');
    const r = await post('/api/browse', { initial: $('folder').value.trim(), multi: true });
    let paths = (r && r.paths) || [];
    if (!paths.length) { toast('没有选择文件夹'); return; }
    // 记住最后一个（下次打开填回）—— 放在守卫之前，取消了也照样记住
    await rememberFolder(paths[paths.length - 1]);
 // 重传保护（.8）
    if (typeof reupGuard === 'function') { paths = await reupGuard(paths); if (!paths || !paths.length) return; }
    const res = await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''),
      paths,
    });
    // 已经在队列里也要把它跑起来 —— 以前这里直接 return，点了没反应。
    toast(res.added ? ('已加入 ' + res.added + ' 本，开始处理…')
                    : '这些文件夹已经在队列里了，这就把队列跑起来…');
    await queueStartRun(paths);
    if (!queueTimer) queueTimer = setInterval(pollQueue, 1200);
    pollQueue();
 /* .10：入队之后再把它们补进书单。**故意不 await** ——
       /api/scan-one 是一本一次请求，选二十个目录要好几秒，
       不能让"补显示"把"已经开始跑了"这件事拖住。 */
    addExternalBooks(paths);
  } catch (e) {
    toast('批量加入失败：' + e.message, 4500);
  }
}

/** 入队前的归档预检（**只警告、绝不阻断**）。
 *  「原样入库」要有一条「只存文件（不建页）」的频道；一条都没有时后端会拒，
 *  与其等它报错，不如先用人话讲清楚去哪儿配。
 *  PDF 还要看服务端有没有可用的 pdf 引擎（没有就只能拆成图集）。
 *  查不到状态（旧后端 / 网络失败）一律放行 —— 预检不能变成新的阻断点。 */
async function preflightArchive(paths) {
  var list = paths || [];
  if (!list.length) return;
  var pdfs = list.filter(function (p) { return /\.pdf$/i.test(String(p)); });
  var st = null;
  try { st = await api('/api/archive/status'); } catch (e) { return; }
  if (!st || st.error) return;
  var chans = st.filesChannels || [];
  if (st.archiveMode === 'raw' && !chans.length) {
    toast('原样入库需要一条「只存文件（不建页）」的频道 —— 现在一条都没有。'
      + '请到 设置 → 多仓库 加一条并把用途选成「只存文件」，'
      + '或者把归档上传方式改成「拆成图集」。', 10000);
  }
  // pdfEngine 明确为 false 才提示；字段缺失（undefined）= 旧后端不知道，不吓人。
  if (pdfs.length && st.pdfEngine === false) {
    toast('服务端没有可用的 PDF 引擎，' + pdfs.length
      + ' 个 PDF 拆不成图集 —— 请把归档上传方式改成「原样入库」。', 9000);
  }
}

/** F3 P4-F2：选**压缩包/PDF**（散装归档书）→ 原样入库进队列。
 *  与 pickMultiFolders 同一套路，差别只有两处：browse 带 files:true（弹文件选择框），
 *  以及入队前多一道 preflightArchive 预检（警告而已，不阻断）。
 *  挂到 window 是因为 index.html 的按钮由 onclick 属性调用（父 agent 加按钮）。 */
