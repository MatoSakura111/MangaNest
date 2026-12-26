/* 队列抽屉开合（悬浮球 / 收起 / Esc / 点外部）、「更多」折叠、页签感知，
   外加队列数字与环形进度镜像。core.js 不能改，只能旁挂一个只读 DOM 的脚本：
   只写自己的节点，绝不抢 #queueBox 的 display。 */

'use strict';

(function () {
  if (typeof document === 'undefined' || !document.getElementById) return;

  var $ = function (id) { return document.getElementById(id); };

  var drawer = $('qdrawer');
  var ball = $('qball');
  var qClose = $('qClose');
  var qballNum = $('qballNum');
  var qdCount = $('qdCount');
  var qdEmpty = $('qdEmpty');
  var qrArc = $('qrArc');
  var moreBtn = $('moreOptsBtn');

  /* ======================= 1. 抽屉开合 ======================= */

  function isOpen() {
    return !!(drawer && drawer.classList && drawer.classList.contains('open'));
  }

  /** 球的 aria-expanded 永远跟着抽屉的真实状态走 */
  function syncBall() {
    if (!ball) return;
    try { ball.setAttribute('aria-expanded', isOpen() ? 'true' : 'false'); } catch (e) { /* 忽略 */ }
  }

  /** openDrawer(true) / 省略参数 = 打开；openDrawer(false) = 关闭（省得调用方写分支） */
  function openDrawer(force) {
    if (force === false) { closeDrawer(); return; }
    if (!drawer) return;
    drawer.classList.add('open');
    syncBall();
 /* .16：批量条/球让不让位，按抽屉真实高度判断（内容少就别缩） */
    if (typeof window.syncDrawerLock === 'function') window.syncDrawerLock();
    ensureTick();
  }

  function closeDrawer() {
    if (!drawer) return;
    drawer.classList.remove('open');
    syncBall();
    if (typeof window.syncDrawerLock === 'function') window.syncDrawerLock();
  }

  if (typeof window !== 'undefined') {
    window.openDrawer = openDrawer;
    window.closeDrawer = closeDrawer;
  }

  /* ============ 1.1 悬浮球：可拖 + 左右吸附（不许进左栏） ============
     「B3 由于与队列悬浮球冲突，建议悬浮球可拖动可吸附在两侧
       （不可进入左侧栏），底部批量条与底部的缝隙小一半」。

     · 横向只有两个落点：贴左栏右沿（left = --rail-w + 10）或贴右边（right = 10）。
       左栏是导航区，球不许压在上面。
     · 纵向自由拖，但底部要给状态条让路（--sb-h）；存的是「球底离窗底多少 px」，
       窗口变高变矮时球跟着底边走，不会飘到半空。
     · 落点存 localStorage。桌面壳的 WebView 使用 private_mode，重启会清 localStorage
       → 每次启动回右侧默认位（与 PREF.pins 同一口径：不写服务端）。 */

  var POS_KEY = 'qballPos';
  var dragging = false, dragged = false, dragStart = null;

  function cssNum(name, dflt) {
    try {
      var el = document.body || document.documentElement;
      var n = parseFloat(getComputedStyle(el).getPropertyValue(name));
      if (isFinite(n) && n > 0) return n;
    } catch (e) { /* 忽略 */ }
    return dflt;
  }
  function railW() { return 0; }
  function sbH() { return cssNum('--sb-h', 44); }

  /* 抽屉打开时球要横着让开多少。
     ⚠ 宽度口径**只认 CSS 的 --qd-w**（05-workspace 里 .qdrawer.open 就用它）。
       这里以前写死 300、CSS 那边早就改到 340 —— 球每次让位都差 40px，抽屉一开
       就压在身上。「悬浮球会被稍微挤占」，说的就是那 20px 的重叠。
       极窄窗口再按 92vw 兜一次，别让抽屉比窗口还宽。 */
  function qdw() {
    var w = cssNum('--qd-w', 340);
    return Math.max(120, Math.min(w, window.innerWidth * 0.92));
  }
  function spOffset() {
    try {
      if (!document.body || document.body.getAttribute('data-spopen') !== '1') return 0;
      return qdw() + 8;
    } catch (e) { return 0; }
  }

  /** 底部 dock 占掉的高度（ui-panel.js 的 syncBottomLock 把实测值写到 body 的 --dock-rise）。
   *  抽屉开着时要拿它当球的最低落点，不然球正好骑在 dock 最后两个按钮上（截图那个位置）。 */
  function dockRise() {
    try {
      var v = parseInt(getComputedStyle(document.body).getPropertyValue('--dock-rise'), 10);
      return isFinite(v) && v > 0 ? v : 0;
    } catch (e) { return 0; }
  }

  /** 右边有没有抽屉占着（只有在那种时候才限制球的落点）。 */
  function drawerOpen() {
    try { return document.body.getAttribute('data-spopen') === '1'; } catch (e) { return false; }
  }

  var pos = readPos();   // { side:'l'|'r', yb: 球底到窗底的像素 }

  function readPos() {
    try {
      var o = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (o && (o.side === 'l' || o.side === 'r') && isFinite(o.yb)) {
        return { side: o.side, yb: Number(o.yb) };
      }
    } catch (e) { /* 忽略 */ }
    return { side: 'r', yb: 58 };   // = --sb-h(44) + 14，跟旧版 CSS 的落点一致
  }
  function savePos() {
    try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch (e) { /* 忽略 */ }
  }

  /** 把 pos 落到球上；也让抽屉知道该从哪边开。 */
  function applyPos() {
    if (!ball) return;
    var w = ball.offsetWidth || 50, h = ball.offsetHeight || 50;
    var vw = window.innerWidth, vh = window.innerHeight;
    var minYb = sbH() + 8;
    /* 抽屉开着时球要先横着躲开抽屉，那就别再让它骑在 dock 上：
       把最低落点抬到 dock 上沿再往上 8px。只在"抽屉开着"时抬，
       平时（球贴底、dock 右端给它留了 72px 通道）保持原样，不擅自改他的习惯位。 */
    var spOpen = drawerOpen();
    if (spOpen) minYb = Math.max(minYb, dockRise() + 8);
    var maxYb = Math.max(minYb, vh - h - 8);
    if (!isFinite(pos.yb)) pos.yb = minYb;
    /* 只夹"这一帧画在哪"，**不回写 pos.yb** —— 回写会把球永久挪走，
       关掉抽屉后它就再也回不到原位（用户拖好的落点说没就没）。 */
    var ybShow = Math.max(minYb, Math.min(maxYb, pos.yb));

    ball.style.right = 'auto';
    ball.style.bottom = 'auto';
    /* 抽屉开着时两边都要让：右边抽屉从右盖过来，from-left 抽屉从左盖过来
       （它左边距 = --rail-w，刚好压在球平时的位置上）。 */
    ball.style.left = (pos.side === 'l' ? (railW() + 10 + spOffset())
      : (vw - w - 10 - spOffset())) + 'px';
    ball.style.top = (vh - ybShow - h) + 'px';

    /* 球在左边时抽屉也从左边贴出来（贴着左栏右沿，不盖导航）——
       否则左边点球、右边冒抽屉，视线要横穿整个窗口。 */
    if (drawer) drawer.classList.toggle('from-left', pos.side === 'l');

    /* 球贴哪边，底部 dock 就从哪边缩回 48px（style.css 里 body[data-ball-side] 那条）。
       不这么做的话，球会正好骑在 dock 的玻璃条上 —— 真机实测 elementFromPoint
       命中的是 .dock 而不是球，点不动也拖不了。 */
    try { document.body.setAttribute('data-ball-side', pos.side); } catch (e) { /* 忽略 */ }
  }

  function onDown(e) {
    if (!ball) return;
    if (e.button != null && e.button !== 0) return;
    dragging = true; dragged = false;
    dragStart = {
      x: e.clientX, y: e.clientY,
      left: ball.offsetLeft, top: ball.offsetTop,
      w: ball.offsetWidth || 50, h: ball.offsetHeight || 50
    };
    try { ball.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    ball.classList.add('dragging');
  }

  function onMove(e) {
    if (!dragging || !dragStart) return;
    var dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
    if (!dragged && Math.abs(dx) + Math.abs(dy) < 5) return;   // 手抖不算拖
    dragged = true;
    var minL = railW() + 10;
    /* 抽屉从左边开时，球的可用左界要再往右让一整个抽屉 —— 否则松手 applyPos
       把它弹回去，手感变成"拽得住、一松就跳"。 */
    if (drawerOpen() && drawer && drawer.classList.contains('from-left')) minL += spOffset();
    var maxL = Math.max(minL, window.innerWidth - dragStart.w - 10 - spOffset());
    var minT = 8;
    var maxT = Math.max(minT, window.innerHeight - dragStart.h - sbH() - 8);
    /* 抽屉开着时别让球被拖到底部 dock 上（松手后 applyPos 会把它弹回去，
       拖的时候先卡住，手感才不"拽得住、一松就跳"）。 */
    if (drawerOpen()) {
      maxT = Math.max(minT, window.innerHeight - dragStart.h - (dockRise() + 8));
    }
    ball.style.left = Math.max(minL, Math.min(maxL, dragStart.left + dx)) + 'px';
    ball.style.top = Math.max(minT, Math.min(maxT, dragStart.top + dy)) + 'px';
    ball.style.right = 'auto';
    ball.style.bottom = 'auto';
    if (e.cancelable) e.preventDefault();
  }

  function onUp(e) {
    if (!dragging) return;
    dragging = false;
    try { ball.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    ball.classList.remove('dragging');
    if (!dragged) { dragStart = null; return; }   // 没真的拖 = 当普通点击
    var w = ball.offsetWidth || 50, h = ball.offsetHeight || 50;
    // 吸附：越过中线就换边，落点只会贴栏或贴窗
    pos.side = (ball.offsetLeft + w / 2) < window.innerWidth / 2 ? 'l' : 'r';
    pos.yb = window.innerHeight - (ball.offsetTop + h);
    savePos();
    applyPos();
    dragStart = null;
  }

  if (ball) {
    ball.addEventListener('pointerdown', onDown);
    ball.addEventListener('pointermove', onMove);
    ball.addEventListener('pointerup', onUp);
    ball.addEventListener('pointercancel', onUp);
  }
  window.addEventListener('resize', applyPos);
  /* 通用抽屉开/关时重新落点（ui-panel.js 会派发这个事件） */
  window.addEventListener('spdrawer:change', applyPos);
  applyPos();

  /** 空载态：球上无任务且队列无行时给球加 is-idle（CSS 据此安静退后）。 */
  function syncIdleBall() {
    if (!ball) return;
    var n = Number((qballNum && qballNum.textContent) || 0);
    var rows = document.querySelectorAll('.qitem').length;
    ball.classList.toggle('is-idle', n === 0 && rows === 0);
  }
  syncIdleBall();
  if (qballNum && typeof MutationObserver === 'function') {
    new MutationObserver(syncIdleBall).observe(qballNum, {
      childList: true, characterData: true, subtree: true
    });
  }
  window.addEventListener('mh:queueactive', syncIdleBall);
  window.addEventListener('mh:tabchange', syncIdleBall);

  if (ball) {
    ball.addEventListener('click', function () {
      if (dragged) { dragged = false; return; }   // 刚拖完，别顺手把抽屉打开
      if (isOpen()) closeDrawer(); else openDrawer(true);
    });
  }
  if (qClose) qClose.addEventListener('click', closeDrawer);


  // Esc 关闭：只认键名，不拦默认行为（别影响别处的 Esc）
  document.addEventListener('keydown', function (e) {
    if (!e) return;
    var k = e.key || e.keyCode;
    if (k === 'Escape' || k === 'Esc' || k === 27) {
      if (isOpen()) closeDrawer();
    }
  });

  // 点抽屉外面关（球和球的子节点不算外面 —— 那里由球自己的 click 切换）
  document.addEventListener('click', function (e) {
    if (!isOpen()) return;
    var t = e.target;
    if (!t) return;
    if (drawer && drawer.contains && drawer.contains(t)) return;
    if (ball && ball.contains && ball.contains(t)) return;
    /* 弹层里的点击不算「抽屉外面」：删除任务前会弹 #confirmBox（挂在 body 上的
       独立 .modal），点「确定」的事件会冒到 document —— 不拦的话抽屉在确认那
       一刻就被关掉，看起来像「删完自己关了」。右键菜单同理。 */
    if (t.closest && t.closest('.modal, #ctxMenu, #aniCtx')) return;
    closeDrawer();
  });

  /* ======================= 2. 「更多」= 右侧抽屉 =======================
 .10：原来是工具条下面一块下拉浮层（.options#moreOpts），三个按钮平铺。
     现在整块搬进通用抽屉 —— 上传页的所有"第二视图"从此长一个样。三个注意点：
       · 内容来自 <template id="tplMore">，模板内容不在文档树里，id 必须等克隆
         进抽屉之后再绑（就是 mountMore 干的事）；
       · 打开时 PANEL 会自己收起队列抽屉（同一时刻只开一个）；
       · 关闭来源有三种（收起按钮 / Esc / 点外部），所以按钮的 is-open 状态统一
         挂在 spdrawer:change 上复读，不在各点击处各写一遍。 */

  /* 抽屉里两条都只是"叫一声"：addAny 在 ui-generate.js、retryMissing 在 init.js，
     两个脚本都比本文件后加载，但这里只存函数引用、点击时才调，所以点的时候一定在。
     不写 typeof 守卫 —— 元素或函数丢了就该当场报错，而不是点了没反应。 */
  function mountMore(host) {
    host.querySelector('#pickAny').onclick = function () { addAny(); };
    host.querySelector('#retryMissing').onclick = function () { retryMissing(); };
    /* 顶栏三颗无字图标里的「连接自检 / 书库体检」在顶栏视觉隐藏，
       在这里以清晰中文文字行提供入口（仍转调原按钮，onclick 已绑好）。 */
    if (!host.querySelector('[data-moreextra="selfcheck"]')) {
      var grp = document.createElement('div');
      grp.className = 'spgroup';
      grp.innerHTML =
        '<div class="spgt">书库工具</div>'
        + '<button class="spitem" data-moreextra="selfcheck" data-tipsub type="button">'
        + '<b>连接自检（机器人 / 网络 / 取图）</b>'
        + '<span>五项一次跑完：机器人 · 频道 · 网络 · 取图 · 链接</span>'
        + '</button>'
        + '<button class="spitem" data-moreextra="health" data-tipsub type="button">'
        + '<b>书库体检与合集建议</b>'
        + '<span>离线只读：检查缺页、重复与可合并的合集</span>'
        + '</button>';
      host.appendChild(grp);
    }
    var sc = host.querySelector('[data-moreextra="selfcheck"]');
    if (sc) sc.onclick = function () {
      if (typeof PANEL !== 'undefined' && PANEL.close) PANEL.close();
      var b = document.getElementById('libSelfCheck');
      if (b) b.click();
    };
    var hb = host.querySelector('[data-moreextra="health"]');
    if (hb) hb.onclick = function () {
      if (typeof PANEL !== 'undefined' && PANEL.close) PANEL.close();
      var b = document.getElementById('libHealthBtn');
      if (b) b.click();
    };
  }

  function openMore() {
    if (typeof PANEL === 'undefined') return;
    var tpl = $('tplMore');
    PANEL.open('more', {
      title: '更多',
      badge: '',
      html: tpl ? tpl.innerHTML : '<p class="hint">（缺少模板 tplMore）</p>',
      onMount: mountMore,
    });
  }

  function syncMoreBtn() {
    var on = (typeof PANEL !== 'undefined') && PANEL.isOpen('more');
    if (!moreBtn) return;
    try { moreBtn.setAttribute('aria-expanded', on ? 'true' : 'false'); } catch (e) { /* 忽略 */ }
    try { moreBtn.classList.toggle('is-open', on); } catch (e) { /* 忽略 */ }
  }

  if (moreBtn) {
    moreBtn.addEventListener('click', function () {
      if (typeof PANEL === 'undefined') return;
      if (PANEL.isOpen('more')) PANEL.close(); else openMore();
    });
  }
  window.addEventListener('spdrawer:change', syncMoreBtn);
  syncMoreBtn();

  /* ======================= 3. 页签感知 ======================= */

 /*：上传页没了，兜底页改成漫画库 */
  if (document.body && !document.body.dataset.tab && typeof setTabAttr === 'function') {
    setTabAttr('lib');
  }

  // 事件委托，不拦冒泡 / 不 preventDefault：core.js 那条 nav 监听必须照常收到
  document.addEventListener('click', function (e) {
    var el = e.target;
    if (!el || !el.closest) return;
    var btn = el.closest('nav button[data-tab]');
    if (!btn || !btn.dataset) return;
    if (isOpen()) closeDrawer(); // 切页时抽屉收起来，别压在别的页签上
 /* .10：通用抽屉（自检 / 合集 / 更多 / 结果）同理 —— 它们都是 fixed 覆盖层，
       切到漫画还挂在那儿就成了"挡着看库"的一块玻璃。 */
    if (typeof PANEL !== 'undefined' && PANEL.isOpen()) PANEL.close();
  });

  /* 第 4 节（数字与环形进度镜像）已拆到 queue-ui/mirror.js，经共享上下文 C 挂回。 */
  var C = { $: $, drawer: drawer, qballNum: qballNum, qdCount: qdCount, qdEmpty: qdEmpty, qrArc: qrArc };
  Object.assign(C, window.MHQ_MIRROR(C));
  var ensureTick = C.ensureTick;
})();

/* end */
