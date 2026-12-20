/* ---------- 拖拽导入（真实路径由宿主给） ----------

   为什么前端自己拿不到路径：
     Chromium 系**不把本地绝对路径交给网页**（防目录探测）。`dataTransfer.files[0].path`
     是 Electron 的私有补丁，WebView2 里恒为 undefined；`webkitGetAsEntry()` 只给
     沙箱内的相对路径。

   链路：
     宿主关闭 WebView2 的 AllowExternalDrop → OLE 拖放落到宿主窗口 →
     宿主拿到**真实绝对路径数组**并登记书源（网页端不再导入，否则同一次拖放会进两份）→
     宿主调用 window.__mhDrop(paths) 只做提示。
     页面比拖放晚 ready 时，路径留在队列里，靠 mhPullDrops 取结果。

   语义仍然沿用用户定的三条：哪里的都能进、不覆盖（同名加 (2)）、分类顺手认。 */

function dropBaseName(p) {
  return String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);
}

/** 落点提示条。原生拖放（宿主）和 HTML 拖放（浏览器预览）共用同一个元素。 */
let dropHintEl = null;
/* 最近一次处理过的拖入结果序号（桩 v79 起带）—— 用来丢掉重复投递。 */
let mhDropSeq = 0;
function dropHint(on) {
  try {
    if (!dropHintEl) {
      dropHintEl = document.createElement('div');
      dropHintEl.id = 'dropHint';
      dropHintEl.textContent = '松手即加入漫画（文件夹 / 压缩包 / PDF 都能拖；之后可选复制进目录并分类）';
      document.body.appendChild(dropHintEl);
    }
    dropHintEl.classList.toggle('show', !!on);
  } catch (e) { }
}
window.__mhDropHint = function (on) { dropHint(on); };

/** 宿主交来的一批真实路径。
 *  网页端**只负责提示**：登记（复制/读目录/连压缩包）全在宿主里做完 ——
 *  这里再导一次就是"拖一次进两份"的根因，所以一段导入代码都不留。 */
async function mhHandleDropPaths(paths) {
  paths = (paths || []).filter(Boolean);
  if (!paths.length) return;
  dropHint(false);
  var bridge = (window.manganest && window.manganest.api) || null;
  if (!bridge) {
    /* 浏览器预览 / 没有宿主桥：只能退回"选中第一个，扫它" */
    $('folder').value = paths[0];
    toast('已选择：' + dropBaseName(paths[0]), 3000);
    return;
  }
  /* 有桥就到此为止：宿主登记完会推 __mhDropDone（或页面从 mh_take_drop 轮询到） */
  toast('正在登记…', 2200);
}
window.__mhDrop = function (paths) { mhHandleDropPaths(paths); };

/** 宿主登记完回来说一声（桩 v62 用 ExecuteScriptAsync 调这里）。
 *  v76 起语义定死：**这件事是"进漫画库"**，不是"准备上传"。
 *  字段名沿用 copied/already/bad，但含义是：新登记 / 本来就在库 / 没收下。 */
