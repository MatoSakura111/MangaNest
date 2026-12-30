/* ============================================================================
   漫画 · 动作表（重构版）—— 全项目**唯一**一份单本/批量动作实现
   ----------------------------------------------------------------------------
   旧实现的病根（注释里自己记着）：同一个动作写了 3~4 遍
     · 右键菜单一份、卡片按钮一份、底部动作层一份、批量条一份
     · 还有"先去找卡片上的同名 [data-act] 按钮再 .click()"这种间接调用 ——
       卡片按钮一删就静默失效（经验上报过"点了没反应"）。
   本层：动作 = 数据（表）+ 执行（runAction）。右键菜单、卡片按钮、浮层、批量
   全部走这里。**新代码里禁止再出现 `[data-act` 反查点击。**
   ============================================================================ */
'use strict';

/** 取一个书对象的常用字段（不变的取法只有这一处）。 */
function libMeta(b, thumbW) {
  b = b || {};
  // 归档书（thumbSource === 'none'）后端不给单张预览图 —— 这时 cover 指向的
  // 是压缩包文件本身，拿它当 <img src> 就是一排坏图，所以必须屏蔽。
  var thumbNone = b.thumbSource === 'none';
  var isArchBook = !!(b.archiveFile || b.archiveExt || b.rawArchive || b.archiveKind || b.archiveCount);
  var fileGone = (b.localExists === false);
  // 「整库/容器」提前算：下面 m.container 直接复用它，不重复算第二遍。
  var isContainerBook = !isArchBook && (typeof LIBPURE !== 'undefined')
    && LIBPURE.isContainerBook(b, LIB.books);
  var tw = (thumbW != null && Number(thumbW) > 0) ? Number(thumbW)
    : ((typeof libCoverThumbWidth === 'function') ? libCoverThumbWidth() : 0);
  var thumb = libCoverUrl(b, isContainerBook, tw);
  var m = {
    url: ((b.pages || [])[0] || {}).url || '',
 //：这本书在哪个库（后端给的人话标签；没上传过的是空串）
    store: b.storeLabel || '',
    thumb: thumb,
    thumbLocal: b.thumbSource === 'local',
 // ⚠ 两个字段别混用（.23 试玩加的）：
    //   localExists 是"值"（!!b.localExists），给需要"有没有"的地方用；
    //   localGone 才是"文件确实不在了"（=== false），**所有说人话的文案/置灰都用它**。
    //   后端对补扫条目可能压根不给 localExists，把它压成 false 就会把有文件的书说成
    //   "本地文件已不在" —— 这正是这次要修的假话。
    localExists: !!b.localExists,
    localGone: fileGone,
    pages: b.pages ? b.pages.length : 0,
    // 服务端给的是 totalImages（旧的 b.images 根本不存在 → 卡片一直显示「0 张」）
    images: (b.totalImages != null ? b.totalImages : (b.images || 0)),
    uploaded: b.uploaded || 0,
    date: b.date || '',
    single: !!b.singlePage,
    diskOnly: !!b.diskOnly,
    full: b.full === true,
    canDownload: !!b.canDownload,
    remoteImages: b.remoteImages || 0,
    folder: b.folder || b.path || '',
    // **path 才是"这本书是谁"**（散装归档书的 path 是那个 .zip/.pdf，folder 只是
    // 父目录）。凡是"对这本书做事"的动作（加入队列/重新扫描/走上传页）都必须用
    // path —— 用 folder 会把整个父目录当成这本书，加队列就变成"整库展开"
    // （经验上报的「加入的是整个分类目录」就是这么来的）。
    path: b.path || b.folder || '',
    title: b.title || '',
    // 分类 = 书目录相对漫画根目录的第一段（服务端 manga.category_of 给的，界面上那排
    // 筛选按钮就是它）。复制链接要拿它拼 Telegram 话题标签，见 libCopyLine()。
    category: b.category || '',
    // F3 P4「格式转换中心」：归档书（整包原样入库）的字段，全部取自 /api/library，
    // 界面只做展示，绝不自算（缺字段就走缺省值）。
    thumbNone: thumbNone,
    archCount: b.archiveCount || 0,
    // 归档**内部页数**（zip 的图片条目数 / pdf 的页数）—— 后端预热好缩略图后才有。
    // 有它时徽标单位是「页」，没有时退回「个文件」（archiveCount = 文件个数）。
    archImages: (b.archiveImages != null ? b.archiveImages : null),
    archKind: b.archiveKind || '',
    archKey: b.archiveKey || '',
    archFiles: b.archiveFiles || 0,
    rawArchive: !!b.rawArchive,
    // F3 P4-F2：散装归档书（path 就是那个 .zip/.cbz/.pdf）带 archiveFile: true 与
    // archiveExt（zip/cbz/pdf）。archiveKind 是后端的 raw 语义占位，**不是**格式名。
    archiveFile: !!b.archiveFile,
    archExt: b.archiveExt || '',
    channelKey: b.channelKey || '',
 // .4 同名合并：同组的**其它**形态（LIBMERGE.group 挂在代表条目上的 _dupes）。
    // 只用来做提示（卡片上的「+N」、详细列表的「同名的还有」），**不参与任何动作** ——
    // 动作只打代表条目（口径：同名就是一本书，只占一格）。
    dupes: (typeof LIBMERGE !== 'undefined') ? LIBMERGE.others(b) : []
  };
  // 「这本书是归档包」的唯一判据：rawArchive / archExt / archKind / archCount /
  // archiveFile 任一有值即认。补扫出来的归档条目只带 archiveFile + archiveExt
  // （没有 archiveKind / archiveCount），漏掉它们会被判成非归档 → 卡片上冒出
  // 「整库/容器」红字与「无预览图 本地文件已不在」（现象 3）。
  m.isArchive = !!(m.rawArchive || m.archExt || m.archKind || m.archCount || m.archiveFile);
  m.container = isContainerBook;
  // F3 P4：归档书没有图片目录，isContainerBook 那套「这个目录下还有别的书」对它是误报
  // （zip 躺在漫画根目录时会被判成「整库/容器」，卡片上跳出一条红字）→ 归档书一律不算容器。
  if (m.isArchive) m.container = false;
  // **用 path 比对**：队列里存的就是 path（queue.add 落盘的 it["path"]）。
  // 而散装归档书的 folder 是父目录 —— 拿它比对会出现两个错：
  //   ① 这本书入队了却显示"未入队"；
  //   ② 同目录里**别的**归档书在队列时，这本被误标"队列中"。
  m.queued = LIB.isQueued(m.path || m.folder);
  return m;
}

