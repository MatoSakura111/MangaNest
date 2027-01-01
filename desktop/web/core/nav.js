'use strict';

/* ============================ 导航 ============================ */
/* 所有导航点击与代码切页统一走 gotoTab(name, { animate }) 单一入口。 */
document.querySelectorAll('nav button').forEach(b => {
  b.onclick = () => gotoTab(b.dataset.tab, { animate: true });
});

/* ---------------------------------------------------------------------------
   启动默认页（r8）
   ---------------------------------------------------------------------------
   打开软件优先落在「漫画」。
   存法是 config.json 里的 startTab 键（/api/config 本来就能存任意键，
   所以这一项完全不用动后端、不用重打包 exe），设置页「高级设置 · 启动」里改。

   ⚠ 启动首帧不走 ANIM.switchTab 过场：启动时还没有旧页可交接，
     直接落 class 避免开局凭空滑入；启动后的切页统一走 gotoTab → ANIM.switchTab。
   --------------------------------------------------------------------------- */
/*：'run'（上传页）已经从 START_TABS 里拿掉 —— 配置里如果还存着
   startTab:'run'（老版本设过），走的是下面那句 startTabOf 的回落，落到漫画。
   保留 'run' 在表里的话，启动会 gotoTab('run') → 那个 section 已经 hidden，
   结果是**整片内容区空白**，比"落到别的页"难查得多。 */
const START_TABS = ['lib', 'anime', 'look', 'dl', 'set', 'recycle'];

/** 归一化：认不出来（旧配置没有这个键 / 硬盘上的值被改坏）一律回「漫画库」。 */
function startTabOf(v) {
  const s = String(v == null ? '' : v).trim();
  return START_TABS.indexOf(s) >= 0 ? s : 'lib';
}

/** 页签真源：body[data-tab] 决定侧栏分类源和底部 dock 的归属
 *  （style.css:3417/3418 按它隐藏 .libdock / .sysdock，rail-tags.js:60 按它挑数据源）。
 *  ⚠ 以前只有 queue-ui.js 的点击委托在写这个属性，而启动直落漫画库
 *    走的是 gotoTab()（init.js:220，设置页 startTab=lib）—— 那条路没人写，
 *    于是每次开软件都停在「共 35 本」的漫画库、却带着上传页的批量条和 36 本的分类计数。
 *    所以这里补一个写入口，点击与启动两条路都过它。 */
function setTabAttr(name) {
  if (!document.body || !document.body.dataset) return;
 /* .15：底栏那条路径跟着页签走。prev 是切页前的页签，用来把用户刚输入的
     值按页存起来；具体读哪个根目录在 ui-generate.js 的 syncDockForTab 里。 */
  try {
    if (typeof syncDockForTab === 'function') {
      syncDockForTab(name, document.body.dataset.tab || '');
    }
  } catch (e) { }
  document.body.dataset.tab = (name && String(name)) || 'run';
  try {
    window.dispatchEvent(new CustomEvent('mh:tabchange', { detail: document.body.dataset.tab }));
  } catch (e) { }
  /* 换页之后左栏那块面板才真正显示/隐藏，滑块那时才量得到宽度 —— 排一帧重算。
     （量不到的 sync 现在会自己跳过，所以这一步是补齐，不是兜底。） */
  if (window.SEG) setTimeout(SEG.all, 0);
}

/** 当前真正显示着的页（不带 tab- 前缀）；一张都没有时返回 ''。 */
function currentTab() {
  const s = document.querySelector('main > section.active');
  return (s && s.id) ? s.id.replace(/^tab-/, '') : '';
}

const _tabScroll = Object.create(null);

/** 全站唯一切页入口（导航高亮 + 离开清理 + 滚动记忆 + section 切换 + 页签副作用）。
 *  opts.animate=true 走方向性空间过场；默认无动效（启动/脚本跳转），但同样经 ANIM.switchTab 推进世代号。 */
