/* ============================================================================
   漫画 · 状态与纯函数（重构版）
   ----------------------------------------------------------------------------
   职责：只保存漫画自己的状态 + 算数据。不碰 DOM、不发请求、**不重复造轮子**。
   复用的已有能力（都在 core.js，别在这里再写一份）：
     catFilter / catList / renderCats / esc / toast / api / post / appConfirm /
     copyText / pickFolder / isAndroid / applyThumbSize

   对外只暴露：
     LIBPURE —— 纯函数（可 node 单测）
     LIB     —— 书列表 / 队列中集合 / 体检结果 / 当前分类
     SEL     —— 多选集合 + Shift 锚点

   铁律（旧实现的教训）：
     1. 全选/区间/反选**只能作用于 LIB.visible()**（筛选后的可见列表）
     2. SEL 是**唯一真相**，DOM 只是投影
     3. 比较 id 前必须过 libKey()（否则 Number("disk:...") = NaN，这类书永远勾不上）
   ============================================================================ */
'use strict';

var LIBPURE = (function () {
  /** 归一 id：纯数字串 → Number，其余原样字符串。 */
  function libKey(raw) {
    var v = String(raw);
    return /^\d+$/.test(v) ? Number(v) : v;
  }

  /** 锚点到目标的区间 id（含两端）。锚点丢了 → 只选这一本；目标不在列表 → 空。 */
  function rangeIds(list, anchorId, id) {
    var ids = (list || []).map(function (x) { return x.id; });
    var b = ids.indexOf(id);
    if (b < 0) return [];
    var a = ids.indexOf(anchorId);
    if (a < 0) return [id];
    return ids.slice(Math.min(a, b), Math.max(a, b) + 1);
  }

  /** 可见项若已全选 → 全部取消；否则全部选中。返回**新集合**。 */
  function toggleAllIds(visibleIds, selSet) {
    var all = visibleIds.length > 0 && visibleIds.every(function (i) { return selSet.has(i); });
    var out = new Set(selSet);
    visibleIds.forEach(function (i) { if (all) out.delete(i); else out.add(i); });
    return out;
  }

  /** 逐个翻转可见项，可见之外保持不动。返回**新集合**。 */
  function invertIds(visibleIds, selSet) {
    var out = new Set(selSet);
    visibleIds.forEach(function (i) { if (out.has(i)) out.delete(i); else out.add(i); });
    return out;
  }

  /** 路径归一（"队列中"标记与目录比较共用）——统一走全站唯一实现 window.normPath（lib-dom.js）。 */
  var normPath = window.normPath;

  /** child 是否在 parent 之下（同一条归一规则）。 */
  function pathUnder(child, parent) {
    var c = normPath(child), p = normPath(parent);
    if (!c || !p) return false;
    return c === p || c.indexOf(p + '/') === 0;
  }

  /** 容器条目：这个目录下还有别的书 → 它其实是"整库/整分类"被当成一本书。
   *
   *  ⚠ 比的是 **b.path**（这本书自己的目录），不是 b.folder（它的父目录）。
   *    拿 folder 比等于问"我父目录下还有没有别的书"—— 同一个分类里的书全都满足，
   *    于是整排卡片跳出红色的「整库/容器」。
   *    归档书（path 是 .zip/.pdf）由调用方先排掉，这里不管。
   */
  function isContainerBook(b, all) {
    if (!b) return false;
    var self = normPath(b.path || b.folder);
    if (!self) return false;
    return (all || []).some(function (o) {
      if (!o || o === b) return false;
      var of = normPath(o.folder || o.path);
      return !!of && of !== self && pathUnder(of, self);
    });
  }

 /** 云包目录：<mangaRoot>\.cloudpack（.3 起云包放这里，见 cloudpack.py）。
   *  为什么必须滤掉：/api/reader/arch 有路径守卫、只许读 mangaRoot 之内，
   *  所以云包**必须**放在根目录里；代价是扫描器把 .cloudpack 当成一本 count=0
   *  的书扫出来（实测：/api/manga 与 /api/library 各多一条 title=".cloudpack"）。
   *  两个出口都跑这个判据，界面上就干净了。
   *  纯字符串判断，不碰文件系统 —— 目录还没建、或已经清空时同样成立。 */
  function isCloudpackPath(p) {
    var s = normPath(p);
    if (!s) return false;
    /* ⚠ 必须按**整段目录名**比，不能用 indexOf('/.cloudpack') 糊过去：
       那样 ".cloudpackx" / ".cloudpack_backup" 会被一起误杀（实测踩到）。
       这里把路径切成段，只要有一段**正好等于** ".cloudpack" 就算命中。 */
    var segs = s.split('/');
    for (var i = 0; i < segs.length; i++) {
      if (segs[i] === '.cloudpack') return true;
    }
    return false;
  }

  /** 这条书/扫描条目是否要在界面上藏起来（云包容器本身）。 */
  function isHiddenEntry(b) {
    if (!b) return false;
    return isCloudpackPath(b.path) || isCloudpackPath(b.folder) || isCloudpackPath(b.title);
  }

  /** 计数文案：`N 部 · M 页 · X GB` —— **和动画库逐字同句式**。
   *
 *：单位从「本」改成「部」。「统一漫画库这 38 本为 38 部的描述」——
   *  书架上的一格是一部作品（可能包含多话/多卷），叫「本」会跟"卷"混。
   *
   *  「漫画库与动画库的图内相关文字还tm是不统一的，我说过统一为
   *  动画库的就tm不做不听」。以前这里只返回 `total + ' 部'`，注释还写着"和动画库同一个
   *  口径"—— 写的是愿望不是事实。现在真按三段拼：
   *    ① `N 部`      作品数（= 书架上的格数）
   *    ② `M 页`      这 N 部加起来的总页数（b.totalImages；归档书没有这个字段时
   *                  退回 b.count，再没有就跳过不计）
   *    ③ `X GB`      总占用（b.bytes → fmtBytes()，core.js 里那唯一一份）
   *  动画库是 `N 部 · M 集 · X GB`（anime.js），第二段的量词按介质取词：
   *  动画论"集"、漫画论"页"，其余完全一致（`·` 分隔、GB 两位小数、11.5px/--sub）。
   *
   *  @param total 部数（= 列表长度）
   *  @param extra 可选 `{ pages, bytes }` 聚合值；缺省/为 0 时那一段直接不出现
   *               （空库、或后端没给 totalImages 时不硬写"0 页"）。 */
  function countText(total, extra) {
    var bits = [total + ' 部'];
    var pages = Number(extra && extra.pages) || 0;
    var bytes = Number(extra && extra.bytes) || 0;
    if (pages > 0) bits.push(pages + ' 页');
    if (bytes > 0) bits.push((typeof fmtBytes === 'function') ? fmtBytes(bytes)
      : (bytes / 1073741824).toFixed(2) + ' GB');
    return bits.join(' \u00b7 ');
  }

  return {
    libKey: libKey, rangeIds: rangeIds, toggleAllIds: toggleAllIds,
    invertIds: invertIds, normPath: normPath, pathUnder: pathUnder,
    isContainerBook: isContainerBook, countText: countText,
    isCloudpackPath: isCloudpackPath, isHiddenEntry: isHiddenEntry
  };
})();

