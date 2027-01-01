'use strict';

var RECATGUIDE = (function () {
  var on = false;
  var act = 'recat';
  var ACTS = {
    recat: { title: '选书改分类' },
    queue: { title: '选书加入队列' },
    movestore: { title: '选书转移仓库' }
  };

  function el() { return document.getElementById('recatGuide'); }

  function visibleCount() {
    try { return (typeof LIB !== 'undefined' && LIB.visible) ? LIB.visible().length : 0; }
    catch (e) { return 0; }
  }

  function hintText() {
    return visibleCount()
      ? '点封面勾选（再点一次取消，也能按住左键划选）；选好后点「继续」。'
      : '这个分类下没有书 —— 先切到「全部」或别的分类。';
  }

  function titleText() {
    return (ACTS[act] || ACTS.recat).title;
  }

  function build() {
    var box = el();
    if (!box) return;
    box.innerHTML = '<b>' + titleText() + '</b>'
      + '<span id="recatGuideHint">' + hintText() + '</span>'
      + '<span class="recatguideacts">'
      + '<em id="recatGuideN">0</em>'
      + '<button id="recatGuideGo" class="primary small" type="button" disabled>继续</button>'
      + '<button id="recatGuideX" class="ghost small" type="button">取消</button>'
      + '</span>';
    box.hidden = false;
    var go = document.getElementById('recatGuideGo');
    if (go) go.onclick = function () { return continueFlow(); };
    var x = document.getElementById('recatGuideX');
    if (x) x.onclick = function () { exit(true); };
  }

  /** 勾选变了就调这里 —— **只改数字和按钮**，不重建 DOM（重建会闪、会吃掉焦点）。 */
  function sync() {
    if (!on) return;
    if (!el()) return;
    var n = (typeof SEL !== 'undefined') ? SEL.size : 0;
    var em = document.getElementById('recatGuideN');
    if (em) em.textContent = String(n);
    var go = document.getElementById('recatGuideGo');
    if (go) go.disabled = !n;
    var h = document.getElementById('recatGuideHint');
    if (h) h.textContent = hintText();
  }

  function exit(clearSel) {
    on = false;
    var box = el();
    if (box) { box.hidden = true; box.innerHTML = ''; }
    if (clearSel && typeof SEL !== 'undefined') SEL.clear();
  }

  function openRecat(picked) {
    if (typeof mhRecategorize !== 'function') return toast('「更改分类」没加载出来，刷新一下试试');
    return mhRecategorize(picked);
  }

  function runAct(picked) {
    if (act === 'queue') return batchQueueRun();
    if (act === 'movestore') return batchMoveStoreRun();
    return openRecat(picked);
  }

  async function continueFlow() {
    var picked = (typeof SEL !== 'undefined' && SEL.selectedBooks) ? SEL.selectedBooks() : [];
    if (!picked.length) {
      // 按钮本来是灰的，这只是兜底；没选书时按各动作原有提示且不执行。
      if (act === 'queue') return toast('选中的书没有本地文件，无法加入队列', 5000);
      if (act === 'movestore') return toast('先在书架上勾选要搬的书', 5000);
      return;
    }
    exit(false);                       // 先收条；勾选留着，后续动作要用
    return runAct(picked);
  }

  function enter(action) {
    act = ACTS[action] ? action : 'recat';
    if (typeof SEL !== 'undefined' && SEL.size) {
      exit(false);
      return runAct(SEL.selectedBooks());
    }
    /* 云端清单里勾不到本机书 → 先切回本机库。走同一个收口（点那颗按钮），
       别自己改 LIB.cloudMode：那个函数还要重画分类条和列表。 */
    try {
      if (typeof LIB !== 'undefined' && LIB.cloudMode) {
        var cb = document.getElementById('libCloudTab');
        if (cb) cb.click();
      }
    } catch (e) { }
    try { if (typeof gotoTab === 'function') gotoTab('lib', { animate: true }); } catch (e) { }
    on = true;
    build();
    sync();
  }

  return { enter: enter, exit: exit, sync: sync, isOn: function () { return on; } };
})();

