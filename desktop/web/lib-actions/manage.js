'use strict';

/* ---------------- 删除 / 移出：**唯一**入口（单本与批量共用） ----------------
 * 历史（.6， 报「离线书没有删除入口」）：当时后端没有任何
 * "删本地书"的路由，又不该擅自动盘上的文件（口径：「库里删除啊，本地肯定不会删」），
 * 于是单本「删除」用 showIf 把离线书整个藏起来、批量删除只给离线书写忽略名单 ——
 * 同一个动作两个入口、两套语义，用户根本猜不到会动什么。
 * 现在宿主给了 mh_recycle_path（进系统回收站，不是硬删），两条路合成一个二选一面板：
 * 两个按钮的**前半段完全一样**（移出库），差别只在要不要接着删文件。 */

var _libDelBusy = false;      // 一次只跑一轮（双击面板里的按钮不该删两遍）
var _libCloudBusy = false;    // 云端后台删除任务进行中（独立于本地移出/删文件）

/** 删除面板（漫画库 / 上传页**共用同一个**，.1）。
 *
 *  「上传页的删除也是侧边栏啊…只是第一项换个说法罢了，
 *  因为操作的仅仅是在漫画库里的，所以充其量是屏蔽了不想要的漫画，保证刷新刷不出来罢了，
 *  这很难和漫画库区分吗？」—— 对，两页本来就不该是两套语义：不管从哪一页点删除，
 *  动的都是**同一本在漫画库里的书**。所以上传页也走这里，只有"删完顺带回哪"不同。
 *
 *  @param books 书对象数组（漫画库传书架条目；上传页传扫描条目或 {path} 兜底）
 *  @param opts  { from: 'upload' } 时收尾额外清上传页勾选并重画
 */
