'use strict';

/* ---------------- 控制器：绑定与启动 ---------------- */
function initLibrary() {
  // 1) 内容区：**一处**委托，点击/右键都靠 data-id 反查
  var box = get('libContent');
  if (box) {
    box.addEventListener('click', function (ev) {

 /* .28：「⋯」= 打开原来那个右键菜单（showLibCtx），锚点取按钮右下角。
         行视图只留「阅读」+「⋯」，其余动作全在这张菜单里 —— 菜单本身没改一个字。 */
      var moreBtn = ev.target.closest('button[data-more]');
      if (moreBtn) {
        var row0 = moreBtn.closest('.librow, .thumbcell');
        var bx = row0 && LIB.byId(row0.dataset.id);
        if (bx) {
          ev.preventDefault(); ev.stopPropagation();
          var r = moreBtn.getBoundingClientRect();
          showLibCtx(r.right - 4, r.bottom + 4, bx);
        }
        return;
      }
      var actBtn = ev.target.closest('button[data-act]');
      if (actBtn) {
        var cell0 = actBtn.closest('.librow, .thumbcell');
        var b0 = cell0 && LIB.byId(cell0.dataset.id);
        var act = CARD_ACT[actBtn.dataset.act];
        if (b0 && act) { ev.stopPropagation(); runAction(act, b0); }
        return;
      }
      var linkEl = ev.target.closest('a[data-link]');
      if (linkEl && linkEl.href) {
        ev.preventDefault();
        ev.stopPropagation();
        openExternal(linkEl.href);
        return;
      }
      if (ev.target.closest('a, input')) return;      // 链接/勾选框各有自己的处理
      var cell = ev.target.closest('.librow, .thumbcell');
      if (!cell) return;
      var b = LIB.byId(cell.dataset.id);
      if (!b) return;
      // 单击 = 勾选切换（封面也算；再点一次必定取消）
      if (ev.shiftKey) SEL.rangeTo(b.id); else SEL.toggle(b.id);
    });

 /*：格子的悬停操作层删了（「这个古老已经淘汰的悬浮…完全不需要」）。
       阅读改成**双击**，其余动作在右键菜单里 —— 这两条都不依赖那层浮层。 */
    box.addEventListener('dblclick', function (ev) {
      if (ev.target.closest('a, input, button')) return;
      var c2 = ev.target.closest('.librow, .thumbcell');
      if (!c2) return;
      var b2 = LIB.byId(c2.dataset.id);
      if (b2 && CARD_ACT.reader) { ev.preventDefault(); runAction(CARD_ACT.reader, b2); }
    });
    box.addEventListener('contextmenu', function (ev) {
      var cell = ev.target.closest('.librow, .thumbcell');
      if (!cell) return;
      ev.preventDefault();
      var b = LIB.byId(cell.dataset.id);
      if (b) showLibCtx(ev.clientX, ev.clientY, b);
    });
  } else {
    DIAG.add('缺 #libContent');
  }

  // 2) 勾选框：不能 preventDefault（浏览器会在处理完后把状态回退，旧实现真机踩过）
  if (box) {
    box.addEventListener('click', function (ev) {
      var cb = ev.target.closest('input[data-sel]');
      if (!cb) return;
      ev.stopPropagation();
      var cell = cb.closest('.librow, .thumbcell');
      var b = cell && LIB.byId(cell.dataset.id);
      if (b) SEL.toggle(b.id);
    }, true);
  }

  // 3) 工具栏
  on('reloadLib', refreshLibrary);
 /*：连接自检（工具栏那颗闪电，刷新左边）。结果开在右侧抽屉里 ——
     以前它渲染到设置页那张卡片上，人在书架里点完什么都看不到。 */
  on('libSelfCheck', function () {
    if (typeof SELFCHECK === 'undefined' || !SELFCHECK.open) {
      return toast('自检模块没加载出来');
    }
    SELFCHECK.open();
  });
 /* .18：#libSelAll 已搬到窗底批量条最左端（和上传页同款），绑定不变；
     「反选」整个删除 —— 漫画支持按住左键划选，反选靠手势就够。 */
  on('libSelAll', function () { SEL.toggleAllVisible(); });
 /* .19：⋯ 必须是**开关** —— 再点一次要能关（「再次点击更多选项，不能关闭」）。
     以前只绑了 openLibMore，打开后怎么点都只是重新渲染同一个抽屉。 */
  on('libMoreBtn', function () {
    if (typeof PANEL === 'undefined') return;
    /* 动画页时这颗「更多」复用为动画抽屉 animemore（唯一入口），漫画页仍旧 libmore。 */
    var isAnime = document.body && document.body.dataset.tab === 'anime';
    if (isAnime && typeof window.openAnimeMore === 'function') {
      if (PANEL.isOpen('animemore')) PANEL.close();
      else window.openAnimeMore();
      return;
    }
    if (PANEL.isOpen('libmore')) PANEL.close();
    else openLibMore();
  });
 /* .3：⋯ 搬到工具栏后，抽屉开着时它要亮着（上传页那颗同款手感） */
  (function () {
    var b = get('libMoreBtn');
    if (!b) return;
    var sync = function () {
      /* 动画页 animemore、漫画页 libmore 两个抽屉互斥，任一打开都点亮这颗 ⋯。 */
      var on = (typeof PANEL !== 'undefined') && (PANEL.isOpen('libmore') || PANEL.isOpen('animemore'));
      b.classList.toggle('is-open', !!on);
      try { b.setAttribute('aria-expanded', on ? 'true' : 'false'); } catch (e) { }
    };
    window.addEventListener('spdrawer:change', sync);
    window.addEventListener('mh:tabchange', sync);
    sync();
  })();
  /* 按库筛选那颗按钮的状态：只有一个库就藏起来；筛着的时候点亮并写库名。
     RUNSTORE 的库表是异步来的 —— 没拿到就先拉一次，回来了再同步一遍。 */
  function syncStoreBtn() {
    var b = get('libStoreBtn');
    if (!b) return;
    var rows = (typeof RUNSTORE !== 'undefined' && RUNSTORE.stores) ? RUNSTORE.stores() : [];
    var k = LIB.storeFilter || '';
    var row = rows.filter(function (r) { return r.key === k; })[0] || null;
    b.hidden = false;
    b.classList.toggle('on', !!(k || LIB.cloudMode));
    var name = get('libStoreName');
    if (name) name.textContent = LIB.cloudMode ? '云端' : (k ? ((row && row.label) || k) : '全部藏书');
    b.title = LIB.cloudMode
      ? '当前在云端清单，点这里切换'
      : (k ? ('只看「' + ((row && row.label) || k) + '」，点这里换') : '全部藏书');
  }
  /* lib-view.js 的 renderLibrary / syncCloudChrome 也要这份状态（退出云端态后
     那颗按钮该不该显示、亮没亮）。它是 setupLib 里的局部函数，跨文件只能挂 window ——
     以前那边写的是裸 `typeof syncStoreBtn`，在另一个脚本里永远 false，那行从来没跑过。 */
  window.syncStoreBtn = syncStoreBtn;
  /* 库表是异步来的：拉一次再同步。⚠ 别在这里"没拿到就再拉"—— load() 失败时
     loaded 仍是 false，重拉会变成死循环。 */
  if (typeof RUNSTORE !== 'undefined' && RUNSTORE.load) RUNSTORE.load(false).then(syncStoreBtn);
  else syncStoreBtn();

  on('alignLib', alignLib);
  on('libGenMissing', genMissing);
  // B4：云端标签页（伪分类入口在 #libCats 右侧）—— 再点一次返回本机库（保留原分类）
 /*：按库筛选。用户：「怎么知道漫画各自都在什么库呢？但是我不想继续在漫画库
     里头搞更多标签了」—— 卡片上不贴标签，改成这一枚按钮 + 选库面板（与上传页同一个 pick）。
     选「全部库」= 清掉筛选；按钮自己亮着并显示当前筛的是哪个库，不然"书少了"没人知道为什么。 */
 /*：这颗「库」现在**两处共用**：漫画库顶栏 + 在线源顶栏。
     两处点下去都是同一张「只看哪个库」面板（里面本来就有一条「在线源」），
     所以「我这一屏看的是哪儿的内容」只有一个入口、一个答案。 */
  async function openStorePicker() {
    if (typeof RUNSTORE === 'undefined' || !RUNSTORE.pick) {
      return toast('库列表还没加载出来，等一下再点');
    }
 /*：**不许把弹窗押在网络上**。源挂掉时后端那一串取图请求要卡 25 秒，
       浏览器对同一个 host 只有 6 条连接 —— /api/channels 排在它们后面，
       于是点「库」十几秒没反应，看着就是"点不动"。
       库表已经加载过：直接开，顺手在后台刷新。
       没加载过：最多等 800ms，超时也先开（面板里还有「在线源」那条路）。 */
    if (typeof RUNSTORE.ready !== 'function' || !RUNSTORE.ready()) {
      await Promise.race([
        RUNSTORE.load(true),
        new Promise(function (r) { setTimeout(r, 800); })
      ]);
    }
    RUNSTORE.load(true).catch(function () { });
    /* 只有一个库也别拦：面板里还有「在线源」那条路（见 run-store.js 的 online 卡）。 */
 /*：高亮要跟着"我现在在哪"走 —— 在在线源里就高亮「在线源」那张卡，
       不能永远亮着「全部库」（「ui 高亮永远是全部库是何意味」）。 */
    var onlineNow = !!(typeof ONLINE !== 'undefined' && ONLINE.isOn && ONLINE.isOn());
    var cloudNow = !!(typeof LIB !== 'undefined' && LIB.cloudMode);
    var got = await RUNSTORE.pick({
      title: '只看哪个库',
      current: cloudNow ? (RUNSTORE.cloudKey || '__cloud')
        : (onlineNow ? (RUNSTORE.onlineKey || '__online') : LIB.storeFilter),
      allowAll: true,
      online: true,
      cloud: true,
      hint: '选一个库就只显示它里面的书；选「全部藏书」恢复。'
    });
    if (!got) return;                       // 取消（点外面 / Esc）
    function leaveOnline() {
      if (typeof ONLINE !== 'undefined' && ONLINE.isOn && ONLINE.isOn()) {
        if (typeof ONLINE.exit === 'function') ONLINE.exit();
        else if (typeof ONLINE.leave === 'function') ONLINE.leave();
      }
    }
    /* 云端清单和在线源一样不是库：它切的是**整层内容**（看云端库里有什么、
       能取回本机），不写 storeFilter。第五张卡就是原来的云端入口。 */
    if (got.cloud) {
      leaveOnline();
      cloudSetMode(true);
      return;
    }
    /* 「在线源」不是库：它切的是**整层内容**（联网看，不占存储），
       所以不写 storeFilter，也不走本机书那套筛选。 */
    if (got.online) {
      if (LIB.cloudMode) cloudSetMode(false);
      if (typeof ONLINE !== 'undefined' && ONLINE.enter) ONLINE.enter();
      return;
    }
    leaveOnline();
    if (LIB.cloudMode) cloudSetMode(false);
    LIB.setStoreFilter(got.key || '');
    SEL.clear();
    var lc = document.getElementById('libContent');
    if (lc && window.ANIM && ANIM.viewSwap) ANIM.viewSwap(lc, function () { renderLibrary(); });
    else renderLibrary();
    syncStoreBtn();
  }
  /* ---------------- 漫画根目录确认----------------
     口径：两句话：
       · 「你确定要使用 xx 根目录也就是例如整个 D 盘作为漫画根目录吗？就这么简单，
          要不要用随他」——只问一句，不写小作文；
       · 「这个页面不要这种，要类似（只看哪个库）这种形式的」——做成**弹层**，
          和 RUNSTORE.pick 同一套 .modal / .modalbox / .mhead / .mbody。
     弹层只在 `/api/library` 回 needConfirm 时出现；取消后页面留一句占位，
     点「选择根目录…」还能再打开。 */
  function rootGoSettings() {
    var nav = document.querySelector('nav button[data-tab="set"]');
    if (nav) nav.click();
    setTimeout(function () {
      var f = document.getElementById('mangaRoot');
      if (!f) return;
      /* 根目录在「本地目录 · 两库根目录」这个 <details> 里，默认收起 —— 先展开。 */
      var d = f.closest ? f.closest('details') : null;
      if (d) d.open = true;
      try { f.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { }
      f.focus();
    }, 160);
  }

  /** `force = true`：占位里那颗按钮点的（用户主动要再问一次）。 */
  function askRootConfirm(force) {
    if (!window.__mhRootNeed) return;
    if (!force && window.__mhRootAsked) return;
    if (document.querySelector('.modal .rootask')) return;
    window.__mhRootAsked = true;

    var root = String(window.__mhRootPath || '');
    var why = String(window.__mhRootWarn || '');
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = '<div class="modalbox rootask" style="width:min(470px,94vw)">'
      + '<div class="mhead"><b>要用这个根目录吗？</b>'
      + '<button class="ghost small" type="button" data-v="no">取消</button></div>'
      + '<div class="mbody">'
      + '<code class="rootpath">' + esc(root) + '</code>'
      + '<p class="hint">' + esc(why) + '。扫一遍会慢，里面的普通文件夹也会被当成书。</p>'
      + '<div class="rootacts">'
      + '<button class="ghost small" type="button" data-v="pick">换个目录</button>'
      + '<button class="primary small" type="button" data-v="use">就用它</button>'
      + '</div></div></div>';
    document.body.appendChild(wrap);

    var closed = false;
    var escPop = null;
    function done() {
      if (closed) return;
      closed = true;
      if (escPop) { escPop(); escPop = null; }
      if (window.MHMOTION && MHMOTION.leave) MHMOTION.leave(wrap);
      else wrap.remove();
    }
    escPop = window.MHESC ? window.MHESC.push(done, { modal: true }) : null;
    wrap.querySelector('[data-v="no"]').onclick = done;
    wrap.onclick = function (ev) { if (ev.target === wrap) done(); };
    wrap.querySelector('[data-v="pick"]').onclick = function () { done(); rootGoSettings(); };

    var use = wrap.querySelector('[data-v="use"]');
    use.onclick = function () {
      use.disabled = true;
      use.textContent = '好…';
      done();
      window.__mhRootNeed = false;
      /* 先把画面切到"正在扫"：D:// 冷扫要 9 秒，否则这段时间还停在空页上像没点动。 */
      var c = get('libContent');
      if (c) c.innerHTML = '<div class="libload">' + dotsHtml()
        + '<em>正在扫这个根目录…</em></div>';
      post('/api/config', { mangaRootAck: root })
        .then(function () { return loadLibrary(true); })
        .catch(function (e) {
          toast('没存下来：' + ((e && e.message) || e), 6000);
          window.__mhRootNeed = true;
          /* 别把页面留在"正在扫"上：重读一次，回到占位卡（还能再点确认）。 */
          loadLibrary(true);
        });
    };
  }
  window.__mhRootAsk = askRootConfirm;

  window.openStorePicker = openStorePicker;
  on('libStoreBtn', function () {
    openStorePicker();
  });
  /* 占位卡里的「选择根目录…」：事件委托，重绘后不用重新绑 */
  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest && ev.target.closest('[data-lib-ask]');
    if (b) askRootConfirm(true);
  });
  on('libCloudTab', function () {
 /*：进入/退出云端态的全部步骤收在 lib-view.js 的 cloudSetMode 里
       （按钮 / Esc 两条路都调它）——这里只负责"要切一下"。 */
    cloudSetMode(!LIB.cloudMode);
  });
 /* .18：格式下拉 + 「每本一个包」勾选框都收进「下载 ▾」的菜单了，
     这里不再需要监听 select 联动显隐。 */
  var vs = get('viewSw');
  if (vs) {
    vs.addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-view]');
      if (!b) return;
      PREF.setLibView(b.dataset.view);
      syncLibViewUI();
      /* 网格/列表切换只走一次 ANIM.viewSwap 过场，不再叠加 armList 逐项动画或平行重绘。 */
      if (window.ANIM && ANIM.viewSwap) ANIM.viewSwap(mustGet('libContent'), renderLibrary);
      else renderLibrary();
    });
  } else { DIAG.add('缺 #viewSw'); }

  // 4) 浮层里的批量区（勾选后才显示）
  Array.prototype.forEach.call(document.querySelectorAll('#libBatchActs [data-libop]'),
    function (el) { el.onclick = function () { runBatch(el.dataset.libop, el); }; });

  // 5) 键盘：只在本页签、且焦点不在输入框时生效
  document.addEventListener('keydown', function (ev) {
    var tab = get('tab-lib');
    if (!tab || !tab.classList.contains('active')) return;
    var t = ev.target || {};
    if (/^(INPUT|TEXTAREA|SELECT|SL-SWITCH)$/.test(t.tagName || '') || t.isContentEditable) return;
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === 'a' || ev.key === 'A')) {
      ev.preventDefault();
      SEL.toggleAllVisible();
    } else if (ev.key === 'Escape') {
      // F3：云端态先退出云端、回到本机库（进云端另一条数据源，Esc 在这层的语义
      // 就是"退出一层"，所以先退云端再清勾选/关浮层）。两道闸门在上面没动：
      // tab-lib 必须 active + 焦点不在 INPUT/TEXTAREA/SELECT/contenteditable。
      // 用的就是现有真实符号 LIB.cloudMode / LIB.setCloudMode（lib-state.js:105-106），
      // 与 #libCloudTab 的绑定（本文件 :346-353）同一套，不另写一套切换。
      if (LIB.cloudMode) cloudSetMode(false);
      SEL.clear();
      hideLibCtx();
    }
  });

  // 6) 右键菜单点击 + 点别处关闭
  var menu = get('ctxMenu');
  if (menu) {
    menu.addEventListener('click', function (ev) {
      var btn = ev.target.closest('button[data-libact]');
      if (!btn || btn.disabled) return;
      var b = _ctxBook;
      hideLibCtx();
      if (b) runAction(btn.dataset.libact, b);
    });
  }
 /* ★ 点菜单外面**只关菜单，不许穿透**。
     右键菜单盖在书卡上，以前冒泡阶段关 —— 点一下既关菜单又进了阅读器。
     现在 window 捕获阶段关掉并把这一击吃掉。点在菜单里不动（交给菜单自己）。 */
  window.addEventListener('click', function (ev) {
    var m = get('ctxMenu');
    if (!m || !m.classList.contains('show') || m.contains(ev.target)) return;
    hideLibCtx();
    ev.stopPropagation();
    ev.preventDefault();
  }, true);

  // 7) 浮层删掉后不再需要 syncPanelLeft / fitCatsAll（#libCats 已移除）

  /* R6FIX_218：启动时先拉一次漫画库 —— 上传页的「方案 D」要用 LIB.books
     判断这本书在库里还有没有条目。不拉的话，用户没进过漫画页就
     一律不提示（宁可少提示也不乱报）。拉失败也不影响上传页。 */
  try { loadLibrary(); } catch (e) { }

  // 8) 启动自检：缺什么一次性报出来（绝不静默）
  var msg = DIAG.report();  if (msg) {
    var foot = get('footInfo');
    if (foot) foot.textContent = msg;
    if (typeof console !== 'undefined' && console.warn) console.warn(msg);
  }
  return true;
}