/* 队列跑起来后立刻打开下载整页并刷新一次。 */
function queueShowRunning() {
  if (window.ensureQueuePolling) window.ensureQueuePolling();
  pollQueue();
  if (typeof window.MHDLPAGE !== 'undefined') window.MHDLPAGE.open();
}

/** 批量入队共用的书单收集：图集取 path、归档取 .zip/.pdf、合集展成各卷、跳过容器目录。 */
function batchQueuePaths() {
  var paths = [];
  var done = 0;          // 已经传完、没必要再进的
  var nofile = 0;        // 本地没文件的（纯云端书）
  /* take 收**原始书对象**（libComplete 读的是 b.uploaded / b.totalImages，
     libMeta 返回的 m 上没有这些字段）。 */
  var take = function (raw) {
    var m = libMeta(raw);
    if (!m.path || m.container) { nofile++; return; }
    if (typeof libComplete === 'function' && libComplete(raw)) { done++; return; }
    paths.push(m.path);
  };
  SEL.selectedBooks().forEach(function (b) {
    var mem = (b && b._set && b._setMembers) || [];
    if (mem.length) { mem.forEach(take); return; }
    take(b);
  });
  return { paths: paths, done: done, nofile: nofile };
}

/** 批量入队执行：storeKey 目标库 key，label 非空时用「到指定库」文案。 */
async function batchEnqueue(storeKey, label) {
  var col = batchQueuePaths();
  var paths = col.paths;
  var done = col.done;
  if (!paths.length) {
    if (done) return toast('选中的 ' + done + ' 本都传完了，没什么可传的', 5000);
    return toast('选中的书没有本地文件，无法加入队列', 5000);
  }
  try {
    var r = await post('/api/queue/add', { store: storeKey, paths: paths });
    var added = (r && r.added) || 0, already = (r && r.already) || 0;
    var skipped = (r && r.skippedContainers) || [];
    await callDep('queueStartRun');
    queueShowRunning();
    var msg;
    if (added) {
      msg = label ? ('已加入 ' + added + ' 本，传到 ' + label)
        : ('已加入队列 ' + added + ' 本，已开始跑'
          + (already ? ('（另有 ' + already + ' 本本来就在队列里）') : ''));
    } else if (already) {
      msg = label ? ('这 ' + already + ' 本本来就在队列里，已把队列跑起来（原目标：' + label + '）')
        : ('这 ' + already + ' 本本来就在队列里，已把队列跑起来');
    } else if (skipped.length) msg = '没能加入：' + skipped.length + ' 个是分类目录而不是单本（请点进去选具体那本）';
    else msg = '没能加入队列（选中的目录里没有图片？）';
    if (label) {
      if (added && already) msg += '；另有 ' + already + ' 本本来就在队列里';
      if (added && skipped.length) msg += '；跳过 ' + skipped.length + ' 个分类目录';
    } else if (added && skipped.length) {
      msg += '，跳过 ' + skipped.length + ' 个分类目录';
    }
    if (done) msg += (added ? '；' : '') + done + ' 本已经传完，跳过';
    toast(msg, 6000);
    SEL.clear();
    setTimeout(loadLibrary, 1500);
  } catch (e) {
    toast((label ? ('加入队列到「' + label + '」') : '加入队列') + '失败：' + ((e && e.message) || e));
  }
}

/** 加入队列（默认上传库）：RECATGUIDE 选书继续或已有勾选时执行。 */
function batchQueueRun() {
  return batchEnqueue((window.RUNSTORE ? ((typeof RUNSTORE.defaultKey === 'function' ? RUNSTORE.defaultKey() : RUNSTORE.key()) || '') : ''), '');
}

