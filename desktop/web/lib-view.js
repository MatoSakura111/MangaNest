/* ============================================================================
   漫画 · 视图层（重构版）—— 只负责"把状态画成 DOM"
   ----------------------------------------------------------------------------
   规则：
     · 不读全局可变状态（一律经 LIB / SEL / PREF）
     · 不发请求（请求由控制器负责）
     · 不绑事件（事件委托在控制器里，一处搞定）
     · **不按索引配对**（旧实现在 renderLibrary 末尾用 querySelectorAll 的下标
       去配 books[i]，多插一个节点就绑错书）。这里改用 data-id 反查。
   模板里的类名/Tab 文案**与重构前逐字一致**（外观必须一模一样）。
   ============================================================================ */
'use strict';

function emptyHint() {
 /*：空库不再只有一句"还没有上传过" —— 零配置下第一次进来就是空的，
     得告诉他**怎么放进来**（两条路：拖进窗口 / 「更多 ⋯」里的添加本地漫画）。
：纯净版 + 老 Token 的人，库里一本都没有而云端有 34 本 —— 光教他拖文件
     等于让他重传。云端探到有可进书库的书，就在这儿直接挂一颗按钮。 */
  if (LIB.books.length) return '<p class="hint">这个分类下没有书。</p>';
  /* 根目录还没定（盘符 / 主目录）→ 只留一句占位。
     问话本身是**弹层**（和「只看哪个库」同一套 .modal），不再往页面里堆卡片 ——
     「这个页面不要这种，要类似（只看哪个库）这种形式的」。
     ⚠ 也不摆拖拽区：没确认之前拖进来的书会直接落进 D:// 根。 */
  if (typeof window !== 'undefined' && window.__mhRootNeed) {
    return '<div class="librootwait">'
      + '<b>还没有确定漫画主目录</b>'
      + '<p>当前指向 <code>' + esc(window.__mhRootPath || '') + '</code>，确认之后才会开始扫。</p>'
      + '<button class="ghost small" type="button" data-lib-ask="1">选择根目录…</button>'
      + '</div>';
  }
  var warn = '';
  var n = 0;
  try { n = (typeof CLOUDRESTORE !== 'undefined') ? CLOUDRESTORE.found() : 0; } catch (e) { n = 0; }
  /* 云端引导条（「这个云端是什么鬼？丑的要死也不知道有何用处」）：
     原来是一条占满整行的底色 + 右边一颗**黑色胶囊**按钮，既不解释"放进来会怎样"，
     又和上面的拖拽区脱节。现在压成一张小卡：云图标 + 两行（是什么 / 有什么用）+
     一颗普通 ghost 按钮，宽度和拖拽区对齐。
     文案只回答两件事：**有多少本**、**放进来占不占空间**。 */
  var cloud = !n ? '' : '<div class="libcloudonboard">'
    + '<span class="cogrow">'
    + '<svg class="coico" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M7.5 18.5h9.2a3.8 3.8 0 0 0 .5-7.6A5.6 5.6 0 0 0 6.4 10a4.3 4.3 0 0 0 1.1 8.5Z"/>'
    + '</svg>'
    + '<span class="cotxt"><b>云端有 ' + n + ' 本</b>'
    + '<i>本机没有。放进来不下载图片，看哪本才取哪本。</i></span>'
    + '</span>'
    + '<button class="ghost small" type="button" data-cloud-empty="1">放进书库</button></div>';
 /*：空书库不再只有一行灰字 —— 把上传页那块「拖动漫画至此」搬过来
     。
     外观直接复用 `.re-drop`（同一份 CSS，两个页签共用），不另画一套。
     下面那颗按钮是退路：不想拖、或者拖不动的时候还有一条明确的路。 */
  var drop = '<div class="libdrop">'
    + '<div class="re-drop">'
    + '<svg class="re-ico" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M12 3.6v10.6"/><path d="M12 14.2 8.3 10.5"/><path d="M12 14.2l3.7-3.7"/>'
    + '<path d="M4.5 15.2v3.2A1.6 1.6 0 0 0 6.1 20h11.8a1.6 1.6 0 0 0 1.6-1.6v-3.2"/>'
    + '</svg>'
    + '<b>拖动漫画至此</b>'
    + '<span>文件夹 / .zip / .rar / .7z / .tar / .pdf 都行 · 拖到窗口任意位置都算</span>'
    + '</div>'
    
    + '<button class="dropact" type="button" data-lib-drop="1">或者选一个文件夹…</button>'
    + '</div>';
  return warn + drop + cloud;
}