window.__mhDropDone = async function (r) {
  try {
    if (!r || typeof r !== 'object') return;
    /* 同一份结果会到两次：宿主 ExecuteScriptAsync 主动推一次，前端 1.5s 轮询
       mh_take_drop 又取到一次（桩把结果留在那儿等轮询兜底）。桩从 v79 起给每批
       结果带 seq，重号就在这里丢掉 —— 不然一次拖入要弹两张「入库」对话框
       （「先这样居然点两次」）。 */
    if (typeof r.seq === 'number') {
      if (r.seq === mhDropSeq) return;
      mhDropSeq = r.seq;
    }
    if (typeof r.ver === 'number') mhLibVer = r.ver;
    var seg = [];
    if (r.copied) seg.push('新加入 ' + r.copied + ' 项');
    if (r.already) seg.push('本来就在库 ' + r.already + ' 项');
    if (r.bad) seg.push('没收下 ' + r.bad + ' 项');
    var msg = seg.length ? ('已进漫画：' + seg.join('，')) : '';
    if (!msg) msg = r.error ? ('入库失败：' + r.error) : '没有可入库的东西';
    /* 宿主会给"为什么没收下"的人话（散图 / 路径不存在 / 写清单失败）。
       拼在计数后面，别自己再猜一遍 —— 用户看到"没收下 1 项"却不知道为什么最恼火。 */
    if (r.notes && r.notes.length) msg += '（' + r.notes.slice(0, 2).join('；') + '）';
    toast(msg, 5200);
 /* .3：拖进来就得**看见**它。以前只 loadLibrary，人还停在上传页，
       于是"拖完像什么都没发生"，只在右边队列里多一行。 */
    if (r.copied || r.already) {
      /* 拖进来 = 用户明确说"我要看到它"，所以**先把忽略名单让路**。
         不这么做的话：他之前「从库里移除」过这本书（hiddenBooks 记了路径），
         再拖一次 → 宿主说"已在库"、提示写"已进漫画"，而书架一本都没有
         （实测：「点两次，然后一看漫画啥也没有」）。
         盘上文件一个都不动，只是不再把它从列表里滤掉。 */
      if (r.paths && r.paths.length && typeof MHIDDEN !== 'undefined' && MHIDDEN.forget) {
        try { await MHIDDEN.forget(r.paths); } catch (e) { }
      }
      try { gotoTab('lib', { animate: true }); } catch (e) { }
      /* 先把"已经收下了"画出来（虚线占位卡），再等真正的书单回来 ——
         否则从松手到卡片出现的那一两秒，界面看起来像什么都没发生。 */
      try { if (typeof libOptimisticAdd === 'function') libOptimisticAdd(r.paths); } catch (e) { }
      try { loadLibrary(true); } catch (e) { }
    }
 /* .3：**不再**自动塞上传队列。「直接进队列是什么傻逼玩意呢」。
       要传哪本，去书架上勾了再点「加入队列并开始」—— 别替他决定。 */
    if (r.dests && r.dests.length) {
      try { mhOfferCopy(r.dests); } catch (e) { }
    }
  } catch (e) { }
};

/* ---------- 入库方式（.3）： 定的"两种情况" ----------

   「拖动进软件或者说选中进软件，就应该分两种情况：首先是进入漫画路径
     选择合适的分类，然后复制一份到那里；其次是原地引用（已经做好的那条）。」

   ① 复制进库：<mangaRoot>\<分类>\<书名>，盘上有独立一份（原文件可以删）；
   ② 保持原位：只登记来源，不占空间 —— 漫画里**照样能看到、能读**，
      但原文件一旦挪走或删掉，这本就打不开了。
   两种都得让用户自己选：默认落地的是②，不问一句就成了"偷偷只登记"。 */
/** 读漫画库根目录 + 它下面已有的分类（两个入库入口共用）。
 *  返回 {root, cats}；root 为空表示还没设漫画库目录。
 *
 *  ⚠ `/api/config` 的 GET 返回的是**嵌套**结构 `{config:{...}, defaults:{...}}`，
 *  不是扁平的 —— 2026-10-28 我按 `cfg.mangaRoot` 读，永远取不到值，于是每次拖入
 *  都弹那句"去设置里选目录"，而他其实早就设好了（真机 curl 才发现）。 */
