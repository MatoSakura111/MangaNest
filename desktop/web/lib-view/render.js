'use strict';

/* ---------------- 列表行 ---------------- */
function libRow(b) {
  var rowW = (typeof LIB_W_ROW === 'number') ? LIB_W_ROW : 96;
  var m = libMeta(b, rowW);
  var img = m.thumb
    ? coverImgHtml(m.thumb, {
      cls: 'skel', width: 300, height: 400, loading: 'lazy', decoding: 'async',
      alt: '', dataAct: 'img', w: rowW,
    })
    : archThumbPh(m, false);
  var warn = m.container
    ? '<div class="librwarn"><b class="bad">整库 / 容器条目</b> —— 这不是一本书，'
      + '而是' + (m.localGone ? '' : '根目录下没有图、') + '把整个目录（或某个分类）当书处理的结果。'
      + '可以删掉它，不影响其它书的上传记录。</div>'
    : (m.localGone
      // 归档书没有单张预览、也可能是「盘上有但没传过」—— 别再一律说「本地文件夹已不在」
      // 
 // .23：判据从 !m.localExists 换成 m.localGone —— 只有后端**明确**说
      // localExists === false 才报警，没给这个键时不当成"文件没了"。
      ? (m.isArchive ? '' : '<div class="librwarn">' + (window.ICON ? ICON.svg('triangleAlert', 15) : '') + ' 本地文件夹已不在，这本书没法重跑</div>')
      : '');
 /*：整行的 title=链接 也删了 —— 鼠标扫过列表就弹一条长 URL，比卡片更吵。
     链接本身在右键菜单/详情里都有。 */
  return '<div class="librow" data-id="' + escAttr(b.id) + '">'
    + '<label class="check chk rowchk" title="选中这一本"><input type="checkbox" data-sel><span></span></label>'
    + '<div class="librthumb">' + img + '</div>'
    + '<div class="librinfo">'
 /* .28：书名与信息**并到一行**（用户选的「无框紧凑行」）。
       链接行不再单独占一行 —— URL 挪到整行的 title 上，要看/要复制走「⋯」菜单，
       换来的是每本从 96px 压到 54px，一屏多看三四本。 */
    + '<div class="librline">'
    + '<div class="librtitle" data-notip="1" title="' + escAttr(m.title) + '">' + escText(m.title) + '</div>'
    + '<div class="librmeta">'
 /*：分类回到列表行（「分类没了」——网格里每格有分类，
       列表里一行都没有，切过来就像分类丢了）。合集行不写，合集有自己的身份标签。 */
    + ((!b || !b._set) && m.category
      ? '<span class="tag librcat" title="分类（目录第一段）">' + escText(m.category) + '</span>' : '')
    + ((b && b._set)
 /* .24：列表行以前**完全没有**合集身份（只显示「1 页 · 277 张」），
         与网格里那张「合集 4 卷 · 277 张」对不上。现在两边同一份口径。 */
      ? '<span class="cnttail"><i class="setsig">合集</i>'
          + ((typeof SETVIEW !== 'undefined' && SETVIEW.setMetaHtml)
            ? SETVIEW.setMetaHtml(b._setMembers, {
              isOff: function (x) { return x && x.diskOnly === true && x.localExists !== false; },
            })
            : (b._set.keys.length + ' 卷 · ' + m.images + ' 张'))
          + '</span>'
      : (m.isArchive ? archBadge(m, offTag(m)) + dupTag(m)
        : offTag(m)
          /* R2 库的书没有 telegra.ph 阅读页，`0 页` 是误报 —— 没页就不写这一格 */
          + (Number(m.pages) ? '<span class="tag">' + m.pages + ' 页</span>' : '')
        + '<span class="tag">' + m.images + ' 张</span>'
        + (m.single ? '<span class="tag">单页</span>' : '')
        + dupTag(m)))
 /*：阅读页链接**回到列表行**。为了把每行从 96px 压到 54px，
       把链接整个删了（只在右键菜单里）—— 「链接没了」，
       他要的是「上传完必须生成、而且一眼看得见」。
       折中：不新开一行，塞进 .librmeta 末尾，省略号截断，title 里放全文。 */
    + (m.url
      ? '<a class="librlink" href="' + escAttr(m.url) + '" target="_blank" rel="noopener noreferrer"'
        + ' data-link="1" title="' + escAttr('打开阅读页\n' + m.url) + '">'
        + escText(m.url.replace(/^https?:\/\//, '')) + '</a>'
      : (m.diskOnly ? '' : '<span class="librnolink" title="这本还没有阅读页：图传完后点工具栏的「生成缺失链接」">无链接</span>'))
    + '</div>'
    + '</div>'
    + dupLine(m)
    + warn
    + '</div>'
    /* 右侧：只剩「阅读」+「⋯」。其余动作（打开阅读页 / 本地 / 复制 / 下载 / 删除）
       都在 ⋯ 里 —— 也就是原来那套右键菜单，一个字节没改，只是多了个看得见的入口。 */
    + '<div class="libracts">'
    + '<button class="rowact pri" data-act="reader" title="用内置阅读器直接看这本（不跳浏览器）">'
    + ICON.text('read', '阅读') + '</button>'
    + '<button class="rowact more" data-more="1" title="更多操作（也可以直接右键这一行）">'
    + ICON.svg('more') + '</button>'
    + '</div>'
    + '</div>';
}

/* ---------------- 主渲染 ---------------- */
/** 封面地址去重（保持原顺序）。
 *
 *  「不少合集封面统一，同一张图在闪烁而不是换封面」。
 *  同一个地址出现两次（重复登记的同一本 / 分话书共用一张缓存图）时，
 *  轮播就是在原地闪 —— 先在**建 DOM 时**把它们并掉。 */
/* ---------------- 卡片内封面轮播 ----------------
   一个全局定时器驱动页面上所有 `.tcslide`，而不是每张卡各开一个。
   视口外的卡片直接跳过（getBoundingClientRect 比一圈 IntersectionObserver
   省事得多，而且新渲染出来的卡片下一次 tick 自动就被捡到，不用接线）。
   鼠标压在卡上时暂停：那时悬停浮层里已经在放同一套大图，两处一起转很乱。 */
var _slideT = 0;

/** 封面地址去重（保持原顺序）。
 *
 *  「不少合集封面统一，同一张图在闪烁而不是换封面」。
 *  同一个地址出现两次（重复登记的同一本 / 分话书共用一张缓存图）时，
 *  轮播就是在原地闪 —— 先在**建 DOM 时**把它们并掉。 */
function uniqUrls(list) {
  var seen = Object.create(null), out = [];
  (list || []).forEach(function (u) {
    if (!u || seen[u]) return;
    seen[u] = 1;
    out.push(u);
  });
  return out;
}




/** 拖入后的"先看到"占位卡（.0）。
 *
 *  「我拖入文件，漫画库先看到没问题了，等了小会才跳出来」。
 *  延迟不是错觉：卡片要等 `/api/library` + `/api/mh/sources` 两次取数回来才画，
 *  而登记书那一侧还要现扫一遍目录。这中间界面是"什么都没发生"的样子。
 *
 *  所以：宿主一回报"登记成功"，就按拖进来的路径先插一张虚线占位卡 ——
 *  名字能看见、状态写「正在加入…」，真正的卡片到了自然把它顶掉
 *  （loadLibrary 是整块重建 #libContent，占位卡不会残留）。
 *  取数失败时也不留垃圾：8 秒后自己清掉。
 */
function libOptimisticAdd(paths) {
  var box = document.getElementById('libContent');
  paths = (paths || []).filter(Boolean);
  if (!box || !paths.length) return;
  var host = box.querySelector('.thumbgrid, .librows');
  if (!host) {
    /* 空库（或还在"没有漫画"的提示页）：先搭个壳再插卡 */
    box.innerHTML = '<div class="thumbgrid"></div>';
    host = box.querySelector('.thumbgrid');
    if (!host) return;
  }
  var isRows = host.classList.contains('librows');
  paths.forEach(function (p) {
    var name = String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);
    var el = document.createElement('div');
    el.className = (isRows ? 'librow' : 'thumbcell') + ' libadding';
    el.title = p;
    el.innerHTML = isRows
      ? ('<div class="libaddph"><span>···</span></div>'
        + '<div class="tcname" style="padding:0;min-height:0">' + esc(name) + '</div>'
        + '<div class="tcmeta" style="padding:0"><span>正在加入…</span></div>')
      : ('<div class="libaddph"><span>正在加入…</span></div>'
        + '<div class="tcname">' + esc(name) + '</div>'
        + '<div class="tcmeta"><span>刚拖进来</span></div>');
    host.insertBefore(el, host.firstChild);
  });
  setTimeout(function () {
    var any = false;
    Array.prototype.forEach.call(document.querySelectorAll('#libContent .libadding'),
      function (el) { if (el.parentNode) { el.parentNode.removeChild(el); any = true; } });
    /* 撤完占位卡如果书架空了（登记失败 / 书单取数失败），把"没有漫画"那句提示补回去 ——
       留一片空白比延迟更让人摸不着头脑。 */
    if (any) {
      var box2 = document.getElementById('libContent');
      if (box2 && !box2.querySelector('.thumbcell, .librow')) {
        try { renderLibrary(); } catch (e) { }
      }
    }
  }, 8000);
}

/* ---------------- 读不了的压缩包提示 ----------------
    拿着一个同名 .rar 问「怎么没显示压缩包」—— 后端只实现了
   zip / tar / pdf 的拆包，.rar / .7z 这类扫描时是**静默跳过**的，界面上一个字都没有。
   这里把后端带回来的名单摆在书架顶上，说清"不是没显示，是本版本读不了"。
   点「知道了」按签名（数量 + 第一个路径）记住，文件不变化就不再烦人。 */
function ignoredNote() {
  var list = (typeof LIB !== 'undefined' && LIB.ignored) || [];
  if (!list.length) return '';
  var sig = list.length + ':' + ((list[0] && list[0].path) || '');
  try { if (localStorage.getItem('libIgnoredDismissed') === sig) return ''; } catch (e) { }
  var exts = {};
  list.forEach(function (x) { if (x && x.ext) exts[String(x.ext).toUpperCase()] = 1; });
  var names = list.slice(0, 3).map(function (x) {
    var p = String((x && x.path) || '');
    return p.split(/[\\/]/).filter(Boolean).pop() || p;
  }).join('、');
  return '<div class="libnote ig" data-sig="' + escAttr(sig) + '">'
    + '<span>盘上有 <b>' + list.length + '</b> 个 '
    + escText(Object.keys(exts).join(' / ') || '压缩包')
    + '，本版本读不了（支持 zip · rar · 7z · tar · cbz · pdf），所以没进书库'
    + (names ? ('：' + escText(names) + (list.length > 3 ? ' 等' : '')) : '')
    + '</span>'
    + '<button class="ghost small" type="button" data-ignok="1">知道了</button></div>';
}

function wireIgnoredNote(box) {
  var btn = box.querySelector('[data-ignok]');
  if (!btn) return;
  btn.onclick = function () {
    var n = box.querySelector('.libnote.ig');
    if (!n) return;
    try { localStorage.setItem('libIgnoredDismissed', n.dataset.sig || ''); } catch (e) { }
    n.parentNode.removeChild(n);
  };
}

/** 写头部统计：`N 部 · M 页 · X GB`（句式和动画库的 `.anisum` 完全一致）。
 *：这里原来挂过一颗「只看合集 ✕」。「只看合集按钮做的也是幽默，删了」
 *  —— 他要的是**每次重启都把合集/离线这两个限定复位**（见 lib-prefs.js::load），
 *  而不是在计数旁边再摆一个开关。
 *
 *  2026-11-25：聚合值在**渲染这一层**算一次（LIB 里没有现成的总数），不缓存 ——
 *  38 本书的加法在每次重绘跑一遍是纳秒级，比维护一份"什么时候失效"的缓存省心。
 *  ⚠ 页数只认 totalImages（后端给的"这本一共多少页"）；归档书偶尔只给
 *    archiveImages / count，按这个顺序兜底，全都没有就不计（不补 0 页）。 */
function paintLibCount(books) {
  var pages = 0;
  var bytes = 0;
  (books || []).forEach(function (b) {
    var n = Number(b.totalImages);
    if (!isFinite(n) || n <= 0) n = Number(b.archiveImages);
    if (!isFinite(n) || n <= 0) n = Number(b.count);
    if (isFinite(n) && n > 0) pages += n;
    bytes += Number(b.bytes) || 0;
  });
  mustGet('libCount').textContent =
    LIBPURE.countText((books || []).length, { pages: pages, bytes: bytes });
}

var _libRenderSeq = 0;

function _decorateLibCard(el) {
  var b = LIB.byId(el.dataset.id);
  if (!b || !libMeta(b).queued) return;
  var host = el.querySelector('.tcmeta span:last-child') || el.querySelector('.librmeta');
  if (!host) return;
  var tag = document.createElement('b');
  tag.className = 'qtag';
  tag.textContent = '队列中';
  host.appendChild(tag);
}

function renderLibrary(opts) {
  var o = opts || {};
  /* FE-18：重绘 / 切云端 / 空库前先释放上一轮框选句柄，避免 window/document 监听泄漏。 */
  detachLibMarquee();
  if (LIB.cloudMode) { renderCloudList(mustGet('libContent')); return; }
  var box = mustGet('libContent');
  var books = LIB.visible();
  var seq = ++_libRenderSeq;
  box.removeAttribute('aria-busy');
  paintLibCount(books);
  // 「只看某个库」那颗按钮的状态跟着重绘一起刷（它只是写 DOM，不拉网络）
  if (typeof window.syncStoreBtn === 'function') window.syncStoreBtn();
  if (!books.length) {
    /* 一本扫不出来、盘上却全是 .rar 的时候，正是最该说话的时候 —— 提示条排在"还没有书"前面 */
    box.innerHTML = ignoredNote() + emptyHint();
    wireIgnoredNote(box);
    syncSelUI(); syncGenBtn();
    if (typeof LIBTHUMB !== 'undefined') LIBTHUMB.stop();
    return;
  }
  var isRows = PREF.libView === 'card';
  var renderOne = isRows ? libRow : thumbCell;
  var hostClass = isRows ? 'librows' : 'thumbgrid';

  /* 原位重排（FLIP 飞行归位）：同视图容器且新视图里过半卡片本就在屏时，
     按 data-id 复用旧卡节点（不重拉封面、不重置轮播与勾选），只让位置变化的卡纯 transform 滑归位。 */
  var curHost = null;
  if (box.children) {
    for (var hi = 0; hi < box.children.length; hi++) {
      var hc = box.children[hi];
      if (hc && hc.nodeType === 1 && hc.classList && hc.classList.contains(hostClass)) { curHost = hc; break; }
    }
  }
  if (curHost && curHost.parentNode === box && o.motion !== 'swap' && !box.style.opacity
      && books.length <= 2000) {
    var wantSet = Object.create(null), oldKids = curHost.children || [], overlap = 0, i, id;
    for (i = 0; i < books.length; i++) wantSet[String(books[i].id)] = 1;
    for (i = 0; i < oldKids.length; i++) {
      var ok = oldKids[i];
      if (!ok || ok.nodeType !== 1 || !ok.getAttribute) continue;
      var oid = ok.getAttribute('data-id');
      if (oid != null && wantSet[oid]) overlap++;
    }
    if (overlap / books.length >= 0.5) {
      var noteHtml = ignoredNote();
      var oldNote = box.querySelector('.libnote.ig');
      if (noteHtml) {
        var noteTmp = document.createElement('div');
        noteTmp.innerHTML = noteHtml;
        var freshNote = noteTmp.firstElementChild || noteTmp.firstChild;
        if (oldNote && freshNote && oldNote.getAttribute('data-sig') === freshNote.getAttribute('data-sig')) {
          wireIgnoredNote(box);
        } else if (oldNote && oldNote.parentNode) {
          oldNote.parentNode.replaceChild(freshNote, oldNote);
          wireIgnoredNote(box);
        } else {
          box.insertBefore(freshNote, curHost);
          wireIgnoredNote(box);
        }
      } else if (oldNote && oldNote.parentNode) {
        oldNote.parentNode.removeChild(oldNote);
      }

      var mutate = function () {
        var reuseMap = Object.create(null);
        var kids = Array.prototype.slice.call(curHost.children || []);
        for (var k = 0; k < kids.length; k++) {
          var el = kids[k];
          var eid = (el && el.getAttribute) ? el.getAttribute('data-id') : null;
          if (eid != null && wantSet[eid] && !reuseMap[eid]) reuseMap[eid] = el;
          else if (el.parentNode === curHost) curHost.removeChild(el);
        }
        var freshByIdx = new Array(books.length);
        var CH = 180;
        for (var s = 0; s < books.length; s += CH) {
          var buf = [], idxs = [];
          var end = Math.min(books.length, s + CH);
          for (var j = s; j < end; j++) {
            var bid = String(books[j].id);
            if (reuseMap[bid]) continue;
            var pri = j < 6 ? 'high' : 'low';
            buf.push(renderOne(books[j]).replace('<img ', '<img fetchpriority="' + pri + '" '));
            idxs.push(j);
          }
          if (!buf.length) continue;
          var tmp = document.createElement('div');
          tmp.innerHTML = buf.join('');
          var cursor = 0, child = tmp.firstChild;
          while (child) {
            var nxt = child.nextSibling;
            if (child.nodeType === 1) {
              if (cursor < idxs.length) freshByIdx[idxs[cursor]] = child;
              cursor++;
            }
            child = nxt;
          }
        }
        var frag = document.createDocumentFragment();
        for (var m = 0; m < books.length; m++) {
          var key = String(books[m].id);
          var node = reuseMap[key] || freshByIdx[m];
          if (!node) continue;
          if (!reuseMap[key]) _decorateLibCard(node);
          frag.appendChild(node);
        }
        curHost.appendChild(frag);
      };

      if (window.ANIM && ANIM.flipChildren) {
        ANIM.flipChildren(curHost, mutate, { ms: 280, enterMax: 36 });
      } else {
        mutate();
      }
      if (typeof libSyncQTags === 'function') { try { libSyncQTags(); } catch (e) { } }
      watchSlideVis(box);
      wireSharedHover(box);
      startSlide();
      wireLibMarquee();
      syncSelUI();
      syncGenBtn();
      if (typeof LIBTHUMB !== 'undefined') LIBTHUMB.watch(box);
      try { window.dispatchEvent(new Event('mh:librender')); } catch (e) { }
      return;
    }
  }

  box.innerHTML = ignoredNote() + '<div class="' + hostClass + '"></div>';
  if (o.motion !== 'none' && o.motion !== 'swap' && !box.style.opacity && window.ANIM && ANIM.paneIn) {
    ANIM.paneIn(box, { axis: 'none' });
  }
  if (typeof applyThumbSize === 'function') { try { applyThumbSize(); } catch (e) {} }
  wireIgnoredNote(box);
  var host = box.querySelector('.' + hostClass);
  if (!host) return;

  /* 2.10：不再一次性拼几千张卡片。首屏先出 180 张，其余利用空闲时间分批追加；
     DOM 仍是完整书架，搜索/排序/勾选语义不变，但首帧不再被 8,000 次模板串联卡住。
     重绘时 seq 改变，上一轮没跑完的分批任务会自行退出。 */
  var i = 0;
  var CHUNK = 180;
  var watching = false;
  box.setAttribute('aria-busy', 'true');

  function appendChunk() {
    if (seq !== _libRenderSeq) return;
    var end = Math.min(books.length, i + CHUNK);
    var buf = [];
    for (; i < end; i++) {
      /* 首屏前 6 张封面 fetchpriority=high，其余 low（按渲染序号，不写死模板） */
      var pri = i < 6 ? 'high' : 'low';
      buf.push(renderOne(books[i]).replace('<img ', '<img fetchpriority="' + pri + '" '));
    }
    var tmp = document.createElement('div');
    tmp.innerHTML = buf.join('');
    var frag = document.createDocumentFragment();
    while (tmp.firstChild) {
      var el = tmp.firstChild;
      frag.appendChild(el);
      if (el.nodeType === 1) _decorateLibCard(el);
    }
    host.appendChild(frag);
    if (!watching && typeof LIBTHUMB !== 'undefined') {
      watching = true;
      LIBTHUMB.watch(box);
    }
    if (i < books.length) {
      if (window.requestIdleCallback) {
        window.requestIdleCallback(appendChunk, { timeout: 120 });
      } else {
        setTimeout(appendChunk, 0);
      }
      return;
    }
    box.removeAttribute('aria-busy');
    syncSelUI();
    syncGenBtn();
 /*：`startSlide` 要留着 —— 合集卡封面**在格子里自己轮播**是要的
       （「666 合集的幻灯片播放也没了」）。
       `wireSetPeek()` 仍然不绑：悬停弹大图那套才是 2026-11-02 说不要的。 */
    watchSlideVis(box);
    wireSharedHover(box);
    startSlide();
    wireLibMarquee();
    // 大书库不整页播入场动画：几千个节点同时做 transition 比省下的渲染时间还贵。
    if (window.ANIM && ANIM.listIn && books.length <= 1200) {
      ANIM.listIn(box, isRows ? '.librow' : '.thumbcell');
    }
 /* .4 封面自愈：分批插入后重新挂一轮，覆盖最后一批节点。 */
    if (typeof LIBTHUMB !== 'undefined') LIBTHUMB.watch(box);
    try { window.dispatchEvent(new Event('mh:librender')); } catch (e) { }
  }

  appendChunk();
}

function renderLibCats() {
  /* #libCats 已从 index.html 移除，保留空函数兼容现有调用点。 */
}

/* ---------------- 云端标签页（重写） ----------------
 * 数据只有一个来源：`GET /api/cloud/list`（见 backend/cloudlist.py）。
 * 它把**每个库远端真有什么**列出来：
 *   · S3 / R2 —— 真列桶（ListObjectsV2），桶里有什么就是什么；
 *   · Telegram —— 频道历史消息列不出来（Bot API 没有 getChatHistory），
 *     所以报的是本机账本，并在界面上标「未核验」。读不到就说读不到。
 *
 * ⚠ 这里调的是 `/api/restore/scan`，后端根本没移植
 *   （selftest 的 UNPORTED 清单里挂了好几个版本）→ 永远回空 → 用户看到
 *   「云端 0 本 / 清单是空的」，而桶里躺着 11 本 562 张图。
 *
 * 与本机库唯一的交点：LIB.cloudMode。云端不参与 SEL / 批量条 / 右键菜单。
 */
var _cloudBusy = false;
var _cloudData = null;   /* 上一次成功的清单：切库标签、切视图直接用，不重复拉网络 */
var _cloudLib = '';      /* 当前筛的库 key；'' = 全部 */

/** #libCloudTab 的 title 跟着云端态走（按钮本体在 index.html / 点击在 lib-controller.js）。 */
function syncCloudTabTitle() {
  var btn = get('libCloudTab');
  if (!btn) return;
  btn.title = LIB.cloudMode
    ? '正在看云端清单 —— 再点一次返回本机库（Esc 也行）'
    : '看云端库里实际有什么（能取回本机）';
}

function bindCloudOps(box) {
  Array.prototype.forEach.call(box.querySelectorAll('[data-cloudop]'), function (el) {
    /* 把整个 dataset 传下去：除了书的 id（下载用），旧图床那行还要 url（打开页面用）。 */
    el.onclick = function () { cloudOp(el.dataset.cloudop, el.dataset, box); };
  });
  Array.prototype.forEach.call(box.querySelectorAll('[data-cloudlib]'), function (el) {
    el.onclick = function () {
      var k = el.dataset.cloudlib || '';
      if (k === _cloudLib) return;
      _cloudLib = k;
      var lc0 = mustGet('libContent');
      drawCloud(lc0);   /* 有缓存就不重新拉网络 */
      if (lc0 && window.ANIM && ANIM.paneIn) ANIM.paneIn(lc0, { axis: 'none' });
    };
  });
}

/** 进入 / 退出云端态的**唯一**收口。
 *  ⚠ 以前「取反 → 同步 .on → 清勾选 → 重画」在按钮、胶囊、Esc 三处各抄一份，
 *    三份必然漂移（漏一步就是"半退出"）。现在只在这里改。 */
function cloudSetMode(on) {
  on = !!on;
  if (LIB.cloudMode === on) return;
  LIB.setCloudMode(on);
  SEL.clear();          /* 云端页不参与本机库那套勾选，进/出都把 SEL 清干净 */
  _cloudLib = '';
 /* ★ （「加载太tm慢了吧」）：进云端**不再清数据**。
     以前每次进来都把 _cloudData 扔掉 → 必然干等一次列桶（4000 个对象 5 次 List，
     国内几秒）。现在先用上次那份把画面铺出来（0 网络），数据超过 90 秒的话
     renderCloudList 会在后台悄悄重拉一次再补画面。 */
  
  var btn = get('libCloudTab');
  if (btn) btn.classList.toggle('on', on);
  /* 左栏「分类」在云端态不参与筛选 —— 置灰由 02-library.css 的 .railtags.cloudoff 负责。
     不在这里重画分类（rail-tags.js 自己有渲染节奏），只切一个 class。 */
  var rt = get('railTags');
  if (rt) {
    rt.classList.toggle('cloudoff', on);
    rt.title = on ? '云端视图按「库」分组，不按分类筛选' : '';
  }
  syncCloudChrome();
  /* 本机 ↔ 云端：与本地/在线源切换同一条公式（整块淡出换内容再淡入）。 */
  var lc1 = get('libContent');
  if (lc1 && window.ANIM && ANIM.viewSwap) ANIM.viewSwap(lc1, function () { renderLibrary(); });
  else renderLibrary();          /* 云端态 → renderCloudList；本机态 → 正常书架 */
}

function cloudBackToLocal() { cloudSetMode(false); }

/** 云端态下把**只对本机书有意义**的工具收起来（按库筛、对齐目录、更多 ⋯、生成缺失）。
 *  刷新留着 —— 它在云端态就是"重新拉清单"（lib-controller.js 的 reloadLib 会分派）。 */
function syncCloudChrome() {
  syncCloudTabTitle();
  /* 只收这两颗：它们的显隐没有别的逻辑管，藏起来就得自己放回来。
     「按库筛」和「生成缺失链接」的显隐归 lib-controller 的 syncStoreBtn / syncGenBtn 管，
     这里插手会把"只有一个库时该隐藏"那条判断冲掉。 */
  ['alignLib', 'libMoreBtn'].forEach(function (id) {
    var el = get(id);
    if (!el) return;
    if (LIB.cloudMode) { el.dataset.cloudOff = '1'; el.hidden = true; }
    else if (el.dataset.cloudOff) { delete el.dataset.cloudOff; el.hidden = false; }
  });
  if (typeof window.syncStoreBtn === 'function') window.syncStoreBtn();
}


/* ---------------- 勾选投影（DOM 只是 SEL 的影子） ---------------- */
/* 框选（书库唯一引擎）：拖动中先投影卡片 DOM，再按 90ms 节流把结果落进 SEL ——
   计数与批量条跟着动，不必等松手才跳变。节流而不是逐格写：写 SEL 会同步外围
   chrome，逐格跑会卡。 */
var _libMarqueeHandle = null;

function detachLibMarquee() {
  if (_libMarqueeHandle && typeof _libMarqueeHandle.detach === 'function') {
    try { _libMarqueeHandle.detach(); } catch (e) { }
  }
  _libMarqueeHandle = null;
}

function wireLibMarquee() {
  detachLibMarquee();
  var box = mustGet('libContent');
  if (!box || typeof MARQUEE === 'undefined') return;
  var pending = new Map(), pendT = 0;

  function flushPreview() {
    pendT = 0;
    if (!pending.size) return;
    pending.forEach(function (on, id) { SEL.setOne(id, on); });
    pending.clear();
    syncSelChrome();
  }

  _libMarqueeHandle = MARQUEE.attach(box, '.thumbcell, .librow', {
    /* 起点判定只读 DOM 的 .sel：拖动中 SEL 会被预览写动，读它会判错取消模式 */
    isOn: function (el) { return el.classList.contains('sel'); },
    set: function (el, on) {
      el.classList.toggle('sel', on);
      var cb = el.querySelector('input[data-sel]');
      if (cb) cb.checked = on;
      var id = el.dataset.id;
      if (id) {
        pending.set(id, on);
        if (!pendT) pendT = setTimeout(flushPreview, 90);
      }
    },
    /* 松手收尾：清掉还没落地的预览，再把最终结果一次性写进 SEL。
       只认拖动结果（list），不读 DOM —— 否则"松手少几本"。 */
    commit: function (list) {
      if (pendT) { clearTimeout(pendT); pendT = 0; }
      pending.clear();
      var pairs = (list || []).map(function (it) {
        return { id: it.el.dataset.id, on: it.on };
      });
      if (pairs.length) SEL.setMany(pairs);
    },
  });
}
window.wireLibMarquee = wireLibMarquee;

/* 卡片重投影：把 SEL 投影成卡片上的 .sel / 勾选框。
   整表扫描，只在勾选路径收尾或外部重绘时跑；拖动中走 syncSelChrome。 */
function paintSelCards() {
  var box = mustGet('libContent');
  Array.prototype.forEach.call(box.querySelectorAll('[data-id]'), function (el) {
    var on = SEL.has(el.dataset.id);
    el.classList.toggle('sel', on);
    var cb = el.querySelector('input[data-sel]');
    if (cb) cb.checked = on;
  });
}

/* 外围 chrome：计数、批量条、抽屉锁、分类引导、视图按钮。
   拖动中 90ms 调一次，所以这里不放任何整表扫描。 */
function syncSelChrome() {
  // 计数与「共 N 本」合并成一处（约定）
  paintLibCount(LIB.visible());
 /* .19 /：文案固定为「全选 / 全不选」；悬浮条勾了才浮出来，
     取消选择就收回。全选入口是 Ctrl+A 与上传页那颗按钮。 */
  var acts = get('libBatchActs');
  window.dockSetShown(acts, SEL.size > 0);
  /* 批量条的显隐会改变抽屉的可用高度（D 方案：抽屉底边停在它上沿）——
     最后一本书被移除、dock 消失时要让抽屉落下来填满。 */
  try { if (typeof window.syncDrawerLock === 'function') window.syncDrawerLock(); } catch (e) { }
  // 批量条在窗底 dock 上另写一份计数（视线离「共 N 本」很远）
  var sc = get('libSelCount');
  if (sc) { if (window.ANIM && ANIM.numRoll) ANIM.numRoll(sc, SEL.size); else sc.textContent = String(SEL.size); }
  /* 勾选路径的共同收口：更改分类引导条的计数与「继续」可用性只在这里更新。 */
  try { if (typeof RECATGUIDE !== 'undefined') RECATGUIDE.sync(); } catch (e) { }
  syncLibViewUI();
}

function syncSelUI() {
  paintSelCards();
  syncSelChrome();
}

/* ---------------- 视图切换按钮高亮 ---------------- */
function syncLibViewUI() {
  var box = get('viewSw');
  if (!box) return;
  Array.prototype.forEach.call(box.querySelectorAll('button[data-view]'), function (b) {
    b.classList.toggle('on', b.dataset.view === PREF.libView);
  });
 /*：分段滑块的滑块位置要跟着选中项走（状态仍在 .on 上，SEO/自检都认它） */
  if (window.SEG) SEG.sync(box);
}

/* ---------------- 「生成缺失链接」按钮 ---------------- */
function missingBooks() {
  // 口径：「图都传完了，但还没有阅读页」。
  // ⚠ 不能写 `diskOnly && full` —— diskOnly 的意思是"一张都没传过"，
 // 与 full（全部传完）互斥，按钮会永远不出现（实测，功能等于死的）。
  return LIB.visible().filter(function (b) { return b.full === true && !b.url; });
}
function syncGenBtn() {
  var btn = get('libGenMissing');
  if (!btn) return;
  var full = missingBooks();
  if (!full.length) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.textContent = '补齐阅读页链接 (' + full.length + ')';
  var partial = LIB.visible().filter(function (b) { return !b.full; }).length;
  btn.title = '找出「图已全部上传、但还没有阅读页链接」的书（确认弹窗会列出每本的书名、位置和所在库），只补建 Telegraph 页面、不重传图片'
    + (partial ? ('\n另有 ' + partial + ' 本还没传完，不在这次范围内') : '');
}

/* 原「更多 ▾」浮层（panelEl / toggleMorePanel / closeMorePanel / syncPanelLeft）已随浮层
   一并删除。「对齐目录」现在就在工具条同一行。 */

/* 原「勾选后钉住浮层」的 syncPanelPinned 已随浮层删除；勾选态仍由底部 dock 呈现。 */