function gotoTab(name, opts) {
  name = startTabOf(name);
  const sec = $('tab-' + name);
  if (!sec) return;
  const animate = !!(opts && opts.animate);
  const prev = currentTab();
  const main = document.querySelector('main');

  /* 离开当前页的统一清理：收悬停封面、右键菜单、隔离播放器原生视频层，并记住当前滚动位置。 */
  if (typeof peekHide === 'function') peekHide();
  const ctxMenu = $('ctxMenu');
  if (ctxMenu && ctxMenu.classList.contains('show') && window.MHMOTION && MHMOTION.hideMenu) {
    MHMOTION.hideMenu(ctxMenu);
  }
  const aniCtx = $('aniCtx');
  if (aniCtx && aniCtx.classList.contains('show')) {
    if (window.MHMOTION && MHMOTION.hideMenu) MHMOTION.hideMenu(aniCtx);
    else { aniCtx.classList.remove('show'); aniCtx.hidden = true; }
  }
  if (prev && prev !== name && main) {
    _tabScroll[prev] = main.scrollTop;
  }
  if (prev && prev !== name && !(opts && opts.keepPlayer)
      && window.MHPLAYER && MHPLAYER.isOpen && MHPLAYER.isOpen()) {
    if (typeof MHPLAYER.onTabLeave === 'function') { try { MHPLAYER.onTabLeave(prev, name); } catch (e) { } }
    else if (typeof MHPLAYER.close === 'function') { try { MHPLAYER.close(); } catch (e) { } }
  }
  if (prev && prev !== name) {
    try { window.dispatchEvent(new CustomEvent('mh:tableave', { detail: { from: prev, to: name } })); } catch (e) { }
  }

  document.querySelectorAll('nav button').forEach(function (x) {
    x.classList.toggle('active', x.dataset.tab === name);
  });

  const targetScroll = (prev === name && main) ? main.scrollTop : (_tabScroll[name] || 0);
  const tabOrder = ['lib', 'anime', 'look', 'dl', 'recycle', 'set']; /* 与顶栏视觉左右次序一致（回收站图标在设置左侧） */
  const pi = tabOrder.indexOf(prev), ni = tabOrder.indexOf(name);
  const tabDir = (pi >= 0 && ni >= 0 && ni < pi) ? -1 : 1;
  const prevHadPage = !!(document.body && document.body.classList && document.body.classList.contains('has-page'));
  if (!(window.ANIM && ANIM.switchTab && ANIM.switchTab(sec, { instant: !animate, scrollTop: targetScroll, dir: tabDir, skipOut: prevHadPage }))) {
    document.querySelectorAll('main > section').forEach(function (s) {
      s.classList.toggle('active', s === sec);
    });
    if (main && prev !== name) main.scrollTop = targetScroll;
  }

  setTabAttr(name);
  try { if (window.PAGES && typeof PAGES.rescan === 'function') PAGES.rescan(); } catch (e) { }
  /* 切回已打开子页的主标签时，让顶层非停靠子页复用同一套主标签方向转场（避免隐藏的根页播完动画、子页却硬切露出）。 */
  if (animate && prev && prev !== name && window.ANIM && typeof ANIM.tabPageIn === 'function') {
    const topPage = document.querySelector('.modal.page.page-top');
    if (topPage && !topPage.classList.contains('pd-split') && !topPage.classList.contains('pd-full')) {
      const topBox = topPage.querySelector('.modalbox') || topPage;
      ANIM.tabPageIn(topBox, { dir: tabDir });
    }
  }
  try { if (window.MHPLAYER && typeof MHPLAYER.onTabEnter === 'function') MHPLAYER.onTabEnter(name, prev); } catch (e) { }
  try { if (typeof window.syncDrawerLock === 'function') window.syncDrawerLock(); } catch (e) { }
  if (name === 'recycle') { try { if (typeof RECYCLE !== 'undefined') RECYCLE.render(); } catch (e) { } }
  else {
    /* 离开回收站：摘掉回收站自己的 MARQUEE 句柄，否则动画/漫画库的框选会被它顶掉 */
    try { if (typeof window !== 'undefined' && window.RECYCLE && typeof window.RECYCLE.leave === 'function') window.RECYCLE.leave(); } catch (e) { }
  }
  if (name === 'anime') {
    /* MARQUEE 是全局单实例：每次切回动画库幂等重挂，回收站/重渲染后框选不失效 */
    try { if (typeof window !== 'undefined' && window.AC && typeof window.AC.wireAniMarquee === 'function') window.AC.wireAniMarquee(); } catch (e) { }
  }
  if (name === 'lib') {
    if (typeof loadLibrary === 'function'
        && typeof LIB !== 'undefined' && LIB && typeof LIB.isLoaded === 'function' && !LIB.isLoaded()) {
      try { loadLibrary(); } catch (e) { }
    }
    /* MARQUEE 是全局单实例：动画库/回收站/缓存表挂载时会顶掉书库句柄，切回书库必须幂等重挂 */
    try { if (typeof window !== 'undefined' && typeof window.wireLibMarquee === 'function') window.wireLibMarquee(); } catch (e) { }
  }
  try { if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync(); } catch (e) { }
}

