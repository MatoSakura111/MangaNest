'use strict';

/* ---------------- 删除 / 移出：**唯一**入口（单本与批量共用） ----------------
 * 历史（.6， 报「离线书没有删除入口」）：当时后端没有任何
 * "删本地书"的路由，又不该擅自动盘上的文件（口径：「库里删除啊，本地肯定不会删」），
 * 于是单本「删除」用 showIf 把离线书整个藏起来、批量删除只给离线书写忽略名单 ——
 * 同一个动作两个入口、两套语义，用户根本猜不到会动什么。
 * 现在宿主给了 mh_recycle_path（进系统回收站，不是硬删），两条路合成一个二选一面板：
 * 两个按钮的**前半段完全一样**（移出库），差别只在要不要接着删文件。 */

var _libDelBusy = false;      // 一次只跑一轮（双击面板里的按钮不该删两遍）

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

  /** 公共前半段：把书从漫画库里移出去，盘上的文件一根汗毛都不动。
   *  · 离线书 / 登记书（diskOnly 或没有上传记录 id）→ 只能记进忽略名单，
   *    它们本来就没有可删的上传记录；
   *  · 有上传记录的 → POST /api/library/delete，**不发 revoke**（频道里的图不动，
   *    这是第31轮定的口径，别在这里补）。 */
  async function removeOnly(list) {
    var hid = [], rec = [], fail = 0, addedHidden = [], recDone = 0;
    list.forEach(function (b) {
      var m = libMeta(b);
 /* .1：上传页传进来的是**扫描条目**，没有 id —— 但它对应的上传记录
         可能还在索引里。用路径去书架反查一次，查得到就一起删；
         否则删完文件，顶部会一直挂着「N 处目录可能被移动」的对齐提示。 */
      var ref = (b.id == null && typeof LIB !== 'undefined' && LIB.byPath)
        ? LIB.byPath(m.path || m.folder) : b;
      if (ref && ref.id != null && !libMeta(ref).diskOnly) rec.push(ref);
      else hid.push(m.path || m.folder);
    });
    if (hid.length) {
      if (typeof MHIDDEN === 'undefined') fail += hid.length;
      else {
        var fresh = hid.filter(function (p) { return p && !MHIDDEN.has(p); });
        try { await MHIDDEN.add(hid); addedHidden = fresh; } catch (e) { fail += hid.length; }
      }
    }
    for (var i = 0; i < rec.length; i++) {
      try { await post('/api/library/delete', { id: rec[i].id }); recDone++; }
      catch (e) { fail++; }
      if (rec.length > 3) toast('正在移出 ' + (i + 1) + '/' + rec.length + ' …', 900);
    }
    return { fail: fail, addedHidden: addedHidden, recDone: recDone };
  }

  async function run(withFiles) {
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
    else msg += '（**文件一个都没动**，去「更多 ⋯」→「恢复已移除的书」能找回）';
    var bad = rmFail + fileFail;
    if (bad) msg += ' · 失败 ' + bad + ' 本';
    if (denied.length) {
      msg += ' · 《' + denied.slice(0, 2).join('》《') + '》'
        + (denied.length > 2 ? ('等 ' + denied.length + ' 本') : '') + '是分类/根目录，不能删';
    }
    /* 仅当全部是可逆屏蔽（未动磁盘文件且未删上传索引记录）时提供撤销。 */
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
          try { if (typeof RECYCLE !== 'undefined' && RECYCLE.syncBadge) RECYCLE.syncBadge(); } catch (e) { }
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
    title: '删除',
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
      + '<b>只移出漫画（屏蔽）</b>'
 /* .1：忽略名单现在**两页都生效**（上传页的 genFilterItems 也按它过滤），
         所以这句可以直说"哪一页都不再列"。旧文案只敢提漫画，是因为上传页当时
         根本不看 hiddenBooks —— 于是从上传页点"只移出"，刷新一下它又回来了。 */
      + '<span>文件一个都不动，只是不再列出来（漫画和上传页都会跳过它）；'
      + '「更多 ⋯」→「恢复已移除的书」能找回</span></button>'
      + '<button class="spitem" data-d="both" data-tipsub type="button"'
      + (canRecycle ? '' : ' disabled') + '>'
      + '<b>移出并删除本地文件（放进系统回收站）</b>'
 /*：「就是桌面上那个」是错的 —— 回收站里装的是
         所有被删的东西，桌面只是其中一个入口。删掉这半句，别替用户解释回收站在哪。 */
      + '<span>' + (canRecycle
        ? '先把书移出库，再把文件丢进 Windows 回收站，误删能还原'
        : '仅桌面程序可用') + '</span></button>'
      + '</div>'
      + '<p class="hint" style="margin:6px 0 0">'
      + '只影响本机：频道里已经上传的图一条都不动。'
      + (fromUpload ? '<br>从上传页进来也一样：动的就是同一本书，两页共用这份忽略名单。' : '')
      + '</p>',
    onMount: function (host) {
      host.querySelectorAll('[data-d]').forEach(function (btn) {
        if (btn.disabled) return;        // 浏览器预览里"删文件"这颗点不动
        btn.onclick = function () {
          btn.disabled = true;
          var p = run(btn.dataset.d === 'both');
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
  var items = [];           // {kind:'manga'|'anime', key, title, path}
  var picked = {};          // kind + '|' + key -> 1
  var bound = false;
  var animeCount = 0;

  function el(id) { return document.getElementById(id); }
  function baseName(p) { return String(p).split(/[\\/]/).filter(Boolean).pop() || String(p); }
  function kindLabel(k) { return k === 'anime' ? '动画' : '漫画'; }
  function keyOf(it) { return it.kind + '|' + it.key; }

  function syncSel() {
    var n = Object.keys(picked).length;
    var b = el('rcRestore');
    if (b) {
      b.textContent = n ? ('放回勾选的（' + n + '）') : '放回勾选的';
      b.disabled = !n;
    }
    var pg = el('rcPurge');
    if (pg) {
      pg.textContent = n ? ('彻底删除（' + n + '）') : '彻底删除';
      pg.disabled = !n;
    }
    var c = el('rcCount');
    if (c) {
      c.textContent = items.length
        ? (items.length + ' 项' + (n ? (' · 已勾选 ' + n + ' 项') : ''))
        : '';
    }
  }

  function paint() {
    var box = el('rcList');
    if (!box) return;
    box.innerHTML = items.map(function (it, i) {
      return '<div class="rcRow">'
        + '<label class="check chk"><input type="checkbox" data-k="' + i + '"'
        + (picked[keyOf(it)] ? ' checked' : '') + '><span></span></label>'
        + '<span class="rcTxt"><b>' + esc(it.title || baseName(it.path)) + '</b>'
        + '<i title="' + esc(it.path) + '">' + esc(it.path) + '</i></span>'
        + '<em class="rckind">' + kindLabel(it.kind) + '</em>'
        + '<button class="ghost small" type="button" data-one="' + i + '">放回</button>'
        + '<button class="ghost small rcdel" type="button" data-del="' + i + '">删除</button>'
        + '</div>';
    }).join('');
    var empty = el('rcEmpty');
    if (empty) empty.hidden = items.length > 0;
    var tip = el('rcTip');
    if (tip) tip.hidden = items.length === 0;
    syncSel();
  }

  async function doRestore(list) {
    list = (list || []).filter(Boolean);
    if (!list.length) return toast('没勾选任何一项');
    var manga = list.filter(function (x) { return x.kind === 'manga'; }).map(function (x) { return x.key; });
    var anime = list.filter(function (x) { return x.kind === 'anime'; }).map(function (x) { return x.key; });
    var restoredManga = [], restoredAnime = [];
    if (manga.length) {
      try { await MHIDDEN.forget(manga); restoredManga = manga.slice(); } catch (e) { }
    }
    for (var i = 0; i < anime.length; i++) {
      try {
        var rr = await post('/api/anime/block', { dir: anime[i], on: false });
        if (!rr || rr.ok !== false) restoredAnime.push(anime[i]);
      } catch (e) { }
    }
    var restoredN = restoredManga.length + restoredAnime.length;
    if (window.MHUNDO && restoredN) {
      MHUNDO.push({
        label: '已放回 ' + restoredN + ' 项',
        group: 'recycle-restore',
        count: restoredN,
        mergeLabel: function (c) { return '已放回 ' + c + ' 项'; },
        undo: async function () {
          if (restoredManga.length && typeof MHIDDEN !== 'undefined') {
            try { await MHIDDEN.add(restoredManga); } catch (e) { }
          }
          for (var j = 0; j < restoredAnime.length; j++) {
            try { await post('/api/anime/block', { dir: restoredAnime[j], on: true }); } catch (e) { }
          }
          syncBadge();
          render();
          try { loadLibrary(true); } catch (e) { }
          if (restoredAnime.length && typeof window.ANI_RELOAD === 'function') {
            try { window.ANI_RELOAD(); } catch (e) { }
          }
        }
      });
    } else {
      toast('已放回 ' + list.length + ' 项', 5000);
    }
    syncBadge();
    render();
    try { loadLibrary(true); } catch (e) { }
    if (anime.length && typeof window.ANI_RELOAD === 'function') {
      try { window.ANI_RELOAD(); } catch (e) { }
    }
  }

  /** 彻底删除：漫画走宿主 mh_recycle_path；动画走 /api/anime/purge。
   *
   *  动画目录不在宿主 mh_recycle_path 的保护白名单（只认 mangaRoot/sources），
   *  直接套用会被判 protected，所以必须按 kind 分流。
   */
  async function doPurge(list) {
    list = (list || []).filter(Boolean);
    if (!list.length) return toast('没勾选任何一项');
    var ok = await ask('把勾选的 <b>' + list.length + ' 项</b> 连同文件一起删掉？\n'
      + '文件会进**系统回收站**（还能从系统里还原），但库里这条记录就没了。');
    if (!ok) return;
    var bridge = (window.manganest && window.manganest.api) ? window.manganest.api : null;
    var gone = [], denied = [], failed = 0, why = '';
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (it.kind === 'anime') {
        var ra = null;
        try { ra = await post('/api/anime/purge', { dir: it.key }); } catch (e) { ra = { error: (e && e.message) || '' }; }
        if (ra && ra.ok) gone.push(it); else { failed++; why = why || (ra && ra.error) || ''; }
      } else {
        if (!bridge || typeof bridge.mh_recycle_path !== 'function') {
          return toast('删文件要有窗口宿主（当前是浏览器预览，做不到）', 4000);
        }
        var p = it.key, r = null;
        try { r = await bridge.mh_recycle_path(p); } catch (e) { r = null; }
        if (r && r.ok) gone.push(it);
        else if (r && (r.reason === 'missing' || r.reason === '路径不存在')) gone.push(it);   /* 幽灵记录，一起清掉 */
        else if (r && r.reason === 'protected') denied.push(baseName(p));
        else { failed++; why = why || (r && r.error) || ''; }
      }
      if (list.length > 3) toast('正在删除 ' + (i + 1) + '/' + list.length + ' …', 900);
    }
    var gm = gone.filter(function (x) { return x.kind === 'manga'; }).map(function (x) { return x.key; });
    if (gm.length) { try { await MHIDDEN.forget(gm); } catch (e) { } }
    var msg = gone.length
      ? '已删除 ' + gone.length + ' 项（在系统回收站里，可还原）'
      : '没有删除任何项';
    if (denied.length) msg += ' · ' + denied.slice(0, 2).join('、')
      + (denied.length > 2 ? ' 等 ' : ' ') + '是库根/分类目录，不能删';
    if (failed) msg += ' · 失败 ' + failed + ' 项' + (why ? '：' + why : '');
    toast(msg, 8000);
    syncBadge();
    render();
    try { loadLibrary(true); } catch (e) { }
    if (list.some(function (x) { return x.kind === 'anime'; }) && typeof window.ANI_RELOAD === 'function') {
      try { window.ANI_RELOAD(); } catch (e) { }
    }
  }

  function bind() {
    if (bound) return;
    bound = true;
    var box = el('rcList');
    if (box) {
      box.addEventListener('click', function (ev) {
        var one = ev.target && ev.target.closest && ev.target.closest('[data-one]');
        if (one) {
          ev.preventDefault();
          var it1 = items[Number(one.dataset.one)];
          if (it1) doRestore([it1]);
          return;
        }
        var del = ev.target && ev.target.closest && ev.target.closest('[data-del]');
        if (!del) return;
        ev.preventDefault();
        var it2 = items[Number(del.dataset.del)];
        if (it2) doPurge([it2]);
      });
      box.addEventListener('change', function (ev) {
        var t = ev.target;
        if (!t || !t.dataset || t.dataset.k == null) return;
        var it = items[Number(t.dataset.k)];
        if (!it) return;
        var k = keyOf(it);
        if (t.checked) picked[k] = 1; else delete picked[k];
        syncSel();
      });
    }
    var sa = el('rcSelAll');
    if (sa) sa.onclick = function () {
      var all = items.length > 0 && Object.keys(picked).length === items.length;
      picked = {};
      if (!all) items.forEach(function (it) { picked[keyOf(it)] = 1; });
      paint();
    };
    var all = el('rcAll');
    if (all) all.onclick = function () {
      if (!items.length) return toast('回收站是空的');
      doRestore(items.slice());
    };
    var r = el('rcRestore');
    if (r) r.onclick = function () {
      doRestore(items.filter(function (it) { return picked[keyOf(it)]; }));
    };
    var pg = el('rcPurge');
    if (pg) pg.onclick = function () {
      doPurge(items.filter(function (it) { return picked[keyOf(it)]; }));
    };
  }

  /** 进到这一页时渲染（core.js 的 nav 点击与 gotoTab 都会调）。 */
  function render() {
    if (typeof MHIDDEN === 'undefined') return;
    var box = el('rcList');
    if (!box) return;
    var go = function (cfg) {
      var c = (cfg && cfg.config) || cfg || {};
      var manga = MHIDDEN.list().map(function (p) {
        return { kind: 'manga', key: p, title: baseName(p), path: p };
      });
      var anime = ((c && c.animeBlocked) || []).map(function (p) {
        return { kind: 'anime', key: p, title: baseName(p), path: p };
      });
      items = manga.concat(anime);
      animeCount = anime.length;
      var keep = {};
      items.forEach(function (it) { if (picked[keyOf(it)]) keep[keyOf(it)] = 1; });
      picked = keep;
      bind();
      paint();
    };
    var cfgp = (window.MHCFG ? MHCFG.get() : api('/api/config')).catch(function () { return null; });
    var mhp = (!MHIDDEN.isLoaded() && MHIDDEN.load) ? MHIDDEN.load().catch(function () { }) : Promise.resolve();
    Promise.all([cfgp, mhp]).then(function (r) { go(r[0]); }).catch(function () { go(null); });
  }

  /** 左栏那颗页签上的数字（漫画隐藏书 + 动画已移出库的番目录）。 */
  function syncBadge() {
    var n = ((typeof MHIDDEN !== 'undefined' && MHIDDEN.count) ? MHIDDEN.count() : 0) + animeCount;
    var num = el('railRecycleN');
    if (num) num.textContent = String(n);
    var b = document.querySelector('nav button[data-tab="recycle"]');
    if (b) b.classList.toggle('has-any', n > 0);
    (window.MHCFG ? MHCFG.get() : api('/api/config')).then(function (d) {
      var c = (d && d.config) || {};
      animeCount = ((c && c.animeBlocked) || []).length;
      var n2 = ((typeof MHIDDEN !== 'undefined' && MHIDDEN.count) ? MHIDDEN.count() : 0) + animeCount;
      if (num) num.textContent = String(n2);
      if (b) b.classList.toggle('has-any', n2 > 0);
    }).catch(function () { });
  }

  return { render: render, syncBadge: syncBadge };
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