async function mhLibRootAndCats() {
  var root = '', cats = [];
  try {
    var r = await (window.MHCFG ? MHCFG.get() : api('/api/config'));
    var cfg = (r && r.config) || r || {};
    root = String(cfg.mangaRoot || cfg.root || '').trim();
  } catch (e) { }
  if (!root) return { root: '', cats: [] };
  /* 两个来源合并，谁缺谁补：
     ① /api/list_dir —— 磁盘上真有的分类目录（连"空分类"也能选）；
        后端的这个接口本来是坏的，桩 v80 起宿主补了一份能用的，但老包上仍然可能空。
     ② /api/library —— 每本书的 category（= 相对漫画根的目录第一段）。
        只要书能列出来就一定有分类名，所以这条是"下拉永远不该空"的兜底。
就是①一个都没回、又没有②，于是明明有分类却只看到
     「（不分类 · 直接放库根目录）」。 */
  var seen = {};
  function push(name) {
    var s = String(name == null ? '' : name).trim();
    if (!s || seen[s.toLowerCase()]) return;
    seen[s.toLowerCase()] = 1;
    cats.push(s);
  }
  /* 分类的第三层兜底：后端要是连 category 都不给（老包），就自己按路径算 ——
     `<根>\<分类>\<书>` 的第一段。归档书的 path 是文件，直接挂在根下时只有一段
     （没有分类），所以必须 >= 2 段才算。 */
  var base = root.replace(/[\\/]+$/, '');
  function catOf(b) {
    if (!b) return '';
    if (b.category) return b.category;
    var p = String(b.path || b.folder || '');
    if (!p || p.toLowerCase().indexOf(base.toLowerCase()) !== 0) return '';
    var rel = p.slice(base.length).replace(/^[\\/]+/, '');
    var parts = rel.split(/[\\/]+/).filter(Boolean);
    return parts.length >= 2 ? parts[0] : '';
  }
  try {
    var d = await api('/api/list_dir?path=' + encodeURIComponent(root));
    ((d && d.dirs) || []).forEach(function (x) { push(x && x.name); });
  } catch (e) { }
  try {
    var lib = await api('/api/library');
    hydrateBookFields((lib && lib.books) || []);
    ((lib && lib.books) || []).forEach(function (b) {
      if (b && !b.cloudOnly) push(catOf(b));
    });
  } catch (e) { }
  cats.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
  return { root: root, cats: cats };
}

/** 还没设漫画库目录时，就地让他选一个（而不是把他赶去设置页点半天菜单）。
 *  选完写回 config（POST /api/config 是合并保存，只发这一个键）。 */
async function mhPickRootNow() {
  var v = await appChoose('还没有「漫画主目录」',
    '<p class="hint">这本书已经进漫画了，但只是<b>引用原位置</b>：不动文件、不占空间，'
    + '原文件挪走或删掉就打不开。</p>'
    + '<p class="hint">想真正收进来（选分类、存一份独立的），先指定一个漫画目录。</p>',
    [{ label: '选一个目录…', value: 'pick', primary: true }, { label: '先这样', value: 'skip' }]);
  if (v !== 'pick') return '';
  var p = '';
  try { p = await callDep('pickFolder'); } catch (e) { p = ''; }
  if (!p) return '';
  try { await post('/api/config', { mangaRoot: p }); } catch (e) { }
  return p;
}

/* 一次拖入只问一遍（实测：「先这样居然点两次」）。
   同一份结果会到两次：宿主 ExecuteScriptAsync 主动推一次，前端 1.5s 轮询
   mh_take_drop 又取到一次（桩那边推完不清结果）。两边都堵：桩推完就清，
   这里再加一道"正在问就别再问"的闸，谁漏都不会叠两张对话框。 */
var _mhOfferBusy = false;

async function mhOfferCopy(paths) {
  var list = (paths || []).filter(Boolean);
  if (!list.length) return;
  if (_mhOfferBusy) return;
  _mhOfferBusy = true;
  try {
    await _mhOfferCopyInner(list);
  } catch (e) {
  } finally {
    _mhOfferBusy = false;
  }
}