/** 摘掉「正文先不画」的启动遮罩（body.booting）。幂等，可以反复调。
 *  r11：改成转交 boot.js —— 它会等漫画库画完，再把「三点加载 → 翻页」放完
 *  才真正摘掉。boot.js 不在（脏缓存/被删）就退回原来的立即摘除，行为不变。 */
function revealBoot() {
  if (window.BOOT && typeof BOOT.reveal === 'function') {
    try { BOOT.reveal(); return; } catch (e) { }
  }
  if (document.body) document.body.classList.remove('booting');
}

/** 极简转义：分类名是**磁盘目录名**，里面可能有 " 或 < ，
 *  直接拼进 HTML 属性会把标签弄坏（title 里最常见）。
 * ⚠ 这是**全站唯一**一份转义。lib-dom.js 的 escAttr / escText 都是
 *    指向它的别名；lib-actions / rail-tags / selfcheck 里各自那份已经删掉
 *    （它们原来转的字符数还不一样，rail-tags 不转引号、selfcheck 不转单引号）。 */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 全站统一细线旋转圆弧加载指示器，动画由 anim-governor 离屏暂停。
 *  发现页三张榜、选集、设置里的缓存统计都用它，不再各写一句「正在取…」。 */
function dotsHtml() {
  return '<span class="afdots mhspin" role="status" aria-label="加载中"></span>';
}

/** 字节数说人话（B / KB / MB / GB）。
 *
 *：原来有两份 —— lib-view.js 的 cloudSize（GB 留 1 位）和
 *  ui-settings.js 的 cfgBytesText（GB 留 2 位）。同一个数字在两页显示成
 *  不同的值，看着像两本书。现在一份：GB 两位、MB 一位、KB 整数
 *  （容量统计要精度，列表里两位也不难看）。 */
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return Math.round(n) + ' B';
}

/** 归类并排序：本数多的在前，同数按名字。category 为空串 = 「未分类」。 */
function catList(list) {
  const m = new Map();
  (list || []).forEach(b => {
    const c = b.category || '';
    m.set(c, (m.get(c) || 0) + 1);
  });
  return [...m.entries()].map(([name, n]) => ({ name, n }))
    .sort((a, b) => (b.n - a.n) || a.name.localeCompare(b.name, 'zh'));
}

/** 按分类过滤。cur 为空 = 全部。 */
function catFilter(list, cur) {
  if (!cur) return list || [];
  return (list || []).filter(b => (b.category || '') === cur);
}

/** 书是否命中搜索词（左栏搜索框共用这一套，别在两页各写一份）。
 *  · 命中范围 = 书名 title / name / 分类全名与短名 / 文件夹 basename（最后一段）；
 *    **不含完整路径** —— 否则搜根目录名（如 manga）会命中全部，看着像搜索坏了。
 *  · 空格分词 = 与逻辑（每个词都要命中）；大小写不敏感。
 *  ·  夜口径：「搜索要求可以搜索任何带有输入字的漫画」。 */
function bookHit(b, q) {
  if (!q) return true;
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const folder = String((b && b.folder) || '').replace(/[\\/]+$/, '');
  const base = folder.split(/[\\/]/).pop() || '';
  const cat = String((b && b.category) || '');
  const hay = [String((b && b.title) || ''), String((b && b.name) || ''),
    cat, catShortName(cat), base].join('\n').toLowerCase();
  return terms.every(t => hay.indexOf(t) >= 0 || pyHit(b, t));
}

/** 拼音兜底（.25）。
 *  「搜索框支持直接当拼音搜索…所有汉字都认得出来，而不是只能认出简体，
 *  韩国和日本的汉字也都是汉字」。表在 pinyin.js（覆盖 U+4E00–U+9FFF，繁体/日文汉字/
 *  韩国汉字的码位都在里面）。
 *  ⚠ 只对**纯字母、且长度 ≥ 2** 的词走拼音：单字母会把整库都搜出来，等于没筛。
 *  ⚠ 中文词不走这条路：hay 里已经逐字比过了，再拼一遍是白算。 */