/** 复制链接时写进剪贴板的**一行**：
 *      <链接> #<分类> <标题>          例：https://telegra.ph/x #纯爱 某漫画
 *  规则（逐字按口径：）：
 *    · 分类标签放**标题前面**，标签**左右各留一个空格**（左边分隔链接、右边分隔标题）；
 *    · 标签用分类的**短名**（catShortName：括号连同里面的本地注释一起丢掉），
 *      例 `半纯不纯的(扭曲，多人等非ntr的都塞里面）` → `#半纯不纯的`；
 *    · 标签里**不留空白** —— Telegram 的话题遇空格就断，`GL 4K` 只能是 `#GL4K`；
 *    · **没有分类（或括号剥完什么都不剩）就不加标签**，退回纯链接
 *      （未分类的书不该凭空多出个 `#`）。
 *  为什么要一个公共函数：复制有三个入口（右键菜单 / 卡片按钮 / 悬浮层 / 批量），
 *  与动作表同一个理由 —— 只留一份实现，改口径不用满仓库找。 */
function libCopyLine(m) {
  var s = String((m && m.url) || '');
  if (!s) return '';
  var cat = catShortName(m && m.category).replace(/\s+/g, '');
  if (!cat) return s;
  s += ' #' + cat;
  var t = String((m && m.title) || '').trim();
  return t ? (s + ' ' + t) : s;
}