/** 用 core.js 已有的 catFilter 做筛选（不重复实现）。 */
function libFilter(list, cur) {
  if (cur === '~uncat~') return (list || []).filter(function (b) { return !b || !(b.category || ''); });
  return (typeof catFilter === 'function') ? catFilter(list, cur)
    : (cur ? (list || []).filter(function (b) { return (b.category || '') === cur; })
      : (list || []).slice());
}

/* 漫画库排序（补「最早」）。
   放在 lib-state 里而不是渲染层：计数、全选、连选都走 visible()，三处必须同一个顺序。
   `time` 直接返回原顺序 —— 后端已经按 mtime 降序排好，再排一遍既多余也容易排错。 */
function libSorted(list) {
  var k = (typeof PREF !== 'undefined' && PREF.libSort) || 'time';
  if (k === 'time' || !list || !list.length) return list;
  var out = list.slice();
  if (k === 'timeAsc') {
    out.sort(function (a, b) { return (Number(a.mtime) || 0) - (Number(b.mtime) || 0); });
  } else if (k === 'name') {
    out.sort(function (a, b) {
      return String(a.title || '').localeCompare(String(b.title || ''), 'zh');
    });
  } else if (k === 'pages') {
    out.sort(function (a, b) {
      return (Number(b.totalImages) || 0) - (Number(a.totalImages) || 0);
    });
  } else if (k === 'size') {
    out.sort(function (a, b) {
      return (Number(b.bytes) || 0) - (Number(a.bytes) || 0);
    });
  }
  return out;
}