async function _mhOfferCopyInner(list) {
  var rc = await mhLibRootAndCats();
  if (!rc.root) {
    var picked = await mhPickRootNow();
    if (!picked) return;
    rc = await mhLibRootAndCats();
    if (!rc.root) return;
  }
  var root = rc.root, cats = rc.cats;
  var v = await mhCopyDialog(root, cats, list.length);
  if (!v || v.mode !== 'copy') return;
  var bridge = (window.manganest && window.manganest.api) || null;
  if (!bridge || typeof bridge.mh_copy_into_library !== 'function') {
    toast('这个包的宿主还没有「复制进库」（要 v76 以上），先手动把文件夹拖到漫画目录里', 8000);
    return;
  }
  toast('正在复制进库（' + list.length + ' 项）…', 60000);
  var r = null;
  try { r = await bridge.mh_copy_into_library(list, v.category || ''); } catch (e) { r = null; }
  if (!r) { toast('复制失败：宿主没有返回结果', 7000); return; }
  var m = [];
  if (r.copied && r.copied.length) m.push('已复制 ' + r.copied.length + ' 项到 ' + (r.dest || '漫画'));
  if (r.notes && r.notes.length) m.push(r.notes.slice(0, 2).join('；'));
  toast(m.length ? m.join('｜') : ('没复制成：' + (r.reason || '未知原因')), 7000);
  if (r.copied && r.copied.length) {
    /* 复制成功就把「原位置的登记」撤掉 —— 不撤的话书架上是两本同名的书
       （一份来自来源、一份是新副本），用户第一眼只会问"怎么重复了"。
       撤掉之后语义也干净：书已经在库里了，不再引用原位置。 */
    if (r.pairs && r.pairs.length && typeof bridge.mh_source_remove === 'function') {
      for (var i = 0; i < r.pairs.length; i++) {
        try { await bridge.mh_source_remove(r.pairs[i][0]); } catch (e) { }
      }
    }
    try { gotoTab('lib', { animate: true }); } catch (e) { }
    try { loadLibrary(true); } catch (e) { }
  }
}

/** 更改分类（.5）。「漫画居然不能更改分类，离线的非漫画库根的更不能了呢」。
 *
 *  分类在这套东西里**不是字段，是目录层级**（`<根>\<分类>\<书名>`），所以只有两条路：
 *    · 已经在库根里的书 → 宿主 `mh_move_book` 真移动（同盘 rename，瞬时、不占额外空间）；
 *    · 在库外的书（登记式来源）→ 没有"分类"可改，只能复制一份进指定分类（`mh_copy_into_library`），
 *      复制完把原登记的来源撤掉，否则书架上会两本同名。
 *  移动之后上传记录里的旧路径会变成"目录已变"，顶部会弹「对齐目录」—— 那条是老机制，照点即可。 */
async function mhRecategorize(books) {
  var list = (books || []).map(function (b) {
    return String((b && (b.path || b.folder)) || '').trim();
  }).filter(Boolean);
 /* .5：这条只是兜底 —— 正常路径由 lib-actions.js 的 RECATGUIDE 带着用户勾书，
     「继续」按钮在 0 本时是灰的，走不到这里。文案别再写"先勾几本再回来点"那种
     把人打发走的说法。 */
  if (!list.length) return toast('没有拿到要改分类的书', 5000);
  var bridge = (window.manganest && window.manganest.api) || null;
  if (!bridge || typeof bridge.mh_move_book !== 'function') {
    return toast('这个包的宿主还不支持「更改分类」（要 v78 以上）', 7000);
  }
  var rc = await mhLibRootAndCats();
  if (!rc.root) {
    var picked0 = await mhPickRootNow();
    if (!picked0) return;
    rc = await mhLibRootAndCats();
    if (!rc.root) return;
  }
  var v = await mhCopyDialog(rc.root, rc.cats, list.length, {
    title: '更改分类 · ' + list.length + ' 本',
    primary: '放进去',
    secondary: null,
    note: '已经在漫画目录里的书会**直接移动**（瞬间完成、不占额外空间）；'
      + '在库外的书会**复制**一份进来，原位置的登记随之取消。',
  });
  if (!v || v.mode !== 'copy') return;
  var cat = v.category || '';
  var moved = 0, copied = 0, same = 0, fail = 0;
  toast('正在处理 ' + list.length + ' 本…', 60000);
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    var r = null;
    try { r = await bridge.mh_move_book(p, cat); } catch (e) { r = null; }
    if (r && r.ok) { moved++; continue; }
    if (r && r.reason === 'same') { same++; continue; }
    if (r && r.reason === 'outside') {
      var c = null;
      try { c = await bridge.mh_copy_into_library([p], cat); } catch (e) { c = null; }
      if (c && c.copied && c.copied.length) {
        copied++;
        if (c.pairs && typeof bridge.mh_source_remove === 'function') {
          for (var k = 0; k < c.pairs.length; k++) {
            try { await bridge.mh_source_remove(c.pairs[k][0]); } catch (e) { }
          }
        }
      } else { fail++; }
      continue;
    }
    fail++;
  }
  var seg = [];
  if (moved) seg.push('移动 ' + moved + ' 本');
  if (copied) seg.push('复制进库 ' + copied + ' 本');
  if (same) seg.push('本来就在这个分类 ' + same + ' 本');
  if (fail) seg.push('失败 ' + fail + ' 本');
  toast(seg.length ? ('改分类：' + seg.join('，')) : '什么都没改', 7000);
  try { loadLibrary(true); } catch (e) { }
}

