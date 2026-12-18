/** 在线源子模块：ui.js（从 online-src.js 拆分）：界面渲染：首页 / 分类 / 收藏 / 卡片与事件。 */
window.MHONLINE_UI = function (O) {
  'use strict';
  var OU = window.ONLINE_UTILS;
  var isMapLike = OU.isMapLike, pairs = OU.pairs, leafTitle = OU.leafTitle;
  var isLeaf = OU.isLeaf, flatChapters = OU.flatChapters, esc0 = OU.esc0;


  // ================= 界面 =================
  /* 页面结构照 VeneraNext 的信息层级来，但**皮**必须和书架同一套：
        [源 ▾] [共 N 本] [搜索框] … [分类] [刷新] [回到书架]   ← 与 .libhead 同规格
        [探索页1][探索页2]…                                    ← 源自己声明的 explore[].title
        ─────────────────────────
        分区标题 / 封面网格 / 分页
     搜索只是入口之一：多数源的主界面是「探索页」，那里才有推荐和分类。
  */

  /* 收藏逻辑在 online-fav.js；这里只把当前状态和 UI 回调注入进去。 */
  var FAV = window.ONLINE_FAV({
    S: O.S, api: api, post: post, renderHome: renderHome, loadInst: O.loadInst,
    coverSpec: O.coverSpec, flatChapters: flatChapters, toast: toast
  });
  var favAll = FAV.all, favPull = FAV.pull, favSave = FAV.save;
  var favKey = FAV.key, favHas = FAV.has, favCount = FAV.count;
  var favList = FAV.list, favSaveCover = FAV.saveCover, favInst = FAV.inst;
  var favRefreshCover = FAV.refreshCover, favFixAll = FAV.fixAll;
  var favToggle = FAV.toggle, checkFavs = FAV.check;


  function curSource() {
    return O.S.sources.filter(function (s) { return s.key === O.S.cur; })[0] || null;
  }

  // 选项默认值：search.optionList 与 categoryComics.optionList 是同一套写法
  function optionsFrom(list) {
    return (list || []).map(function (o) {
      if (o && 'default' in o) return o.default;
      var first = o && o.options && o.options[0];
      if (first && typeof first === 'object') return first.value;
      if (typeof first === 'string') return first.split('-')[0];
      return '';
    });
  }

  /* 搜索的统一入口。两种契约：按页码的 load / 按游标的 loadNext（ehentai 只有后者）。
     界面和自检都走这里，否则"自检报错、界面正常"这种假红会一直存在。 */
  function runSearch(inst, kw) {
    var opts = optionsFrom(inst.search && inst.search.optionList);
    if (!inst.search) throw new Error('这个源不支持搜索');
    if (typeof inst.search.load === 'function') return inst.search.load(kw, opts, 1);
    if (typeof inst.search.loadNext === 'function') return inst.search.loadNext(kw, opts, null);
    throw new Error('这个源不支持搜索');
  }

  function hasCategory() {
    var c = O.S.inst && O.S.inst.category;
    return !!(c && (c.parts || []).length);
  }

  /* 分类：parts 里 fixed / dynamic 两种能直接列出来；random 要标签关键词，跳过。
     每项带上 target 的 category / param —— 那是 categoryComics.load 的入参。 */
  function categoryGroups() {
    var out = [];
    var parts = (O.S.inst && O.S.inst.category && O.S.inst.category.parts) || [];
    parts.forEach(function (p) {
      var rows = p.categories || [];
      if ((!rows || !rows.length) && typeof p.loader === 'function') {
        try { rows = p.loader() || []; } catch (e) { rows = []; }
      }
 /* 两种写法都要认：
         · `categories: ["每週必看", …]` + 平行的 `categoryParams: ["doujin", …]`
           （jm 就是这个形状）—— 字符串本身是**显示名**，param 在下标对应的数组里；
         · `categories: [{label, target:{attributes:{category,param}}}]`（别的源）。
         上一版只认第二种，jm 的十几个分类全渲染成**没有字的白色胶囊**
         。 */
      var params = p.categoryParams || [];
      (rows || []).forEach(function (c, i) {
        if (typeof c === 'string') {
          out.push({ group: p.name || '', label: c, category: c,
                     param: params[i] || '' });
          return;
        }
        var a = (c && c.target && c.target.attributes) || {};
        out.push({
          group: p.name || '',
          label: c.label || c.name || '',
          category: a.category || c.label || c.name || '',
          param: a.param || params[i] || ''
        });
      });
    });
    return out;
  }

  // ---------------- 画 ----------------
  function toolbarHtml() {
    var cur = curSource();
    var fc = favCount();
 /* 搜索框（重做）：原来是 <input type=search> + 一颗黑方块按钮，
       search 类型没吃到 01-base.css 的 input[type=text] 规则，于是原生白底直角
       直接糊在暖色界面上（「搜索栏太板正实在不符合软件 ui 设计」）。
       现在是胶囊：放大镜嵌在左、箭头按钮嵌在右，聚焦才描边 —— 与左栏标签、
       详情页章节格同一套圆角语言。 */
    return '<div class="onbar">'
      /* 「库」与漫画库顶栏严格同位置、同入口，统一走「只看哪个库」面板切换。 */
      + O.storeBtnHtml()
      + '<button type="button" class="onsrc" id="onPickSrc" title="换一个源 / 删源 / 添加源">'
      + '<b>' + esc0(cur ? cur.name : '选源') + '</b><i>▾</i></button>'
      + '<span class="oncount" id="onCount">' + esc0(O.S.countText || '') + '</span>'
      + '<span class="onfind">'
      + '<svg class="onfindico" viewBox="0 0 16 16" aria-hidden="true">'
      + '<circle cx="7.1" cy="7.1" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>'
      + '<input id="onQ" type="search" placeholder="搜漫画名 / 作者" value="' + esc0(O.S.q) + '">'
      + '<button class="onfindgo" type="button" id="onGo" title="搜索（回车也行）">'
      + '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.6 8h8.4"/>'
      + '<path d="M9 4.8 12.2 8 9 11.2"/></svg></button>'
      + '</span>'
      + '<span class="sp"></span>'
      + (hasCategory() ? '<button class="ghost small" type="button" id="onCat">分类</button>' : '')
      + '<button class="ghost small' + (O.S.favOpen ? ' on' : '') + '" type="button" id="onFav"'
      + ' title="收藏（存在本机，不跟账号走）">收藏' + (fc ? ' ' + fc : '') + '</button>'
      + '<button class="ghost iconbtn" type="button" id="onReload" title="刷新这一页">'
      + '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.6 8A4.6 4.6 0 1 1 11 4.5"/>'
      + '<path d="M12.9 1.7v3.2h-3.2"/></svg></button>'
      + '</div>';
  }

  function tabsHtml() {
    var ex = (O.S.inst && O.S.inst.explore) || [];
    if (ex.length < 2) return '';
    return '<div class="ontabs">' + ex.map(function (e, i) {
      return '<button type="button" class="ontab' + (O.S.tab === i ? ' on' : '') + '"'
        + ' data-t="' + i + '">' + esc0(e.title || ('页 ' + (i + 1))) + '</button>';
    }).join('') + '</div>';
  }

 /* 卡片悬浮层：原来只有一颗「阅读」+ 一行「点卡片看详情」，
     一整块黑蒙版就为了一个按钮 —— "设计的太他妈丑"。现在两个动作：
     阅读（进阅读器）、收藏（本机留档，下次不用重搜），下面那行改成真实元信息
     （作者 / 更新时间），没有元信息时才退回提示语。 */
  function cardHtml(c) {
    var cover = c.__cover || '';
    var sub = c.subtitle || '';
    var fav = favHas(c.id);
    /* data-notip：内容卡不弹浮签（跟漫画库书卡同一条规矩，见 ui-tip.js 的 infoOf） */
    return '<div class="thumbcell oncell" data-c="' + esc0(c.id) + '"'
      + ' data-notip="1" title="' + esc0(c.title || '') + '">'
      + (cover ? '<img class="skel" src="' + cover + '" loading="lazy" decoding="async" alt="">'
        : '<img class="skel" data-cover="' + esc0(c.id) + '" loading="lazy" decoding="async" alt="">')
      + '<div class="tcname">' + esc0(c.title || '（没有书名）') + '</div>'
      + '<div class="tcmeta"><span>' + esc0(sub) + '</span></div>'
      + '<div class="tchover">'
      + '<div class="onhacts">'
      + '<button type="button" class="ghost small" data-read="' + esc0(c.id) + '">阅读</button>'
      + '<button type="button" class="ghost small onfav' + (fav ? ' on' : '') + '"'
      + ' data-fav="' + esc0(c.id) + '" title="' + (fav ? '取消收藏' : '收藏') + '">'
      + (fav ? '★' : '☆') + '</button>'
      + '</div>'
      + '<div class="tclink">' + esc0(sub || '点卡片看详情') + '</div>'
      + '</div></div>';
  }

  /* 收藏页：独立一张网格，不复用 cardHtml —— 收藏项的源可能不是当前源，
     点进去之前要先切源，交互和普通结果不一样。 */
  function favHtml() {
    var list = favList();
    if (!list.length) {
      return '<div class="on-empty"><b>这个源还没有收藏</b>'
        + '<p>在卡片上点 ☆ 就会存到这里。收藏按源分开；存在本机，不跟账号走。</p></div>';
    }
    return '<div class="onsechead"><b>收藏</b><span class="on-sub">' + list.length + ' 本</span>'
      + '<button type="button" class="ghost small" id="onFavCheck"'
      + ' title="逐个源问一次有没有新章节（第一次只记基线，不报更新）">检查更新</button>'
      + '<button type="button" class="ghost small" id="onFavBack">返回浏览</button></div>'
      + '<div class="thumbgrid ongrid">' + list.map(function (f) {
        var src = curSourceOf(f.s);
 /*：`data-notip` —— 收藏卡也是内容卡，别让书名 title 被收编成浮签
 （跟漫画书卡同一个道理，只改了那边）。
           img 上的 `data-fkey/favsrc/favid` 是**破图自愈**用的：换包/换 data 之后
           用户目录里没有那张图（或者老版本压根没存），`<img>` 就会裂成 alt 文本。
           下面挂一条 error 捕获（error 不冒泡，所以必须 capture）→ 重新问源站取一次。 */
        return '<div class="thumbcell oncell onfavcell" data-fs="' + esc0(f.s) + '"'
          + ' data-fc="' + esc0(f.id) + '" data-notip="1" title="' + esc0(f.title || '') + '">'
          + '<img class="skel" src="' + esc0(f.cover || '') + '" loading="lazy" decoding="async" alt=""'
          + ' data-fkey="' + esc0(favKey(f.s, f.id)) + '"'
          + ' data-fsrc="' + esc0(f.s) + '" data-fid="' + esc0(f.id) + '">'
          + '<div class="tcname">' + esc0(f.title || '（没有书名）')
          + (f.up ? '<b class="onup" title="比上次多 ' + f.up + ' 话">+' + f.up + '</b>' : '')
          + '</div>'
          + '<div class="tcmeta"><span>' + esc0(f.sub || (src ? src.name : f.s)) + '</span></div>'
          + '<div class="tchover"><div class="onhacts">'
          + '<button type="button" class="ghost small" data-fopen="1">打开</button>'
          + '<button type="button" class="ghost small onfav on" data-fdel="1" title="取消收藏">★</button>'
          + '</div><div class="tclink">' + esc0(src ? src.name : f.s) + '</div></div>'
          + '</div>';
      }).join('') + '</div>';
  }

 /* 收藏封面破图自愈。
     场景：账本从用户目录恢复了，但图片文件不在（换包 / 老版本没存 / 手动清了 data）。
     表现就是用户截的那排裂图 —— 左边一个小图标断位，书名被 alt 文本撑爆。
     error 事件**不冒泡**，所以只能 capture 阶段在 document 上听；每张图只试一次，
     避免源站一直 404 时打成死循环。 */
  document.addEventListener('error', function (ev) {
    var img = ev.target;
    if (!img || img.tagName !== 'IMG' || !img.getAttribute) return;
    var key = img.getAttribute('data-fkey');
    if (!key || img.getAttribute('data-fix') === '1') return;
    img.setAttribute('data-fix', '1');
    favRefreshCover(img.getAttribute('data-fsrc') || '', img.getAttribute('data-fid'), key);
  }, true);

  function curSourceOf(key) {
    return O.S.sources.filter(function (s) { return String(s.key) === String(key); })[0] || null;
  }

  function gridHtml(list) {
    if (!list.length) return '<p class="on-tip">这里没有内容。</p>';
    return '<div class="thumbgrid ongrid">' + list.map(cardHtml).join('') + '</div>';
  }

  function sectionsHtml(secs) {
    return secs.map(function (sec, si) {
      var expanded = O.S.expand[si];
      var rows = expanded ? sec.comics : sec.comics.slice(0, 12);
      var more = sec.comics.length > 12 && !expanded;
      return '<section class="onsec">'
        + '<div class="onsechead"><b>' + esc0(sec.title || '推荐') + '</b>'
        + '<span class="on-sub">' + sec.comics.length + ' 本</span>'
        + (more ? '<button type="button" class="ghost small onmore" data-s="' + si + '">'
          + '展开 ' + sec.comics.length + ' 本</button>' : '')
        + '</div>' + gridHtml(rows) + '</section>';
    }).join('');
  }

  function pagerHtml(v) {
    if (v.cursor) {
      if (!v.next) return '';
      return '<div class="onpager"><span>第 ' + v.page + ' 页</span>'
        + '<button class="ghost small" type="button" id="onNext">下一页</button></div>';
    }
    if (!v.maxPage || v.maxPage <= 1) return '';
    return '<div class="onpager">'
      + '<button class="ghost small" type="button" id="onPrev"' + (v.page > 1 ? '' : ' disabled') + '>上一页</button>'
      + '<span>第 ' + v.page + ' / ' + v.maxPage + ' 页</span>'
      + '<button class="ghost small" type="button" id="onNext"'
      + (v.page < v.maxPage ? '' : ' disabled') + '>下一页</button>'
      + '</div>';
  }

  function mainHtml() {
    if (O.S.favOpen) return favHtml();
    /* 加载中也用全软件同一套三点以前是一行「加载中…」，
       和发现页三张榜 / 选集 / 缓存统计的观感完全对不上。 */
    if (O.S.loading) {
      return '<div class="on-load">' + dotsHtml() + '<em>正在取内容…</em></div>';
    }
    if (!O.S.inst) return '<p class="on-tip">先选一个源。</p>';
    if (O.S.catOpen) {
      var groups = categoryGroups();
      if (!groups.length) return '<p class="on-tip">这个源没有可列出的分类。</p>';
      var byGroup = {};
      groups.forEach(function (g) { (byGroup[g.group] = byGroup[g.group] || []).push(g); });
      return '<div class="oncatbox">' + Object.keys(byGroup).map(function (name) {
        return '<div class="oncatpart">' + (name ? '<b>' + esc0(name) + '</b>' : '')
          + '<div class="onchips">' + byGroup[name].map(function (g) {
            return '<button type="button" class="onchip" data-cat="' + esc0(g.category)
              + '" data-p="' + esc0(g.param) + '">' + esc0(g.label) + '</button>';
          }).join('') + '</div></div>';
      }).join('') + '</div>';
    }
    var v = O.S.view;
    if (!v || v.kind === 'none') return '<p class="on-tip">这个源没有探索页，直接用上面的搜索。</p>';
    if (v.kind === 'grid') {
      return (v.title ? '<div class="onsechead"><b>' + esc0(v.title) + '</b></div>' : '')
        + gridHtml(v.comics) + pagerHtml(v);
    }
    return sectionsHtml(v.sections || []);
  }

  function renderHome() {
    var b = O.bodyEl();
    if (!b) return;
    if (!O.S.sources.length) {
      b.innerHTML = '<div class="onbar onloadbar">' + O.storeBtnHtml() + '<span class="sp"></span></div>'
        + '<div class="on-empty">'
        + '<span class="on-empty-ico" aria-hidden="true">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"'
        + ' stroke-linecap="round" stroke-linejoin="round">'
        + '<path d="M9 3v5M15 3v5"/><path d="M6.5 8h11v3.4a5.5 5.5 0 0 1-11 0V8Z"/>'
        + '<path d="M12 16.9V21"/></svg></span>'
        + '<b>还没有装源</b>'
        + '<p>粘一个源仓库地址（一个 <code>index.json</code>），或者单个 <code>.js</code>。'
        + '装好之后就能在这里搜、在这里看，不用下载。</p>'
        + '<div class="on-empty-acts">'
        + '<button class="primary small" type="button" id="onAdd">添加源</button>'
        + '</div>'
        + '</div>';
      var add = document.getElementById('onAdd');
      if (add) add.onclick = O.showAdd;
      O.wireStoreBtn();
      return;
    }
    b.innerHTML = toolbarHtml() + tabsHtml()
      + '<div class="onmain">' + mainHtml() + '</div>';
    wireHome();
    paintCovers(b);
  }

  /* 封面是异步的（源的 onThumbnailLoad 可能回 Promise）：卡片先画占位，
     拿到 URL 再填。取不回来的留一个灰块，不弹错。 */
  function paintCovers(root) {
    root.querySelectorAll('img[data-cover]').forEach(function (el) {
      var id = el.getAttribute('data-cover');
      var job = O.S.covers[id];
      if (!job) return;
      job.then(function (src) {
        if (!src) return;
        el.src = src;
      }).catch(function () { /* 封面失败不影响这一格的其他信息 */ });
    });
  }

  function wireHome() {
    var p = document.getElementById('onPickSrc');
    if (p) p.onclick = O.pickSourceModal;
    var q = document.getElementById('onQ');
    var go = document.getElementById('onGo');
    if (go) go.onclick = function () { O.doSearch(q && q.value); };
    if (q) q.onkeydown = function (e) { if (e.key === 'Enter') O.doSearch(q.value); };
    var c = document.getElementById('onCat');
    if (c) c.onclick = function () { O.S.catOpen = !O.S.catOpen; O.S.favOpen = false; renderHome(); };
    /* 收藏入口：不换源、不重拉，纯粹切一层视图 */
    var fv = document.getElementById('onFav');
    if (fv) fv.onclick = function () {
      O.S.favOpen = !O.S.favOpen;
      O.S.catOpen = false;
      renderHome();
      if (O.S.favOpen) favFixAll();
    };
    var fb = document.getElementById('onFavBack');
    if (fb) fb.onclick = function () { O.S.favOpen = false; renderHome(); };
    var fc = document.getElementById('onFavCheck');
    if (fc) fc.onclick = checkFavs;
    O.wireStoreBtn();
    var r = document.getElementById('onReload');
    if (r) r.onclick = function () {
 /*：在收藏页点刷新，只重拉收藏（顺便补封面），不把人踢回浏览页
         （「收藏页刷新自动回到原来在线源界面」）。 */
      /* 先转起来再干活：在线源的列表拉取没有漫画库那种"整块淡入"，
         不给个旋转反馈，点下去像没按。 */
      r.classList.add('spin');
      setTimeout(function () { r.classList.remove('spin'); }, 760);
      if (O.S.favOpen) {
        FAV.reset();
        FAV.pull();
        renderHome();
        return;
      }
      O.S.cache = {};
      O.loadExplore(true);
    };

    O.bodyEl().querySelectorAll('.ontab').forEach(function (el) {
      el.onclick = function () {
        O.S.tab = Number(el.getAttribute('data-t'));
        O.S.catOpen = false;
        O.loadExplore(false);
      };
    });
    O.bodyEl().querySelectorAll('.onmore').forEach(function (el) {
      el.onclick = function () { O.S.expand[Number(el.getAttribute('data-s'))] = 1; renderHome(); };
    });
    O.bodyEl().querySelectorAll('.oncell:not(.onfavcell)').forEach(function (el) {
      el.onclick = function (ev) {
        var rd = ev.target.closest('[data-read]');
        if (rd) { ev.stopPropagation(); O.openComic(rd.getAttribute('data-read'), true); return; }
        var fv2 = ev.target.closest('[data-fav]');
        if (fv2) {
          ev.stopPropagation();
          var cid = fv2.getAttribute('data-fav');
          favToggle(findComic(cid));
          renderHome();          /* 重画一次：星标状态 + 工具条上的收藏数都要跟着变 */
          return;
        }
        O.openComic(el.getAttribute('data-c'));
      };
    });
    /* 收藏页的卡片：源可能不是当前源，点开前先切过去 */
    O.bodyEl().querySelectorAll('.onfavcell').forEach(function (el) {
      var srcKey = el.getAttribute('data-fs');
      var cid = el.getAttribute('data-fc');
      el.onclick = function (ev) {
        if (ev.target.closest('[data-fdel]')) {
          ev.stopPropagation();
          var all = favAll();
          delete all[favKey(srcKey, cid)];
          favSave();
          renderHome();
          return;
        }
        openFav(srcKey, cid);
      };
    });
    O.bodyEl().querySelectorAll('.onchip[data-cat]').forEach(function (el) {
      el.onclick = function () {
        O.loadCat(el.getAttribute('data-cat'), el.getAttribute('data-p'), 1);
      };
    });
    var prev = document.getElementById('onPrev');
    var next = document.getElementById('onNext');
    var v = O.S.view || {};
    if (prev) prev.onclick = function () { O.pageTo(v.page - 1); };
    if (next) next.onclick = function () { O.pageTo(v.page + 1); };
  }

  /* 从收藏打开：先切到它所属的源，再走正常的详情流程 */
  function openFav(srcKey, id) {
    O.S.favOpen = false;
    if (String(O.S.cur) === String(srcKey) && O.S.inst) { O.openComic(id); return; }
    O.pickSource(srcKey).then(function () { O.openComic(id); });
  }

  /* 在当前的探索/搜索结果里找回这本（收藏时要拿标题/封面/副标题） */
  function findComic(id) {
    var v = O.S.view || {};
    var all = (v.comics || []).slice();
    (v.sections || []).forEach(function (s) { all = all.concat(s.comics || []); });
    return all.filter(function (c) { return String(c.id) === String(id); })[0] || { id: id };
  }

  return { FAV: FAV, OU: OU, cardHtml: cardHtml, categoryGroups: categoryGroups, checkFavs: checkFavs, curSource: curSource, curSourceOf: curSourceOf, esc0: esc0, favAll: favAll, favCount: favCount, favFixAll: favFixAll, favHas: favHas, favHtml: favHtml, favInst: favInst, favKey: favKey, favList: favList, favPull: favPull, favRefreshCover: favRefreshCover, favSave: favSave, favSaveCover: favSaveCover, favToggle: favToggle, findComic: findComic, flatChapters: flatChapters, gridHtml: gridHtml, hasCategory: hasCategory, isLeaf: isLeaf, isMapLike: isMapLike, leafTitle: leafTitle, mainHtml: mainHtml, openFav: openFav, optionsFrom: optionsFrom, pagerHtml: pagerHtml, paintCovers: paintCovers, pairs: pairs, renderHome: renderHome, runSearch: runSearch, sectionsHtml: sectionsHtml, tabsHtml: tabsHtml, toolbarHtml: toolbarHtml, wireHome: wireHome };
};
