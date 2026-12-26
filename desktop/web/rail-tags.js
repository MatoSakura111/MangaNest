/* ============================================================================
   左栏「标签」面板：搜索（按书筛）+ 可滚动 + 可置顶 + 可直接打开本地目录
   ----------------------------------------------------------------------------
    原话：
     「左侧栏下面不是天然有空白吗，上传反正有悬浮球看进度，那就把图中下面那些
      玩意统统去掉，仅在漫画里的时候…下面就是各种标签，可自选标签常驻在上面，
      挤不下的可以选择滑动向下翻找，支持搜索功能，支持直接打开本地位置」
    夜（第十轮）追加两条：
     · 「将标签小标题和搜索对换」→ 搜索框现在排在「标签 N 个」标题**上面**（index.html 里就是这顺序）；
     · 「搜索要求可以搜索任何带有输入字的漫画」→ 搜索不再只筛标签名：
       命中范围 = 书名 / 分类全名 / 分类短名 / 文件夹名，判据统一走 core.js 的 bookHit()；
       漫画写 LIB.setQuery，上传页写 setScanQuery，然后各页自己重绘 —— 本面板不自己筛列表。

   口径：
     · 显示页：漫画（数据 = LIB.books + LIB.category）
               上传页（数据 = books + scanCategory，即扫描出来的目录树分类）
               外观/设置页收起 —— 那里没有分类可言。
     · 标签来源 = 该页当前的分类，带本数；**搜索时本数按"命中的书"重算**，0 本的分类不出现
       （置顶的那几个除外，用户钉的不被搜索悄悄藏掉）。
     · 常驻：PREF.pins（和漫画顶部分类条的「⇅ 互换」是同一份偏好）。两页共用
       同一份置顶名单 —— 分类名本来就同源（都从磁盘目录结构来），分开存反而乱。
     · 搜索：只过滤，不改筛选状态；首次输入把当前分类退回「全部」，免得"搜到了却被分类筛着看不见"。
     · 打开本地位置：走已有的 /api/reveal。
     · 清空：输入框右侧 × 按钮 + Esc；切页时把当前词重新落到新页，不丢。

     · 显示页：漫画（数据 = LIB.books + LIB.category）
               上传页（数据 = books + scanCategory，即扫描出来的目录树分类）
               外观/设置页收起 —— 那里没有分类可言。
     · 标签来源 = 该页当前的分类，带本数；不另发请求、不另算一套口径。
     · 常驻：PREF.pins（和漫画顶部分类条的「⇅ 互换」是同一份偏好）。两页共用
       同一份置顶名单 —— 分类名本来就同源（都从磁盘目录结构来），分开存反而乱。
     · 搜索：只过滤列表，不改筛选状态。
     · 打开本地位置：走已有的 /api/reveal。
    ============================================================================ */
'use strict';