function libDeleteFlow(books, opts) {
  opts = opts || {};
  var fromUpload = (opts.from === 'upload');
  books = (books || []).filter(function (b) { return !!b; });
  if (!books.length) return toast('没有可删的书');
  if (_libDelBusy) return;
  if (typeof PANEL === 'undefined') return toast('面板没加载出来，刷新一下试试');

  var bridge = (window.manganest && window.manganest.api) ? window.manganest.api : null;
  var canRecycle = !!(bridge && typeof bridge.mh_recycle_path === 'function');

  /** 公共前半段：把书从书架移出 = 统一记入本机忽略名单 hiddenBooks。
      不删本地文件、不删上传账本、不动云端：以前对有上传记录的书只调
      /api/library/delete 删账本却不加忽略名单，结果扫描器把盘上的原文件夹
      当「未上传新书」扫回来，云同步又把账本以 cloud:/ 虚拟路径拉回书架。 */
  async function removeOnly(list) {
    var paths = [], fail = 0, addedHidden = [];
    list.forEach(function (b) {
      var m = libMeta(b);
      var p = m.path || m.folder;
      if (p && paths.indexOf(p) < 0) paths.push(p);
    });
    if (!paths.length) return { fail: list.length, addedHidden: [], recDone: 0 };
    if (typeof MHIDDEN === 'undefined') return { fail: paths.length, addedHidden: [], recDone: 0 };
    try {
      var fresh = paths.filter(function (p) { return !MHIDDEN.has(p); });
      await MHIDDEN.add(paths);
      addedHidden = fresh;
    } catch (e) { fail = paths.length; }
    return { fail: fail, addedHidden: addedHidden, recDone: 0 };
  }

  /* 第三项「从云端删除」：复用云端清单同一套 /api/cloud/delete 后台任务与判定，
     只删云端图片/对象与阅读页、清对应上传账本；本地漫画文件不动、不藏书架。 */
  var cloudItems = [], cloudSkip = 0;
  books.forEach(function (b) {
    var m = libMeta(b);
    var ref = (b.id == null && typeof LIB !== 'undefined' && LIB.byPath)
      ? (LIB.byPath(m.path || m.folder) || b) : b;
    var r = libMeta(ref);
    var uploaded = r.diskOnly === false
      || (r.diskOnly == null && (Number(r.uploaded) > 0 || !!r.url || !!r.fileId));
    if (ref && ref.id != null && uploaded) cloudItems.push(ref);
    else cloudSkip++;
  });
  var canCloud = cloudItems.length > 0;

  function pollCloudDelStatus(taskId, label) {
    return new Promise(function (resolve) {
      var netFails = 0, n = 0;
      var t = mhVisibleEvery(async function () {
        n++;
        try {
          var st = await api('/api/cloud/delete/status?id=' + encodeURIComponent(taskId));
          netFails = 0;
          if (st && !st.finished) {
            var d0 = Number(st.done) || 0, t0 = Number(st.total) || 0;
            toast('正在从云端删除' + (label ? ('《' + label + '》') : '') + (t0 ? ('：已处理 ' + d0 + '/' + t0) : '…') + '（本地文件不动）', 1600);
          }
          if (st && st.finished) { clearInterval(t); resolve(st); return; }
        } catch (e) {
          netFails++;
          if (netFails >= 5) {
            clearInterval(t);
            resolve({ success: false, finished: true, failed: 1, total: 1, errors: ['查询删除进度连续失败'] });
            return;
          }
        }
        if (n > 600) {
          clearInterval(t);
          resolve({ success: false, finished: true, failed: 1, total: 1, errors: ['云端删除超时未完成'] });
        }
      }, 1000);
    });
  }

  async function runCloud() {
    if (_libCloudBusy || !canCloud) return;
    var names = cloudItems.slice(0, 6).map(function (b) {
      var m = libMeta(b);
      var label = m.title || m.folder || m.path || '未命名';
      var st = m.storeLabel || m.store || '';
      return '\n· ' + String(label) + (st ? ('（' + st + '）') : '');
    }).join('');
    var more = cloudItems.length > 6 ? ('\n…还有 ' + (cloudItems.length - 6) + ' 本') : '';
    var skipTip = cloudSkip ? ('\n另有 ' + cloudSkip + ' 本还没上传到云端，已自动跳过。') : '';
    var msg = '从云端删掉这 ' + cloudItems.length + ' 本的上传内容？\n' + names + more
      + '\n\n频道里有消息 ID 的图 / 桶内图片对象会被真删（早期无消息 ID 的旧图删不掉会留在频道并如实提示），Telegraph 阅读页会改成占位说明。'
      + '\n本地漫画文件不动、不放进回收站。' + skipTip;
    var okC = false;
    try {
      if (typeof appConfirm === 'function') okC = await appConfirm(msg);
      else if (typeof ask === 'function') okC = await ask(msg);
    } catch (e) { okC = false; }
    if (!okC) return;

    _libCloudBusy = true;
    _libDelBusy = true;
    PANEL.close();
    toast('已开始从云端删除 ' + cloudItems.length + ' 本…（本地文件不动）', 4000);
    var oks = 0, fails = 0, firstDetail = '', totalGroups = 0;
    try {
      var groups = {};
      cloudItems.forEach(function (b) {
        var sk = String(b.store || 'main');
        if (!groups[sk]) groups[sk] = { store: sk, ids: [], titles: [] };
        groups[sk].ids.push(String(b.id));
        groups[sk].titles.push(b.title || '');
      });
      var gk = Object.keys(groups);
      totalGroups = gk.length;
      for (var i = 0; i < gk.length; i++) {
        var g = groups[gk[i]];
        var label = gk.length === 1 ? (g.titles.filter(Boolean).join('、') || '所选漫画') : (g.store + '（' + g.ids.length + ' 本）');
        var got = null;
        try { got = await post('/api/cloud/delete', { store: g.store, ids: g.ids, keys: [], background: true }); }
        catch (e) { got = { ok: false, error: (e && e.message) || String(e) }; }
        if (!got || got.ok === false) {
          fails++;
          firstDetail = firstDetail || ((got && got.error) || (got && got.errors && got.errors[0]) || '接口没回话');
          continue;
        }
        var st = got.taskId ? await pollCloudDelStatus(got.taskId, label) : got;
        var v = (typeof MHCLOUDLIST !== 'undefined' && MHCLOUDLIST.delVerdict)
          ? MHCLOUDLIST.delVerdict(label, st)
          : { ok: !!(st && st.success === true && !st.failed), detail: '' };
        if (v.ok) oks++;
        else { fails++; firstDetail = firstDetail || v.detail || ''; }
      }
    } finally {
      _libCloudBusy = false;
      _libDelBusy = false;
    }
    if (typeof SEL !== 'undefined' && SEL.clear) SEL.clear();
    if (typeof loadLibrary === 'function') loadLibrary(true);
    if (fromUpload) {
      try { if (typeof selected !== 'undefined' && selected) selected.clear(); } catch (e) { }
      try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
    }
    var summary = fails
      ? ('云端删除部分失败：成功 ' + oks + ' 组，失败 ' + fails + ' 组' + (firstDetail ? ('（' + firstDetail + '）') : '') + '；本地文件未动')
      : ('云端删除结束：成功 ' + oks + ' 组（共 ' + totalGroups + ' 组，本地文件未动）');
    toast(summary, fails ? 8000 : 6000);
  }

  async function run(withFiles) {
    /* 仅「移出书架」（不动磁盘文件）是可撤销的索引级操作：界面先移除，
       6 秒倒计时结束才写忽略名单；撤回即恢复书单。 */
    if (!withFiles && window.MHUNDO && typeof window.MHUNDO.defer === 'function') {
      PANEL.close();
      var snapBooks = (typeof LIB !== 'undefined' && LIB && LIB.books) ? LIB.books.slice() : null;
      var gonePaths = {};
      books.forEach(function (b) {
        var m = libMeta(b);
        var p = m.path || m.folder;
        if (p) gonePaths[p] = 1;
      });
      if (snapBooks && typeof LIB.setBooks === 'function') {
        LIB.setBooks(snapBooks.filter(function (b) {
          var m = libMeta(b);
          return !gonePaths[m.path || m.folder];
        }));
        SEL.clear();
        if (typeof renderLibrary === 'function') renderLibrary();
      }
      if (fromUpload) {
        try { if (typeof selected !== 'undefined' && selected) selected.clear(); } catch (e) { }
        try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
      }
      var names = books.slice(0, 2).map(function (b) {
        var m = libMeta(b);
        return m.title || String(m.path || m.folder || '').split(/[\\/]/).filter(Boolean).pop() || '';
      }).filter(Boolean);
      var deferMsg = (books.length === 1 && names[0])
        ? ('已移出《' + names[0] + '》')
        : ('已移出 ' + books.length + ' 本');
      window.MHUNDO.defer({
        msg: deferMsg,
        run: async function () {
          _libDelBusy = true;
          try {
            var rm = await removeOnly(books);
            SEL.clear();
            loadLibrary(true);
            if (fromUpload) {
              try { if (typeof selected !== 'undefined' && selected) selected.clear(); } catch (e) { }
              try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
            }
            try { if (typeof RECYCLE !== 'undefined' && RECYCLE.refresh) RECYCLE.refresh(); } catch (e) { }
            if (rm.fail) toast('已移出 ' + (books.length - rm.fail) + ' 本 · 失败 ' + rm.fail + ' 本', 6000);
          } finally {
            _libDelBusy = false;
          }
        },
        cancel: function () {
          if (snapBooks && typeof LIB.setBooks === 'function') {
            LIB.setBooks(snapBooks);
            if (typeof renderLibrary === 'function') renderLibrary();
          }
          if (fromUpload) {
            try { if (typeof selected !== 'undefined' && selected) selected.clear(); } catch (e) { }
            try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
          }
        }
      });
      return;
    }
    _libDelBusy = true;
    PANEL.close();
    var rm = await removeOnly(books);
    var rmFail = rm.fail;
    var moved = 0, fileFail = 0, denied = [];
    if (withFiles) {
      for (var i = 0; i < books.length; i++) {
        var m = libMeta(books[i]);
        var p = m.path || m.folder;
        if (!p) continue;
        try {
          var r = await bridge.mh_recycle_path(p);
          if (r && r.ok) moved++;
          else if (r && (r.reason === 'missing' || r.reason === '路径不存在')) moved++;
          else if (r && r.reason === 'protected') denied.push(m.title || p);
          else fileFail++;
        } catch (e) { fileFail++; }
        if (books.length > 3) toast('正在删文件 ' + (i + 1) + '/' + books.length + ' …', 900);
      }
    }
    SEL.clear();
    loadLibrary(true);
    /* 从上传页进来的：把那边的勾选和列表也刷新掉 —— 两页共用同一份忽略名单，
       删完还留着勾选、卡片还在原地，人以为没生效（ 的原话就是
       「保证刷新刷不出来罢了」）。 */
    if (fromUpload) {
      try { if (typeof selected !== 'undefined' && selected) selected.clear(); } catch (e) { }
      try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
    }
    /* 汇总一句话说完。#toast 只有一个节点，连发两次会互相盖掉，所以"分类/根目录
       不能删"直接写进同一句里 —— 这一步绝不能静默跳过：用户以为删了、回头发现
       那本还在，比报错更让人困惑。 */
    var msg = '已移出 ' + (books.length - rmFail) + ' 本';
    if (withFiles) msg += ' · 删除文件 ' + moved + ' 本';
    else msg += '（未删除本地文件与云端内容）';
    var bad = rmFail + fileFail;
    if (bad) msg += ' · 失败 ' + bad + ' 本';
    if (denied.length) {
      msg += ' · 《' + denied.slice(0, 2).join('》《') + '》'
        + (denied.length > 2 ? ('等 ' + denied.length + ' 本') : '') + '是分类/根目录，不能删';
    }
    /* 仅当全部是可逆移出（未动磁盘文件且未删上传索引记录）时提供撤销。 */
    var undoHidden = (!withFiles && !rm.recDone && rm.addedHidden && rm.addedHidden.length)
      ? rm.addedHidden.slice() : null;
    if (undoHidden && window.MHUNDO) {
      var undoMsg = '已移出 ' + (books.length - rmFail) + ' 本' + (bad ? (' · 失败 ' + bad + ' 本') : '');
      MHUNDO.push({
        label: undoMsg,
        group: 'lib-hide',
        count: undoHidden.length,
        mergeLabel: function (c) { return '已移出 ' + c + ' 本'; },
        undo: async function () {
          if (typeof MHIDDEN !== 'undefined' && MHIDDEN.forget) {
            await MHIDDEN.forget(undoHidden);
          }
          try { loadLibrary(true); } catch (e) { }
          try { if (typeof RECYCLE !== 'undefined' && RECYCLE.refresh) RECYCLE.refresh(); } catch (e) { }
          if (fromUpload) {
            try { if (typeof renderBookList === 'function') renderBookList(); } catch (e) { }
          }
        }
      });
    } else {
      toast(msg, 7000);
    }
    _libDelBusy = false;
  }

  PANEL.open('libdel', {
    title: '移出 / 删除',
    badge: books.length > 1 ? ('已选 ' + books.length + ' 部') : '',
    html:
 /* .1：把"这一下会动到哪几本"写在最上面。
         「为什么把试验文件删了…哪怕勾选了，为什么会同时删除呢？」
         —— 书架划选很容易多带一本，而面板只写「已选 N 本」，数字对不上书名，
         事后根本查不出自己勾了谁。这里列出来，一眼就能对上。 */
      '<p class="hint" style="margin:0 0 6px">这一下会动到这 '
      + books.length + ' 本：<br><b>'
      + books.slice(0, 6).map(function (b) {
        var m = libMeta(b);
        return String(m.title || m.path || m.folder || '').split(/[\\/]/).filter(Boolean).pop() || '（未命名）';
      }).join('</b>、<b>')
      + '</b>' + (books.length > 6 ? ('　等 ' + books.length + ' 本') : '')
      + '</p>'
      + '<div class="spgroup">'
      + '<button class="spitem" data-d="out" data-tipsub type="button">'
      + '<b>移出书架</b>'
      + '<span>不删漫画文件，云端内容也不动</span></button>'
      + '<button class="spitem" data-d="both" data-tipsub type="button"'
      + (canRecycle ? '' : ' disabled') + '>'
      + '<b>删除文件</b>'
 /*：「就是桌面上那个」是错的 —— 回收站里装的是
         所有被删的东西，桌面只是其中一个入口。删掉这半句，别替用户解释回收站在哪。 */
      + '<span>' + (canRecycle
        ? '本地文件放进 Windows 回收站，云端内容不动'
        : '仅桌面程序可用') + '</span></button>'
      + '<button class="spitem" data-d="cloud" data-tipsub type="button"'
      + (canCloud ? '' : ' disabled') + '>'
      + '<b>从云端删除</b>'
      + '<span>' + (canCloud
        ? (cloudSkip ? ('删云端已传图片与阅读页，本地文件不动（跳过 ' + cloudSkip + ' 本未上传）') : '删云端已传图片与阅读页，本地漫画文件不动')
        : '所选的书还没上传到云端') + '</span></button>'
      + '</div>',
    onMount: function (host) {
      host.querySelectorAll('[data-d]').forEach(function (btn) {
        if (btn.disabled) return;        // 浏览器预览里"删文件"这颗点不动
        btn.onclick = function () {
          btn.disabled = true;
          var p = (btn.dataset.d === 'cloud') ? runCloud() : run(btn.dataset.d === 'both');
          if (p && p.catch) p.catch(function (e) {
            _libDelBusy = false;
            toast('删除失败：' + ((e && e.message) || e), 5000);
          });
        };
      });
    }
  });
}