/** 「只看」筛选（用户：「需要最新/最早/合集/离线」）。
    排序决定**顺序**，筛选决定**范围** —— 这是两件事，混成一组控件会既挤又难懂。
    · 合集：只留合集卡（一套多卷只占一格的那种）
    · 离线：只留「还没上传云端」的书 —— 与卡片「离线」小标同一判据（diskOnly === true 且本地文件还在）
    ⚠ 不能用 localExists 当离线：那只会排除盘上已删除的书，已上传的书也会混进来。 */
function libOnly(list) {
  var o = (typeof PREF !== 'undefined' && PREF.libOnly) || {};
  var arr = list || [];
  if (o.set) arr = arr.filter(function (b) { return !!(b && b._set); });
  if (o.offline) arr = arr.filter(function (b) { return !!(b && b.diskOnly === true && b.localExists !== false); });
  return arr;
}

var LIB = (function () {
  var books = [], queued = new Set(), stale = null, category = '';
  // 左栏搜索词。
  // 放在可见性这一层，全选/反选/计数/「生成缺失链接」自动跟着走，不各改一遍。
  var query = '';
 /*：按库筛选（'' = 全部）。用户：「怎么知道漫画各自都在什么库呢？但是我不想
     继续在漫画里头搞更多标签了」—— 所以不加卡片标签，改成工具栏一枚按钮 + 这一层筛选。
     和 query 一样放在可见性这一层：计数 / 全选 / 批量动作自动跟着走，不各改一遍。 */
  var storeFilter = '';
 /* 云端页：只剩一个前端态开关。
     cloudBooks / cloudSel 都删了 —— 新实现（lib-view.js 的 _cloudData）自己管数据，
     不再借 visible() 投影；云端也不再参与 SEL / 全选 / 批量条，留着一份"影子书单"
     只会让人以为切回本机库后那些书还在。 */
  var cloudMode = false;

  /* 当前全局范围（套库筛选/搜索/只看合集离线/合并/折叠，只跳过分类筛选）——
     visible() 与左栏分类计数的 pool() 共用这一条过滤管道，保证口径一致。 */
  function collect(skipCat) {
    var list = skipCat ? (books || []).slice() : libFilter(books, category);
    if (storeFilter) {
      list = (list || []).filter(function (b) { return (b.store || '') === storeFilter; });
    }
    if (query) {
      var hit = (typeof bookHit === 'function') ? bookHit
        : function () { return true; };
      list = (list || []).filter(function (b) { return hit(b, query); });
    }
    /* .4 同名合并：**必须在这一层合并**。渲染、计数、全选/反选、Shift 连选
       全都只看 visible()，在别处各合并一次必然对不上（格子 35 个、计数写 36 本）。 */
    var merged = (typeof LIBMERGE !== 'undefined') ? LIBMERGE.group(list || []) : (list || []);
    /* .9 合集：在"同名合并"之后再折一层 —— 一套里的几卷只占一格。
       顺序不能反：先合集会把图集/压缩包那对形态拆开（它们还没被同名合并并成一格）。 */
    var out = (typeof SETVIEW !== 'undefined' && SETVIEW.collapse)
      ? SETVIEW.collapse(merged) : merged;
    /* 「只看合集 / 只看离线」放在最后：合集卡是 collapse 之后才存在的对象，
       在它之前过滤 `_set` 会一条都命不中。 */
    return libSorted(libOnly(out));
  }

  /* 分类/搜索词变了，之前勾选的书可能已不在当前可见范围：
     与切库（bind.js）同一口径清空 SEL，避免「已选 N 本」和批量动作作用范围错位。 */
  function clearSelForFilterChange() {
    if (typeof SEL !== 'undefined' && SEL && typeof SEL.clear === 'function') SEL.clear();
  }

  return {
    get books() { return books; },
    setBooks: function (list) { books = Array.isArray(list) ? list : []; },
    get category() { return category; },
    setCategory: function (c) {
      var next = c || '';
      if (next === category) return;
      category = next;
      clearSelForFilterChange();
    },
    get query() { return query; },
    get storeFilter() { return storeFilter; },
    setStoreFilter: function (v) { storeFilter = String(v || ''); },
    setQuery: function (v) {
      var next = String(v == null ? '' : v);
      if (next === query) return;
      query = next;
      clearSelForFilterChange();
    },
    get cloudMode() { return cloudMode; },
    setCloudMode: function (v) { cloudMode = !!v; },   // 再点取反返回本机库；category 原样保留
    /** 当前可见（筛选后、保持渲染顺序）—— 全选/区间/反选只能用这个。
     *  云端态不调它：renderLibrary 一进门就分派给 renderCloudList 了。
     *  排序/合并/合集折叠/只看筛选都在 collect() 里（最后一步），计数与全选同序。 */
    visible: function () { return collect(false); },
    /** 当前全局范围（套库筛选/搜索/只看合集离线/合并/折叠，只跳过分类筛选）：
     *  左栏分类面板计数用它，保证分类徽章数字 = 点进去后看到的部数。 */
    pool: function () { return collect(true); },
    /** 全部书按同名合并（左栏分类计数用 —— 与网格显示同一个数）。 */
    grouped: function () {
      return (typeof LIBMERGE !== 'undefined') ? LIBMERGE.group(books) : books;
    },
    setQueuedPaths: function (paths) { queued = new Set((paths || []).map(LIBPURE.normPath)); },
    isQueued: function (folder) { return queued.has(LIBPURE.normPath(folder)); },
    get stale() { return stale; },
    setStale: function (s) { stale = s; },
    byId: function (id) {
      var k = LIBPURE.libKey(id);
      for (var i = 0; i < books.length; i++) {
        if (LIBPURE.libKey(books[i].id) === k) return books[i];
      }
      return null;
    },
    /** 按路径找一本书（归一后比）。
     *  为什么需要：上传页只有**路径**（磁盘扫描结果里没有书架对象），
     *  而"上传页删除"要顺手把对应的上传记录也删掉，得先拿到书架那条的 id。
     *  ⚠ 比的是 path（归档书 path 是那个 zip/pdf），别拿 folder 比 ——
     *    folder 对归档书只是父目录，会把整个分类认成一本。 */
    byPath: function (p) {
      var k = LIBPURE.normPath(p);
      if (!k) return null;
      for (var i = 0; i < books.length; i++) {
        var b = books[i];
        if (LIBPURE.normPath(b.path || b.folder) === k) return b;
      }
      return null;
    }
  };
})();