/* ---------------- 归档书（P4 格式转换中心）：类型/张数只认接口字段 ---------------- */
/* 字段口径（**唯一**，别在模板里另拼一套）：
 *   archiveExt   —— 格式（zip/cbz/pdf）。注意**不是** archiveKind：那个字段被后端
 *                   server.py 的 raw 归档收尾占用为 "raw" 语义，拿它当格式名会显示成「RAW」。
 *   archiveCount —— 归档**文件个数**（散装归档书恒为 1），不是图片张数。
 *   archiveImages—— 归档**内部页数**（zip 的图片条目数 / pdf 的页数），没有就不显示。
 *  报的「压缩包 · 1 张」单位错，就是这里把文件个数拼成了「张」。 */
/** 归档书的类型文案，例「ZIP · 126 页」「压缩包 · 1 个文件」。 */
function archKindText(m) {
  m = m || {};
  var kind = String(m.archExt || m.archKind || '').toUpperCase() || '压缩包';
  var n = Number(m.archImages != null ? m.archImages : m.archCount) || 0;
  if (!n) return kind;
  // 有内部页数时单位是「页」；只有文件个数时单位是「个文件」（**不是**「张」）。
  var unit = (m.archImages != null) ? '页' : '个文件';
  return kind + ' · ' + n + ' ' + unit;
}

/** 归档书徽标（卡片与列表行共用这一处，别在模板里各拼一份）。
 *
 *  「pdf 和压缩包的标识统一为右边那个的样子」—— 即与**上传页**
 *  卡底一致。上传页走 ui-generate.js 的 bookMetaHtml()，那里是
 *      <span class="cnttail"><i class="fmt">PDF · </i>109 页</span>
 *  也就是：格式名淡一档的普通文字（.fmt opacity .72）+ 正常字色的页数，
 *  **不是**蓝色胶囊。
 *
 *  以前这里是 .archbadge（--accent-soft 底 + accent 色字 + 700 粗体），
 *  两页同一本书长得不一样：漫画库是蓝色胶囊，上传页是灰字。
 *  现在统一成上传页那套：复用 .cnttail / .fmt 两个既有 class，样式零新增，
 *  两页从同一份 CSS 出结果，以后改一处两边一起变。 */
function archBadge(m, off) {
  if (!m.isArchive) return '';
  var ext = String(m.archExt || m.archKind || '').toUpperCase();
  var n = Number(m.archImages != null ? m.archImages : m.archCount) || 0;
  var tail = !n ? '原样入库'
    : (Number(n) + ' ' + ((m.archImages != null) ? '页' : '个文件'));
  // off：可选的「离线」小标（lib-view 的 offTag()），塞在同一个 span 里 ——
  // .tcmeta 是 space-between 的两栏布局，多挂一个顶层节点会把右栏挤到中间去。
  return '<span class="cnttail" title="归档包 · 内容是压缩包/PDF 本身">'
    + (off || '')
    + (ext ? '<i class="fmt">' + escText(ext) + ' \u00b7 </i>' : '')
    + escText(tail) + '</span>';
}

/** 「离线」小标（.23 试玩）：盘上有文件、但还没上传过。
 *
 *  口径：卡片不该把"有文件没上传"和"文件没了"说成同一件事。
 *  ⚠ 判据必须用 m.localGone（b.localExists === false），**不能**用 !m.localExists：
 *    后端对补扫条目可能压根不给 localExists 这个键，压成 false 就会把有文件的书
 *    说成"本地文件已不在"——那正是这次要修的那句假话。
 *  ⚠ 归档书没有封面时，占位里已经写了「未上传」，这里不再重复挂一枚。 */
function offTag(m) {
  if (!m || !m.diskOnly || m.localGone) return '';
  if (m.isArchive && !m.thumb) return '';
  return '<i class="offsig" title="盘上有文件，还没上传过（删记录不影响文件）">离线</i>';
}

/** 缩略图占位。归档书没有单张预览（thumbSource 为 'none' 或 'arch' 未预热好），
 *  这里给文字占位，**不是**坏图。localExists=false 与 diskOnly 要分开说：
 *  前者是「本地文件已不在」，后者是「还没上传过」——混成一句会让用户以为文件丢了。 */
function archFmt(m) {
  return String((m && (m.archExt || m.archKind)) || '').toUpperCase() || '压缩包';
}

/** 「1 个文件」/「126 页」——只有数量，不含格式名（供封面大字下面那行用）。 */
function archCountText(m) {
  m = m || {};
  var n = Number(m.archImages != null ? m.archImages : m.archCount) || 0;
  if (!n) return '';
  return n + ' ' + (m.archImages != null ? '页' : '个文件');
}