/** 整本搬到另一个云端库（原来的批量搬家实现；选书入口在 RECATGUIDE）。 */
async function batchMoveStoreRun() {
  var picked = SEL.selectedBooks();
  if (!picked.length) return toast('先在书架上勾选要搬的书', 5000);
  if (typeof RUNSTORE === 'undefined' || !RUNSTORE.pick) {
    return toast('库列表还没加载出来，等一下再点', 5000);
  }
  await RUNSTORE.load(true);
  var list = RUNSTORE.stores();
  if (list.length < 2) return toast('只有一个云端库，没得搬（设置页「多仓库」里再加一条）', 6500);
  var to = await RUNSTORE.pick({
    title: '转移到哪个仓库'
  });
  if (!to) return;
  var ids = picked.map(function (b) { return b.id; })
    .filter(function (x) { return x != null; });
  if (!ids.length) return toast('选中的书没有上传记录，没东西可搬', 6000);
  if (!await ask('把选中的 ' + ids.length + ' 本整本搬到「' + to.label + '」？\n\n'
    + '· 盘上还有文件的书：直接重传，只花一次上传\n'
    + '· 盘上没了的书：从源库把图下回来再传（慢一倍）\n'
    + '· 搬完之前源库那份不动；没搬成会自动退回原来的库\n\n'
    + '这一步是把图**真的再传一遍**，页数多的话要等一会儿。')) return;
  try {
    var r = await post('/api/library/move_store', { ids: ids, to: to.key });
    if (!r || r.ok === false) return toast((r && r.error) || '没能开始搬', 6000);
    var skip = r.skipped || [];
    var re = r.retargeted || [];
    var msg = r.added
      ? ('已加入队列 ' + r.added + ' 本，开始搬到「' + to.label + '」')
      : (re.length
        ? ('这 ' + re.length + ' 本还没传过，已直接把目标库改成「' + to.label + '」')
        : '没有可搬的书');
    if (re.length && r.added) {
      msg += '；另有 ' + re.length + ' 本还没传过，已直接改目标库';
    }
    if (skip.length) {
      msg += '；跳过 ' + skip.length + ' 本（' + skip[0].title + '：' + skip[0].why
        + (skip.length > 1 ? ' 等' : '') + '）';
    }
    toast(msg, 8000);
    if (r.added) {
      await callDep('queueStartRun');
      queueShowRunning();
      SEL.clear();
    }
  } catch (e) { toast('搬家失败：' + ((e && e.message) || e), 6000); }
}

