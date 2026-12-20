'use strict';

var RECATGUIDE = (function () {
  var on = false;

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

  function build() {
    var box = el();
    if (!box) return;
    box.innerHTML = '<b>选书改分类</b>'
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

  async function continueFlow() {
    var picked = (typeof SEL !== 'undefined' && SEL.selectedBooks) ? SEL.selectedBooks() : [];
    if (!picked.length) return;        // 按钮本来是灰的，这只是兜底
    exit(false);                       // 先收条；勾选留着，分类对话框要用
    if (typeof mhRecategorize !== 'function') {
      return toast('「更改分类」没加载出来，刷新一下试试');
    }
    return mhRecategorize(picked);
  }

  function enter() {
    if (typeof SEL !== 'undefined' && SEL.size) {
      exit(false);
      if (typeof mhRecategorize !== 'function') {
        return toast('「更改分类」没加载出来，刷新一下试试');
      }
      return mhRecategorize(SEL.selectedBooks());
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

/* 队列跑起来了就得**看得见**（「队列居然没见反应，我勒个逗别放后台啊」）。
   只调 queueStartRun 是不够的：那个函数只发三条请求，既不接轮询也不开抽屉 ——
   于是球上还是 0、抽屉里还是上一次的空列表。漫画这边三个"开跑"的入口都过这里。 */
function queueShowRunning() {
  if (!queueTimer) queueTimer = setInterval(pollQueue, 1200);
  pollQueue();
  if (typeof openDrawer === 'function') openDrawer();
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
    inSet.forEach(function (k) { LIBSET.removeMember(pick.id, k); });
    SEL.clear();
    SETVIEW.refreshAll();
    toast("已从《" + pick.name + "》移出 " + inSet.length + " 本", 5000);
  },
  batchCopy: async function () {
    // 一行一本：`链接 #分类 标题`（与单本复制同一个口径）
    var lines = SEL.selectedBooks().map(function (b) { return libCopyLine(libMeta(b)); })
      .filter(Boolean);
    if (!lines.length) return toast('选中的书都没有 Telegraph 链接');
    var ok = await copyText(lines.join('\n'));
    toast(ok ? ('已复制 ' + lines.length + ' 条（每条都带分类话题）') : '复制失败，请手动选择');
  },
  batchQueue: async function () {
 /* ⚠ 修一个大 bug：这里原来取的是 `libMeta(b).folder` —— **folder 是父目录**。
       选中「纯爱」分类下的书 → 传的是整个「纯爱」目录；选合集卡 → 传的是它上一层。
       队列里那两条「好朋友的女冒险者系列 / 纯爱 · 0 张 · 失败：没有可上传的图片」
       就是这么来的。libMeta 里 83 行旁边早就写着「用 folder 会把整个父目录当成
       这本书，加队列就变成"整库展开"」，这个方法自己没照做。

       现在：图集取书自己的目录、归档取 .zip/.pdf（都是 m.path）；
       合集卡**展开成各卷**分别入队（每卷本来就是独立一本书）；
       「整库/容器」那种 path 是分类目录本身的，直接跳过 —— 后端也会 skip，
       但前端先挑掉能少一条无意义的请求。 */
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
    /* 已经传完的不发请求（ 截图：勾了三本、其中两本库里早就有了，
       结果队列里冒出两条「失败 · 这本书里没有可上传的图片」—— 明明只是没东西可传）。 */
    if (!paths.length) {
      if (done) return toast('选中的 ' + done + ' 本都传完了，没什么可传的', 5000);
      return toast('选中的书没有本地文件，无法加入队列', 5000);
    }
    try {
      var r = await post('/api/queue/add', {
      store: (window.RUNSTORE ? RUNSTORE.key() : ''), paths: paths });
      var added = (r && r.added) || 0, already = (r && r.already) || 0;
      var skipped = (r && r.skippedContainers) || [];
      await callDep('queueStartRun');
      queueShowRunning();
      var msg;
      if (added) msg = '已加入队列 ' + added + ' 本，已开始跑'
        + (already ? ('（另有 ' + already + ' 本本来就在队列里）') : '');
      else if (already) msg = '这 ' + already + ' 本本来就在队列里，已把队列跑起来';
      else if (skipped.length) msg = '没能加入：' + skipped.length + ' 个是分类目录而不是单本（请点进去选具体那本）';
      else msg = '没能加入队列（选中的目录里没有图片？）';
      if (added && skipped.length) msg += '，跳过 ' + skipped.length + ' 个分类目录';
      if (done) msg += (added ? '；' : '') + done + ' 本已经传完，跳过';
      toast(msg, 6000);
      SEL.clear();
      setTimeout(loadLibrary, 1500);
    } catch (e) { toast('加入队列失败：' + ((e && e.message) || e)); }
  },
 /*：整本搬到另一个云端库（入口在「更多」抽屉里，用户指定）。
     跨库没有"改个指向"的捷径 —— 账本里存的是 file_id / 对象键，换库就作废。
     所以这里是"排队重传"：盘上还在就直接传，盘上没了从源库下回来再传，
     传完改账本、再清源库（Telegram 删不掉，会留在频道里）。
     真正的活在后端 jobs._one_move，这里只负责问清楚、把队列跑起来。 */
  batchMoveStore: async function () {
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
  batchDownload: function () { return BATCH.openDownload(SEL.selectedBooks()); },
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
  openDownload: function (all, mergeName) {
    all = all || [];
    var flat = [], seenBook = {};
    all.forEach(function (b) {
      if (!b) return;
      var list = (b._setMembers && b._setMembers.length) ? b._setMembers : [b];
      list.forEach(function (x) {
        if (!x) return;
        var k = String(x.id);
        if (seenBook[k]) return;
        seenBook[k] = 1;
        flat.push(x);
      });
    });
    all = flat;
    if (!all.length) return toast('先勾选要下载的书');
    mergeName = String(mergeName || '').trim();

    function pagesOf(b) {
      var m = libMeta(b);
      return m.pages || m.images || m.archImages || 0;
    }
    function kindOf(b) {
      var m = libMeta(b);
      if (!m.isArchive) return '图集';
      return String(m.archExt || '').toUpperCase() || '压缩包';
    }
    /** 这个格式下，这本书**真的能做**吗（不做就跳过，不是禁用入口）。 */
    function canDo(b, format) {
      var m = libMeta(b);
 /*：folder 不再只认"频道里有" —— 本机有文件的书也能下成图集目录
         （就是复制/解开／渲染到落点）。以前这里要 canDownload，等于把所有
         本地书挡在「取回图集目录」外面，而用户点「下载」时手里的书 99% 是本地的。 */
      if (format === 'folder') return m.canDownload || (m.localExists && !b.cloudOnly);
      return m.localExists && !b.cloudOnly;
    }
    function fmtIcon(f) {
      if (f === 'folder') return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.2h7a2 2 0 0 1 2 2v8.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>';
      if (f === 'zip') return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5h13v15h-13z"/><path d="M12 4.5v3M12 9.5v2M12 13.5v2M12 17.5v1"/></svg>';
      return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h6.8l4.2 4.2v12.8H7z"/><path d="M13.8 3.5v4.2H18"/><path d="M9.6 15.2h4.8M9.6 12h4.8"/></svg>';
    }
    function rowFor(b, i) {
      var n = pagesOf(b);
      var thumb = '';
      try { thumb = (typeof libCoverUrl === 'function') ? libCoverUrl(b) : ''; } catch (e) { thumb = ''; }
      /* 勾选框直接复用全站卡片多选的 .cellchk 资源，不再自画一套。 */
      return '<label class="dlm-vol on" data-i="' + i + '">'
        + '<span class="cellchk dlm-ck"><input type="checkbox" data-i="' + i + '" checked><span></span></span>'
        + '<span class="dlm-idx">' + (i + 1) + '</span>'
        + '<span class="dlm-thumb">' + (thumb ? ('<img src="' + escAttr(thumb) + '" alt="" loading="lazy">') : '') + '</span>'
        + '<span class="dlm-vol-t"><b>' + escAttr(b.title || '') + '</b>'
        + '<i>' + (n ? n + ' 页 · ' : '') + kindOf(b) + '</i></span></label>';
    }
    function fmtCard(f, title, desc) {
      return '<button type="button" class="dlm-fmt" data-f="' + f + '">'
        + '<span class="dlm-ico">' + fmtIcon(f) + '</span>'
        + '<span class="dlm-fmt-t"><b>' + title + '</b><i class="dlm-fmt-d">' + desc + '</i></span></button>';
    }

 /* 落点：弹层里明写出来，随时能换；「下次还用这个目录」自己决定；
       不勾就只这一次，设置里那份一个字节都不动。 */
    var cfgDest = ((get('downloadRoot') && get('downloadRoot').value) || '').trim();

    var wrap = document.createElement('div');
    wrap.className = 'modal dlm';
    wrap.innerHTML = '<div class="modalbox dlm-box" role="dialog" aria-modal="true" aria-label="下载">'
      + '<div class="mhead dlm-head">'
      + '<div class="dlm-title"><b>下载</b><span class="dlm-badge" id="dlmBadge"></span></div>'
      + '<button type="button" class="dlm-x" data-a="close" aria-label="关闭">'
      + '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
      + '</button></div>'
      + '<div class="mbody dlm-body">'
      + (all.length > 1
        ? '<div class="dlm-sectop"><span class="spgt">要下载哪几卷</span>'
          + '<span class="dlm-tools"><button type="button" data-a="all">全选</button>'
          + '<button type="button" data-a="none">清空</button></span></div>'
          + '<div class="dlm-vols" id="dlmVols">' + all.map(rowFor).join('') + '</div>'
        : '')
      + '<div class="dlm-destbox">'
      + '<div class="dlm-destrow"><span class="spgt dlm-lb">保存到</span>'
      + '<span class="dlm-path" id="dlDestPath"' + (cfgDest ? '' : ' class="unset"')
      + ' title="' + escAttr(cfgDest) + '">'
      + (cfgDest ? escAttr(cfgDest) : '还没选目录') + '</span>'
      + '<button type="button" class="ghost small dlm-mini" id="dlDestPick">更改…</button></div>'
      + '<label class="check dlm-rem"><input type="checkbox" id="dlRemember" checked>'
      + '<span>下次还用这个目录</span></label>'
      + '</div>'
      + '<div class="dlm-modebox" id="dlModeBox">'
      + '<span class="spgt dlm-lb">多本怎么放</span>'
      + '<div class="seg" id="dlModeSeg"><span class="seg-thumb" aria-hidden="true"></span>'
      + '<button type="button" data-mode="split" class="on">每本单独</button>'
      + '<button type="button" data-mode="merge">合并成一个文件</button>'
      + '</div></div>'
      + '<div class="spgt dlm-fmt-label">下载方式</div>'
      + '<div class="dlm-fmts">'
      + fmtCard('folder', '图集目录', '每本一个文件夹')
      + fmtCard('zip', 'ZIP 压缩包', '每本一个 zip')
      + fmtCard('pdf', 'PDF 文档', '每本一个 PDF')
      + '</div>'
      + '<div class="dlm-hint" id="dlmHint"></div>'
      + '</div></div>';

    var done = false;
    var escPop = null;
    function closeModal() {
      if (done) return;
      done = true;
      if (escPop) { escPop(); escPop = null; }
      if (typeof MHMOTION !== 'undefined' && MHMOTION.leave) MHMOTION.leave(wrap, function () { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); });
      else if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    }
    wrap.onclick = function (ev) { if (ev.target === wrap) closeModal(); };
    document.body.appendChild(wrap);
    if (typeof MHMOTION !== 'undefined' && MHMOTION.enter) MHMOTION.enter(wrap);
    escPop = window.MHESC ? window.MHESC.push(closeModal, { modal: true }) : null;
    wrap.querySelector('[data-a="close"]').onclick = closeModal;

    /* 勾选状态用弹层内的局部对象，不碰 SEL。 */
    var picked = {};
    all.forEach(function (b, i) { picked[String(i)] = true; });
    var mergeMode = 'split';
    var modeBox = wrap.querySelector('#dlModeBox');
    var modeSeg = wrap.querySelector('#dlModeSeg');
    var badgeEl = wrap.querySelector('#dlmBadge');
    var hintEl = wrap.querySelector('#dlmHint');
    var folderDesc = wrap.querySelector('[data-f="folder"] .dlm-fmt-d');
    var zipDesc = wrap.querySelector('[data-f="zip"] .dlm-fmt-d');
    var pdfDesc = wrap.querySelector('[data-f="pdf"] .dlm-fmt-d');
    function chosen() {
      return all.filter(function (b, i) { return picked[String(i)]; });
    }
    function syncModeUi() {
      var n = chosen().length;
      if (n < 2 && mergeMode === 'merge') mergeMode = 'split';
      if (modeSeg) {
        modeSeg.querySelectorAll('button[data-mode]').forEach(function (x) {
          x.classList.toggle('on', x.dataset.mode === mergeMode);
          if (x.dataset.mode === 'merge') x.disabled = n < 2;
        });
        setTimeout(function () { if (window.SEG) { try { SEG.sync(modeSeg); } catch (e) { } } }, 0);
      }
      var mg = mergeMode === 'merge' && n >= 2;
      if (folderDesc) folderDesc.textContent = mg ? '合并成一个文件夹' : '每本一个文件夹';
      if (zipDesc) zipDesc.textContent = mg ? '合并成一个 zip' : '每本一个 zip';
      if (pdfDesc) pdfDesc.textContent = mg ? '合并成一个 PDF' : '每本一个 PDF';
      if (hintEl) {
        if (!n) hintEl.textContent = '至少勾选一卷才能下载';
        else if (mg) hintEl.textContent = '按勾选顺序把所有卷的页面排进同一个文件（图集目录则连续编号进同一个文件夹）；重名会自动加 (2)';
        else if (n >= 2) hintEl.textContent = '每本单独生成一个文件；想合成一个就切到「合并成一个文件」';
        else hintEl.textContent = '点一种下载方式开始';
      }
    }
    function syncHead() {
      var n = chosen().length;
      if (badgeEl) badgeEl.textContent = (all.length > 1 ? ('已选 ' + n + ' / ' + all.length + ' 部') : '1 部');
      wrap.querySelectorAll('[data-f]').forEach(function (x) { x.disabled = !n; });
      syncModeUi();
    }
    wrap.querySelectorAll('.dlm-vol').forEach(function (row) {
      var i = row.dataset.i;
      var cb = row.querySelector('input[type="checkbox"]');
      if (!cb) return;
      cb.onchange = function () {
        picked[String(i)] = !!cb.checked;
        row.classList.toggle('on', !!cb.checked);
        syncHead();
      };
    });
    function setAllVolumes(on) {
      all.forEach(function (b, i) {
        picked[String(i)] = on;
        var row = wrap.querySelector('.dlm-vol[data-i="' + i + '"]');
        if (!row) return;
        var cb = row.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = on;
        row.classList.toggle('on', on);
      });
      syncHead();
    }
    var allBtn = wrap.querySelector('[data-a="all"]');
    if (allBtn) allBtn.onclick = function () { setAllVolumes(true); };
    var noneBtn = wrap.querySelector('[data-a="none"]');
    if (noneBtn) noneBtn.onclick = function () { setAllVolumes(false); };
    if (modeSeg) {
      modeSeg.querySelectorAll('button[data-mode]').forEach(function (b) {
        b.onclick = function () {
          if (b.dataset.mode === 'merge' && chosen().length < 2) return;
          mergeMode = b.dataset.mode === 'merge' ? 'merge' : 'split';
          syncModeUi();
        };
      });
    }

    var dest = cfgDest;
    var pathEl = wrap.querySelector('#dlDestPath');
    var remEl = wrap.querySelector('#dlRemember');
    function showDest(p) {
      if (!pathEl) return;
      pathEl.textContent = p || '还没选目录';
      pathEl.classList.toggle('unset', !p);
      pathEl.title = p || '';
    }
    var pickBtn = wrap.querySelector('#dlDestPick');
    if (pickBtn) {
      pickBtn.onclick = async function () {
        var mg = (get('mangaRoot') && get('mangaRoot').value || '').trim();
        var p = await pickFolder(dest || mg);
        if (!p) return;
        dest = p;
        showDest(p);
      };
    }

    wrap.querySelectorAll('[data-f]').forEach(function (btn) {
      btn.onclick = async function () {
        var f = btn.dataset.f;
        var sel = chosen();
        if (!sel.length) return toast('至少选一本');
        var ok = sel.filter(function (b) { return canDo(b, f); });
        if (!ok.length) {
          return toast(f === 'folder'
            ? '这些书既不在本机、频道里也没有记录，取不回来'
            : ('这些书本机都没有文件，' + (f === 'zip' ? '打不了包' : '导不了 PDF')), 6000);
        }
        if (!dest) {
          var mg2 = (get('mangaRoot') && get('mangaRoot').value || '').trim();
          dest = await pickFolder(mg2);
          if (!dest) return toast('还没有落点目录 —— 点「更改…」选一个再下载', 6000);
          showDest(dest);
        }
        var remember = !!(remEl && remEl.checked);
        var skip = sel.length - ok.length;
        var merge = mergeMode === 'merge' && ok.length >= 2;
        closeModal();
        if (skip) {
          toast('跳过 ' + skip + ' 本（' + (f === 'folder' ? '本机和频道都没有' : '本机没有文件') + '）', 5000);
        }
        callDep('libDownload', ok.map(function (b) { return b.id; }),
          { format: f, dest: dest, remember: remember, perBook: !merge,
            merge: merge, name: merge ? (mergeName || '合并下载') : '' });
      };
    });
    syncHead();
  },
  // B4：本机有文件的书认领上传记录（仅云端 / 没选本的直接提示）。逐本 toast 结果。
  batchClaim: async function () {
    var sel = SEL.selectedBooks().filter(function (b) { return b.localExists && !b.cloudOnly; });
    if (!sel.length) return toast('选中的书里没有「本机有文件」的，没什么可认领');
    try {
      var r = await post('/api/library/claim', { ids: sel.map(function (b) { return b.id; }) });
      var items = (r && r.items) || [];
      items.forEach(function (it, i) {
        toast((it.title || ('第 ' + (i + 1) + ' 本')) + '：'
          + (it.ok === false ? ('失败' + (it.reason ? '（' + it.reason + '）' : ''))
            : '认领 ' + (it.claimed || 0) + ' 张'), 3500);
      });
      toast('认领完成：' + items.length + ' 本', 3000);
      SEL.clear();
      loadLibrary();
    } catch (e) { toast('认领失败：' + ((e && e.message) || e), 5000); }
  }
};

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