/** 「入库」对话框：**先分类，再决定怎么存**（
 *  「拖入文件竟然不先让我选择分类，何意味，就算没有分类，也应该建议创建一个分类吧？」）。
 *  分类下拉 + 新建分类输入框；一个有分类都没有时，输入框直接提示"输一个就建出来"。
 *  自己建节点而不是用 appChoose：那个在点按钮时就把 DOM 拆了，拿不到选中的分类。 */
function mhCopyDialog(root, cats, n, opts) {
  opts = opts || {};
  var title = opts.title || ('入库 · ' + n + ' 项');
  var primary = opts.primary || '复制进库';
  var secondary = (opts.secondary === null) ? null : (opts.secondary || '只登记引用');
  var note = opts.note || ('「复制进库」= 在漫画里存一份独立文件，之后原文件可以删；'
    + '「只登记引用」= 一个字节都不动，但原文件挪走或删掉，这本就打不开了。');
  return new Promise(function (resolve) {
    var esc0 = esc;
    var none = !cats.length;
    var lastCat = '';
    try { lastCat = localStorage.getItem('mhLastCat') || ''; } catch (e) { }
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML =
      '<div class="modalbox" style="width:min(560px,96vw)">'
      + '<div class="mhead"><b>' + title + '</b></div>'
      + '<div class="mbody">'
      + '<div class="field"><label>放到哪个分类</label>'
      + '<select id="mhCopyCat">'
      + '<option value="">（不分类 · 直接放库根目录）</option>'
      + cats.map(function (c) {
        return '<option value="' + esc0(c) + '">' + esc0(c) + '</option>';
      }).join('')
      + '</select></div>'
      + '<div class="field"><label>或者新建一个分类</label>'
      + '<input id="mhCopyNew" type="text" autocomplete="off" spellcheck="false" placeholder="'
      + (none ? '还没有分类，输入一个名字就会新建（例如 少年漫）' : '填了就按这个新分类放（例如 少年漫）')
      + '"></div>'
      + '<p class="hint">将放到：<span id="mhCopyDest"></span></p>'
      + '<p class="hint">' + note + '</p>'
      + '</div>'
      + '<div class="mfoot">'
      + '<button class="primary" type="button" data-v="copy">' + primary + '</button>'
      + (secondary ? ('<button class="ghost" type="button" data-v="skip">' + secondary + '</button>') : '')
      + '</div></div>';
    var sel = wrap.querySelector('#mhCopyCat');
    var inp = wrap.querySelector('#mhCopyNew');
    var dstEl = wrap.querySelector('#mhCopyDest');
    // 上次用过的分类记一下：连着入好几本同一分类时不用每次重新挑
    if (lastCat) {
      var hit = false;
      Array.prototype.forEach.call(sel.options, function (o) {
        if (o.value && o.value === lastCat) { sel.value = lastCat; hit = true; }
      });
      if (!hit) inp.value = lastCat;
    }
    function curCat() {
      var s = (inp && inp.value || '').trim();
      return s || (sel && sel.value) || '';
    }
    function paint() {
      var c = curCat();
      dstEl.textContent = c ? (root + '\\' + c) : root;
    }
    sel.onchange = function () { if (inp.value.trim()) inp.value = ''; paint(); };
    inp.oninput = paint;
    paint();

    var done = false;
    var escPop = null;
    function close(v) {
      if (done) return;
      done = true;
      if (escPop) { escPop(); escPop = null; }
      MHMOTION.leave(wrap);
      resolve(v);
    }
    wrap.querySelectorAll('[data-v]').forEach(function (el) {
      el.onclick = function () {
        if (el.dataset.v !== 'copy') { close({ mode: 'skip' }); return; }
        var c = curCat();
        try { if (c) localStorage.setItem('mhLastCat', c); } catch (e) { }
        close({ mode: 'copy', category: c });
      };
    });
    wrap.onclick = function (e) { if (e.target === wrap) close({ mode: 'skip' }); };
    escPop = window.MHESC ? window.MHESC.push(function () { close({ mode: 'skip' }); }, { modal: true }) : null;
    document.body.appendChild(wrap);
    try { ((none || inp.value) ? inp : sel).focus(); } catch (e) { }
  });
}


