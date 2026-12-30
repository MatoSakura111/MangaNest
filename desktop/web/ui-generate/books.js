/* --------- 归档书（F3 P4-F2）：显示口径只认接口字段，别自算 --------- */
/** 归档格式：archiveExt（zip/cbz/pdf）优先，缺了就按 path 后缀猜。 */
function archExtOf(b) {
  var ext = String((b && b.archiveExt) || '').toLowerCase();
  if (ext) return ext;
  var mm = String((b && b.path) || '').match(/\.([A-Za-z0-9]+)$/);
  return mm ? mm[1].toLowerCase() : '';
}

/** 归档书的展示文案（卡片 .cnt 与悬停浮层共用这一处，别各拼一份）。
 *  有内部页数（archiveImages）时写「PDF · 126 页」，没有就写「压缩包 · 原样入库」。 */
function archCardText(b) {
  var ext = archExtOf(b);
  var nm = ext ? ext.toUpperCase() : '压缩包';
  return b.archiveImages ? (nm + ' · ' + b.archiveImages + ' 页') : (nm + ' · 原样入库');
}

/* R6FIX_218 —— 上传页书卡：完成度统一判据 + 方案 D 横幅 + 卡底信息行自适应
   ⚠ 数据源很关键：/api/manga（上传页扫描）只给 uploaded 和 count，
     没有 pages、也没有 totalImages —— 所以「阅读页覆盖全书」这个事实
     必须从 /api/library（漫画接口）取。第一版补丁在上传页里读 pages[0].images
     回回拿不到数据，等于没修（实测那本仍是 17%，因为没主动取库数据），这里改成主动取库数据。 */

/** 漫画库数据缓存（上传页判断完成度 + 「库里还有没有这本」都要用）。
 *  失败不抛错：拿不到就退回"只看索引"，绝不把上传页搞崩。 */
var _r6lib = { at: 0, byKey: {}, byTitle: {}, byFp: {}, loading: null };