/* ============================ 回收站（独立一页） ============================
    三次迭代后的定案：
     ·「此处是否未免位置太不够用了。作为回收站，我认为直接单开一页就成」
     ·「双栏」
     ·「置顶在侧边栏的上面，换位置懂吗」→ 先做成左栏顶部入口 + 叠层
     · 最后：「还不如单开一页呢，我还以为包含在漫画里…单开吧」
   → 现在是**真正的页签**：左栏「工作台」里漫画下面那一项，`#tab-recycle` 整页，
     不是盖在漫画上的层。条目多就往下翻（页面自己滚），这正是它要独立成页的原因。

   ⚠ 书名只能取路径末段：这些书正是被过滤掉的那批，书架里没有它们的对象，拿不到标题。
     所以路径也一起显示（末尾可见），别只给个末段让人猜。
   ============================================================================ */
var RECYCLE = (function () {
  /* 统一回收站：漫画「移出库」的书 + 动画「从库里移除」的番目录。
     两类都只摘索引、盘上文件不动，所以恢复就是回写索引，不搬文件。 */
  var items = [];                         // 全量条目（来自 GET /api/recycle）
  var counts = { total: 0, anime: 0, manga: 0, online: 0, lost: 0 };
  var picked = {};                        // id -> 1
  var state = { q: '', kind: 'all' };     // 搜索词 / 类型筛选
  var bound = false;
  var active = false;                     // 回收站页当前是否激活（离开页由 leave 置 false）
  var bodyMarked = false;                 // 是否由本页给 body 加过 has-selbar
  var rcMq = null;                        // MARQUEE attach 句柄
  var mqPending = new Map();              // 拖动预览待落盘 id -> on
  var mqPendT = 0;
  var lastAt = 0;                         // 上次 refresh 拉取的时间戳（ms）
  var lastPromise = null;                 // 2 秒节流窗口内复用的 Promise

  var THROTTLE_MS = 2000;
  var REASON_LABEL = {
    hidden: '移出书架',
    block: '移出动画库',
    online_keep: '仅移出在线源',
    removed: '移出'
  };

  function el(id) { return document.getElementById(id); }
  function baseName(p) { return String(p).split(/[\\/]/).filter(Boolean).pop() || String(p); }
  function kindOf(it) { return (it && it.kind) ? it.kind : 'manga'; }
  function kindLabel(k) { return k === 'anime' ? '动画' : (k === 'online' ? '在线源' : '漫画'); }
  function idOf(it) { return String(it && it.id != null ? it.id : ''); }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /* 字节数说人话；0 或非数字返回空串（不占位）。 */
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n <= 0) return '';
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  /* deletedAt 是 Unix 秒：同年只给 MM-DD HH:mm，跨年补全 YYYY-MM-DD。 */
  function fmtTime(sec) {
    var s = Number(sec) || 0;
    if (s <= 0) return '';
    var d = new Date(s * 1000);
    if (isNaN(d.getTime())) return '';
    var md = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    if (d.getFullYear() === new Date().getFullYear()) {
      return md + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    return d.getFullYear() + '-' + md;
  }

  function findById(id) {
    id = String(id);
    for (var i = 0; i < items.length; i++) { if (idOf(items[i]) === id) return items[i]; }
    return null;
  }

  /* 当前搜索 + 类型筛选后的可见列表（纯前端，不重发请求）。 */
  function visible() {
    var q = String(state.q || '').trim().toLowerCase();
    return items.filter(function (it) {
      if (state.kind === 'lost') { if (!it.lost) return false; }
      else if (state.kind !== 'all') { if (kindOf(it) !== state.kind) return false; }
      if (q) {
        var hay = (String(it.title || '') + ' ' + String(it.path || '')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function pickedList() {
    return items.filter(function (it) { return picked[idOf(it)]; });
  }

  function setBodySel(on) {
    var body = document.body;
    if (!body || !body.classList) return;
    if (on) {
      if (!bodyMarked) {
        body.classList.add('has-selbar');
        body.classList.add('rc-dock-on');
        bodyMarked = true;
      }
    } else if (bodyMarked) {
      body.classList.remove('has-selbar');
      body.classList.remove('rc-dock-on');
      bodyMarked = false;
    }
  }

  function showDock(show) {
    var dock = el('rcBatchActs');
    if (!dock) return;
    if (typeof window.dockSetShown === 'function') {
      try { window.dockSetShown(dock, !!show); return; } catch (e) { }
    }
    dock.hidden = !show;
  }

  function syncSeg() {
    var seg = el('rcFilters');
    if (!seg || !window.SEG || typeof window.SEG.sync !== 'function') return;
    try { window.SEG.sync(seg); } catch (e) { }
  }

  function syncSel() {
    var nSel = pickedList().length;
    var b = el('rcRestore');
    if (b) { b.textContent = '放回'; b.disabled = !nSel; }
    var ds = el('rcDismiss');
    if (ds) { ds.textContent = '删除卡片'; ds.disabled = !nSel; }
    var pg = el('rcPurge');
    if (pg) { pg.textContent = '彻底删除'; pg.disabled = !nSel; }
    var sn = el('rcSelN');
    if (sn) sn.textContent = String(nSel);

    var vis = visible();
    var total = Number(counts.total) || items.length;
    var c = el('rcCount');
    if (c) {
      c.textContent = (state.q || state.kind !== 'all')
        ? ('筛选 ' + vis.length + ' / 共 ' + total + ' 项')
        : ('共 ' + total + ' 项');
    }

    var sa = el('rcSelAll');
    if (sa) {
      var allSel = vis.length > 0 && vis.every(function (it) { return picked[idOf(it)]; });
      sa.textContent = allSel ? '全不选' : '全选';
    }

    var cl = el('rcClearLost');
    if (cl) {
      var lost = Number(counts.lost) || 0;
      cl.hidden = lost <= 0;
      cl.textContent = lost > 0 ? ('清理失效 ' + lost) : '清理失效';
    }

    var dockShow = active && nSel > 0;
    showDock(dockShow);
    setBodySel(dockShow);
  }

  function wireCovers(box) {
    if (!box || typeof box.querySelectorAll !== 'function') return;
    var imgs = box.querySelectorAll('.librthumb img');
    if (!imgs || !imgs.length) return;
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      if (img && typeof img.addEventListener === 'function') {
        img.addEventListener('error', function () {
          try { this.style.display = 'none'; } catch (e) { }
        });
      }
    }
  }

  function metaHtmlOf(it) {
    var k = kindOf(it);
    var bits = [];
    bits.push('<span class="tag">' + esc(kindLabel(k)) + '</span>');
    var cnt = Number(it.count) || 0;
    if (cnt > 0) bits.push('<span class="tag">' + cnt + (k === 'anime' ? ' 集' : ' 项') + '</span>');
    var sz = fmtSize(it.bytes);
    if (sz) bits.push('<span class="tag">' + esc(sz) + '</span>');
    var tm = fmtTime(it.deletedAt);
    if (tm) bits.push('<span class="tag">' + esc(tm) + '</span>');
    if (it.lost) {
      bits.push('<span class="rc-lost">文件已不在原位</span>');
    } else {
      var rk = String(it.reason || '').trim();
      if (Object.prototype.hasOwnProperty.call(REASON_LABEL, rk)) {
        bits.push('<span class="tag">' + esc(REASON_LABEL[rk]) + '</span>');
      }
    }
    return bits.join('');
  }

  function setEmptyText(empty, text) {
    if (!empty) return;
    var b = (typeof empty.querySelector === 'function') ? empty.querySelector('b') : null;
    if (b) b.textContent = text;
  }

  function paint() {
    var box = el('rcList');
    if (!box) return;
    var vis = visible();
    var html = vis.map(function (it) {
      var rawId = idOf(it);
      var id = esc(rawId);
      var on = picked[rawId] ? 1 : 0;
      var title = String(it.title || baseName(it.path) || '未命名');
      var titleEsc = esc(title);
      var pathEsc = esc(String(it.path || ''));
      var coverUrl = it.cover ? esc(coverThumbSrc(String(it.cover), LIB_W_RECYCLE)) : '';
      var thumb = it.cover
        ? ('<img src="' + coverUrl + '" alt="" loading="lazy" draggable="false">')
        : '<span class="thumbph"></span>';
      return '<div class="librow' + (on ? ' sel' : '') + '" data-rc-id="' + id + '" data-id="' + id + '">'
        + '<label class="check chk rowchk" title="选中这项"><input type="checkbox" data-rc-pick="' + id + '"' + (on ? ' checked' : '') + '><span></span></label>'
        + '<div class="librthumb">' + thumb + '</div>'
        + '<div class="librinfo"><div class="librline">'
        + '<div class="librtitle" data-notip="1" title="' + titleEsc + '">' + titleEsc + '</div>'
        + '<div class="librmeta">' + metaHtmlOf(it) + '</div>'
        + '</div><div class="rc-path" title="' + pathEsc + '">' + pathEsc + '</div></div>'
        + '<div class="libracts">'
        + '<button class="rowact pri" type="button" data-rc-act="restore" data-rc-id="' + id + '" title="放回书架">放回</button>'
        + '<button class="rowact" type="button" data-rc-act="dismiss" data-rc-id="' + id + '" title="只删除这张卡片，文件和下载任务保留">删除卡片</button>'
        + '<button class="rowact rcdel" type="button" data-rc-act="purge" data-rc-id="' + id + '" title="停掉下载任务并把目录移入 Windows 回收站">彻底删除</button>'
        + '</div></div>';
    }).join('');
    box.innerHTML = html;
    wireCovers(box);

    var empty = el('rcEmpty');
    if (empty) {
      if (!items.length) {
        empty.hidden = false;
        setEmptyText(empty, '回收站是空的 —— 漫画「只移出」、动画「从库里移除」的条目会出现在这里。');
      } else if (!vis.length) {
        empty.hidden = false;
        setEmptyText(empty, '没有匹配的条目，换个关键词或筛选条件试试。');
      } else {
        empty.hidden = true;
      }
    }
    syncSel();
  }

  /* 放回：POST /api/recycle {action:'restore'}。后端已原子同步 Store / animeBlocked，
     这里只需重拉列表 + 刷新书库与动画列表即可让剧集/封面立即出现。 */
  async function doRestore(list) {
    list = (list || []).filter(Boolean);
    if (!list.length) return toast('没勾选任何一项');
    var ids = list.map(idOf).filter(Boolean);
    if (!ids.length) return toast('没有可放回的项');
    var res = null;
    try { res = await post('/api/recycle', { action: 'restore', ids: ids }); }
    catch (e) { return toast('放回失败：' + ((e && e.message) || e), 5000); }
    var failed = (res && res.failed) || [];
    var failedIds = {};
    failed.forEach(function (f) { if (f && f.id != null) failedIds[String(f.id)] = 1; });
    ids.forEach(function (id) { if (!failedIds[id]) delete picked[id]; });
    var okN = ids.length - Object.keys(failedIds).length;
    toast('已放回 ' + okN + ' 项'
      + (failed.length ? (' · 失败 ' + failed.length + ' 项' + (failed[0] && failed[0].error ? ('（' + failed[0].error + '）') : '')) : ''));
    try { loadLibrary(true); } catch (e) { }
    if (typeof window.ANI_RELOAD === 'function') { try { window.ANI_RELOAD(); } catch (e) { } }
    await refreshAfterOp();
  }

  /* 删除卡片：只从书架与回收站移除卡片记录，磁盘文件与下载任务保留。
     先二次确认，再 POST /api/recycle {action:'dismiss'}。 */
  async function doDismiss(list) {
    list = (list || []).filter(Boolean);
    if (!list.length) return toast('没勾选任何一项');
    var ids = list.map(idOf).filter(Boolean);
    if (!ids.length) return;
    var ok = false;
    var title = String(list[0].title || '').trim();
    var msg = (list.length === 1 && title)
      ? ('删除《' + title + '》这张卡片？\n· 卡片从书架和回收站一起移除\n· 磁盘上的文件和下载任务全部保留，不会删除')
      : ('删除 ' + list.length + ' 张卡片？\n· 卡片从书架和回收站一起移除\n· 磁盘上的文件和下载任务全部保留，不会删除');
    try {
      if (typeof ask === 'function') ok = await ask(msg);
      else if (typeof appConfirm === 'function') ok = await appConfirm(msg);
    } catch (e) { ok = false; }
    if (!ok) return;
    var res = null;
    try { res = await post('/api/recycle', { action: 'dismiss', ids: ids }); }
    catch (e) { return toast('删除卡片失败：' + ((e && e.message) || e), 5000); }
    if (res && res.ok === false) {
      return toast('删除卡片失败：' + ((res && res.error) || '后端未处理'), 5000);
    }
    var failed = (res && res.failed) || [];
    var failedIds = {};
    failed.forEach(function (f) { if (f && f.id != null) failedIds[String(f.id)] = 1; });
    ids.forEach(function (id) { if (!failedIds[id]) delete picked[id]; });
    var okN = ids.length - Object.keys(failedIds).length;
    var doneN = (res && Array.isArray(res.done)) ? res.done.length : Number(res && res.doneCount);
    var shownN = (doneN > 0) ? doneN : okN;
    var doneMsg = '已删除卡片（文件已保留）：' + shownN + ' 张';
    if (failed.length) {
      doneMsg += ' · 失败 ' + failed.length + ' 项' + (failed[0] && failed[0].error ? ('（' + failed[0].error + '）') : '');
      toast(doneMsg, 5000);
    } else {
      toast(doneMsg);
    }
    try { loadLibrary(true); } catch (e) { }
    if (typeof window.ANI_RELOAD === 'function') { try { window.ANI_RELOAD(); } catch (e) { } }
    await refreshAfterOp();
  }

  /* 彻底删除：先二次确认，再 POST /api/recycle {action:'purge'}。
     后端对库内本地文件调 anime_purge 移入 Windows 系统回收站；在线/失效项只删记录。 */
  async function doPurge(list) {
    list = (list || []).filter(Boolean);
    if (!list.length) return toast('没勾选任何一项');
    var ok = false;
    var msg = '彻底删除选中的 ' + list.length + ' 项？\n'
      + '本地目录将移入 Windows 回收站（可在系统回收站还原），并停掉相关下载任务；在线/失效记录仅移除卡片记录。';
    try {
      if (typeof ask === 'function') ok = await ask(msg, { danger: true });
      else if (typeof appConfirm === 'function') ok = await appConfirm(msg, { danger: true });
    } catch (e) { ok = false; }
    if (!ok) return;
    var ids = list.map(idOf).filter(Boolean);
    if (!ids.length) return;
    var res = null;
    try { res = await post('/api/recycle', { action: 'purge', ids: ids }); }
    catch (e) { return toast('删除失败：' + ((e && e.message) || e), 5000); }
    var failed = (res && res.failed) || [];
    var failedIds = {};
    failed.forEach(function (f) { if (f && f.id != null) failedIds[String(f.id)] = 1; });
    ids.forEach(function (id) { if (!failedIds[id]) delete picked[id]; });
    var okN = ids.length - Object.keys(failedIds).length;
    toast('已处理 ' + okN + ' 项'
      + (failed.length ? (' · 失败 ' + failed.length + ' 项' + (failed[0] && failed[0].error ? ('（' + failed[0].error + '）') : '')) : ''));
    try { loadLibrary(true); } catch (e) { }
    if (typeof window.ANI_RELOAD === 'function') { try { window.ANI_RELOAD(); } catch (e) { } }
    await refreshAfterOp();
  }

  /* 清理所有 lost 失效记录（无需吓人的二次确认，直接清）。 */
  async function doClearLost() {
    var res = null;
    try { res = await post('/api/recycle', { action: 'clear_lost' }); }
    catch (e) { return toast('清理失败：' + ((e && e.message) || e), 5000); }
    var removed = Number(res && res.removedCount) || 0;
    Object.keys(picked).forEach(function (id) { var it = findById(id); if (it && it.lost) delete picked[id]; });
    toast('已清理 ' + removed + ' 项失效记录');
    try { loadLibrary(true); } catch (e) { }
    await refreshAfterOp();
  }

  function flushMqPreview() {
    mqPendT = 0;
    mqPending.forEach(function (on, id) {
      if (on) picked[id] = 1; else delete picked[id];
    });
    mqPending.clear();
    syncSel();
  }

  function wireRcMarquee() {
    /* 监听整个 #tab-recycle（头部 + 列表），头部空白/标题与行内文字都能起笔框选；
       输入框/按钮由 MARQUEE.onDown 的交互控件门禁放行，照常交互。 */
    var box = el('tab-recycle') || el('rcList');
    if (!box || !window.MARQUEE || typeof window.MARQUEE.attach !== 'function') return;
    if (box.dataset && box.dataset.mq) return; // 当前盒已挂载，MARQUEE 幂等，无需重挂泄漏监听器
    rcMq = window.MARQUEE.attach(box, '.librow', {
      isOn: function (row) { return row.classList.contains('sel'); },
      set: function (row, on) {
        row.classList.toggle('sel', on);
        var cb = row.querySelector('input[data-rc-pick]');
        if (cb) cb.checked = on;
        var id = row.getAttribute('data-rc-id');
        if (!id) return;
        mqPending.set(id, on);
        if (!mqPendT) mqPendT = setTimeout(flushMqPreview, 90);
      },
      commit: function (list) {
        if (mqPendT) { clearTimeout(mqPendT); mqPendT = 0; }
        mqPending.clear();
        (list || []).forEach(function (it) {
          var id = it.el.getAttribute('data-rc-id');
          if (!id) return;
          if (it.on) picked[id] = 1; else delete picked[id];
        });
        syncSel();
      }
    });
  }

  function clearPicked() {
    picked = {};
    var box = el('rcList');
    if (box && typeof box.querySelectorAll === 'function') {
      var rows = box.querySelectorAll('.librow[data-rc-id]');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        if (row && row.classList) row.classList.remove('sel');
        var cb = (row && typeof row.querySelector === 'function') ? row.querySelector('input[data-rc-pick]') : null;
        if (cb) cb.checked = false;
      }
    }
    syncSel();
  }

  function bind() {
    if (bound) return;
    bound = true;

    var box = el('rcList');
    if (box) {
      /* 事件委托：整张列表只绑一次 click/change，按 data-rc-* 分发，不在每行重复 bind。 */
      box.addEventListener('click', function (ev) {
        var t = ev.target;
        if (!t || typeof t.closest !== 'function') return;
        var act = t.closest('[data-rc-act]');
        if (act) {
          ev.preventDefault();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          var item = findById(act.getAttribute('data-rc-id'));
          if (!item) return;
          var a = act.getAttribute('data-rc-act');
          if (a === 'restore') doRestore([item]);
          else if (a === 'dismiss') doDismiss([item]);
          else if (a === 'purge') doPurge([item]);
          return;
        }
        if (t.closest('button,label,input,a')) return;
        var row = t.closest('.librow[data-rc-id]');
        if (!row) return;
        var rid = row.getAttribute('data-rc-id');
        if (!rid) return;
        if (picked[rid]) delete picked[rid]; else picked[rid] = 1;
        var on = !!picked[rid];
        if (row.classList) row.classList.toggle('sel', on);
        var cb = (typeof row.querySelector === 'function') ? row.querySelector('input[data-rc-pick]') : null;
        if (cb) cb.checked = on;
        syncSel();
      });
      box.addEventListener('change', function (ev) {
        var t = ev.target;
        if (!t || typeof t.getAttribute !== 'function') return;
        var pid = t.getAttribute('data-rc-pick');
        if (pid == null) return;
        if (t.checked) picked[pid] = 1; else delete picked[pid];
        var row = (typeof t.closest === 'function') ? t.closest('.librow[data-rc-id]') : null;
        if (row && row.classList) row.classList.toggle('sel', !!t.checked);
        syncSel();
      });
    }

    var search = el('rcSearch');
    if (search) {
      search.addEventListener('input', function () {
        state.q = String(search.value || '');
        paint();
      });
    }

    var filters = el('rcFilters');
    if (filters) {
      filters.addEventListener('click', function (ev) {
        var t = ev.target;
        if (!t || typeof t.closest !== 'function') return;
        var btn = t.closest('[data-rc-filter]');
        if (!btn) return;
        state.kind = btn.getAttribute('data-rc-filter') || 'all';
        var all = filters.querySelectorAll('[data-rc-filter]');
        for (var i = 0; i < all.length; i++) {
          if (all[i].classList) all[i].classList.toggle('on', all[i] === btn);
        }
        paint();
        syncSeg();
      });
    }

    var sa = el('rcSelAll');
    if (sa) sa.onclick = function () {
      var vis = visible();
      var allSel = vis.length > 0 && vis.every(function (it) { return picked[idOf(it)]; });
      vis.forEach(function (it) { var id = idOf(it); if (allSel) delete picked[id]; else picked[id] = 1; });
      paint();
    };

    var r = el('rcRestore');
    if (r) r.onclick = function () { doRestore(pickedList()); };

    var ds = el('rcDismiss');
    if (ds) ds.onclick = function () { doDismiss(pickedList()); };

    var pg = el('rcPurge');
    if (pg) pg.onclick = function () { doPurge(pickedList()); };

    var cs = el('rcClearSel');
    if (cs) cs.onclick = function () { clearPicked(); };

    var cl = el('rcClearLost');
    if (cl) cl.onclick = function () { doClearLost(); };
  }

  function recomputeCounts(list) {
    var c = { total: list.length, anime: 0, manga: 0, online: 0, lost: 0 };
    list.forEach(function (it) {
      var k = kindOf(it);
      if (c[k] != null) c[k]++;
      if (it.lost) c.lost++;
    });
    return c;
  }

  function applyData(d) {
    if (!d || !d.items) return;
    items = d.items.slice();
    counts = d.counts || recomputeCounts(items);
    var keep = {};
    items.forEach(function (it) { var id = idOf(it); if (picked[id]) keep[id] = 1; });
    picked = keep;
  }

  /* 拉取回收站数据。force=true 时忽略 2 秒节流缓存（render / 操作后强制刷新）。 */
  function load(force) {
    var now = Date.now();
    if (!force && lastPromise && (now - lastAt) < THROTTLE_MS) return lastPromise;
    lastAt = now;
    lastPromise = api('/api/recycle').then(function (d) {
      applyData(d);
      return d;
    }).catch(function () { return null; });
    return lastPromise;
  }

  function refreshAfterOp() {
    return load(true).then(function () { paint(); });
  }

  /** 进到这一页时渲染（core.js 的 nav 点击与 gotoTab 都会调）。强制拉最新数据。 */
  function render() {
    var box = el('rcList');
    if (!box) return;
    active = true;
    bind();
    wireRcMarquee();
    paint();                       // 先画缓存（若有），避免白屏
    syncSeg();
    load(true).then(function () { paint(); });
  }

  /** 回收站数据刷新：2 秒内重复调用复用同一 Promise，避免外部频繁轮询打爆接口（无 setInterval）；
   *  拉完数据若回收站列表已在 DOM 中则重画。 */
  function refresh() {
    load(false).then(function () { if (el('rcList')) paint(); });
  }

  /** 离开回收站页：断开框选监听、清回收站 dock 与 body 留白类，绝不残留浮动条。 */
  function leave() {
    active = false;
    if (mqPendT) { clearTimeout(mqPendT); mqPendT = 0; }
    mqPending.clear();
    if (rcMq && typeof rcMq.detach === 'function') {
      try { rcMq.detach(); } catch (e) { }
    }
    rcMq = null;
    var box = el('tab-recycle') || el('rcList');
    if (box && box.dataset) { try { delete box.dataset.mq; } catch (e) { } }
    setBodySel(false);
    var dock = el('rcBatchActs');
    if (dock) {
      if (dock.__dockExitT) { clearTimeout(dock.__dockExitT); dock.__dockExitT = 0; }
      if (dock.classList) {
        dock.classList.remove('dock-leaving');
        dock.classList.remove('dock-hold');
      }
      dock.hidden = true;
    }
  }

  return { render: render, refresh: refresh, leave: leave };
})();

/** 打开回收站 = 切到那一页（旧调用点还叫这个名字，保留它免得别处报错）。 */
function openRecycle() { try { gotoTab('recycle', { animate: true }); } catch (e) { } }

/* ============================ 批量动作 ============================ */
/** 上传页 dock 的「删除」（.1）。
 *
 *  ⚠ 它**不自己实现删除**，只是把"上传页的一批书"翻成 libDeleteFlow 认识的书对象，
 *  然后打开**同一个**删除侧边栏 —— 「上传页的删除也是侧边栏啊…
 *  这很难和漫画库区分吗？」。两页点删除动的就是同一本书，没理由两套语义。
 *
 *  唯一要补的一步：上传页的条目是**扫描结果**，可能没有 id / title，
 *  所以先在当前扫描结果里按路径找原对象，找不到再造一个最小条目（path 有就够删）。
 */
function openUploadDelete() {
  var paths = Array.from((typeof selected !== 'undefined' && selected) || []);
  if (!paths.length) return toast('先勾选要删的书');
  var norm = (typeof LIBPURE !== 'undefined' && LIBPURE.normPath)
    ? LIBPURE.normPath : function (x) { return String(x || '').toLowerCase(); };
  var pool = (typeof books !== 'undefined' && books) || [];
  var byKey = {};
  pool.forEach(function (b) {
    if (!b) return;
    var k = norm(b.path || b.folder);
    if (k && !byKey[k]) byKey[k] = b;
  });
  var list = paths.map(function (p) {
    var hit = byKey[norm(p)];
    if (hit) return hit;
    var s = String(p || '');
    var parts = s.split(/[\\/]/).filter(Boolean);
    return {
      path: s,
      folder: parts.slice(0, -1).join('\\'),
      title: parts.length ? parts[parts.length - 1] : s
    };
  });
  return libDeleteFlow(list, { from: 'upload' });
}

/* ---------------- 「更改分类」引导模式（.5） ----------------
    原话：「这个选项真tm反逻辑，我点了然后指引我去选不行？」
   以前没勾书时只弹一句「先在书架上勾几本，再回来点这里」—— 等于把活推回给用户：
   自己去找书架、勾完、再重新打开抽屉、再点同一个菜单项。四步变一步才对。

   现在的口径：点菜单项 =
     ① 已经勾了书 → 直接进分类对话框（不多插一层）；
     ② 没勾书 → 切回本机库 + 顶上出这条引导（实时计数），勾好点「继续」就进分类框。
   引导条**不是浮层**：它的活就是让你在书架上勾书，浮层会挡住书架本身。

   ⚠ 状态只住在这个对象里。计数与「继续」的可用性统一由
     lib-view.js::syncSelUI 调 sync() —— 勾选有六条路径（点封面 / 勾选框 / 划选 /
     Shift 连选 / 全选 / clear），各自去更新必然漏一条，然后按钮永远是灰的。
   ⚠ 退出不清勾选（continueFlow 还要用）；只有点「取消」才连勾选一起清 ——
     不然下次再点进来还带着上次的旧勾，用户会以为"它自己乱勾"。 */