/* 宿主→网页的专用通道（WebView2 WebMessage）。比轮询可靠：不受后台节流影响。
   桩那边用 CoreWebView2.PostWebMessageAsJson 发 {'__mhdrop':1,'paths':[...]}。 */
try {
  if (window.chrome && window.chrome.webview && window.chrome.webview.addEventListener) {
    window.chrome.webview.addEventListener('message', function (e) {
      var d = e && e.data;
      if (d && d.__mhdrop && d.paths && d.paths.length) mhHandleDropPaths(d.paths);
    });
  }
} catch (e) { }

/** 页面 ready 后把宿主攒下的路径取走（拖得比页面起来还早的情况）。 */
let mhLibVer = -1;
let mhDropPoll = null;
function mhPullDrops() {
  if (document.hidden || window.__mhWebMsgDrop) {
    if (window.__mhWebMsgDrop && mhDropPoll) { clearInterval(mhDropPoll); mhDropPoll = null; }
    return;
  }
  try {
    const a = window.manganest && window.manganest.api;
    if (a && typeof a.mh_take_drop === 'function') {
      a.mh_take_drop().then(function (r) {
        if (!r) return;
        /* 宿主那侧：拖进来的东西**宿主已经处理完**（登记进漫画库），
           这里只需要看 ver 变了没 + 把处理结果说给用户听。 */
        if (typeof r.ver === 'number') {
          /* 首次取到只对齐版本号 —— 但**不能顺手把结果一起丢掉**：
 第一批往往就是用户刚拖的那一本，这里直接 return，
             于是"拖完什么都不弹"，看着像没生效。 */
          if (mhLibVer < 0) mhLibVer = r.ver;
          if (r.result) { window.__mhDropDone(r.result); return; }
          if (r.ver !== mhLibVer) { mhLibVer = r.ver; try { loadLibrary(); } catch (e) { } }
          return;
        }
        if (r.paths) mhHandleDropPaths(r.paths);   /* 只给路径的形状：前端自己导 */
        else if (r.length) mhHandleDropPaths(r);   /* 老桩：直接给数组 */
      }).catch(function () { });
    }
  } catch (e) { }
}
window.addEventListener('manganestready', mhPullDrops);
/* 轮询兜底：仅在非网页版且未启用 WebMessage 拖放时启用，页面隐藏时自动跳过。 */
if (!window.MHWEB && !window.__mhWebMsgDrop) {
  mhDropPoll = setInterval(mhPullDrops, 1500);
}