/* ---------------- 依赖的安全调用（缺函数只记诊断，不崩） ---------------- */
function dep(name) { return typeof window[name] === 'function' ? window[name] : null; }
function callDep(name) {
  var fn = dep(name);
  if (!fn) { DIAG.add('缺函数 ' + name + '()'); return null; }
  return fn.apply(null, Array.prototype.slice.call(arguments, 1));
}
function ask(msg, opts) {
  if (typeof appConfirm === 'function') return appConfirm(msg, opts);
  DIAG.add('缺函数 appConfirm()');
  return Promise.resolve(false);
}
function goGenTab(folder) {
  var tab = Array.prototype.slice.call(document.querySelectorAll('nav button'))
    /* 按 data-tab 找，不按文案找：以前这里是 indexOf('生成')，
       页签一改叫「上传」就整条链断掉（而且改文案就得回来改代码）。 */
    .filter(function (x) { return x.dataset && x.dataset.tab === 'run'; })[0];
  if (tab) tab.click(); else DIAG.add('缺 data-tab=run 的页签');
  var f = get('folder');
  if (f) f.value = folder || '';
}

/* ---------------- 阅读入口两条：各司其职 ----------------
 * 「📖 阅读」       = 内置阅读器（本地图集 / 云端直链 / 归档 pdf·zip·tar 都能逐页翻）
 * 「🔗 打开阅读页」 = **只**跳外面那个 Telegraph 阅读页（不碰内置阅读器）
 *
 * 口径回退上一轮把「打开阅读页」也改成"内置阅读器优先 + 浏览器兜底"，
 * 于是两个入口做同一件事、还多出一个阅读入口，「擅自添加了阅读选项」。
 * 现在退回各干各的：要沉浸式阅读点「📖 阅读」，要看线上那页点「🔗 打开阅读页」。
 */