var BATCH = {
  /** 旧入口名留成别名 —— 真正的实现在 openRecycle（整页叠加层，见下）。 */
  restoreHidden: function () { return openRecycle(); },
 /* .5：更改分类。库里的书真移动（宿主 rename，瞬时），库外的书复制进分类
     并撤掉原登记 —— 具体逻辑在 init.js 的 mhRecategorize（那里能复用分类对话框）。
 .5：没勾书时不再把人打发走，交给 RECATGUIDE 当场带着勾（见上面那段注释）。 */
  batchRecat: function () {
    return RECATGUIDE.enter();
  },
 /* .10：在漫画库直接组套（用户："漫画库虽能自动刷新为合集但是没有这个功能"）。
     与上传页 makeSetFromSelection 走同一个 composeDialog，口径一致：
       · 只写一条分组到 config.json 的 libSets，**不碰任何书**；
       · 卷序按书名自然序（卷2 在卷10 前面），之后可在抽屉里拖拽调；
       · 勾中的如果是合集卡，SEL.selectedBooks() 会先摊成每一卷 ——
         于是"勾一套再点组成合集"会得到"这几本已经在《X》里"的提示，不会套娃。 */
  /** 批量条「合集」：打开右侧抽屉（与「更多」同属 PANEL），组成/移出两个动作保留原回调。 */
  batchSetMenu: function (anchorEl) {
    var P = window.PANEL;
    if (!P || typeof P.open !== 'function') return;
    var n = (typeof SEL !== 'undefined' && SEL.size) || 0;
    var ic = function (name) { return (window.ICON ? ICON.svg(name, 17) : ''); };
    var row = function (a, icon, label) {
      return '<button class="anmrow" data-setmenu="' + a + '" type="button">'
        + '<span class="anmicobox">' + ic(icon) + '</span><b>' + label + '</b><span class="anmarr">' + (window.ICON ? ICON.svg('chevron-right', 16) : '') + '</span></button>';
    };
    P.open('libsetsel', {
      title: '合集',
      badge: n ? ('已选 ' + n + ' 本') : '',
      html: '<div class="anmlist">'
        + row('batchSet', 'folder', '组成合集')
        + row('batchSetOut', 'setout', '移出合集')
        + '</div>',
      onMount: function (host) {
        host.querySelectorAll('[data-setmenu]').forEach(function (b) {
          b.onclick = function () {
            var op = b.getAttribute('data-setmenu');
            P.close();
            runBatch(op, b);
          };
        });
      }
    });
  },
  batchSet: async function () {
    if (typeof SETVIEW === 'undefined' || typeof LIBSET === 'undefined') {
      return toast('合集功能没加载出来，刷新一下试试');
    }
    var picked = SEL.selectedBooks();
    var keys = [], byKey = {}, seen = {};
    picked.forEach(function (b) {
      var k = SETVIEW.keyOf(b);
      if (!k || seen[k]) return;
      seen[k] = 1;
      keys.push(k);
      byKey[k] = b;
    });
    if (keys.length < 2) return toast('至少勾 2 本才能组成一套');

    /* 已经整整一套都在同一套里 → 不重复组。用户点「组成合集」的意图是"新建"，
       而重复组的唯一结果是把同一批卷再包一层（列表里还会出现两张同名卡）。 */
    var owner = null, allIn = true;
    keys.forEach(function (k) {
      var s = LIBSET.firstOfKey(k);
      if (!s) { allIn = false; return; }
      if (!owner) owner = s;
      else if (owner.id !== s.id) allIn = false;
    });
    if (owner && allIn) {
      return toast('这几本已经在《' + owner.name + '》里了；点那张合集卡可以改名、调卷序、解散',
        6500);
    }

    var ordered = LIBSET.sortKeysByTitle(keys, function (k) {
      var b = byKey[k];
      return (b && (b.title || b.name)) || k;
    });
    var orderedBooks = ordered.map(function (k) { return byKey[k]; }).filter(Boolean);

    var set = await SETVIEW.composeDialog(ordered, orderedBooks);
    if (!set) return;
    SEL.clear();
    SETVIEW.refreshAll();
    toast('已组成合集《' + set.name + '》· ' + set.keys.length + ' 卷（每卷仍各自上传）', 5000);
  },
 /*：勾选多本 → 一次从合集里移出。
     「就算移出合集也应该可以选择，而不是一本本地不清楚地移出」。 */
  batchSetOut: async function () {
    if (typeof LIBSET === "undefined" || typeof SETVIEW === "undefined") return;
    var books = SEL.selectedBooks();
    var keys = books.map(function (b) { return SETVIEW.keyOf(b); }).filter(Boolean);
    if (!keys.length) return toast("先勾选几本");
    var hit = {};
    keys.forEach(function (k) {
      LIBSET.ofKey(k).forEach(function (s) { hit[s.id] = s; });
    });
    var sets = Object.keys(hit).map(function (id) { return hit[id]; });
    if (!sets.length) return toast("勾选的这些都不在任何合集里");
    var pick = sets[0];
    if (sets.length > 1) {
      var v = await appChoose("从哪一套移出？",
        "勾选的这些书分布在 " + sets.length + " 套里 —— 一次只能处理一套。",
        sets.map(function (s) {
          return { label: s.name + "（" + s.keys.length + " 卷）", value: s.id, primary: true };
        }).concat([{ label: "取消", value: "cancel" }]));
      if (!v || v === "cancel") return;
      pick = LIBSET.byId(v) || pick;
    }
    var inSet = keys.filter(function (k) {
      return (pick.keys || []).indexOf(k) >= 0;
    });
    if (!inSet.length) return toast("勾选的这些都不在《" + pick.name + "》里");
    if (!await appConfirm("把勾选的 " + inSet.length + " 本从《" + pick.name + "》移出？\n\n"
      + "书本身、上传记录、阅读页都不动。")) return;
    var snapId = pick.id, snapName = pick.name, snapKeys = (pick.keys || []).slice();
    inSet.forEach(function (k) { LIBSET.removeMember(pick.id, k); });
    SEL.clear();
    SETVIEW.refreshAll();
    var outLabel = '已从《' + snapName + '》移出 ' + inSet.length + ' 本';
    if (window.MHUNDO) {
      /* 移出后若少于两卷会自动解散，撤销时需按原顺序重设或重建。 */
      MHUNDO.push({
        label: outLabel,
        undo: function () {
          if (typeof LIBSET === 'undefined') return;
          if (LIBSET.byId(snapId)) LIBSET.setKeys(snapId, snapKeys);
          else if (snapKeys.length >= 2) LIBSET.create(snapName, snapKeys);
          if (typeof SETVIEW !== 'undefined' && SETVIEW.refreshAll) SETVIEW.refreshAll();
        }
      });
    } else {
      toast(outLabel, 5000);
    }
  },
  batchCopy: async function () {
    // 一行一本：`链接 #分类 标题`（与单本复制同一个口径）
    var lines = SEL.selectedBooks().map(function (b) { return libCopyLine(libMeta(b)); })
      .filter(Boolean);
    if (!lines.length) return toast('选中的书都没有 Telegraph 链接');
    var ok = await copyText(lines.join('\n'));
    toast(ok ? ('已复制 ' + lines.length + ' 条（每条都带分类话题）') : '复制失败，请手动选择');
  },
  batchQueue: function () {
    return RECATGUIDE.enter('queue');
  },
  /** 批量「加入队列到…」：先让用户选目标库；取消不发 add、不启动。 */
  batchQueueTo: async function () {
    if (typeof RUNSTORE === 'undefined' || typeof RUNSTORE.pick !== 'function') {
      return toast('库列表还没加载出来，等一下再点', 5000);
    }
    try { if (typeof RUNSTORE.load === 'function') await RUNSTORE.load(true); } catch (e) { }
    var stores = (typeof RUNSTORE.stores === 'function') ? RUNSTORE.stores() : [];
    if (!stores.length) return toast('还没有可选的云端库，先去设置页添加一个', 5000);
    var got = await RUNSTORE.pick({ title: '加入队列到哪个库' });
    if (!got || !got.key) return;          // 用户取消：什么都不发
    return batchEnqueue(got.key, got.label);
  },
 /*：整本搬到另一个云端库（入口在「更多」抽屉里，用户指定）。
     跨库没有"改个指向"的捷径 —— 账本里存的是 file_id / 对象键，换库就作废。
     所以这里是"排队重传"：盘上还在就直接传，盘上没了从源库下回来再传，
     传完改账本、再清源库（Telegram 删不掉，会留在频道里）。
     真正的活在后端 jobs._one_move，这里只负责问清楚、把队列跑起来。 */
  batchMoveStore: async function () {
    return RECATGUIDE.enter('movestore');
  },
 /* 历史（.6， 报「批量删离线书没反应」）：这条以前只认"有上传
     记录"的书，离线书被整批过滤掉，于是弹「没有记录可删」；后来的补丁改成"离线书
     只写忽略名单"，而单本「删除」干脆对离线书不出现（当时后端没有删本地书的路由，
     又不该擅自删盘上的文件）。两套语义现在都归到 libDeleteFlow —— 见它上方注释。 */
  batchDel: async function () {
    var all = SEL.selectedBooks();
    if (!all.length) return toast('先勾选要删的书');
    return libDeleteFlow(all);
  },
  // B3：取回本地 / 打包 zip / 导出 PDF 合成一个「下载到本地」——格式由批量条的
  // #dlFormat 决定；三种形态选书过滤都用 canDownload（归档书后端也已放开）。
 /* 下载（.20 重写：不再用 canDownload 一刀切）
   *
   *  「下载这个功能凭什么限制我一旦本地存在就不给用？」
   *  —— 问得对，而且原来的过滤是**错的**，不是保守：
   *    · 「图集目录」= 从频道取回，本机已有的会被跳过 → 只有 canDownload 有用；
   *    · 「zip / pdf」= **把本机这些原始文件**打成包 / 排版导出（lib-download.js 里的
   *      文案自己写着"包里放的就是本地这些原始文件，不再走一遍 Telegram 转码"）
   *      → 恰恰**需要本地文件**，用 canDownload 过滤等于把主力场景挡死了。
   *  所以现在按格式分别取集合：folder 用"频道里有"的，zip/pdf 用"本机有文件"的；
   *  某一种这批用不了就在卡片上写清楚原因并置灰，而不是整条路不让走。 */
  batchDownload: function (anchorEl) {
    var btn = anchorEl || (document.querySelector && document.querySelector('[data-libop="batchDownload"]'));
    var setExpanded = function (on) { if (btn && btn.setAttribute) btn.setAttribute('aria-expanded', on ? 'true' : 'false'); };
    setExpanded(true);
    var p = BATCH.openDownload(SEL.selectedBooks());
    if (p && typeof p.then === 'function') {
      p.then(function () { setExpanded(false); }, function () { setExpanded(false); });
    } else {
      setExpanded(false);
    }
    return p;
  },
  /** 打开「下载」面板。@param all 书单（批量条传勾选集；单本动作传 [book] 或合集成员）
   *  @param mergeName 合并下载时的默认文件名（合集名；没有就「合并下载」）
   *
 * .34：从 batchDownload 里抽出来，让"单本下载"和"批量下载"共用同一份卡片。
   *
 * ⚠ .5 重做：
   *     以前这里同时有 4 张卡片、`perBook` 二选一、`canFetch`/`local` 两套过滤、
   *     置灰文案 —— 界面看到的是"选 1 本、三张卡都写着差不多的话、第一张还是灰的"。
   *     现在只留**三个动作**（取回目录 / 打包 zip / 导出 PDF），多选时多一份勾选清单：
   *     勾几本就动几本。动作本身**永不置灰**（除非一本没勾）—— 能不能做在结果里说，
   *     不在入口挡人；不符合条件的那几本跳过并在 toast 里说清楚跳过几本。
   *
   *  合集：代表条目只带第一卷 id → 这里先把 `_setMembers` 摊成每一卷，再按本勾选；
   *  勾了 2 本以上时多出「每本单独 / 合并成一个文件」（zip / PDF 合成一个文件，
   *  folder 连续编号进同一个文件夹；后端 `perBook:false`）。 */
  openDownload: function (all, mergeName) { return libOpenDownloadModal(all, mergeName); },
  // B4：本机有文件的书认领上传记录（仅云端 / 没选本的直接提示）。逐本 toast 结果。
  batchClaim: async function () {
    var sel = SEL.selectedBooks().filter(function (b) { return b.localExists && !b.cloudOnly; });
    if (!sel.length) return toast('选中的书里没有「本机有文件」的，没什么可认领');
    try {
      var r = await post('/api/library/claim', { ids: sel.map(function (b) { return b.id; }) });
      var items = (r && r.items) || [];
      var okN = 0, failN = 0;
      items.forEach(function (it, i) {
        if (it.ok === false) failN++; else okN++;
        toast((it.title || ('第 ' + (i + 1) + ' 本')) + '：'
          + (it.ok === false ? ('失败' + (it.reason ? '（' + (it.reason) + '）' : ''))
            : '认领 ' + (it.claimed || 0) + ' 张'), 3500);
      });
      toast('认领完成：成功 ' + okN + ' 本' + (failN ? ('，失败 ' + failN + ' 本') : ''), 3000);
      if (!failN) SEL.clear();
      loadLibrary();
    } catch (e) { toast('认领失败：' + ((e && e.message) || e), 5000); }
  }
};

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('spdrawer:change', function () {
    var b = document.querySelector && document.querySelector('[data-libop="batchSetMenu"]');
    if (!b || !b.setAttribute) return;
    var P = window.PANEL;
    var open = !!(P && typeof P.isOpen === 'function' && P.isOpen('libsetsel'));
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
}

function runBatch(op, anchor) {
  var fn = BATCH[op];
  if (!fn) { DIAG.add('未知批量动作 ' + op); return; }
  return fn(anchor);          // anchor：菜单类的动作要贴着按钮弹
}

/** 单本「下载」的入口：转给 BATCH.openDownload（见那里注释）。
 *  传进来的若还是合集代表条目（带 `_setMembers`），openDownload 会自己摊开。 */
function libOpenDownload(books, mergeName) { return BATCH.openDownload(books, mergeName); }

/** 卡片/行里那排小按钮的 data-act → 动作 id（唯一映射，别处不许再写一套）。 */
var CARD_ACT = {
  open: 'open', copy: 'copy', del: 'del', local: 'local',
  // G2：悬停层/列表行上的 <button data-act="reader">（模板在 lib-view.js 侧）路由到
  // 内置阅读器动作 —— 这里仍是**唯一**一份映射，别处不许再抄一套。
  reader: 'reader',
  queue: 'queue', gen: 'gen', download: 'download'
};