function pyHit(b, term) {
  if (!/^[a-z]{2,}$/.test(term)) return false;
  if (typeof PY === 'undefined' || !PY || typeof PY.hit !== 'function') return false;
  try { return PY.hit(b || {}, term); } catch (e) { return false; }
}

/** 分类名的「短名」：**括号连同里面的内容一起丢掉**（ 口径：
 *  「但凡带括号的都不用放进标签，只是本地的注释」）。
 *  例：`半纯不纯的(扭曲，多人等非ntr的都塞里面）` → `半纯不纯的`。
 *  三处细节（都踩过或想过）：
 *    1. 真实数据是 `(` 半角开、`）` 全角闭 —— **开闭括号都要认两种宽度**，
 *       只认成对同宽度的括号会一个都剥不掉；
 *    2. 括号不成对/嵌套（如 `((双层))`）靠第二条 replace 兜底；
 *    3. 名字里混进的 `#` 一律去掉，免得标签变成 `##纯爱`。
 *  剥完什么都不剩（如 `(旧)`）→ 返回 ''，由调用方决定「chip 回退显示原名 / 复制时不加标签」。 */
function catShortName(cat) {
  return String(cat == null ? '' : cat)
    .replace(/[（(\[【{｛][^）)\]】}｝]*[）)\]】}｝]?/g, ' ')   // 括号 + 里面的注释
    .replace(/[（()）\[\]【】{}｛｝]/g, ' ')                   // 兜底：不成对的残留括号
    .replace(/#/g, ' ')                                        // 名字里的 # 不要
    .replace(/\s+/g, ' ')
    .trim();
}

/** 渲染分类筛选条。**去重后不足 2 类就整行隐藏** —— 没用分类的用户看不到它，
 *  界面和以前一模一样（这是刻意的：不给不用分类的人添东西）。 */
/* 分类筛选条（漫画库 + 上传页共用）。
   口径改了三次，别再改回去：
     · 「但凡带括号的都不用放进标签」→ chip 显示与复制标签都走 catShortName()；
     · 「可以利用这边的剩余空间，不要影响工具栏和漫画缩略图区域」→ 漫画里这条
       被塞进工具条那一行（index.html 的 .libtop）吃剩余宽度，**只占一行**；
     · 「更多左边还有空间为什么不利用上」→ **候选 = 全部分类**（不再按分类数只取前 8 个），
       能摆几个完全由 fitCats() 按**宽度**算，摆不下的才进「更多 +N ▾」浮层名单。
   另外两条老规矩保持不变：
     · 当前选中的分类**永远可见**（宽度再挤也插到最前面，否则用户看不到自己选的是什么）；
     · 分类名可以很长 → 窗口里显示短名（去括号 + 一行 6 字），**title 永远给完整分类名 + 本数**。
   这里原来还有一个"输入即过滤"的输入框，**已按经验上反馈删掉**：
   中文输入法打不出字（每次输入都重建输入框、组合态丢失），而且
   "也没那么多标签" —— 一个会误导人的控件不如没有（浮层名单顶替它的位置）。 */
/* **安全上限**，不是"最多摆 8 个"的显示上限（第 24 轮改）：分类特别多时别往 DOM 里
   塞几百个按钮。漫画正常也就几十个分类，所以实际上等于"全部分类都是候选"。 */
const CAT_LIMIT = 24;


/* ---- 悬停预览浮层 ----
   约定：悬停可查看、**不可挡住其空间**、浮在**鼠标右侧**。
   所以用 position:fixed 跟着鼠标走，而不是把封面塞进卡片（卡片高度必须恒定）。
   尺寸**故意与漫画的缩略图一致**（150px 宽、3:4）—— 用户指定的，别自己改大。
   浮层设 pointer-events:none，不挡底下的点击与右键。 */
let peekEl = null, peekTimer = null;
/* .9 合集：浮层里的封面幻灯片。
   一处定时器 + 一组 <img> 叠着放，靠 opacity 交叉淡入（不是硬切）。
   只在浮层可见时跑，收起/移开立即清掉 —— 不许有"看不见还在烧 CPU"的定时器。 */
let peekCycle = null, peekIdx = 0, peekCount = 0;

function peekStopCycle() {
  if (peekCycle) { clearInterval(peekCycle); peekCycle = null; }
  peekIdx = 0;
}

function peekHide() {
  clearTimeout(peekTimer);
  peekStopCycle();
  if (peekEl) peekEl.style.display = 'none';
}