/** 归档书的封面占位（r12 重做）。
 *
 *  以前这里是一行文字「PDF · 1 个文件 · 归档包」，跟卡片底下那条徽标
 *  「PDF · 1 个文件」**完全重复**，中间还是一个虚线小方块 —— 用户的观感是
 *  「这张卡像是加载失败了」。现在改成一张"书的封面页"：
 *       ┌────────┐
 *       │  PDF   │  ← 格式大字（ZIP / CBZ / PDF）
 *       │ 1 个文件│  ← 数量小字
 *       └────────┘
 *  格式与数量只在封面出现一次。
 * ⚠ 徽标**不写死「归档包」**：那会把格式和页数一起丢掉（.1 的错，.3 改回）。
 *    徽标走 archBadge(m) → 「PDF · 19 页」，与封面上的大字互补而不是重复。 */
function archThumbPh(m, small) {
  if (m.isArchive) {
    var cnt = archCountText(m);
 // .23：原来写的是 !m.localExists —— 后端没给这个键时会被说成"不在本地"。
    var st = m.localGone ? '不在本地' : (m.diskOnly ? '未上传' : '');
    if (!small) {                       // 列表行：一行说完，不摆大字
      return '<div class="thumbph archph flat">' + escText(archFmt(m))
        + (cnt ? ' · ' + escText(cnt) : '') + (st ? ' · ' + escText(st) : '') + '</div>';
    }
    return '<div class="thumbph archph">'
      + '<b class="afmt">' + escText(archFmt(m)) + '</b>'
      + (cnt ? '<span class="acnt">' + escText(cnt) + '</span>' : '')
      + (st ? '<i class="ast' + (m.localGone ? ' bad' : '') + '">' + escText(st) + '</i>' : '')
      + '</div>';
  }
 /* .23 试玩：非归档书的占位原来只有一句「无预览图 / 本地文件已不在」——
     文件在不在都这么说，等于骗人。按文件状态分三档（判据用 localGone，不是 !localExists）。 */
  if (small) return '<div class="thumbph">无预览</div>';
  if (m.localGone) return '<div class="thumbph">无预览图<br>本地文件已不在</div>';
  if (m.diskOnly) return '<div class="thumbph">无预览图<br>未上传</div>';
  return '<div class="thumbph">无预览图</div>';
}

/* ---------------- 同名合并提示（.4） ----------------
 * 一个书名只占一格：图集 + 同名压缩包只出一张卡（代表条目 = 图集，见 lib-merge.js）。
 * 但用户得知道"这一格底下还有别的形态"，所以：
 *   · 卡片上只给一个极小的「+N」（title 里说清是什么）；
 *   · 详细列表里给一整行「同名的还有：图集 · 19 张 / RAR · 19 页」。
 * 两处都只是文字，不是按钮 —— 点击目标保持原样，别把卡片的点击区搞乱。 */
function dupTag(m) {
  if (!m.dupes || !m.dupes.length) return '';
  var names = m.dupes.map(function (x) { return LIBMERGE.altText(x); }).join(' / ');
 /*：其它形态只有一种、而且是个包 → 直接把格式写进角标（"+RAR"）。
      对着这种卡问"怎么没显示压缩包" —— 一枚光秃秃的「+1」
     说明不了"盘上还有个同名 rar"。多种形态时仍然回到 +N（塞不下）。 */
  var one = (m.dupes.length === 1) ? m.dupes[0] : null;
  var label = '+' + m.dupes.length;
  if (one && LIBMERGE.isArch(one)) {
    label = '+' + (String(one.archiveExt || one.archiveKind || '').toUpperCase() || '包');
  }
  return '<em class="srcdup" title="同名的还有 ' + m.dupes.length + ' 种形态：' + escAttr(names)
    + '（已并成一格）">' + escText(label) + '</em>';
}

/** 详细列表里的「同名的还有」一行。 */
function dupLine(m) {
  if (!m.dupes || !m.dupes.length) return '';
  var chips = m.dupes.map(function (x) {
    return '<span class="srcchip" title="' + escAttr(x.path || x.folder || '') + '">'
      + escText(LIBMERGE.altText(x)) + '</span>';
  }).join('');
  return '<div class="librsrc"><i>同名的还有</i>' + chips + '</div>';
}

/* ---------------- 网格格 ---------------- */
function imgSig(img) {
  if (!img || img.tagName !== 'IMG' || !img.naturalWidth) return '';
  if (img._sig != null) return img._sig;
  var sig = '';
  img._sigc = null;
  try {
    var c = document.createElement('canvas');
    c.width = c.height = 8;
    var g = c.getContext('2d');
    g.drawImage(img, 0, 0, 8, 8);
    var px = g.getImageData(0, 0, 8, 8).data;
    var gray = [], sum = 0, rs = 0, gs = 0, bs = 0, i, v;
    for (i = 0; i < 64; i++) {
      rs += px[i * 4]; gs += px[i * 4 + 1]; bs += px[i * 4 + 2];
      v = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
      gray.push(v); sum += v;
    }
    var avg = sum / 64;
    for (i = 0; i < 64; i++) sig += (gray[i] > avg ? '1' : '0');
    img._sigc = [rs / 64, gs / 64, bs / 64];
  } catch (e) {
    sig = '';
  }
  img._sig = sig;
  return sig;
}