(function () {
  var $ = function (id) { return document.getElementById(id); };
  var box = $('railTags');

 /*：分类面板里的排序（最新 / 书名 / 页数 / 大小）。
     点一下只改偏好 + 重画列表，不动筛选状态。 */
  (function bindSort() {
    var sb = $('rtSort');
    if (!sb) return;
    function paintSort() {
      var k = (typeof PREF !== 'undefined' && PREF.libSort) || 'time';
      Array.prototype.forEach.call(sb.querySelectorAll('[data-sort]'), function (b) {
        b.classList.toggle('on', b.getAttribute('data-sort') === k);
      });
      if (window.SEG) SEG.sync(sb);      /*：滑块挪到选中的那颗底下 */
    }
    sb.onclick = function (ev) {
      var b = ev.target.closest ? ev.target.closest('button[data-sort]') : null;
      if (!b) return;
      PREF.setLibSort(b.getAttribute('data-sort'));
      paintSort();
      /* 与动画库排序切换同一套两相过场（淡出→换列表→淡入），不再硬切。 */
      var lc = $('libContent');
      if (lc && window.ANIM && ANIM.viewSwap) ANIM.viewSwap(lc, function () { renderLibrary(); });
      else if (typeof renderLibrary === 'function') renderLibrary();
    };
    paintSort();
    window.__paintSort = paintSort;      /* 设置改回来时同步高亮 */

 /* 「只看合集 / 只看离线」：两个独立开关，可同时打开。
       跳页时要把高亮补回来 —— 面板重画后 DOM 是新的。 */
    var ob = $('rtOnly');
    if (!ob) return;
    function paintOnly() {
      var o = (typeof PREF !== 'undefined' && PREF.libOnly) || {};
      Array.prototype.forEach.call(ob.querySelectorAll('[data-only]'), function (b) {
        b.classList.toggle('on', !!o[b.getAttribute('data-only')]);
      });
    }
    ob.onclick = function (ev) {
      var b = ev.target.closest ? ev.target.closest('button[data-only]') : null;
      if (!b) return;
      var k = b.getAttribute('data-only');
      var cur = (typeof PREF !== 'undefined' && PREF.libOnly) || {};
      var patch = {};
      patch[k] = !cur[k];
      PREF.setLibOnly(patch);
      paintOnly();
      if (typeof SEL !== 'undefined' && SEL.clear) SEL.clear();
      if (typeof renderLibrary === 'function') renderLibrary();
      /* 浏览型筛选：单相轻落（不拖慢连续点击）。 */
      var lc = $('libContent');
      if (lc && window.ANIM && ANIM.paneIn) ANIM.paneIn(lc, { axis: 'y', dir: 1, dist: 6, ms: 150, from: .35 });
    };
    paintOnly();
    window.__paintOnly = paintOnly;
  })();
  if (!box) return;

  var listEl = $('rtList');
  var emptyEl = $('rtEmpty');
  var countEl = $('rtCount');
  var searchEl = $('rtSearch');
  var clearEl = $('rtSearchClear');
  var openEl = $('rtOpen');
  var newEl = $('rtNew');
  var foldEl = $('rtFold');
  var curEl = $('rtCur');

  var q = '';            // 搜索词（小写；判据交给 core.js 的 bookHit）
  var UNC_TOKEN = '~uncat~';   /* 「未分类」筛选标识：区分 LIB.category 的 ''（全部） */
  var timer = null;      // 输入防抖句柄
  var lastKey = '';      // 上次渲染的指纹，避免每 800ms 重建 DOM
  var lastTab = '';      // 上次渲染时的页签名（换页要强制重建）
 /* 本会话里新建的分类名。
     空目录不会出现在书单里：漫画靠 /api/library 的 cats 补，上传页没有那份数据 ——
     所以在**上传页**点「＋」建完分类，左栏什么都不会冒出来，看着像没生效。
     这里先本地记一笔，render() 时并进列表；下次 loadLibrary 后以磁盘那份为准。 */
  var freshCats = [];
 /* 拖动搬家：dragFrom = 正在拖的分类名；justDragged 用来吃掉
     松手后紧跟的那次 click（不然拖完还会顺手把分类选中，看着像"拖错了"）。 */
  var dragFrom = '';
  var justDragged = false;

 /* 折叠（重做）
     ------------------------------------------------------------------
     2026-10-29 第一版做的是「装不下就自动收成一行、点箭头拉下来一块**浮层**」——
     用户当场否掉：「一旦达到九个就溢出了，我要求你做其位置的滑动方案根本没做出来，
     而且我记得标签达到 6 个的时候，各个标签就开始互相挤占位置了」。

     病根是**自动**判定：`scrollHeight > clientHeight` 在列表本来就该滚动时永远为真，
     于是 6 个分类就自动切成浮层；而浮层是绝对定位的，被 .rail 的 overflow 一裁，
     底下直接盖住「回收站」还拖不出来（用户截图就是那块被切掉的板子）。

     现在只有一种布局：**列表一直在流里，装不下自己滚**（和网易云左侧栏一样）。
     箭头只做"手动折叠"，不再由数量自动触发。 */
  var expanded = true;

  function shortName(c) {
    return (typeof catShortName === 'function' ? catShortName(c) : c) || c || '未分类';
  }

  /** 当前页：'lib' | 'run' | 其它 */
  function tab() {
    return (document.body && document.body.dataset.tab) || 'run';
  }

  /** 数据源：漫画库读 LIB，上传页读 ui-generate.js 的 books / scanCategory。
      ⚠ 那两个是模块级 let，脚本之间同处一个全局作用域才读得到（都是普通 <script>，成立）。 */
  function src() {
    if (tab() === 'lib') {
      // 漫画库用 LIB.pool()：与书架同一套库/离线/合集筛选管道，只不按分类筛。
      // 上传页刻意不合并：那里要把 PDF/RAR 单独选出来上传，合并会让它选不到。
      var lb = (typeof LIB !== 'undefined' && LIB.books) ? ((typeof LIB.pool === 'function') ? LIB.pool() : ((typeof LIB.grouped === 'function') ? LIB.grouped() : LIB.books)) : [];
      return { books: lb, cur: (typeof LIB !== 'undefined' && LIB.category) || '', kind: 'lib' };
    }
    /* 这两个是 ui-generate.js 的模块级 let。用 typeof 探一下就够了 ——
       以前各包一层 try/catch，catch 永远是空的（typeof 已经保证了不会抛）。 */
    var gb = (typeof books !== 'undefined' && books) ? books : [];
    var gc = (typeof scanCategory !== 'undefined' && scanCategory) ? scanCategory : '';
    return { books: gb, cur: gc, kind: 'run' };
  }

  /** 收集分类 + 本数：直接复用 core.js 的 catList（与顶部分类条同一份口径）。 */
  function cats(list) {
    if (typeof catList !== 'function') return [];
    return catList(list || []);
  }

  function pins() {
    try { return (typeof PREF !== 'undefined' && PREF.pins) ? PREF.pins.slice() : []; }
    catch (e) { return []; }
  }

  /** 置顶的排前面（保持用户定的顺序），其余按本数（catList 已经排好）。 */
  function ordered(all) {
    var p = pins();
    if (!p.length) return all;
    var byName = {};
    all.forEach(function (c) { byName[c.name] = c; });
    var head = p.map(function (n) { return byName[n]; }).filter(Boolean);
    var seen = {};
    head.forEach(function (c) { seen[c.name] = 1; });
    return head.concat(all.filter(function (c) { return !seen[c.name]; }));
  }

  /** 应用分类筛选：各页走各自的官方入口，不自己改状态、不自己重绘列表。 */
  function applyCat(name) {
    if (tab() === 'lib') {
      if (typeof LIB !== 'undefined' && typeof renderLibCats === 'function') {
        LIB.setCategory(name);
        renderLibCats();
        if (typeof renderLibrary === 'function') renderLibrary();
        var lc = $('libContent');
        if (lc && window.ANIM && ANIM.paneIn) ANIM.paneIn(lc, { axis: 'y', dir: 1, dist: 6, ms: 150, from: .35 });
      }
      return;
    }
 // 上传页（.24）：分类**不再筛选**，改成滚到那一组
    // （「左侧栏切换标签从换页变成移动到标签所在位置」）。
    // scanCategory 仍然要写：左栏高亮、以及「全部」回到顶部都靠它。
    var sname = (name === UNC_TOKEN) ? '' : name;
    if (typeof scanCategory !== 'undefined') scanCategory = sname;
    if (typeof renderScanCats === 'function') renderScanCats();
    if (typeof scrollToScanCat === 'function') scrollToScanCat(sname);
    else if (typeof renderBookList === 'function') renderBookList();
  }

  /* 根目录下直属的「书目录」被后端当成一级子目录列进 LIB.cats，
     它其实是一本书而不是分类 —— 不当成空分类 chip 显示。 */
  function isRootBookDir(catName) {
    var root = String((typeof LIB !== 'undefined' && LIB.root) || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!root) return false;
    var target = root + '/' + String(catName).toLowerCase();
    var raw = (typeof LIB !== 'undefined' && (LIB.books || [])) || [];
    for (var i = 0; i < raw.length; i++) {
      var bp = String(raw[i].path || '').split('#')[0].replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (bp === target) return true;
    }
    return false;
  }

  function render() {
    var s = src();
    var cur = s.cur || '';
    var hit = (typeof bookHit === 'function') ? bookHit
      : function (b, w) { return !w || String((b && (b.title || b.name)) || '').toLowerCase().indexOf(w) >= 0; };

    // 搜索 = 按**书**筛。
    // 判据统一在 core.js 的 bookHit（书名 / 分类全名与短名 / 文件夹名），本页不自己判。
    var hitBooks = q ? s.books.filter(function (b) { return hit(b, q); }) : s.books;
    // 标签跟着收敛：本数按"命中的书"重算 → 0 本的分类不出现；
    // 但用户置顶的那些例外，否则搜一下就把自己钉的分类藏没了。
    var all = cats(hitBooks);
    var pinNames = pins();
    if (q && pinNames.length) {
      var have = {};
      all.forEach(function (c) { have[c.name] = 1; });
      pinNames.forEach(function (n) {
        if (have[n]) return;
        var n2 = (s.books || []).filter(function (b) { return (b.category || '') === n; }).length;
        if (n2) { all.push({ name: n, n: n2 }); have[n] = 1; }
      });
    }
    all = ordered(all);
 /* 空分类也要显示（/)：新建出来的分类里还没有书，只从书单推的话
       **永远看不见它**，用户会以为按钮没生效。
       漫画用 /api/library 的 cats；上传页没有那份数据，用本会话的 freshCats 兜底
       （用户可能就在上传页点「＋」建分类）。 */
    if (!q) {
      var haveC = {};
      all.forEach(function (c) { haveC[c.name] = 1; });
      var extraCats = [];
      if (s.kind === 'lib' && typeof LIB !== 'undefined' && LIB) {
        extraCats = (LIB.cats || []).slice();
      }
      extraCats = extraCats.concat(freshCats);
      extraCats.forEach(function (n) {
        if (!n || haveC[n]) return;
        if (typeof LIB !== 'undefined' && (LIB.cats || []).indexOf(n) >= 0 && isRootBookDir(n)) return;
        haveC[n] = 1;
        all.push({ name: n, n: 0 });
      });
    }
    var total = hitBooks.length;
    var pinSet = {};
    pinNames.forEach(function (n) { pinSet[n] = 1; });
    // 不搜索时这里的数字一直是"几个标签"（分类数），搜索时改成"命中几本" —— 单位不同，别混。
    var countTxt = q ? (total + ' 本匹配') : ((all.length || 0) + ' 个');

    // 指纹：页签 + 分类名单（本数跟着搜索变）+ 置顶 + 当前筛选 + 搜索词，任何一项变了才重建
    var key = s.kind
      + '#' + all.map(function (c) { return c.name + ':' + c.n; }).join('|')
      + '#' + pinNames.join(',') + '#' + cur + '#' + q;
    if (key === lastKey) { paintOn(cur); return; }
    /* 拖动中绝不重建 DOM：重建会把正在拖的那个节点换掉，drag 直接断，
       目标高亮也跟着没了（截图里就复现过）。松手后 dragend 会清 dragFrom。 */
    if (dragFrom) return;
    lastKey = key;

    if (countEl) countEl.textContent = countTxt;
    // .rtempty 默认 display:none（CSS 里），这里必须显式给 block —— 用 '' 会退回 CSS 的 none。
    // 搜索命中 0 本时换成"搜不到"的措辞和用户自己的关键词，别让它显示"还没有分类标签"。
    if (emptyEl) {
      emptyEl.innerHTML = q
        ? ('没有书名或分类含「' + escText(q) + '」的漫画')
        : '还没有分类<br><i>点左上角「＋」新建一个</i>';
      emptyEl.style.display = (q ? !total : !s.books.length) ? 'block' : 'none';
    }

    // 「全部」永远在第一行（和顶部分类条同构）
    var html = '<button class="rtchip all' + (cur === '' ? ' on' : '') + '" data-cat="">'
      + '<span class="rtname">全部</span><span class="rtn">' + total + '</span>'
      + '<span class="rtpin" aria-hidden="true"></span></button>';
    html += all.map(function (c) {
      var nm = shortName(c.name);
      var isU = (c.name === '');
      var onCls = isU ? (cur === UNC_TOKEN ? ' on' : '') : (cur === c.name ? ' on' : '');
      return '<button class="rtchip' + onCls + (pinSet[c.name] ? ' pin' : '') + '"'
        + ' data-cat="' + (isU ? '' : encodeURIComponent(c.name)) + '"' + (isU ? ' data-uncat="1"' : '') + ' data-n="' + c.n + '"'
        + ' title="' + escAttr(isU ? '未分类' : c.name) + '（' + c.n + ' 本）　右键更多操作 · 可拖到别的分类">'
        + '<span class="rtname">' + escText(nm) + '</span>'
        + '<span class="rtn">' + c.n + '</span>'
        + '<span class="rtpin" data-pin="' + encodeURIComponent(c.name) + '" role="button"'
        + ' title="' + (pinSet[c.name] ? '取消常驻' : '常驻到上面') + '">'
        + (pinSet[c.name] ? '\u25C6' : '\u25C7') + '</span>'
        + '</button>';
    }).join('');
    listEl.innerHTML = html;

    Array.prototype.forEach.call(listEl.querySelectorAll('.rtchip'), function (b) {
      var nm = decodeURIComponent(b.dataset.cat || '');
      b.onclick = function (ev) {
        if (justDragged) return;         // 松手后的那次 click 不算数
        var pin = ev.target.closest ? ev.target.closest('.rtpin') : null;
        var isU = b.getAttribute('data-uncat') === '1';
        var name = isU ? UNC_TOKEN : decodeURIComponent(b.dataset.cat || '');
        if (pin) {                       // 点图钉 = 常驻/取消常驻，不触发筛选
          ev.stopPropagation();
          if (!isU) togglePin(decodeURIComponent(b.dataset.cat || ''));
          return;
        }
        applyCat(name);
        paintOn(name);
      };
 /* 右键 = 这个分类的「更多操作」：删除 / 改名 / 常驻 / 打开目录。
         用户：「可以通过右键分类标签选择删除，删除后使用下载那样的叠页进行更多操作」。 */
      b.oncontextmenu = function (ev) {
        var nm2 = decodeURIComponent(b.dataset.cat || '');
        if (!nm2) return;                     // 「全部」没有可操作的东西
        ev.preventDefault();
        ev.stopPropagation();
        rtCtxMenu(nm2, Number(b.dataset.n) || 0, ev.clientX, ev.clientY);
      };

 /* 拖动搬家：拖到另一个标签 = 整类搬过去；拖到「全部」= 搬回库根；
         拖到回收站 = 连书一起删。目标高亮在 CSS 的 .rtchip.over。 */
      if (nm) {
        b.draggable = true;
        b.ondragstart = function (ev) {
          dragFrom = nm;
          justDragged = false;
          try {
            ev.dataTransfer.effectAllowed = 'move';
            ev.dataTransfer.setData('text/plain', nm);
          } catch (e) { /* 老 WebView 不给 dataTransfer 也能拖，dragFrom 才是真源 */ }
          document.body.classList.add('rtdrag');
          showDragHint(true);
        };
        b.ondragend = function () {
          dragFrom = '';
          document.body.classList.remove('rtdrag');
          showDragHint(false);
          justDragged = true;
          setTimeout(function () { justDragged = false; }, 0);
        };
      }
      b.ondragover = function (ev) {
        if (!dragFrom || dragFrom === nm) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
        b.classList.add('over');
      };
      b.ondragleave = function () { b.classList.remove('over'); };
      b.ondrop = function (ev) {
        ev.preventDefault();
        b.classList.remove('over');
        if (!dragFrom || dragFrom === nm) return;
        rtDragMove(dragFrom, nm);
      };
    });
    layout();
  }

  /* ---------------- 折叠（只有手动这一种） ----------------
 ⚠ 别再根据"装不装得下"自动折叠：那正是 那块浮层把回收站盖掉的起因。
     列表自己滚（.rtlist 有 overflow-y:auto + min-height:0），回收站永远在栏底。 */
  function layout() {
    applyFold();
    /* 折叠/展开/切页之后容器尺寸变了，滑块要重新量一次（display:none 时量出来是 0） */
    if (window.SEG) setTimeout(SEG.all, 0);
 /*：收起态左栏只剩图标，这颗「分类」图标是唯一能看出
       「书变少是因为筛着/搜着」的地方 —— 有筛选就点一颗 accent 小圆点。
       判据用 DOM（选中行 / 搜索词），不重算 src()：这里 800ms 会被叫一次。 */
    var onChip = listEl.querySelector('.rtchip.on');
    var filtering = q || (onChip && (onChip.getAttribute('data-uncat') === '1' || onChip.getAttribute('data-cat')));
    if (document.body && document.body.dataset) {
      document.body.dataset.rtfilter = filtering ? '1' : '';
    }
  }

  function applyFold() {
    var folded = !expanded;
    box.classList.toggle('rtfold', folded);
    if (curEl) {
      curEl.hidden = !folded;
      curEl.textContent = curName();
    }
    if (foldEl) {
      foldEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      foldEl.classList.toggle('folded', folded);
    }
  }

  function curName() {
    var c = (src().cur || '');
    if (c === UNC_TOKEN) return '未分类';
    return c ? shortName(c) : '全部';
  }

  if (foldEl) {
    foldEl.onclick = function () {
      expanded = !expanded;
      applyFold();
    };
  }

  function paintOn(cur) {
    if (cur === undefined) cur = src().cur || '';
    Array.prototype.forEach.call(listEl.querySelectorAll('.rtchip'), function (b) {
      var on = b.getAttribute('data-uncat') === '1'
        ? (cur === UNC_TOKEN)
        : (cur !== UNC_TOKEN && decodeURIComponent(b.dataset.cat || '') === cur);
      b.classList.toggle('on', on);
    });
  }

  function togglePin(name) {
    if (typeof PREF === 'undefined' || !PREF.setPins) return;
    var p = pins();
    var i = p.indexOf(name);
    if (i >= 0) p.splice(i, 1); else p.push(name);
    PREF.setPins(p);
    lastKey = '';
    render();
    // 顶部分类条跟着变（上传页的分类条已收进左栏，这一句对上传页是空操作）
    if (typeof renderLibCats === 'function') renderLibCats();
    if (typeof renderScanCats === 'function' && tab() === 'run') renderScanCats();
  }

  /* 拖动搬家 / 右键菜单 / 分类搬家·删除·改名 已拆到 rail-tags/cats.js，经共享上下文 C 挂回。 */
  var RC = { box: box, cats: cats, freshCats: function () { return freshCats; }, listEl: listEl,
            pins: pins, render: render, rtAskText: rtAskText, shortName: shortName, src: src, tab: tab,
            togglePin: togglePin, setLastKey: function (v) { lastKey = v; } };
  Object.assign(RC, window.MHRAILTAGS_CATS(RC));
  var libRootPath = RC.libRootPath, rtCtxMenu = RC.rtCtxMenu, rtDragMove = RC.rtDragMove,
      rtDropOnBin = RC.rtDropOnBin, showDragHint = RC.showDragHint;


  /* ---- 搜索：输入即筛（120ms 防抖），词交给该页的官方过滤入口 ---- */
  function applySearch(immediate) {
    var run = function () {
      var v = (searchEl && searchEl.value ? searchEl.value : '').trim().toLowerCase();
      if (v === q) return;                       // 词没变（比如 Esc 后补触发）就不白重建一遍
      // 第一次输入就把分类退回「全部」：否则会出现"明明搜到了，却被当前分类筛着看不见"
      if (v && !q) {
        if (tab() === 'lib') {
          if (typeof LIB !== 'undefined' && LIB.category && LIB.setCategory) {
            LIB.setCategory('');
            if (typeof renderLibCats === 'function') renderLibCats();
          }
        } else if (typeof scanCategory !== 'undefined' && scanCategory) {
          scanCategory = '';
          if (typeof renderScanCats === 'function') renderScanCats();
        }
      }
      q = v;
      if (clearEl) clearEl.hidden = !q;
      lastKey = '';
      applyToPage(q);          // 真正让列表动起来的是各页自己的入口
      render();                // 标签面板自己收缩 + 重染
    };
    if (immediate) { if (timer) clearTimeout(timer); run(); return; }
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, 120);
  }

  /** 把搜索词落到当前页的官方过滤入口（漫画库 LIB.setQuery / 上传页 setScanQuery）。 */
  function applyToPage(v) {
    if (tab() === 'lib') {
      if (typeof LIB !== 'undefined' && LIB.setQuery) {
        LIB.setQuery(v);
        if (typeof renderLibrary === 'function') renderLibrary();
      }
      return;
    }
    if (typeof setScanQuery === 'function') setScanQuery(v);
  }

  if (searchEl) {
    searchEl.oninput = function () { applySearch(false); };
    searchEl.onkeydown = function (ev) {
      if (ev.key === 'Escape') { searchEl.value = ''; applySearch(true); ev.stopPropagation(); }
    };
  }
  if (clearEl) clearEl.onclick = function () { if (searchEl) searchEl.value = ''; applySearch(true); };

  /* ---------------- 新建分类----------------
     用户：「为什么缺少新建分类的功能（做在标签的左边用一个扁平化图标当入口即可）」。

     分类不是数据库字段，是**目录层级**（`<漫画>\<分类>\<书名>`），所以"新建分类"
     就是让后端在库根下建一个空目录；建完刷新一次书单 —— 空分类靠 `/api/library`
     的 `cats` 进列表（只从书单推分类的话它永远不出现）。 */
  /** 一个通用的一行输入弹层（新建分类 / 重命名共用）。
   *  opts = {title, label, value, placeholder, note, ok}
 *：原来是写死"新建分类"的，重命名要复用，于是抽成参数。
   *  顺手把 `**空文件夹**` 那对星号换成 <b> —— HTML 里星号不会变粗，只会原样显示。 */
  /* 这份弹层 2026-11-22 搬去 core.js 了（选择器的「新建文件夹」也要用，不能复制两份）。
     名字保留 rtAskText：本文件里的调用点一个字都不用改。 */
  function rtAskText(opts) { return MHUI.askText(opts); }

  function rtAskName() {
    return rtAskText({
      title: '新建分类', label: '分类名', placeholder: '例如 少年漫', ok: '建好',
      note: '会在漫画目录下建一个<b>空文件夹</b>；之后用「更改分类」把书挪进来，上传时也能直接选它。'
    });
  }

  if (newEl) newEl.onclick = async function () {
    var name = await rtAskName();
    if (!name) return;
    var r = null;
    try { r = await post('/api/library/category', { name: name }); }
    catch (e) { return toast('新建分类失败：' + ((e && e.message) || e), 6000); }
    if (!r || r.ok === false) return toast((r && r.error) || '建不出来', 7000);
    var made = r.name || name;
    /* 先本地插一笔、立刻重绘 —— 目录已经真的建出来了（后端 os.makedirs），
       没理由让用户等一轮扫描才看见它。上传页尤其需要这一笔：
       那一列的分类是从书单推的，空目录永远推不出来。 */
    if (freshCats.indexOf(made) < 0) freshCats.push(made);
    if (typeof LIB !== 'undefined' && LIB) {
      LIB.cats = (LIB.cats || []).slice();
      if (LIB.cats.indexOf(made) < 0) LIB.cats.push(made);
    }
    lastKey = '';
    render();
    toast('已新建分类「' + made + '」：' + (r.path || '') + '（空文件夹已建好）', 7000);
    if (typeof loadLibrary === 'function') await loadLibrary(true);
    /* 书单拉回来了：磁盘那份 cats 里已经有它，本地这条临时记录就该退场 ——
       否则用户在资源管理器里把目录删了，这颗 0 本的幽灵 chip 会挂到关软件为止。 */
    if (typeof LIB !== 'undefined' && LIB) {
      var onDisk = LIB.cats || [];
      freshCats = freshCats.filter(function (x) { return onDisk.indexOf(x) < 0; });
    }
    lastKey = '';
    render();
  };

  // 「打开本地位置」= 打开**漫画库根目录**（按钮的 aria-label 就是这句）。
  // 别再拿第一本书的 folder 顶替：那是分类目录，不是库根。
  if (openEl) openEl.onclick = async function () {
    var root = await libRootPath();
    if (!root) return toast('还不知道漫画目录，先去设置里填「本地漫画目录」');
    try {
      var r = await post('/api/reveal', { path: root });
      if (r && r.error) toast(r.error);
    } catch (e) { toast('打开失败：' + (e && e.message ? e.message : e)); }
  };

  /* 回收站也是拖放目标：拖过去 = 连书一起删（问一次）。 */
  var binEl = document.getElementById('topRecycleBtn')
    || document.querySelector('nav button[data-tab="recycle"]');
  if (binEl) {
    binEl.ondragover = function (ev) {
      if (!dragFrom) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
      binEl.classList.add('over');
    };
    binEl.ondragleave = function () { binEl.classList.remove('over'); };
    binEl.ondrop = function (ev) {
      ev.preventDefault();
      binEl.classList.remove('over');
      var from = dragFrom;
      dragFrom = '';
      document.body.classList.remove('rtdrag');
      showDragHint(false);
      rtDropOnBin(from);
    };
  }

  /** 只在漫画库 / 上传页显示：外观、设置页没有分类，收起让位。 */
  function syncVisible() {
    var t = tab();
    var on = (t === 'lib' || t === 'run');
    box.style.display = on ? '' : 'none';
    if (t !== lastTab) {
      lastTab = t;
      lastKey = '';
      // 换页：数据源换了，把当前的搜索词**重新落到新页**（不是丢掉，也不是各页各存一份）
      if (q) applyToPage(q);
      if (searchEl) searchEl.value = q;
      if (clearEl) clearEl.hidden = !q;
    }
  }

  function onTagsDirty() { syncVisible(); render(); }
  window.addEventListener('mh:tabchange', onTagsDirty);
  window.addEventListener('mh:librender', onTagsDirty);
  syncVisible();
  render();
})();