/* ============================ 单本动作表 ============================ */
var ACTIONS = [
  {
    // 「📖 阅读」= 内置阅读器。off 放宽到 path：归档书（pdf/zip/tar）没有 folder，
    // 上一版那条件会把"本地有归档、还没上传"的书整个灰掉 —— 而它恰恰是最该能读的。
    id: 'reader', label: '阅读', icon: 'read', ctx: true, panel: true,
    off: function (m) { return !m.folder && !m.url && !m.path; },
    title: function (m) { return m.localExists ? '在内置阅读器里翻这本' : '本地没了，用频道里的图在线读'; },
    /* READERLOAD_217f：把已经算好的元信息传进阅读器，它靠这个在**第一帧**就判断
       该不该挂远程加载层（LIB.books 在没进过漫画页时是空的，不能依赖）。
 .9 合集：这套上次读到卷3，点卡就直接进卷3（要的"记住读到第几卷"）。
       不是合集/没记忆时 readerResumeIdFor 返回 null，行为与以前一模一样。 */
    run: function (b, m) {
      if (typeof readerOpen !== 'function') return;
      var id = b.id;
      /* 用 SETVIEW.keyOf 现算，不读裸 b.key —— 缺字段时这个功能会静默失效 */
      var bk = (typeof SETVIEW !== 'undefined' && SETVIEW.keyOf)
        ? SETVIEW.keyOf(b) : (b.key || '');
      if (typeof readerResumeIdFor === 'function' && bk) {
        var rid = readerResumeIdFor(bk);
        if (rid != null) id = rid;
      }
      readerOpen(id, m);
    }
  },
  {
 /* 「打开本地文件」（用户：「最需要的功能是选择打开本地文件」）。
       目录书 → 打开那个文件夹；zip/pdf → 打开所在目录并**选中**它。
       ⚠ 分话书的 path 是 `<zip>#<子目录>` 虚拟路径，必须用 archiveSrc 落回真实文件；
         拿虚拟路径去 explorer 只会得到"路径不存在"。 */
    id: 'reveal', label: '打开本地文件', icon: 'folder', ctx: true, panel: true,
    off: function (m) { return m.localGone; },
    title: function (m) {
      return m.localGone ? '本地文件不在了' : '在资源管理器里定位这本（文件夹 / 压缩包）';
    },
    run: function (b, m) {
      var p = (b && b.archiveSrc) || (m && m.path) || '';
      if (!p) return toast('这本没有本地路径', 4000);
      post('/api/reveal', { path: p }).then(function (r) {
        if (!r || r.ok === false) {
          toast('打不开：' + ((r && r.error) || '接口没回话'), 5000);
        }
      }).catch(function (e) { toast('打不开：' + ((e && e.message) || e), 5000); });
    }
  },
  {
    // 「🔗 打开阅读页」= 只跳 Telegraph（外面浏览器）。没有链接就给人话，不静默失败。
 //：合集卡先问"哪一卷" —— 卡片的 id 是**第一卷**，不问就只能开第 1 话。
    id: 'open', label: '打开阅读页', icon: 'link', ctx: true, panel: false,
    off: function (m, b) { return !anyLinkOf(m, b); },
    run: async function (b, m) {
      var mem = setMembersOf(b);
      if (mem) {
        var picked = await pickSetLink(mem, 'open');
        if (!picked) return;
        if (picked.act === 'copy') {
          var ok = await copyText(libCopyLine(picked.meta));
          toast(ok ? '已复制这一卷的链接' : '复制失败，请手动选择');
          return;
        }
        openExternal(picked.url);
        return;
      }
      var url = (m && m.url) || '';
      if (!url) { toast('这本书还没有阅读页链接（先去上传页跑一次）'); return; }
      openExternal(url);
    }
  },
  {
    id: 'copy', label: '复制链接', icon: 'copy', ctx: true, panel: false,
    off: function (m, b) { return !anyLinkOf(m, b); },
    run: async function (b, m) {
      // 合集：先选哪一卷，复制的是**那一卷**的「链接 #分类 标题」
      var mem = setMembersOf(b);
      if (mem) {
        var picked = await pickSetLink(mem, 'copy');
        if (!picked) return;
        if (picked.act === 'open') { openExternal(picked.url); return; }
        var ok2 = await copyText(libCopyLine(picked.meta));
        toast(ok2 ? ('已复制：' + picked.meta.title) : '复制失败，请手动选择');
        return;
      }
      // 复制的是「链接 #分类 标题」整行，不是光秃秃的链接（约定，见 libCopyLine）
      var ok = await copyText(libCopyLine(m));
      toast(ok ? ('已复制链接' + (m.category ? ('（含话题 #' + m.category + '）') : ''))
        : '复制失败，请手动选择');
    }
  },
  {
    id: 'copyPath', label: '复制完整路径', icon: 'copyPath', ctx: true, panel: false,
    off: function (m) { return !m.folder; },
    run: async function (b, m) {
      var ok = await copyText(m.folder);
      toast(ok ? '已复制路径' : '复制失败');
    }
  },
  {
 /* .34：「取回本地不就是被下载包含了吗，本地有的话还下不了，
       整个删掉，让下载替换它占的位置」。
       于是不再有"从频道拉回来"这条独立动作 —— 换成**单本的「下载」**：点开就是那个
       三选一面板（图集目录 / zip / PDF），与底部批量条走同一份代码，
       只是书单来自这一本而不是勾选集。 */
    id: 'download', label: '下载…', icon: 'download', ctx: true, panel: false,
    off: function (m) { return !m.localExists && !m.canDownload; },
    title: function (m, b) {
      var mem = b && b._setMembers && b._setMembers.length ? b._setMembers
        : ((b && typeof setMembersOf === 'function') ? setMembersOf(b) : null);
      if (mem && mem.length) return '下载这套合集（弹层里勾选要下哪几卷，可合并成一个文件）';
      if (m.canDownload) return '下载这本（频道里有 ' + m.remoteImages + ' 张可拉回来，也可以打包/导出）';
      return '下载这本（打包 zip / 导出 PDF）';
    },
    /* 合集卡的代表条目 id 只是第一卷 —— 不摊开的话弹层里只有一卷、也只能下第一卷。
       悬停按钮/右键拿到的常是 LIB.byId 的原始第一卷（没有 _setMembers），
       所以这里统一用 setMembersOf() 按 libSets 现算成员，再交给下载面板逐卷勾选。 */
    run: function (b) {
      var mem = (b && b._setMembers && b._setMembers.length) ? b._setMembers
        : ((b && typeof setMembersOf === 'function') ? setMembersOf(b) : null);
      if (mem && mem.length) {
        var setName = (b && b._set && b._set.name) || '';
        if (!setName && typeof LIBSET !== 'undefined' && typeof SETVIEW !== 'undefined') {
          try {
            var st = LIBSET.firstOfKey(SETVIEW.keyOf(b));
            if (st && st.name) setName = st.name;
          } catch (e) { }
        }
        return libOpenDownload(mem.slice(), setName);
      }
      return libOpenDownload([b]);
    }
  },
  {
    id: 'local', label: '打开本地文件夹', icon: 'folder', ctx: true, panel: false,
    desktopOnly: true,                       // 安卓上没有资源管理器
 // .23：判据一律用 localGone（b.localExists === false），不是 !m.localExists ——
    // 后端对补扫条目可能不给这个键，压成 false 会把有文件的书整个置灰。
    off: function (m) { return m.localGone; },
    title: function (m) { return m.localGone ? '本地文件夹已不在' : m.folder; },
    run: async function (b, m) {
      if (m.localGone) return toast('本地文件夹已不在：' + m.folder);
      try {
        var r = await post('/api/reveal', { path: m.folder });
        if (r && r.ok === false) toast('打开失败：' + (r.error || ''), 4500);
      } catch (e) { toast('打开失败：' + ((e && e.message) || e)); }
    }
  },
  {
    id: 'queue', label: '加入队列', icon: 'queue', ctx: true, panel: false,
    off: function (m) { return !m.folder; },
    run: async function (b, m) {
      try {
        var r = await post('/api/queue/add', {
          store: (window.RUNSTORE ? ((typeof RUNSTORE.defaultKey === 'function' ? RUNSTORE.defaultKey() : RUNSTORE.key()) || '') : ''),
          paths: [m.path]
        });
        var added = (r && r.added) || 0, already = (r && r.already) || 0;
        await callDep('queueStartRun');
        queueShowRunning();
        toast(added ? ('已加入队列 ' + added + ' 本，已开始跑')
          : (already ? '这本本来就在队列里，已把队列跑起来'
            : '没能加入队列（目录里没有图片？）'), 6000);
        setTimeout(loadLibrary, 1500);
      } catch (e) { toast('加入失败：' + ((e && e.message) || e)); }
    }
  },
  {
    id: 'queueTo', label: '加入队列到…', icon: 'queue', ctx: true, panel: false,
    off: function (m) { return !m.folder; },
    title: function () { return '先选目标库，再把这一本加入上传队列并开始'; },
    run: async function (b, m) {
      if (typeof RUNSTORE === 'undefined' || typeof RUNSTORE.pick !== 'function') {
        return toast('库列表还没加载出来，等一下再试', 4000);
      }
      if (typeof RUNSTORE.load === 'function') {
        try { await RUNSTORE.load(true); } catch (e) { }
      }
      var list = (typeof RUNSTORE.stores === 'function') ? RUNSTORE.stores() : [];
      if (!list.length) return toast('还没有可选的云端库，先去设置页添加一个', 5000);
      var row = await RUNSTORE.pick({ title: '加入队列到哪个库' });
      if (!row || !row.key) return;          // 取消：不发 add、不启动
      try {
        var r = await post('/api/queue/add', { store: row.key, paths: [m.path] });
        var added = (r && r.added) || 0, already = (r && r.already) || 0;
        await callDep('queueStartRun');
        queueShowRunning();
        toast(added ? ('已加入 ' + added + ' 本，传到 ' + row.label)
          : (already ? ('这本本来就在队列里，已把队列跑起来（原目标：' + row.label + '）')
            : '没能加入队列（目录里没有图片？）'), 6000);
        setTimeout(loadLibrary, 1500);
      } catch (e) { toast('加入队列到「' + row.label + '」失败：' + ((e && e.message) || e)); }
    }
  },
  {
 /* （「更改分类…都做」）——
       以前单本改分类只能绕：先勾上 → 底部批量条 →「更改分类」。两本书里挑一本改，
       要先把别的都取消勾选。这里直接把这**一本**交给同一份 mhRecategorize，
       库内是移动（瞬时）、库外是复制进库，与批量那条走完全一样的判断。 */
    id: 'recat', label: '更改分类…', icon: 'folder', ctx: true, panel: false,
    off: function (m) { return !(m.path || m.folder); },
    title: function () { return '把这一本挪到另一个分类（库内直接移动，库外的复制进来）'; },
    run: function (b) {
      if (typeof mhRecategorize !== 'function') {
        return toast('「更改分类」没加载出来，刷新一下试试');
      }
      return mhRecategorize([b]);
    }
  },
  {
 /* .10：漫画库一格现在代表一整套，但库里此前**没有建套入口** ——
       「想要选择漫画作为合集只能在上传页面进行，漫画虽能自动刷新为合集
       但是没有这个功能」。批量条上有「组成合集」（一次组一套），
       单本走这条"并入已有合集"。两处共用 SETVIEW.addToExisting。 */
    id: 'setadd', label: '加入已有合集', icon: 'queue', ctx: true, panel: false,
    off: function (m) { return !(m.path || m.folder); },
    title: function () { return '把这一本并进某套已有合集（新建一套用底部的「组成合集」）'; },
    run: function (b) {
      if (typeof SETVIEW === 'undefined' || typeof LIBSET === 'undefined') {
        return toast('合集功能没加载出来，刷新一下试试');
      }
      return SETVIEW.addToExisting(SETVIEW.keyOf(b), b.title || '');
    }
  },
  {
 /* （「移出合集…都做」）——
       在这之前想从一套里拿掉一卷，唯一的办法是**解散整套**（LIBSET.removeMember
       早就写好了，一直没有界面调它）。同一本可能在多套里，那就先问清是哪一套。
       剩下不到两卷时 removeMember 会把整条解散 —— 这话得当场说明白，
       不然人会以为"移出一卷，套还在"。 */
 /* （「移出合集我认为不如改为解散合集的作用」）——
       合集卡右键最该看到的是「解散这一套」，而不是「把这一本拿出来」。
       两条并存，解散排前面；文案也分开（解散 = 整套，移出 = 这一本）。 */
    id: 'setdissolve', label: '解散合集…', icon: 'setout', ctx: true, panel: false,
    showIf: function (m, b) {
      if (typeof LIBSET === 'undefined' || typeof SETVIEW === 'undefined') return false;
      var k = SETVIEW.keyOf(b);
      return !!(k && LIBSET.ofKey(k).length);
    },
    title: function () {
      return '把这一套拆散（只删分组，书一本都不动、上传记录也不动）';
    },
    run: async function (b) {
      var key = SETVIEW.keyOf(b);
      var sets = LIBSET.ofKey(key);
      if (!sets.length) return toast('这本不在任何合集里');
      var pick = sets[0];
      if (sets.length > 1) {
        var v = await appChoose('解散哪一套？',
          '这本同时在 ' + sets.length + ' 套里。',
          sets.map(function (s) {
            return { label: s.name + '（' + s.keys.length + ' 卷）', value: s.id, primary: true };
          }).concat([{ label: '取消', value: 'cancel' }]));
        if (!v || v === 'cancel') return;
        pick = LIBSET.byId(v) || pick;
      }
      if (!await appConfirm('解散《' + pick.name + '》？\n\n'
        + '这 ' + (pick.keys || []).length + ' 卷会变回各自独立的卡片。\n'
        + '只删这条分组 —— 书、上传记录、阅读页都不动。')) return;
      LIBSET.remove(pick.id);
      SETVIEW.refreshAll();
      toast('已解散《' + pick.name + '》', 5000);
    }
  },
  {
 /* （「这个移出合集的功能能不能自选啊？就像选择复制链接
       那样，不然有屁用」）—— 以前这条拿到的永远是**第 1 卷**（卡片 id 就是第一卷），
       别的卷根本选不到，等于只能拆头。现在先弹勾选面板，想移哪几卷就勾哪几卷。 */
    id: 'setremove', label: '移出合集…', icon: 'setout', ctx: true, panel: false,
    showIf: function (m, b) {
      if (typeof LIBSET === 'undefined' || typeof SETVIEW === 'undefined') return false;
      var k = SETVIEW.keyOf(b);
      return !!(k && LIBSET.ofKey(k).length);
    },
    title: function () {
      return '勾选要从它所在的合集里移出哪几卷（书本身不动，只是不再算那一套的卷）';
    },
    run: async function (b) {
      var key = SETVIEW.keyOf(b);
      var sets = LIBSET.ofKey(key);
      if (!sets.length) return toast('这本不在任何合集里');
      var pick = sets[0];
      if (sets.length > 1) {
        var v = await appChoose('从哪一套移出？',
          '这本同时在 ' + sets.length + ' 套里 —— 一次只能从一套里拿出来。',
          sets.map(function (s) {
            return { label: s.name + '（' + s.keys.length + ' 卷）', value: s.id, primary: true };
          }).concat([{ label: '取消', value: 'cancel' }]));
        if (!v || v === 'cancel') return;
        pick = LIBSET.byId(v) || pick;
      }
      var chosen = await pickSetMembers(pick);
      if (!chosen || !chosen.length) return;
      var left = (pick.keys || []).filter(function (k) { return chosen.indexOf(k) < 0; });
      /* 剩不到两卷就不构成一套了：和 LIBSET.removeMember 同一条规矩，
         只是这里一次可能拿走好几卷，所以直接判 left。 */
      var gone = left.length < 2;
      var ok = gone ? LIBSET.remove(pick.id) : LIBSET.setKeys(pick.id, left);
      if (!ok) return toast('移出失败（这条合集可能已经变了）');
      SETVIEW.refreshAll();
      var n = chosen.length;
      toast(gone
        ? ('已移出 ' + n + ' 卷；这套不足两卷，已解散')
        : ('已移出 ' + n + ' 卷，《' + pick.name + '》还剩 ' + left.length + ' 卷'), 5000);
    }
  },
  {
 /*：详情 / 属性。这些事实以前散在三处：悬停层（张数/库）、状态栏（路径）、
       阅读页（链接）。 问"右键缺什么"，这就是最该补的那条 —— 
       排查「这本到底传没传完、文件在哪、算哪一套」时需要一个地方一次看全。 */
    id: 'info', label: '详情 / 属性…', icon: 'info', ctx: true, panel: false,
    run: function (b) { return libShowInfo(b); }
  },
  {
 /* .8：label 从「删除记录」改成「删除」——
       和 dock 上那颗按钮同名。同一个动作不该有两个名字。
：现在它会先问「只移出」还是「移出并删文件」，所以名字带省略号
       （约定：带 … 的动作都是"先弹一层让你选"）。showIf 放开到 path/folder ——
       离线书、登记书也有删除入口了，两种书怎么删由 libDeleteFlow 分派。 */
    id: 'del', label: '删除…', icon: 'trash', danger: true, ctx: true, panel: false,
    showIf: function (m) { return !!(m.path || m.folder); },
    run: function (b) { return libDeleteFlow([b]); }
  },
  {
    id: 'import', label: '从 Telegraph 导入', icon: 'download',
    ctx: false, panel: true,
    run: function () { return callDep('openImportBox'); }
  }
];

var ACTION_BY_ID = {};
ACTIONS.forEach(function (a) { ACTION_BY_ID[a.id] = a; });