/** 两张图看着是不是同一张：指纹差 3 位以内 + 平均色差不到 30（0~765）。 */
function samePic(a, b) {
  var x = imgSig(a), y = imgSig(b);
  if (!x || !y || x.length !== y.length) return false;
  var d = 0;
  for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) d++;
  if (d > 3) return false;
  var ca = a._sigc, cb = b._sigc;
  if (ca && cb) {
    var dd = Math.abs(ca[0] - cb[0]) + Math.abs(ca[1] - cb[1]) + Math.abs(ca[2] - cb[2]);
    if (dd > 30) return false;
  }
  return true;
}

var _slideIO = null;
function watchSlideVis(box) {
  if (!window.IntersectionObserver) return;
  if (!_slideIO) {
    _slideIO = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i++) {
        entries[i].target._slideVis = entries[i].isIntersecting;
      }
    }, { rootMargin: '100px 0px' });
  }
  box.querySelectorAll('.tcslide').forEach(function (el) {
    if (!el._slideObs) {
      el._slideObs = 1;
      el._slideVis = true;
      _slideIO.observe(el);
    }
  });
}

/* ---------------- 池化轮播：固定 3 张 img ----------------
   CSS（css/02-library.css）里 `.tcslide>img` 是 opacity:0 / z-index:0，只有
   `.prev` 和 `.on` 是 opacity:1 / z-index:1 —— 两张都停在 1，所以**谁压在上面
   完全由 DOM 顺序决定**：新图必须排在旧图之后，淡入才看得见；而旧图要留 `prev`
   一整拍（交叠期间两层都不透明，画面才不发灰）。
   这两条合起来要求「当前 / 上一张(prev) / 待播」三张同时在池里 → 池固定 3 张。
   换图只做：给待播那张赋 src（上一拍就赋好）+ 把它挪到末尾（此刻 opacity:0，
   挪动零可见变化）+ 换 class。**不再每拍 createElement / appendChild 新节点**。 */
var SLIDE_POOL = 3;

/** 取（必要时补足）这个 .tcslide 的 img 池。池里的节点被 lib-thumbs 换成占位图
   之后 parentNode 不再是 box，这里会重扫 + 补齐，绝不起第二套池。 */
function slidePool(box) {
  var imgs = box._slideImgs;
  if (imgs && imgs.length === SLIDE_POOL) {
    for (var i = 0; i < SLIDE_POOL; i++) {
      if (!imgs[i] || imgs[i].parentNode !== box) { imgs = null; break; }
    }
    if (imgs) return imgs;
  }
  imgs = [];
  var kids = box.children;
  for (var j = 0; j < kids.length && imgs.length < SLIDE_POOL; j++) {
    if (kids[j].tagName === 'IMG') imgs.push(kids[j]);
  }
  while (imgs.length < SLIDE_POOL) {
    var im = document.createElement('img');
    im.className = 'skel skeldone';
    im.setAttribute('data-act', 'img');
    /* 老逻辑新增的图就是 eager：池化不许把轮播加载变慢。 */
    im.setAttribute('loading', 'eager');
    im.setAttribute('decoding', 'async');
    im.alt = '';
    box.appendChild(im);
    imgs.push(im);
  }
  box._slideImgs = imgs;
  /* 池里新建的 img 不在初次渲染的释放观察名单里，补登一次（离屏/隐藏页摘 src） */
  if (window.LIBTHUMB && typeof window.LIBTHUMB.wireRelease === 'function') {
    try { window.LIBTHUMB.wireRelease(box); } catch (e) { }
  }
  return imgs;
}

/** 池里此刻**看不见**的那张（既不是当前那张、也不是留作 prev 的那张）。 */
function slideSpare(imgs, cur, prev) {
  for (var i = 0; i < imgs.length; i++) {
    if (imgs[i] !== cur && imgs[i] !== prev) return imgs[i];
  }
  return null;
}

/** 换 src 时顺手清掉**跟着上一张图走**的缓存：imgSig 的 _sig/_sigc 指纹、
   lib-thumbs 的 hretry/herrfixed 重试台账（不清的话复用节点会拿旧指纹做
   「同一张图」判断，或者带着已失败标记被提前换成占位图）。 */