var SEL = (function () {
  var ids = new Set(), anchor = null;

  function sync() { if (typeof syncSelUI === 'function') syncSelUI(); }

  return {
    get size() { return ids.size; },
    has: function (id) { return ids.has(LIBPURE.libKey(id)); },
    toggle: function (id) {
      var k = LIBPURE.libKey(id);
      if (ids.has(k)) ids.delete(k); else ids.add(k);
      anchor = k;
      sync();
    },
    /** B3 划选用：**幂等**置位（on=true 就是选中，不是翻转），只改内部集合、
     *  **不调 sync()** —— 拖动中每格都 sync 会把整表重投影一遍，划几十格明显卡。
     *  拖动全程只碰 DOM，收尾时用 setMany() 一次性落进 SEL 这个唯一真相。
     *  这里也**不动 anchor**：划选不是 Shift 连选，不该改连选锚点。 */
    setOne: function (id, on) {
      var k = LIBPURE.libKey(id);
      if (on) ids.add(k); else ids.delete(k);
    },
    /** B3 划选收尾：pairs = [{id, on}, ...]，全部应用后**只 sync() 一次**。
     *  拖动过程按格子去重后攒在这里（同一格反复经过只留最后一次状态）。 */
    setMany: function (pairs) {
      (pairs || []).forEach(function (p) {
        if (!p) return;
        var k = LIBPURE.libKey(p.id);
        if (p.on) ids.add(k); else ids.delete(k);
      });
      sync();
    },

    /** Shift 连选：把区间内全部加入（只增不删，与旧实现一致）。 */
    rangeTo: function (id) {
      LIBPURE.rangeIds(LIB.visible(), anchor, LIBPURE.libKey(id)).forEach(function (i) { ids.add(i); });
      anchor = LIBPURE.libKey(id);
      sync();
    },
    countVisible: function () {
      var vis = LIB.visible();
      var n = 0;
      for (var i = 0; i < vis.length; i++) { if (ids.has(LIBPURE.libKey(vis[i].id))) n++; }
      return n;
    },
    toggleAllVisible: function () {
      ids = LIBPURE.toggleAllIds(LIB.visible().map(function (b) { return b.id; }), ids);
      anchor = null;
      sync();
    },
    invertVisible: function () {
      ids = LIBPURE.invertIds(LIB.visible().map(function (b) { return b.id; }), ids);
      sync();
    },
    clear: function () { ids = new Set(); anchor = null; sync(); },
    /** 选中的书（按 LIB.books 原顺序；合集展开后只保留当前可见成员）。 */
    selectedBooks: function () {
      var picked = LIB.books.filter(function (b) { return ids.has(LIBPURE.libKey(b.id)); });
 /* .9 合集：库里一张合集卡代表整卷一套，但 SEL 里只有**第一卷**那个 id。
         批量动作（复制链接 / 加入队列 / 下载 / 删除）必须先摊成每一卷，
         否则"勾这套→批量删除"只删第一卷，剩三卷孤零零留在库里（很危险）。
         摊开后再按 LIB.visible() 过滤：筛选下不可见的成员卷不得进入批量动作。 */
      var canExpand = (typeof SETVIEW !== 'undefined' && SETVIEW && typeof SETVIEW.expandBooks === 'function');
      var out = canExpand ? SETVIEW.expandBooks(picked) : picked;
      if (canExpand && typeof LIB.visible === 'function') {
        var vis = LIB.visible() || [];
        var ok = Object.create(null);
        vis.forEach(function (v) {
          if (!v) return;
          if (v.id != null) ok[String(LIBPURE.libKey(v.id))] = 1;
          if (v._setMembers && v._setMembers.length) {
            v._setMembers.forEach(function (m) {
              if (m && m.id != null) ok[String(LIBPURE.libKey(m.id))] = 1;
            });
          }
        });
        out = out.filter(function (b) { return b && b.id != null && ok[String(LIBPURE.libKey(b.id))]; });
      }
      return out;
    }
  };
})();

