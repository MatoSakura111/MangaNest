/* ============================================================================
 合集 · 视图层（.9）
   ----------------------------------------------------------------------------
   三块东西，都只在**上传页**出现：
     1. uploadItems()  —— 把「属于同一合集的书」折成一张卡（其余书原样）
     2. setCard()      —— 那张折叠卡：合集名 + N 卷 + 已传 x/N + 「⌄ 逐卷」
     3. openDrawer()   —— 右侧抽屉：逐卷进度 / 单独上传 / 打开文件夹 / 拖拽调序 / 改名 / 解散

   浏览器库那边**只加一个角标**（「合集 · 4」），点卡照常阅读、悬停浮层一个字都不动 ——
   「根本不用改，想切换卷就在阅读器里改」。

   为什么集合卡片代表不是"书"：
     · 它没有自己的 path / 上传记录 / 阅读页，真正的身份是 LIBSET 里那条分组；
     · 所以勾选它 = 勾上全部成员（SEL 里仍然是**每卷各自的 path**），
       批量动作（加入队列/删除/生成链接）全都照旧打在真书上，不需要特殊照顾。
   ============================================================================ */
'use strict';

var SETVIEW = (function () {

  /* ---------------- 封面地址 ----------------
     **不再自己拼**，直接用漫画库/上传页同一个实现（lib-actions.js 的 libCoverUrl）。
     旧实现是 `archiveFile ? thumbfile : thumbdir` —— 云库的书（"放进书库"写的是虚拟
     路径 `cloud:/<库>/<书id>`，本机没有这个目录）于是全部 404：合集卡封面整片空白、
     幻灯片在几张空图之间空转。 */
  function coverUrlOf(b, w) {
    return b ? libCoverUrl(b, undefined, w) : '';
  }

  function keyOf(b) {
    if (!b) return '';
    if (b.key) return String(b.key);
 /* ⚠ .10 修一个一直空转的兜底：这里原本调 LIBPURE.pathKey，
       但 lib-state.js 里**从来就没有这个函数**（只有 libKey / normPath）。于是
       任何缺 `key` 字段的书，key 都算成 ''，组套时被静默丢掉 —— 组完少一本、
       还不给提示（漫画右键"加入已有合集"更是直接报"还没拿到库标识"）。
       现在按后端同一套口径自己推：图集 = 'f:' + 归一路径，归档文件 = 'p:' + 归一路径。
       （libSets 里存的 key 形如 `f:<盘>:<漫画根>/<分类>/<书名>`，前缀 f/p 区分
         目录与归档文件，路径本身是 normPath 归一过的。） */
    var p = b.path || b.folder || '';
    if (!p) return '';
    var norm = (typeof LIBPURE !== 'undefined' && LIBPURE.normPath)
      ? LIBPURE.normPath(p)
      : String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    var isFile = !!b.archiveFile || ARCH_RE.test(norm);
    return (isFile ? 'p:' : 'f:') + norm;
  }

  function bookByKeyMap(books) {
    var m = Object.create(null);
    (books || []).forEach(function (b) { var k = keyOf(b); if (k && !m[k]) m[k] = b; });
    return m;
  }

  /* ============================ 1. 折成卡 ============================ */

  /** @returns {Array} 元素两种形态：
   *     普通书对象（原样）
   *     { __set: setObj, members: [book…] }  —— 合集卡
   *  规则：一本书只归**它所属的第一套**合集显示（用户允许多套，但一张卡只能在一处）；
   *        某套在当前列表里凑不到 2 本 → 不算卡，成员原样各自显示。 */
  function uploadItems(books) {
    var list = (books || []).slice();
    var sets = (typeof LIBSET !== 'undefined') ? LIBSET.all() : [];
    if (!sets.length) return list;

    var byKey = bookByKeyMap(list);
    var claimed = Object.create(null);     // key → set.id
    var cards = Object.create(null);       // set.id → {__set, members, anchorIdx}

    // 先按 books 的原顺序认领，保证卡片出现在"第一本成员"的位置上
    list.forEach(function (b, idx) {
      var k = keyOf(b);
      if (!k || claimed[k]) return;
      var owner = null;
      for (var i = 0; i < sets.length; i++) {
        if (sets[i].keys.indexOf(k) >= 0) { owner = sets[i]; break; }
      }
      if (!owner) return;
      claimed[k] = owner.id;
      if (!cards[owner.id]) cards[owner.id] = { __set: owner, members: [], anchorIdx: idx };
      cards[owner.id].members.push(b);
    });

    var out = [], usedKeys = Object.create(null);
    Object.keys(cards).forEach(function (sid) {
      var c = cards[sid];
      if (c.members.length < 2) {          // 只剩 1 卷在盘上 → 不摆合集卡
        c.members.forEach(function (b) { delete claimed[keyOf(b)]; });
        delete cards[sid];
        return;
      }
      // 卷序：按合集里存的顺序（可拖拽改），不按扫描顺序
      var order = c.__set.keys.map(function (k) { return keyOf({ key: k }); });
      c.members.sort(function (a, b) {
        return order.indexOf(keyOf(a)) - order.indexOf(keyOf(b));
      });
    });

    list.forEach(function (b, idx) {
      var k = keyOf(b);
      var sid = k && claimed[k];
      if (!sid || !cards[sid]) { out.push(b); return; }
      usedKeys[sid] = 1;
      if (cards[sid].anchorIdx === idx) out.push(cards[sid]);
    });
    return out;
  }

  /* ============================ 2. 折叠卡 ============================ */

  /** 合集卡的完成度：按"已完成卷数 / 总卷数"。判据由调用方给（上传页用 libComplete）。 */
  function setProgress(card, isDone) {
    var done = 0;
    card.members.forEach(function (b) { if (isDone && isDone(b)) done++; });
    return { done: done, total: card.members.length };
  }

 /* ============================ 合集信息行（.24） ============================
     「pdf 组成的合集居然没标注 pdf」——实测那两卷 PDF 在上传页是
     `count: 0 / archiveImages: 64 / archiveExt: pdf`，而合集卡只把 count 相加，
     于是显示成「2 卷 · 0 张」：格式丢了、数量还是错的。

     这里统一算一份统计，两个页面（上传页卡 / 漫画卡）共用同一份口径：
       · 格式：整套一个格式才报格式名，混合套改说结构（3 图集 + 2 包）；
       · 数量：全归档用「页」，全图集用「张」，混合只说结构；
       · 离线：这套里有几卷还没上传（判据由调用方给，两个页面的字段不同）。
     ⚠ 绝不能拿"代表条目"的字段算 —— makeRep() 是第一卷的浅拷贝。
     ⚠ 也不能只算一种字段：上传页是 count/progressTotal，漫画是 totalImages。
   ============================================================================ */
  function setStats(members, isOff) {
    var m = members || [];
    var st = { n: m.length, arch: 0, fold: 0, pages: 0, imgs: 0, exts: [], off: 0 };
    var exts = Object.create(null);
    m.forEach(function (b) {
      if (!b) return;
      var isA = !!(b.archiveFile || b.archiveExt);
      if (isA) {
        st.arch++;
        var e = String(b.archiveExt || '').toLowerCase();
        if (e) exts[e] = 1;
      } else {
        st.fold++;
      }
      if (isA) {
        var pg = (b.archiveImages != null) ? b.archiveImages
          : ((b.progressTotal != null) ? b.progressTotal
            : ((b.totalImages != null) ? b.totalImages : 0));
        st.pages += Number(pg) || 0;
      }
      var im = (b.totalImages != null) ? b.totalImages : b.count;
      st.imgs += Number(im) || 0;
      if (isOff && isOff(b)) st.off++;
    });
    st.exts = Object.keys(exts);
    return st;
  }

  /** 合集信息行的 HTML（不含「合集」标，那个由调用方拼在前面）。 */
  function setMetaHtml(members, opts) {
    opts = opts || {};
    var st = setStats(members, opts.isOff);
    var out = '';
    if (st.off) {
      var all = st.off >= st.n;
      out += '<i class="offsig" title="'
        + escAttr(all ? '这套都还没上传过 Telegram' : ('这套里有 ' + st.off + ' 卷还没上传')) + '">'
        + (all ? '离线' : ('离线 ' + st.off + ' 卷')) + '</i>';
    }
    if (st.arch && !st.fold) {
      var ext = st.exts.length === 1 ? st.exts[0].toUpperCase() : '压缩包';
      /* 页数兜底：上传页的 archiveImages 偶尔缺（缓存/老扫描没预热），
         而 totalImages 对 PDF 就是页数 —— 宁可退回它，也别写「原样入库」骗人。 */
      var pages = st.pages || st.imgs;
      out += '<i class="fmt">' + escText(ext) + ' \u00b7 </i>'
        + st.n + ' 卷' + (pages ? (' \u00b7 ' + pages + ' 页') : ' \u00b7 原样入库');
    } else if (st.arch && st.fold) {
      // 混合套：不硬加两种单位，直接说清里面是什么结构
      out += st.n + ' 卷 \u00b7 ' + st.fold + ' 图集 + ' + st.arch + ' 包';
    } else {
      out += st.n + ' 卷 \u00b7 ' + st.imgs + ' 张';
    }
    return out;
  }

  function setCard(card, opts) {
    opts = opts || {};
    var set = card.__set, members = card.members;
    var isDone = opts.isDone || function () { return false; };
    var pg = setProgress(card, isDone);

    var el = document.createElement('div');
    /* ⚠ 类名必须是 setbook，不能是 setcard ——
       .setcard 是**设置页的全局类**（style.css 有两处：padding:16px 18px 6px
       与紧凑档 padding:13px 16px 0）。以前合集卡叫 book setcard，于是被那条
       全局 padding 命中，比普通卡（10px 11px）整体下移 4px、一排卡参差不齐
       （「合集的下方那段标注显然与正常漫画对不齐」）。
       改成语义独立的 setbook，彻底断开与设置页的耦合。 */
    el.className = 'book setbook';
    el.dataset.setid = set.id;
    // 合集卡没有单一 path：填第一章的 path，纯粹是为了让"跑完刷新环"那条老逻辑
    // 不要把它当成一本不存在的书（dataset.setpath 才是它真正的键）。
    el.dataset.path = members[0] ? (members[0].path || '') : '';
    el.dataset.setpath = members.map(function (b) { return b.path || ''; }).join('\n');

 /* .24：卡底信息行整段交给 setMetaHtml（格式/数量/离线一套口径）。
       这里不再自算 totalImgs —— PDF 套的 count 恒为 0，自算就会得到「0 张」。 */

 /* .9a 排版对齐（「有关上传页合集的排版有关和正常漫画匹配，
       自行寻找位置把合集标识放好」）：
       旧版这张卡是 display:flex;flex-direction:column 的**另一套结构** ——
       书名包在 .ttl、信息行包在 .cnt、外加一枚 absolute 角标和一个整行按钮，
       于是和普通书卡（3 列 grid：勾选 / 书名+信息 / 环形进度）既不同高也不同缩进，
       一排里歪歪扭扭。现在**逐节点照抄 bookCard 的骨架**，白拿它的全部样式：
         label.chk + b(书名) + span.cnt(信息行) + span.ringslot(环)
       · 书名用直属 <b> → 命中 `.book > b` 的两行窗口、字号、悬停平滑上移；
       · 「合集」标识从绝对定位角标改成信息行里的一枚小字，与「4 卷 · 277 张」并排
         —— 信息行本来就是"这本书是什么"的位置；
       · **「逐卷」按钮整个删掉**（「合集卡对齐那边不要逐卷的功能
         直接放到合集那边，点击即可用」）—— 现在**点这张卡本身就是逐卷**，
         与普通书卡"点卡=动作"一致，信息行也不会被一枚按钮挤窄。 */
    var ring = '';
    if (typeof ringSvg === 'function') {
      var ratio = pg.total ? (pg.done / pg.total) : 0;
      ring = ringSvg(ratio, pg.done, pg.total,
        '这套已传 ' + pg.done + '/' + pg.total + ' 卷');
    }
    el.innerHTML =
      '<label class="check chk" title="选中这套（等于选中全部 ' + members.length + ' 卷）">'
      + '<input type="checkbox" data-sel><span></span></label>'
      + '<b>' + escText(set.name) + '</b>'
      + '<span class="cnt">'
 /* .24：分类胶囊拿掉了（分类在分组标题上）；信息行改成
         「[合集][离线 N 卷] PDF · 2 卷 · 127 页」这一套，与漫画同一份口径。 */
      + '<span class="cnttail"><i class="setsig">合集</i>'
      + setMetaHtml(members, {
        // 上传页的「离线」= 这几卷还没传上去（环在说进度，这枚标在说"有没传的"）
        isOff: opts.isDone ? function (b) { return !isDone(b); } : null,
      })
      + '</span>'
      + '</span>'
      + (ring ? '<span class="ringslot">' + ring + '</span>' : '');

    // 勾选框：把"勾这套"翻译成"勾每一卷"（selected 里永远只有真书的 path，
    // 上传页的批量动作、重传保护、计数全都不需要认识"合集"这个概念）
    var cb = el.querySelector('input[data-sel]');
    if (cb) {
      var sel = (typeof selected !== 'undefined') ? selected : null;
      var paths = members.map(function (b) { return b.path; }).filter(Boolean);
      var on = !!sel && paths.length > 0 && paths.every(function (p) { return sel.has(p); });
      var some = !!sel && paths.some(function (p) { return sel.has(p); });
      cb.checked = !!on;
      cb.indeterminate = !on && !!some;
      cb.onchange = function () {
        if (!sel) return;
        paths.forEach(function (p) {
          if (cb.checked) sel.add(p); else sel.delete(p);
        });
        if (typeof updateSelCount === 'function') updateSelCount();
      };
      cb.onclick = function (e) { e.stopPropagation(); };
    }

    /* 点整张合集卡 = 打开逐卷抽屉（「直接放到合集那边，点击即可用」）。
       普通书卡点一下是"高亮选中"，合集卡点一下是"展开这套" —— 两者都是"点卡=动作"，
       不再需要一枚额外的「逐卷」按钮占信息行的位置。
       ⚠ 勾选框自己的 click/onchange 已经 stopPropagation，不会误触发这一条。 */
    el.onclick = function (ev) {
      if (ev.target && ev.target.tagName === 'INPUT') return;
      if (ev.target && ev.target.closest && ev.target.closest('.check')) return;
      openDrawer(set, opts);
    };

    // 悬停浮层：封面幻灯片（1.5s 一张、交叉淡入），由 core.js 的 peekShow 负责
    el.addEventListener('mouseenter', function (ev) {
      /* 去重：几卷共用同一张封面时（分话书、重复登记），轮播就是在原地闪
         —— 的原话是「同一张图在闪烁而不是换封面」。
         uniqUrls 在 lib-view.js（先于本文件加载）。 */
      var peekW = (typeof libCoverFitWidth === 'function') ? libCoverFitWidth(150) : 0;
      var urls = uniqUrls(members.map(function (b) { return coverUrlOf(b, peekW); }).filter(Boolean));
      if (typeof peekShow === 'function') {
        // 副标题与卡底同一份统计（PDF 套说「页」，别再说成「0 张」）
        var st = setStats(members);
        peekShow(urls.length > 1 ? urls : (urls[0] || ''), set.name,
          st.n + ' 卷 · ' + (st.arch && !st.fold ? (st.pages + ' 页') : (st.imgs + ' 张')), ev, 1500);
      }
    });
    el.addEventListener('mousemove', function (ev) {
      if (typeof peekMove === 'function') peekMove(ev);
    });
    el.addEventListener('mouseleave', function () {
      if (typeof peekHide === 'function') peekHide();
    });

    el.oncontextmenu = function (e) {
      e.preventDefault(); e.stopPropagation();
      showSetMenu(e.clientX, e.clientY, set, opts);
    };
    return el;
  }

  /* ---------------- 合集卡右键菜单 ---------------- */
  var _setMenuEl = null;
  var _setMenuOutsideBound = false;
  function ensureSetMenuEl() {
    if (_setMenuEl && _setMenuEl.parentNode) return _setMenuEl;
    _setMenuEl = document.createElement('div');
    _setMenuEl.id = 'setMenu';
    _setMenuEl.className = 'ctxmenu setmenu';
    document.body.appendChild(_setMenuEl);
    if (!_setMenuOutsideBound) {
      _setMenuOutsideBound = true;
      window.addEventListener('mousedown', function (ev) {
        if (_setMenuEl && _setMenuEl.classList.contains('show') && !_setMenuEl.contains(ev.target)) {
          hideSetMenu();
        }
      }, true);
    }
    return _setMenuEl;
  }
  function showSetMenu(x, y, set, opts) {
    var m = ensureSetMenuEl();
    var openMenu = function () {
      m.innerHTML = '<button data-id="vols">⌄ 逐卷列表</button>'
        + '<button data-id="rename">改名</button>'
        + '<button data-id="dissolve">解散合集</button>';
      MHMOTION.showMenu(m);
      m.style.left = Math.min(x, window.innerWidth - 180) + 'px';
      m.style.top = Math.min(y, window.innerHeight - 140) + 'px';
      m.__menuAnchor = { x: x, y: y };
      m.querySelectorAll('button').forEach(function (btn) {
        btn.onclick = async function () {
          hideSetMenu();
          var id = btn.dataset.id;
          if (id === 'vols') return openDrawer(set, opts);
          if (id === 'rename') {
            var n = await textDialog('合集改名', '现在的名字', set.name);
            if (n && LIBSET.rename(set.id, n)) { refreshAll(); toast('已改名'); }
            return;
          }
          if (id === 'dissolve') {
            if (await appConfirm('解散《' + set.name + '》？\n\n只删这条分组，**不会删任何书**，'
              + '每卷还是原来的样子（链接、上传记录、阅读页都不动）。')) {
              LIBSET.remove(set.id); refreshAll(); toast('已解散');
            }
          }
        };
      });
    };
    if (window.MHMOTION && MHMOTION.menuRequest) {
      MHMOTION.menuRequest(m, 'set:' + (set.id || set.name), openMenu, function () { hideSetMenu(); });
    } else {
      openMenu();
    }
  }
  function hideSetMenu() {
    if (_setMenuEl) MHMOTION.hideMenu(_setMenuEl);
  }

  /* ============================ 3. 右侧抽屉 ============================
 .10：不再自己造 wrap + 遮罩 + × + 一整行按钮。是
     「侧边栏在上传页至此已有至少三种，设计不统一，统统按照队列那版的做」——
     于是整套换成 ui-panel.js 的 PANEL（标题 + 说明 + 收起 · 下细分隔线 ·
     内容自己滚 · 滑出 / Esc / 点外部关闭）。这里只剩"这套有哪些卷"这件事：
     动作行 + 缺卷提示 + 卷列表 + 一句说明。 */

  function closeDrawer() {
    if (typeof PANEL !== 'undefined') PANEL.close();
  }

  function openDrawer(set, opts) {
    opts = opts || {};
    if (typeof PANEL === 'undefined') return;
    var isDone = opts.isDone || function () { return false; };
    var byKey = bookByKeyMap(opts.books || []);
    var r = LIBSET.resolve(set, byKey);
    var totalImgs = r.books.reduce(function (n, b) {
      return n + (Number(b.count || b.totalImages) || 0);
    }, 0);
    var done = r.books.filter(function (b) { return isDone(b); }).length;
    var nkeys = (set.keys || []).length;

    PANEL.open('set:' + set.id, {
      title: set.name || '合集',
      badge: '合集 · ' + nkeys + ' 卷 · ' + totalImgs + ' 张 · 已传 '
        + done + '/' + r.books.length,
      html: '<div class="sdwrap"></div>',
      onMount: function (host) {
        renderDrawerBody(host.querySelector('.sdwrap'), set, r, isDone, opts);
      },
    });
  }

  /* 抽屉内容渲染 / 刷新 / 小对话框已拆到 setview/drawer.js，经共享上下文 C 挂回。 */
  var C = { keyOf: keyOf, bookByKeyMap: bookByKeyMap, openDrawer: openDrawer, closeDrawer: closeDrawer };
  Object.assign(C, window.MHSETVIEW_DRAWER(C));
  var renderDrawerBody = C.renderDrawerBody, refreshAll = C.refreshAll,
      bindDragSort = C.bindDragSort, textDialog = C.textDialog,
      composeDialog = C.composeDialog, addToExisting = C.addToExisting;


  /* ============================ 5. 漫画库：折成合集卡 ============================ */

  /** 把库里"属于同一套"的书折成**一张卡**（用户：库里只显示合集卡，单卷不再单独占格）。
   *
   *  代表条目 = **第一卷的浅拷贝**（id / key / folder 全部保留），只额外挂：
   *      _set        那条分组（渲染角标、拿卷数）
   *      _setMembers 成员（阅读器切卷用）
   *      title       改成合集名
   *      totalImages 改成各卷之和
   *  这样"点卡就阅读"这条老路径一个字不用改 —— 它拿 id 去开的就是第一卷。
   *
   *  ⚠ 必须跑在 LIBMERGE.group() **之后**：同名合并先把图集/压缩包并成一格，
   *    合集再在这些代表条目里找人。反了会把被隐藏的那一半当成成员。 */
  function collapse(list) {
    var sets = (typeof LIBSET !== 'undefined') ? LIBSET.all() : [];
    if (!sets.length) return list || [];
    var arr = list || [];
    /* ⚠ 一律走 keyOf()，**不要**读裸 b.key。
       后端曾经不给 `key` 字段，这里就成了空表 → 每一套都凑不到 2 本 → 合集卡
       永远折不出来（只有上传页用 keyOf 现算，所以那边是对的）。
        截图：「上传页还显示图集，但是漫画拆了」。 */
    var byKey = Object.create(null);
    arr.forEach(function (b) {
      var k = keyOf(b);
      if (k && !byKey[k]) byKey[k] = b;
    });

    var reps = Object.create(null);        // set.id → {set, members:[book]}
    var consumed = Object.create(null);    // book.key → set.id

    sets.forEach(function (s) {
      var memb = [];
      (s.keys || []).forEach(function (k) { if (byKey[k]) memb.push(byKey[k]); });
      if (memb.length < 2) return;         // 只剩 1 卷在库里 → 不摆合集卡
      reps[s.id] = { set: s, members: memb };
      memb.forEach(function (b) { consumed[keyOf(b)] = s.id; });
    });

    // 同一本书属于多套时，只归**第一套**显示（否则一张卡会被拆到两处）
    var taken = Object.create(null);
    Object.keys(reps).forEach(function (sid) {
      reps[sid].members = reps[sid].members.filter(function (b) {
        var k = keyOf(b);
        if (taken[k]) return false;
        taken[k] = 1; return true;
      });
      if (reps[sid].members.length < 2) delete reps[sid];
    });

    var out = [], emitted = Object.create(null);
    arr.forEach(function (b) {
      var k = keyOf(b);
      var sid = k ? consumed[k] : null;
      if (!sid || !reps[sid]) { out.push(b); return; }
      if (emitted[sid]) return;
      emitted[sid] = 1;
      out.push(makeRep(reps[sid]));
    });
    return out;
  }

  function makeRep(info) {
    var first = info.members[0] || {};
    var rep = {};
    for (var k in first) if (Object.prototype.hasOwnProperty.call(first, k)) rep[k] = first[k];
    var total = info.members.reduce(function (n, b) {
      return n + (Number(b.totalImages) || 0);
    }, 0);
    rep.title = info.set.name;
    rep.totalImages = total;
    rep.key = keyOf(first);        // 代表条目也必须有 key，否则下游（切卷/摊开）又断一次
    rep._set = info.set;
    rep._setMembers = info.members;
    return rep;
  }

  /** 批量动作前把"合集卡"摊成每一卷。
   *  库里 SEL 的键是 id，而合集卡的代表条目 id 就是**第一卷**的 id ——
   *  不摊开的话，批量删除/下载/复制链接只会打到第一卷上。
   *  不是合集、或成员已不在库里的，原样返回（绝不丢条目）。 */
  function expandBooks(list) {
    var arr = (typeof LIB !== 'undefined' && LIB.books) || [];
    var out = [], seenId = Object.create(null), seenSet = Object.create(null);
    (list || []).forEach(function (b) {
      if (!b) return;
      var bk = keyOf(b);
      var set = (bk && typeof LIBSET !== 'undefined') ? LIBSET.firstOfKey(bk) : null;
      if (!set || (set.keys || []).length < 2) {
        var k0 = String(b.id);
        if (!seenId[k0]) { seenId[k0] = 1; out.push(b); }
        return;
      }
      if (seenSet[set.id]) return;             // 同一套勾了两次只摊一次
      seenSet[set.id] = 1;
      var hit = 0;
      set.keys.forEach(function (key) {
        var m = null;
        for (var i = 0; i < arr.length; i++) if (arr[i] && keyOf(arr[i]) === key) { m = arr[i]; break; }
        if (!m) return;
        var k = String(m.id);
        if (seenId[k]) return;
        seenId[k] = 1; out.push(m); hit++;
      });
      if (!hit) {                              // 一卷都找不到（数据脏）→ 保住原条目
        var kk = String(b.id);
        if (!seenId[kk]) { seenId[kk] = 1; out.push(b); }
      }
    });
    return out;
  }

  return {
    uploadItems: uploadItems, setCard: setCard, setProgress: setProgress,
    setStats: setStats, setMetaHtml: setMetaHtml,
    openDrawer: openDrawer, closeDrawer: closeDrawer,
    composeDialog: composeDialog, textDialog: textDialog,
    addToExisting: addToExisting,
    collapse: collapse, expandBooks: expandBooks,
    coverUrlOf: coverUrlOf, keyOf: keyOf, refreshAll: refreshAll
  };
})();