function slideSetSrc(im, url) {
  if (im.getAttribute('src') === url) return false;
  /* 换图后要重新加载，骨架 shimmer 恢复；load / error 由 document 捕获回调补 skeldone */
  if (im.classList) im.classList.remove('skeldone');
  im.src = url;
  /* 轮播复用同一个 img 换封面：data-src / data-rel-src 也必须跟着指向当前这张，
     否则离屏释放回填、失败重试和 sweep 救回都会拿回过期封面或第一卷封面。 */
  if (im.setAttribute) {
    im.setAttribute('data-src', url);
    im.setAttribute('data-rel-src', url);
  }
  im._sig = null;
  im._sigc = null;
  im.__mhRetry = 0;
  im.__mhSeen = 0;
  if (im.dataset.hretry) delete im.dataset.hretry;
  if (im.dataset.herrfixed) delete im.dataset.herrfixed;
  return true;
}

function slideTick() {
  if (document.hidden) return;
  if (typeof currentTab === 'function' && currentTab() !== 'lib') return;
  /* 缓存节点列表：任一节点脱离文档或每 10 次轮询强制重扫，避免每拍全量 querySelectorAll。 */
  var list = slideTick._list;
  slideTick._n = (slideTick._n || 0) + 1;
  var needScan = !list || !list.length || slideTick._n % 10 === 0;
  if (!needScan) {
    for (var c = 0; c < list.length; c++) { if (!list[c].isConnected) { needScan = true; break; } }
  }
  if (needScan) list = slideTick._list = document.querySelectorAll('.tcslide');
  if (!list.length) return;
  for (var k = 0; k < list.length; k++) {
    var box = list[k];
    if (box.dataset.pause === '1') continue;
    var n = Number(box.dataset.n) || 0;
    if (n < 2) continue;
    if (window.IntersectionObserver && box._slideVis === false) continue;
    var imgs = slidePool(box);
    var cur = box._slideCur;
    if (!cur || imgs.indexOf(cur) < 0) {
      cur = null;
      for (var q = 0; q < imgs.length; q++) {
        if (imgs[q].classList.contains('on')) { cur = imgs[q]; break; }
      }
      if (!cur) cur = imgs[0];
      box._slideCur = cur;
      if (box._slidePrev && imgs.indexOf(box._slidePrev) < 0) box._slidePrev = null;
    }
    /* 封面列表：初始仍从 dataset.covers 读（render 写它），此后**只在外部改写时**重读。
       比较的就是那串字符串本身（O(1) 短路），不再每拍 JSON.parse / JSON.stringify，
       也绝不 delete 它 —— 外部随时重渲染，轮播游标只活在这几个 JS 属性上。 */
    var key = box.dataset.covers || '';
    if (box._slideKey !== key) {
      box._slideKey = key;
      var urls = [];
      if (key) {
        try { var parsed = JSON.parse(key); if (Array.isArray(parsed)) urls = parsed; } catch (e) { urls = []; }
      }
      /* 队列**只由 dataset.covers 的新列表构成**：外部重写列表时，旧 cur 若已不在
         新列表里就让它自然退场（下一拍被新封面换掉），绝不把已移除的旧封面再塞进
         队列多播一圈。首次读（还没建立过序列）仍是「卡上现显的那张 + 列表」的老顺序；
         cur 仍在新列表里时，从它后面那张开始 —— 当前画面保持不闪切。 */
      var seq = [], start = 0;
      for (var u = 0; u < urls.length; u++) if (urls[u]) seq.push(urls[u]);
      var src0 = cur.getAttribute('src');
      var firstRead = !box._slideSeq;
      if (src0) {
        var at = seq.indexOf(src0);
        if (at >= 0) start = (at + 1) % seq.length;          // 当前显的那张也算队列一员
        else if (firstRead) { seq.unshift(src0); start = 1; } // 首次：与 render 写入的[0] 对齐
        else start = 0;                                      // 旧 cur 已被移除：不重播，等新封面
      }
      box._slideSeq = seq;
      box._slideCursor = start;
      box._slideWait = 0;
      box._slideSkip = 0;
      box._slideStuck = false;
    }
    if (box._slideStuck) continue;
    var seq = box._slideSeq || [];
    var L = seq.length;
    if (L < 2) continue;
    var spare = slideSpare(imgs, cur, box._slidePrev);
    if (!spare) continue;
    var nextIdx = box._slideCursor % L;
    var nextUrl = seq[nextIdx] || '';
    if (!nextUrl) continue;
    /* 待显示那张**先赋好 src**（通常上一拍就赋了），再谈切 class：
       切过去时它必须已经有像素，否则就是一帧空图（老逻辑也只挑 naturalWidth>0 的）。 */
    if (slideSetSrc(spare, nextUrl)) box._slideWait = 0;
    var ready = spare.naturalWidth > 0;
    var wait = ready ? 0 : (box._slideWait || 0) + 1;
    box._slideWait = wait;
    /* 这张迟迟没有像素（404 的卷 / 后端还在现取首图）：本拍放过它继续往后找 ——
       老逻辑里 0 像素的图本来就不会被切到，卡在它身上等于整套不转了。
       已 complete 还 0 像素 = 请求已经失败，2 拍就放；纯慢给 5 拍（约 14s）。 */
    if (!ready && (wait > 4 || (wait > 1 && spare.complete))) {
      box._slideCursor = nextIdx + 1;
      box._slideWait = 0;
      continue;
    }
    if (!ready) continue;
    /* 「同一张图在闪烁」：几卷封面是同一张图时，切过去等于什么都没变（老逻辑的 samePic 闸门）。
       整圈都一样就彻底不动，免得每拍白改一次 src。 */
    if (samePic(cur, spare)) {
      box._slideSkip = (box._slideSkip || 0) + 1;
      box._slideCursor = nextIdx + 1;
      box._slideWait = 0;
      if (box._slideSkip >= L) box._slideStuck = true;
      continue;
    }
    box._slideSkip = 0;
    /* 挪到末尾：此刻它 opacity:0（看不见），只是重排、不建节点，保证切过去后
       它排在旧图**之后** —— CSS 里两者 z-index 相同，DOM 顺序决定谁可见。 */
    if (spare.parentNode !== box || box.lastElementChild !== spare) box.appendChild(spare);
    spare.classList.add('on');
    cur.classList.remove('on');
    cur.classList.add('prev');
    var stale = box._slidePrev;
    if (stale && stale !== cur) stale.classList.remove('prev');
    box._slidePrev = cur;
    box._slideCur = spare;
    box._slideCursor = (nextIdx + 1) % L;
    box.dataset.i = String(box.children.length - 1);
    /* 立刻把**再下一张**预取进刚空出来的那张：稳态下这 2.8s 正好加载完，
       于是每拍一张，和「一拍 append 一张」同节奏，不额外变慢。 */
    var spare2 = slideSpare(imgs, spare, cur);
    if (spare2) {
      var pUrl = seq[box._slideCursor % L] || '';
      if (pUrl) slideSetSrc(spare2, pUrl);
    }
  }
}
/** 幂等：重复调用不会叠出第二个定时器。 */
function stopSlide() {
  if (_slideT) { clearInterval(_slideT); _slideT = 0; }
}
function startSlide() {
  if (_slideT || document.hidden) return;
  if (typeof currentTab === 'function' && currentTab() !== 'lib') return;
  if (!document.querySelector('.tcslide')) return;
  /* 2.8s 一换（「漫画库合集自动切页时间改为 2.8s」）。 */
  _slideT = setInterval(slideTick, 2800);
}
document.addEventListener('visibilitychange', function () {
  if (document.hidden) stopSlide();
  else startSlide();
});
window.addEventListener('mh:tabchange', function (ev) {
  if (ev && ev.detail === 'lib') startSlide();
  else stopSlide();
});