/** 只有"整页滚动"才收浮层。
 *
 *  为什么需要这个判断（真机探针复现的真 bug）：原来注册滚动时多传了
 *  第三个参数 true —— 那是**捕获阶段**。捕获阶段的 window 监听器会收到
 *  **任意后代元素**的 scroll 事件 —— 上传页的卡片标题自己会滚动
 *  （bookCard 里 .ttl-open + bEl.scrollTop，用来露出两行以外的书名）。
 *  于是鼠标刚进卡片、标题一开始滚，浮层就被收掉：症状就是
 *  "要靠两行显示的标题，缩略图都不显示"。
 *  修法两道：① 去掉 capture；② 来自 .book 内部的滚动一律忽略。
 */
function peekOnScroll(ev) {
  const t = ev && ev.target;
  if (t && t.closest && t.closest('.book')) return;   // 卡片标题自己滚，不管
  peekHide();                                          // 整页滚动，照旧收掉
}

function peekMove(ev) {
  if (!peekEl || peekEl.style.display === 'none') return;
  const w = peekEl.offsetWidth, h = peekEl.offsetHeight;
  let x = ev.clientX + 16;
  // 右边放不下就翻到左边，别跑出屏幕
  if (x + w > window.innerWidth - 8) x = Math.max(8, ev.clientX - w - 16);
  peekEl.style.left = x + 'px';
  peekEl.style.top = Math.max(8, Math.min(ev.clientY - h / 2, window.innerHeight - h - 8)) + 'px';
}

/** url 为空就不弹 —— 没图时浮层只是个空盒子跟着鼠标跑，很怪。
 *
 * .9：url 可以是**数组**（合集卡的整套封面）。数组时按 interval（默认 1500ms）
 *  轮播，切换是 opacity 交叉淡入（.pkimg 的 transition，见 style.css），不是硬切。
 *  第一张不进定时器、立刻显示 —— 鼠标一悬停就要有东西，不能等 1.5 秒。 */
function peekShow(url, title, meta, ev, interval) {
  /* 触屏（hover:none）上悬停预览没有意义，直接不弹。
     以前是 CSS 里拿 #hoverPeek 的 display:none 加最高优先级硬压，但浮层的显隐
     是这里写内联 style.display 的 —— 内联优先级高于 ID 选择器，只能靠强制权重；
     判据放在源头，CSS 那条就不用了。 */
  if (window.matchMedia && window.matchMedia('(hover: none)').matches) return;
  clearTimeout(peekTimer);
  var urls = (Array.isArray(url) ? url : [url]).filter(Boolean);
  if (!urls.length) return;
  peekTimer = setTimeout(() => {
    if (!peekEl) {
      peekEl = document.createElement('div');
      peekEl.id = 'hoverPeek';
      document.body.appendChild(peekEl);
      // 滚一下就收掉，否则它会固定挂在老地方。
      // **注意别加 capture（第三个参数）** —— 那会连卡片标题自己的滚动
      // 也收到，把浮层误收掉（见 peekOnScroll 的说明）。
      window.addEventListener('scroll', peekOnScroll, { passive: true });
      window.addEventListener('blur', peekHide);
      /* 兜底：窗口尺寸变化 —— 布局在光标底下变了，可能不补 mouseleave。
         误收的代价只是浮层提前消失，比永久钉着好。 */
      window.addEventListener('resize', peekHide);
    }
    peekStopCycle();
    var stacked = urls.length > 1;
    peekEl.innerHTML =
      (stacked
        ? '<div class="pkstack">' + urls.map(function (u, i) {
            return '<img class="pkimg skel' + (i === 0 ? ' on' : '') + '" src="' + esc(u) + '" alt="">';
          }).join('') + '</div>'
        : '<img class="skel" src="' + esc(urls[0]) + '" alt="">')
      + '<div class="hpmeta"><b>' + esc(title || '') + '</b>'
      + esc(meta || '') + '</div>';
    peekEl.style.display = 'block';
    if (typeof peekMove === 'function') peekMove(ev);

    if (stacked) {
      var imgs = peekEl.querySelectorAll('.pkimg');
      peekCount = imgs.length;
      peekIdx = 0;
      peekCycle = setInterval(function () {
        if (!imgs.length || peekEl.style.display === 'none') { peekStopCycle(); return; }
        imgs[peekIdx].classList.remove('on');
        peekIdx = (peekIdx + 1) % imgs.length;
        imgs[peekIdx].classList.add('on');
      }, Math.max(600, Number(interval) || 1500));
    }
  }, 220);   // 略等再弹：鼠标扫过列表时不要一路闪
}