/* ============================================================================
 MHIDDEN —— 「从库里移除」（.6）
   ----------------------------------------------------------------------------
    实测：离线书（盘上有、从没上传过 = diskOnly）点「删除记录」
   什么都不做，弹一句「选中的都是「未生成链接」的书，没有记录可删」。
   原因不是 bug 写错了，而是那条动作调的是后端 /api/library/delete，删的是
   **上传记录**；离线书压根没有记录，后端也没有任何"删本地书"的路由。

   他当场定的口径「库里删除啊，隐藏是啥意思，本地肯定不会删」。
   所以这里做的是：**把路径记进忽略名单，盘上的文件一个都不动**，
   loadLibrary 拉回书单时过滤掉。要找回来：漫画「更多 ⋯」→「恢复已移除的书」。

   ⚠ 存 config.json 的 hiddenBooks —— POST /api/config 是**合并保存、没有白名单**
     （libSets 就是这么存的，实测能落盘能读回）；/api/ui_pref 有白名单，别用它。
   ⚠ 匹配口径用 b.path：archiveFile 书的 path 是那个 .zip/.pdf，folder 只是父目录，
     拿 folder 去比会把整个分类目录一起藏掉。
   ============================================================================ */
var MHIDDEN = (function () {
  var keys = [];                 // 规范化后的路径
  var loaded = false, job = null;
  var SYNC_KEY = 'mh:hiddenBooksSync';

  function norm(p) {
    try { return LIBPURE.normPath(p); } catch (e) { return String(p || '').toLowerCase(); }
  }

  function applyList(raw) {
    keys = (Array.isArray(raw) ? raw : []).map(norm).filter(Boolean);
    loaded = true;
  }

  function broadcast() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.setItem(SYNC_KEY, JSON.stringify({ keys: keys, t: Date.now() }));
      }
    } catch (e) { /* 隐私模式/沙盒没有 localStorage：仅本页生效 */ }
  }

  /** 配置广播（本页 POST /api/config 或跨标签 storage）→ 同步最新 hiddenBooks。 */
  function onConfigChange(ev) {
    job = null;
    var detail = ev && ev.detail;
    var cfg = detail && (detail.config || detail);
    if (cfg && Array.isArray(cfg.hiddenBooks)) {
      applyList(cfg.hiddenBooks);
      return;
    }
    loaded = false;
    load();
  }

  function onStorage(ev) {
    if (!ev || ev.key !== SYNC_KEY || !ev.newValue) return;
    try {
      var d = JSON.parse(ev.newValue);
      if (d && Array.isArray(d.keys)) {
        job = null;
        applyList(d.keys);
      }
    } catch (e) { /* 脏广播忽略，下次 load 会重读配置 */ }
  }

  /** 读一次配置（多次调用共用同一个请求）。必须在过滤书单之前 await 过。 */
  function load() {
    if (job) return job;
    job = (async function () {
      try {
        var d = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
        var c = (d && d.config) || {};
        applyList((c && c.hiddenBooks) || []);
      } catch (e) { /* 读不到就当没藏过：宁可多显示，也别把用户的库变空 */ }
      loaded = true;
      return keys;
    })();
    return job;
  }

  async function save(next) {
    keys = (next || []).map(norm).filter(Boolean);
    loaded = true;
    try {
      await post('/api/config', { hiddenBooks: keys });
      broadcast();
    } catch (e) { /* 只在本次会话生效 */ }
    return keys;
  }

  /* 配置变更/跨标签事件订阅：MHIDDEN 单例加载后挂一次监听。 */
  if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
    window.addEventListener('mh:configchange', onConfigChange);
    window.addEventListener('storage', onStorage);
  }

  return {
    load: load,
    isLoaded: function () { return loaded; },
    list: function () { return keys.slice(); },
    count: function () { return keys.length; },
    /** 精确匹配 → 目录级前缀匹配（`d + '/'` 边界，避免 cat 误伤 cat2）。 */
    has: function (p) {
      var k = norm(p);
      if (!k) return false;
      for (var i = 0; i < keys.length; i++) {
        var d = keys[i];
        if (k === d || k.indexOf(d + '/') === 0) return true;
      }
      return false;
    },
    /** 加一批路径进忽略名单，返回"现在一共藏了几本"。 */
    add: async function (paths) {
      var set = keys.slice();
      (paths || []).forEach(function (p) {
        var k = norm(p);
        if (k && set.indexOf(k) < 0) set.push(k);
      });
      await save(set);
      return set.length;
    },
    clear: async function () { await save([]); return 0; },
    /** 从忽略名单里放出一批路径（连同它们**下面**的书）。
     *
     *  什么时候用：用户主动把东西拖进来 / 登记成来源 —— 这是"我要看到它"的
     *  明确表达，隐藏名单必须让路。不放的话会出现：宿主回"已在库"、提示写
     *  「已进漫画库」，而书架一本都没有（实测）。
     *  只往下放、不往上放（不碰父目录的记录）：他藏了整个分类时，拖其中一本
     *  进来不该把同分类另外几十本一起翻出来。
     *  读不到 MHIDDEN 的场景（浏览器预览）自己 catch，调用方不用管。 */
    forget: async function (paths) {
      var drop = (paths || []).map(norm).filter(Boolean);
      if (!drop.length || !keys.length) return keys.length;
      var kept = keys.filter(function (k) {
        for (var i = 0; i < drop.length; i++) {
          var d = drop[i];
          if (k === d || k.indexOf(d + '/') === 0) return false;
        }
        return true;
      });
      if (kept.length !== keys.length) await save(kept);
      return kept.length;
    }
  };
})();