function thumbCell(b) {
  var gridW = (typeof libCoverThumbWidth === 'function') ? libCoverThumbWidth() : 0;
  var m = libMeta(b, gridW || undefined);
  var linkDotSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.2 13.8a3.6 3.6 0 0 0 5.1 0l2.7-2.7a3.6 3.6 0 0 0-5.1-5.1l-1.5 1.5"/>'
    + '<path d="M13.8 10.2a3.6 3.6 0 0 0-5.1 0l-2.7 2.7a3.6 3.6 0 0 0 5.1 5.1l1.5-1.5"/></svg>';
 /*：**合集卡的封面轮播删了**。
      第二次说明：「这种模样而没右边那个悬浮的图片才是我要的」——
 那团会盖到隔壁格子的"看不同封面"的图就是它。他 说的"古老已淘汰的悬浮…
     解决看不同封面的问题"指的也是这个东西，我当时却删了操作层（`.tchover`）。
     现在合集卡只用**一张**封面：后端给的 `m.thumb` 优先，没有就取第一卷里第一张
     拿得到的封面。 */
  var slide = '', setCover = '';
  if (b && b._set && b._setMembers && b._setMembers.length > 1
      && typeof SETVIEW !== 'undefined' && SETVIEW.coverUrlOf) {
    var urls = uniqUrls(b._setMembers.map(function (x) { return SETVIEW.coverUrlOf(x); })
      .filter(Boolean));
    if (urls.length > 1) {
 /* 恢复：**格子里的自动播放**是要的（2026-11-02「666 合集的幻灯片
 播放也没了」）。我把他 说的"不需要"理解成"连自动播放也不要"，
         一起删了 —— 错。他要删的只是**悬停弹出来的那张大图**（peekShow），
         不是格子自己转。
         data-act="img" 不是点击语义，是**封面自愈的钩子**：lib-thumbs.js 只扫
         `img[data-act="img"]`，没这个标记的图首帧卡在启动遮罩里就再也不会重试。 */
      slide = '<div class="tcslide" data-n="' + urls.length + '" data-i="0"'
        + ' data-covers="' + escAttr(JSON.stringify(urls.slice(1).map(function (u) { return coverThumbSrc(u, gridW); }))) + '">'
        + coverImgHtml(urls[0], {
          cls: 'skel on', width: 300, height: 400, loading: 'lazy', decoding: 'async',
          alt: '', dataAct: 'img', w: gridW,
          order: ['class', 'data-act', 'width', 'height', 'src', 'loading', 'decoding', 'alt'],
        })
        + '</div>';
    }
    /* 只有一卷有封面（其余卷后端没有图）：那就拿这一张当整张卡的封面 ——
       别落到代表条目（第一卷）的空地址上。 */
    else setCover = urls[0] || '';
  }

  var cover = m.thumb || setCover;
  var img = slide || (cover
    ? coverImgHtml(cover, {
      cls: 'skel', width: 300, height: 400, loading: 'lazy', decoding: 'async',
      alt: '', dataAct: 'img', w: gridW,
    })
    : archThumbPh(m, true));
 /* .9 合集：这一格代表"一套"而不是"一本"。
     只加一枚标记，**不动点击行为**（点卡照常阅读 → 开的就是第一卷）——
     「本来就能直接阅读，当作正常漫画不就好了」。
 .9a（「自行寻找位置把合集标识放好」）：
       从**封面右上角的 absolute 角标**挪进 **.tcmeta 信息行**。
       原来的角标压在封面上 —— 封面是这一格唯一的视觉主体，盖住它等于挡住了内容；
       而且它是绝对定位、不参与排版，格子一多就显得东一块西一块。
       信息行本来就是"这本书是什么"的位置：「合集」+「4 卷 · 277 张」读起来正好是
       "这是一套 4 卷的书"，与普通格「PDF · 19 页」同一个语义层。 */
  var setTag = (b && b._set)
    ? '<i class="setsig" title="合集：' + b._set.keys.length
      + ' 卷（每卷各自一个阅读页）">合集</i> '
    : '';
 /*：卡片不再挂 title。原来那行「书名 + 双击阅读 · 右键更多」在      收编 title 之后变成**盖住封面的黑条**。书名卡片上本来
     就写着，双击/右键这条提示也早就写在卡片 title 该在的地方之外 —— 删掉没有信息损失。
     封面和书名标 data-notip：鼠标扫过一排卡片不该弹任何东西。 */
  return '<div class="thumbcell" data-id="' + escAttr(b.id) + '"'
    + ' aria-label="' + escAttr(m.title) + '">'
    + '<label class="check chk cellchk" title="选中这一本"><input type="checkbox" data-sel><span></span></label>'
    + img
    + '<div class="tcname" data-notip="1">' + escText(m.title) + '</div>'
    + '<div class="tcmeta">'
    // 归档书没有页/张（后端给 pages=[] / totalImages=0），显示「0 页 · 0 张」是误报
    // → 换成归档徽标（渲染后「队列中」标记会追加到这里的最后一个 span 上）。
 // .1 这里一度改成固定写「归档包」，把格式和页数都丢了 ——
 // 反馈「pdf 为什么要标注归档包」，改回 .0 的写法：
    // 徽标说明**是什么**（PDF · 19 页 / ZIP · 126 页），"归档"这个身份由封面占位表达。
    + ((b && b._set)
      /* 合集卡：身份（合集）+ 状态（离线 N 卷）+ 内容（格式 · 卷 · 页/张），
         与上传页同一份口径（SETVIEW.setMetaHtml）。
 .24：以前这里写死 `N 卷 · m.images 张` —— PDF 套会变成「2 卷 · 127 张」，
         单位错、格式也丢了（「pdf 组成的合集居然没标注 pdf」）。 */
      ? '<span class="tctail"><span class="cnttail">' + setTag
          + ((typeof SETVIEW !== 'undefined' && SETVIEW.setMetaHtml)
            ? SETVIEW.setMetaHtml(b._setMembers, {
              // 漫画库的「离线」= 盘上有、没上传过（后端给的 diskOnly）
              isOff: function (x) { return x && x.diskOnly === true && x.localExists !== false; },
            })
            : (b._set.keys.length + ' 卷 · ' + m.images + ' 张'))
          + '</span></span>'
      : (m.isArchive ? archBadge(m, offTag(m)) + dupTag(m)
        /* 归档书（PDF/ZIP 整包）也有阅读页，同样给一颗链子 —— 之前只有普通图集有 */
        + (m.url
          ? '<a class="tclinkdot" href="' + escAttr(m.url) + '" target="_blank"'
            + ' rel="noopener noreferrer" data-link="1" data-notip="1"'
            + ' title="' + escAttr('打开阅读页\n' + m.url) + '" aria-label="打开阅读页">'
            + linkDotSvg
            + '</a>'
          : '')
        /* 没上传过的书（pages 为空）以前写成「0 页 · 4 张」—— 截图里
           就是这个，读起来像"这本书坏了"。页数为 0 时改说人话：多少张、还没传。 */
        : '<span>' + offTag(m) + (Number(m.pages) ? (m.pages + ' 页 · ' + m.images + ' 张')
          /* ⚠ 「未上传」必须看 diskOnly，不能拿「没有 telegra.ph 阅读页」当判据：
             R2 库的书**本来就没有阅读页**（图在桶里，走本机中转），旧写法把它们
             全标成「64 张 · 未上传」—— 截了一屏全是这句。 */
          : (Number(m.images) ? (m.images + ' 张' + (m.diskOnly ? ' · 未上传' : ''))
            : '没有图片')) + '</span>'
          + '<span>' + (m.container ? '<b class="bad">整库/容器</b>' : (m.single ? '单页' : ''))
        + dupTag(m)
 /*：有阅读页的，元信息行右侧留一颗小链子 —— 不占高度、不用悬停，
           扫一眼就知道这本传完没有。悬停浮层里的长链接照旧。 */
        + (m.url
          ? '<a class="tclinkdot" href="' + escAttr(m.url) + '" target="_blank"'
            + ' rel="noopener noreferrer" data-link="1" data-notip="1"'
            + ' title="' + escAttr('打开阅读页\n' + m.url) + '"'
            + ' aria-label="打开阅读页">'
            + linkDotSvg
            + '</a>'
          : '')
        + '</span>'))
    + '</div>'
    + '</div>';
}