function _r6norm(p) {
  /* ⚠ 反斜杠也要归一：后端两个出口的分隔符**不一致** ——
     /api/library 回 D:\漫画\示例作品\x.pdf，
     /api/manga   回 D:/漫画/示例作品\x.pdf（前半段正斜杠、后半段反斜杠）。
     以前这里只把 `/` 折叠成 `/`，反斜杠原样留着 → 两边的键永远对不上，
     于是"本地明明有"的 PDF/ZIP 全被挂上「库里已无这本 · 仅剩记录」。
     统一成小写 + 正斜杠之后再比。 */
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** LIB-01 稳定副键：总字节 + 页数 + 卷数（与路径/文件名无关）。
 *  只在路径/书名都对不上时给搬家后的归档书兜底；同指纹有多本时 byFp 置 null 不猜。 */
function _r6fp(b) {
  if (!b) return '';
  var bytes = Number(b.bytes || 0);
  var pages = Number(b.totalImages || b.archiveImages || 0);
  var vols = Number(b.archiveCount || b.count || 0);
  if (!(bytes > 0) || !(pages > 0)) return '';
  return bytes + '|' + pages + '|' + vols;
}

function r6LoadLib(force, done) {
  var fresh = !force && (Date.now() - _r6lib.at) < 30000 && (Object.keys(_r6lib.byKey).length > 0);
  if (fresh) { if (done) done(); return Promise.resolve(); }
  if (_r6lib.loading) return _r6lib.loading;
  _r6lib.loading = (async function () {
    try {
      var d = await api('/api/library');
      hydrateBookFields((d && d.books) || []);
      var byKey = {}, byTitle = {}, byFp = {};
      ((d && d.books) || []).forEach(function (x) {
        var k1 = _r6norm(x.path), k2 = _r6norm(x.folder), t = String(x.title || '').trim().toLowerCase();
        if (k1) byKey[k1] = x;
        if (k2 && !byKey[k2]) byKey[k2] = x;
        if (t) byTitle[t] = x;
        var fp = _r6fp(x);
        if (fp) {
          if (byFp[fp] === undefined) byFp[fp] = x;
          else if (byFp[fp]) byFp[fp] = null;   // 同指纹多本：标歧义不猜
        }
      });
      _r6lib.byKey = byKey; _r6lib.byTitle = byTitle; _r6lib.byFp = byFp; _r6lib.at = Date.now();
    } catch (e) { _r6lib.at = Date.now(); }
    finally { _r6lib.loading = null; }
    if (done) done();
  })();
  return _r6lib.loading;
}

/** 在漫画库里找这本书（按 path / folder 精确匹配，书名兜底）。
 *
 *  ⚠ 归档书（.zip/.cbz/.tar/.pdf）**不许走书名兜底**。
 *  真机实测：GL/某作品.rar 与同名目录 GL/某作品/ 并存，
 *  目录那本早就传过图集了 —— 书名一兜底，RAR 就被认成"库里已有"，
 *  于是 libComplete() 直接判成已上传、卡片挂绿勾，而这本 RAR 从未上传过。
 *
 *  为什么只禁归档：目录书的 path/folder 可能因搬家而变，书名兜底是**有意**的
 *  容错（否则搬过目录的书会被误判成"库里没有"）。归档书的身份就是那个文件本身，
 *  path 对不上就是另一本，不存在"同一本书换了个位置"的情况。 */
function r6LibBook(b) {
  if (!b) return null;
  var k = _r6norm(b.path), f = _r6norm(b.folder);
  if (k && _r6lib.byKey[k]) return _r6lib.byKey[k];
  if (f && _r6lib.byKey[f]) return _r6lib.byKey[f];
  // LIB-01：搬家/改名后路径失配 → 用稳定副键兜底（同指纹多本时 byFp 为 null，不误认）
  var fp = _r6fp(b);
  if (fp && _r6lib.byFp && _r6lib.byFp[fp]) return _r6lib.byFp[fp];
  if (isArchEntry(b)) return null;          // 归档书：副键也对不上才是另一本
  var t = String(b.title || '').trim().toLowerCase();
  return (t && _r6lib.byTitle[t]) ? _r6lib.byTitle[t] : null;
}

/** 这条扫描/索引条目是不是"散装归档文件"。
 *  后缀判据用 core.js 的全局 ARCH_RE（**别在这里再定义一份** —— 两份必然漂移，
 *  一边加了新格式另一边不认，就是"这格式在某个页面上消失"）。
 *  先看后端给的 archiveFile/archiveExt，再退回路径后缀。 */
function isArchEntry(b) {
  if (!b) return false;
  if (b.archiveFile || b.archiveExt || b.rawArchive) return true;
  return ARCH_RE.test(String(b.path || ''));
}

/** **唯一**的「这本书算传完了吗」判据（卡片环 / 仅看未上传 / 跑完刷新三处共用）。
 *  三层，按可信度从高到低：
 *    ① 阅读页已覆盖全书（pages[0].images >= totalImages）—— 用户在 Telegraph 上能验证的事实。
 *       数据来自 /api/library；索引里 13/75 但阅读页 75/75 的书，就属于这一层。
 *    ② 归档书（PDF/ZIP 整包）：索引里 uploaded >= 1 即整包入库，**不再拿 1/progressTotal 去画 1%**。
 *    ③ 图集：uploaded >= count（原有 bookDone 口径）。 */
function libComplete(b) {
  if (!b) return false;
  var lb = r6LibBook(b);
  if (lb) {
    var pg = (lb.pages || [])[0] || {};
    var tot = Number(lb.totalImages || 0);
    var cov = Number(pg.images || 0);
    if (tot > 0 && cov >= tot) return true;
  }
  if (b.archiveFile) return Number(b.uploaded || 0) >= 1 || !!b.full;
  if (typeof bookDone === 'function' && bookDone(b)) return true;
  return false;
}

/** 「已上线」环的 tooltip：写阅读页真实覆盖数，而不是索引里那个可能缺行的数。 */
function libCompleteTip(b) {
  var lb = r6LibBook(b);
  var pg = (lb && (lb.pages || [])[0]) || {};
  var tot = Number((lb && lb.totalImages) || 0);
  var cov = Number(pg.images || 0);
  if (tot > 0 && cov >= tot) return '已上线 ' + cov + '/' + tot + ' 张（阅读页已覆盖全书）';
  if (b.archiveFile) return '已入库 ' + Number(b.uploaded || 0) + '/' + archTotalOf(b) + ' 个文件';
  return '已上传 ' + Number(b.uploaded || 0) + '/' + Number(b.count || 0) + ' 张';
}

/** 单本还缺多少张（「只补缺失页」判据的**核心**，别在别处再写第二套）。
 *
 *  ★ 2026-10-28 第三次返工（「其它两个都显示传完了」——他是对的）：
 *    第一判据必须是 **阅读页覆盖全书**（= libComplete 的第一层），不能只看
 *    `files` 索引里传了几张。实测证据（用户本机 data/）：
 *      · 某本 75 张的书，索引只有 13 条 → 旧算法报"缺 62"，
 *        而 library.json 里 totalImages=75、pages[0].images=75 —— **早就传完了**；
 *      · 另一本 27 张的，索引 12 条 → 旧算法报"缺 15"，实际 27/27 全齐。
 *    索引条数会缺（认领、对齐目录、换库都会让 files 少行），而阅读页的 images 数
 *    是"Telegraph 上真有几张"的事实。**事实优先，索引只是线索。**
 *
 *  图集：① 阅读页覆盖全书 → 齐；② 否则 count-uploaded。
 *  归档包：整包入库（uploaded>=1，或阅读页已覆盖）就算齐，缺顶多算 1。
 *  ⚠ 注释里**不许写真实书名**：纯净版出包会做隐私体检，扫到就整包删掉。 */
function shortfallOf(b) {
  if (!b) return { uploaded: 0, total: 0, missing: 0 };
  if (typeof libComplete === 'function' && libComplete(b)) {
    var t0 = Number(b.count || 0) || Number((r6LibBook(b) || {}).totalImages || 0);
    return { uploaded: t0, total: t0, missing: 0, done: true };
  }
  if (b.archiveFile) {
    var up0 = Number(b.uploaded || 0);
    return { uploaded: up0, total: archTotalOf(b), missing: up0 >= 1 ? 0 : 1, archived: true };
  }
  var up = Number(b.uploaded || 0);
  var tot = Number(b.count || 0);
  return { uploaded: up, total: tot, missing: Math.max(0, tot - up) };
}

/** 按路径找一本书再算（扫描结果里没有 → null，调用方别瞎猜）。 */
function bookShortfall(folder) {
  var want = normPathLoose(folder);
  var list = (typeof books !== 'undefined' && books) ? books : [];
  for (var i = 0; i < list.length; i++) {
    var x = list[i];
    if (!x || x.__set) continue;                   // 合集卡不是一本书
    if (normPathLoose(x.folder || x.path) === want) {
      var s = shortfallOf(x);
      s.book = x;
      return s;
    }
  }
  return null;
}

/** 这本**有没有阅读页**（库数据里 pages 存在 url 或 images>0）。
 *
 *  ⚠ 别拿 `b.full` 当"缺页"：`full` 只表示**图传完了**，跟有没有建页是两件事。
 *  2026-10-28 误报过一次「36 本都传完了，其中 5 本只差阅读页」——那 5 本页早就建好了，
 *  只是 `full=true` 被我当成了"缺页"。「啥事没有，咋这么说」。 */
function libHasPage(b) {
  var lb = (typeof r6LibBook === 'function') ? r6LibBook(b) : null;
  var pg = (lb && lb.pages) || [];
  for (var i = 0; i < pg.length; i++) {
    var p = pg[i];
    if (p && (p.url || Number(p.images) > 0)) return true;
  }
  return false;
}

/** 「只补缺失页」到底该补哪几本 —— 这个按钮**唯一**的判据来源。
 *
 *  ★ 2026-10-28 第二次返工（「几乎没啥改变」）：
 *    真实用法是**扫完整个根目录再点这个按钮**，此时输入框里存的是**根目录**、
 *    不是某一本。所以判据必须**按扫描结果逐本算**，不能只认输入框那条路径 ——
 *    只认路径的版本必然找不到，然后静默退化成交给 /api/retry(根目录)（空跑）。
 *  ★ 第三次（「其它两个都显示传完了」）：逐本算之后还要用**对的口径**，
 *    见 shortfallOf 上面那段证据 —— 阅读页覆盖数优先，索引条数只是线索。
 *
 *  ⚠ 必须 await：判据要读漫画库（阅读页覆盖数）。没加载完就返回 libReady=false，
 *    让调用方说"判断不出"，**绝不许拿索引条数去猜**（那正是误报的来源）。
 *  ⚠ 已经从库里移除（hiddenBooks）的不算 —— 用户既然把它移出去了，就不该再被
 *    "补缺失页"翻出来。
 *
 *  返回 { need:[{book,missing,uploaded,total}], okN, pages, scanned, total, libReady }
 *    need  还缺图、值得补的
 *    okN   已经齐的（不该再跑）
 *    pages 图齐但只差阅读页的（该去点「生成缺失链接」，不是这个按钮） */
async function retryPick() {
  try { await r6LoadLib(false); } catch (e) { }
  var libReady = Object.keys(_r6lib.byKey).length > 0;
  var list = (typeof books !== 'undefined' && books) ? books : [];
  var hid = (typeof MHIDDEN !== 'undefined' && MHIDDEN.isLoaded()) ? MHIDDEN : null;
  var need = [], okN = 0, pages = 0, n = 0;
  for (var i = 0; i < list.length; i++) {
    var b = list[i];
    if (!b || b.__set) continue;
    if (hid && hid.has(b.path || b.folder)) continue;
    n++;
    var s = shortfallOf(b);
    if (s.missing > 0) need.push({ book: b, missing: s.missing, uploaded: s.uploaded, total: s.total });
    else if (b.full === true && !libHasPage(b)) pages++;   /* 图齐 + 真没建页，才算"只差阅读页" */
    else okN++;
  }
  return { need: need, okN: okN, pages: pages, scanned: n > 0, total: n, libReady: libReady };
}

/** 路径比较的唯一口径（LIBPURE.normPath 不在时退回小写化，别在别处再写一份）。 */
function normPathLoose(p) {
  try { return LIBPURE.normPath(p); } catch (e) { return String(p || '').toLowerCase(); }
}

/** 上传页卡片要用的环：完成 → 绿满环+对勾；否则按真实比例。 */
function bookRingHtml(b) {
  if (libComplete(b)) {
    var tot = Number(b.count || 0) || Number(b.uploaded || 0) || 1;
    var up = Number(b.uploaded || 0) || tot;
    if (b.archiveFile) return ringSvg(1, up, archTotalOf(b), libCompleteTip(b));
    return ringSvg(1, tot, tot, libCompleteTip(b));
  }
  if (b.archiveFile) {
    return ringSvg(archRingRatio(b), b.uploaded, archTotalOf(b),
      '已入库 ' + Number(b.uploaded || 0) + '/' + archTotalOf(b) + ' 个文件');
  }
  return ringSvg(ringRatio(b), b.uploaded, b.count);
}

/** 方案 D：这本在漫画库里还有条目吗？
 *  ⚠ 库数据**还没加载**时一律返回 true（宁可少提示，也不能给每本书都挂假横幅）。 */
function bookInLibrary(b) {
  if (!b) return true;
  if (!Object.keys(_r6lib.byKey).length && !Object.keys(_r6lib.byTitle).length) return true;
  /* ⚠ 归档书的这条横幅说的是「库里已无这本 · 仅剩记录」—— 前提是**索引里有上传记录**。
     一个从没上传过的 .rar，索引里压根没有它，挂这条横幅就是纯误导
     。没有上传记录 → 谈不上"仅剩记录"。 */
  if (isArchEntry(b) && !(Number(b.uploaded || 0) > 0 || b.full)) return true;
  return !!r6LibBook(b);
}

/** 卡底信息行自适应（r10 · 方案 E）：**逐级让位，永不切字**。
 *  为什么重写：旧版靠「留 46px 余量」的启发式判据，PDF 卡多一个徽标就必然触发，
 *  于是分类被整段隐藏（经验上：PDF 卡只剩「PDF · 109 页」）；而普通书那一路
 *  又把**整行**（含「N 张」）包进 .cntcat，窄卡上可能整行消失。
 *
 *  现在的规则（配合 style.css 里 #bookList .book .cnt 那组）：
 *    lv0  [● 分类] PDF · 109 页   全显示
 *    lv1  [● 分类] 109 页         格式名让位（PDF/ZIP 只是次要信息，悬停浮层里仍有）
 *    lv2  ● 109 页                分类名让位，只留色点（分组信息不丢）
 *  数量的位置永不参与压缩 —— 宁可少一段文字，也不留半截字。
 *  判据改成**实测** scrollWidth > clientWidth（子项全部 flex:none，溢出是可量的），
 *  不再拍脑袋留余量。 */
function bookFixCnt(root) {
  var scope = root || document;
  var list = scope.querySelectorAll ? scope.querySelectorAll('#bookList .book .cnt') : [];
  var n = list.length;
  if (!n) return;
  /* 三段式读写分离：整批先写再读，把 N×2 次强制同步重排压到最多 2 次全局重排。 */
  for (var i = 0; i < n; i++) list[i].removeAttribute('data-lv');
  var lv1 = [];
  for (var j = 0; j < n; j++) {
    var c = list[j];
    if (c.scrollWidth > c.clientWidth + 1) lv1.push(c);
  }
  if (!lv1.length) return;
  for (var k = 0; k < lv1.length; k++) lv1[k].setAttribute('data-lv', '1');
  var lv2 = [];
  for (var m = 0; m < lv1.length; m++) {
    var c2 = lv1[m];
    if (c2.scrollWidth > c2.clientWidth + 1) lv2.push(c2);
  }
  for (var p = 0; p < lv2.length; p++) lv2[p].setAttribute('data-lv', '2');
}

/* 窗口尺寸变了，卡宽跟着变，但 data-lv 还停在旧档位（比如从 3 列拉回 4 列后
   分类名本来就放得下了，却还挂着 lv2）。这里重算一次，120ms 防抖。
   空列表不折腾 —— 没有书就没有可让位的东西。 */
(function bindCntReflow() {
  if (typeof window === 'undefined' || !window.addEventListener) return;
  var t = 0;
  window.addEventListener('resize', function () {
    clearTimeout(t);
    t = setTimeout(function () {
      var list = document.getElementById('bookList');
      if (list && list.children.length) bookFixCnt(list);
    }, 120);
  });
})();

/* 分类色：固定 7 色，按分类名哈希取（跨重启稳定、不需要存盘）。
   刻意避开绿色 —— 绿环/绿勾已经表示「已完成」，再借绿色当分类色会误读。 */
var CAT_COLORS = ['#5b7fd4', '#4aa3a3', '#c08a3e', '#b4648a', '#8a6fc4', '#6b8fa8', '#b07a4a'];

function catColorOf(name) {
  var s = String(name == null ? '' : name);
  var h = 0;
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 9973;
  return CAT_COLORS[h % CAT_COLORS.length];
}

/** 卡底信息行的 HTML —— **唯一出口**（bookCard 与以后的任何重绘都走这里）。
 *  结构： [● 分类] + 尾巴（普通书「N 张」/ 归档包「PDF · N 页」）
 *  · 分类 = 色点 + 名字的小胶囊；
 *  · 格式名放进 .fmt，lv1 让位时连「 · 」一起消失（不会留下孤立的分隔点）。 */
function bookMetaHtml(b, isArch) {
  var out = '';
 /* .24：分类胶囊从卡里拿掉（分类已经挂到分组标题上了）。
     留在这里等于同一件事说两遍，还占掉 70px —— 那 70px 现在归「合集 / 离线 / 格式」。 */
  if (isArch) {
    var ext = archExtOf(b);
    var nm = ext ? ext.toUpperCase() : '压缩包';
    var n = (b && b.archiveImages != null) ? b.archiveImages : null;
    out += '<span class="cnttail"><i class="fmt">' + escText(nm) + ' \u00b7 </i>'
      + (n == null ? '原样入库' : (Number(n) + ' 页')) + '</span>';
  } else {
    out += '<span class="cnttail">' + Number((b && b.count) || 0) + ' 张</span>';
  }
  return out;
}

/** 建一张书卡片（上传页）。
 *  抽成函数是为了切换分类时能**只重绘列表** —— 不重新扫盘、不重新请求接口。
 *  事件都用闭包捕获 b，所以按分类过滤后不会出现索引错位。
 */
function bookCard(b) {
  const el = document.createElement('div');
  el.className = 'book';
  el.dataset.path = b.path;       // 跑完后按 path 只换环，不重建卡片
  // F3 P4-F2：散装归档书（b.archiveFile，path 就是那个 .zip/.cbz/.pdf）没有单张图与
  // 「张」的概念 —— count 恒为 0，照旧渲染会显示「0 张」。归档卡单独走一套文案，
  // 并在标题旁挂徽标。B1：环形进度**不再显式传 0**，改按 uploaded/progressTotal
  // 的真实比例画（拿不到 progressTotal 才退回「整包 = 1」的现状）。
  const isArch = !!b.archiveFile;
  /* C5：归档书**不再传死 0**（传 0 环恒空 —— 这就是「传完了也不出绿标」的前端那一层），
     改走图集同款 .ring.ok 绿满环 + 对勾，只把 title 换成「已入库 1/1 个文件」。
     后端契约：uploaded / uploadedTotal（文件数）/ full / pending。**图集那一支一字不变。** */
  const archTot = archTotalOf(b);
  /* 书名旁不放任何胶囊：归档信息统一由下面 .cnt 的尾巴承载（r10 起连格式名
     也不再是彩色胶囊，见 bookMetaHtml）。书名 .book b 独占 grid-column:2。 */
  /* R6FIX_218：环走 bookRingHtml（完成度与「仅看未上传」同一套判据）*/
  el.innerHTML = '<label class="check chk"><input type="checkbox"><span></span></label>'
    + '<b></b><span class="cnt"></span>'
    + (isArch ? '<span class="ringslot">' + bookRingHtml(b) + '</span>'
                : bookRingHtml(b));
  const bEl = el.querySelector('b');
  // 书名 = title（最深那层目录名）；name 是扫描标签（可能带 `分类 / ` 前缀），只作兜底
  bEl.textContent = b.title || b.name;
  // 书名固定两行窗口；放不下时由 mouseenter 一次性平滑上移露出下方内容。
  // （不再设 bEl.title：原生气泡会和平移展示重复，而且有延迟）
  const cntEl = el.querySelector('.cnt');
  /* r10：卡底统一成一行——
       普通书   [● 分类]  283 张
       归档包   [● 分类]  PDF · 109 页
     · 分类做成带色点的小胶囊：色点 = 分类色，扫几十本时能一眼分组；
     · **格式名不再是蓝色胶囊**，与正文同字号、只淡一档（.fmt）。
       「pdf或是压缩包格式有何必要标注」—— 标是要标（单位是「页」、整包不是图集），
       但不该值一个彩色胶囊抢走注意力；
     · 三段都是 flex:none，谁都不许被压缩；放不下由 bookFixCnt 逐级让位。 */
  cntEl.innerHTML = bookMetaHtml(b, isArch)
 /* .10：书单外的书（走「更多 → 选文件夹」从别的目录加进来的）打一枚小标。
       为什么不给它分个类：分类是从 <mangaRoot>\<分类>\<书名> 推出来的，
       这些书根本不在根目录下，硬塞一个分类会污染左栏统计。 */
    + (b.external ? '<i class="extsig" title="不在当前扫描目录下：只在本次显示，重扫会消失">书单外</i>' : '');
  el.dataset.path = b.path;      // 框选要按路径回写 selected（见文件末尾 MARQUEE 那段）
  const cb = el.querySelector('input');
  // 还原勾选状态：selected 是**唯一真相**，DOM 只是它的投影。
  // 必须这么做，否则切换分类回来时勾选会"消失"——重绘会新建 checkbox，
  // 而 selected 里其实还留着那些书（探针实测踩到：切回原分类 stillA=0）。
  cb.checked = selected.has(b.path);
  cb.onchange = () => {
    if (cb.checked) selected.add(b.path); else selected.delete(b.path);
    updateSelCount();
  };
 /* R6FIX_218 · 方案 D → .6 降级成小标：
     「图显示的『库里已无此本』是之前设计与现在设计互相冲突了，左下角参照『合集』
      那样标注『离线』即可，此功能可删除」。
     · 那条黄横幅（.bkbar）整个删掉：它是"云端记录 vs 本地文件"那套旧设计的产物，
       和现在「离线」这套并存就是打架；留着还白占 19px 高、多一行字。
     · 同一个条件下改挂一枚 .offsig 「离线」小标 —— 与漫画/合集那边同一个样式、
       同一套语义（盘上有、还没传上去）。
     LIB 还没加载时 bookInLibrary 一律返回 true（宁可不标也不误标）。
     ⚠ 书单外的书（b.external，「更多 → 选文件夹」加进来的）跳过：它本来就没进过库。 */
  if (!b.external && !bookInLibrary(b)) {
    cntEl.insertAdjacentHTML('beforeend',
      '<i class="offsig" title="盘上有、还没上传过（库里没有它的记录）">离线</i>');
  }
  cb.onclick = e => e.stopPropagation();
  // 双击卡片 = 勾选/取消勾选（和左侧勾选框同一个动作）。
  // 必须调 cb.onchange()，不能自己去改 selected —— 否则和上面那段逻辑分叉。
  el.ondblclick = e => {
    // 点在勾选框本身上时交给浏览器原生行为：双击已产生两次 click，
    // 这里再翻一次会变成"翻了又翻回来"，看起来像没反应。
    if (e.target.tagName === 'INPUT') return;
    e.preventDefault();
    e.stopPropagation();
    cb.checked = !cb.checked;
    cb.onchange();
  };
  // 点卡片空白处：**只高亮选中，不改上面的路径框**。
  // 以前这里会写 $('folder').value = b.path，和批量勾选打架，
  // 而且用户只是点一下看看就把路径框改了。要填路径请用右键菜单的「用这本生成」。
  el.onclick = e => {
    if (e.target.tagName === 'INPUT') return;
    $('bookList').querySelectorAll('.book').forEach(x => x.classList.remove('sel'));
    el.classList.add('sel');
  };
  // 悬停：书名如果超出两行窗口，就一次性平滑上移，把下方看不见的部分浮出来；
  // 移开复位。卡片高度始终不变，不循环、不闪烁。
  // 用原生 scrollTop + scroll-behavior:smooth，比自己做 transform 位移可靠
  // （不需要预估文本高度，浏览器自己算）。
  el.addEventListener('mouseenter', () => {
    if (bEl.scrollHeight > bEl.clientHeight + 1) {
      el.classList.add('ttl-open');
      bEl.scrollTop = bEl.scrollHeight;
    }
  });
  el.addEventListener('mouseleave', () => {
    bEl.scrollTop = 0;
    el.classList.remove('ttl-open');
  });
  // 悬停预览封面：卡片本身不放图（高度必须恒定，约定"不可挡住其空间"），
  // 改为浮层在**鼠标右侧**浮现，移开即消失。
  // 图片由 /api/thumbdir 按目录现生成（与漫画库缩略图共用同一套缓存），
  // 尺寸也照抄漫画库缩略图的默认值（150px、3:4）—— 用户指定的。
  // 归档书走 /api/thumbfile（后端从归档内部取首图，返回 webp）；普通书仍走 /api/thumbdir。
  el.addEventListener('mouseenter', ev => peekShow(
    coverThumbSrc(isArch ? ('/api/thumbfile?path=' + encodeURIComponent(b.path))
           : ('/api/thumbdir?path=' + encodeURIComponent(b.path)), libCoverFitWidth(150)),
    b.name,
    isArch ? archCardText(b) : (b.count + ' 张'), ev));
  el.addEventListener('mousemove', peekMove);
  el.addEventListener('mouseleave', peekHide);
  // 右键菜单
  el.oncontextmenu = e => {
    e.preventDefault();
    e.stopPropagation();
    $('bookList').querySelectorAll('.book').forEach(x => x.classList.remove('sel'));
    el.classList.add('sel');
    showCtxMenu(e.clientX, e.clientY, b, el);
  };
  return el;
}

/** 上传页「一本书都没有」时那句居中偏淡的「拖动漫画至此」。
 *  只在**真的一本书都没有**时出现；有书但被搜索 / 「仅看未上传」筛空时不显示 ——
 *  那时书单区自己有说明文字（见 renderBookList 里那段 hint），再叠一句反而乱。 */