/* ---- 平台状态 ----
   靠 /api/status 的 platform 决定：
     · 桌面专属入口要不要藏（.desktop-only）
     · 「选文件夹」走系统对话框还是应用内浏览器
   为什么用 body 上的 class 而不是到处写 if：一处开关、好审计，
   以后再加桌面项只要标个 class。 */
let PLATFORM = 'desktop';

function isAndroid() { return PLATFORM === 'android'; }

function applyPlatform(p) {
  PLATFORM = (p === 'android') ? 'android' : 'desktop';
  try { document.body.classList.toggle('android', PLATFORM === 'android'); } catch (e) { }
  if (PLATFORM !== 'android') return;
  // 上传页那句 Windows 路径示例在安卓上会误导
  const h = $('scanHint');
  if (h) h.textContent = '点「扫描目录」列出 manga 根目录下的所有书。';
  const f = $('folder');
  if (f && !f.value.trim()) f.placeholder = '例如 /storage/emulated/0/漫画';
  // **触屏没有 hover**：缩略图网格的操作按钮在手机上是点不到的，
  // 所以安卓默认用「详细列表」（那边按钮一直显示）。
  // 走 defaultLibView() —— 以前这里和 loadConfig 各设一次，谁后跑谁赢，
  // 结果真机上高亮的还是网格（两处覆盖顺序问题）。
  if (typeof libView !== 'undefined') {
    libView = defaultLibView();
    try { syncLibViewUI(); } catch (e) { }
  }
}

/** 漫画库默认视图。
 *
 *  **手机端恒用缩略图网格**（用户定）：详细列表那一行在 360px 下排不下，
 *  触摸下也是缩略图更好点；连视图开关都隐藏了（见 style.css 的 body.android #viewSw）。
 *  桌面仍按存过的偏好（默认缩略图网格）。
 */
let _libViewStored = undefined;
function defaultLibView() {
  if (isAndroid()) return 'thumb';
  if (_libViewStored === 'card' || _libViewStored === 'thumb') return _libViewStored;
  return 'thumb';
}

/** 由页面清单统计"能导入多少" —— 纯函数，放这里是为了能被单测断言。
 *  ok=false 的条目不许计入可导入（它们会被服务端拒绝，提前告诉用户更清楚）。
 * ⚠ 只留这一份：.0 目录化时把同一段贴了两遍（第二份逐字相同），
 *    后一份会静默覆盖前一份，check.py 的死函数检测看不到这种情况。 */
function importSummary(list) {
  const arr = list || [];
  let ready = 0, links = 0, bad = 0, files = 0;
  arr.forEach(it => {
    if (!it || !it.ok) { bad++; return; }
    if (it.kind === 'local') { ready++; files += Number(it.count) || 0; }
    else links++;                      // 本地没有这本书 → 只能导入链接
  });
  return { total: arr.length, ready: ready, links: links, bad: bad, files: files };
}

/** 选一个文件夹。桌面走系统对话框；安卓走内置浏览器。
 *  返回选中的路径；取消返回 ""。 */
async function pickFolder(initial, allowFiles) {
  try {
    const r = await post('/api/browse', { initial: initial || '' });
    if (r && r.needInternal) return await internalPickFolder(initial || '', allowFiles);
    if (r && r.path) return r.path;
    if (r && r.error) toast('打不开选择器：' + r.error, 4000);
    return '';
  } catch (e) {
    toast('选择失败：' + ((e && e.message) || e), 4000);
    return '';
  }
}

/** 秒数 → mm:ss / h:mm:ss（<1 小时不显示小时位；全站唯一时钟格式化真源）。 */
function fmtClock(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  var h = Math.floor(sec / 3600);
  var m = Math.floor((sec % 3600) / 60);
  var s = sec % 60;
  var mm = (h && m < 10 ? '0' : '') + m;
  var ss = (s < 10 ? '0' : '') + s;
  return h ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
}

/** 标题归一化：去空白与标点、转小写（全站唯一真源，匹配本地目录名与在线标题）。 */
function normTitle(s) {
  return String(s || '').replace(/[\s\u3000]/g, '')
    .replace(/[!！?？·・:：;；,，.。'"“”‘’~～\-—_/\\|（）()\[\]【】]/g, '')
    .toLowerCase();
}