function buildHoverHtml(b) {
  var m = libMeta(b);
  var cloudOk = window.__mhCloudReady === true && !window.MHWEB;
  return (m.store ? '<div class="tclink"><i class="tcstore">' + escText(m.store) + '</i></div>' : '')
    + '<button data-act="reader" class="primary" title="用内置阅读器直接看">'
    + ICON.text('read', '阅读', 15) + '</button>'
    + '<button data-act="local"' + (m.localGone ? ' disabled' : '')
    + ' title="' + escAttr(m.localGone ? '本地文件夹已不在（先点工具条的「对齐目录」试试）'
      : '在资源管理器里打开') + '">'
    + ICON.text('folder', '打开本地', 15) + '</button>'
    + (m.diskOnly
      ? (cloudOk ? '<button data-act="queue">' + ICON.text('queue', '加入队列', 15) + '</button>' : '')
      : '<button data-act="open">' + ICON.text('link', '打开阅读页', 15) + '</button>'
        + '<button data-act="download"' + (m.canDownload ? '' : ' disabled') + '>'
        + ICON.text('download', '下载', 15) + '</button>');
}
function wireSharedHover(box) {
  if (!box || box.__mhHoverBound) return;
  box.__mhHoverBound = true;
  function findHover(cell) {
    if (cell.children && typeof cell.children.length === 'number') {
      for (var i = 0; i < cell.children.length; i++) {
        var c = cell.children[i];
        if (c && c.classList && c.classList.contains('tchover')) return c;
      }
      return null;
    }
    return cell.querySelector ? cell.querySelector('.tchover') : null;
  }
  function mount(ev) {
    var cell = ev.target && ev.target.closest ? ev.target.closest('.thumbcell[data-id]') : null;
    if (!cell || cell.classList.contains('sel')) return;
    var id = cell.getAttribute('data-id');
    var b = (typeof LIB !== 'undefined' && LIB.byId) ? LIB.byId(id) : null;
    if (!b) return;
    var h = findHover(cell);
    if (h) {
      if (h.dataset.bid === id) return;
      h.dataset.bid = id;
      h.innerHTML = buildHoverHtml(b);
      return;
    }
    h = document.createElement('div');
    h.className = 'tchover';
    h.dataset.bid = id;
    h.innerHTML = buildHoverHtml(b);
    cell.appendChild(h);
  }
  box.addEventListener('pointerenter', mount, true);
  box.addEventListener('focusin', mount, true);
}

