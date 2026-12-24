/* ============================================================================
 通用右侧抽屉（.10）
   ----------------------------------------------------------------------------
   为什么要有这个文件：上传页原来有三套"从旁边冒出来"的东西 ——
     · 队列抽屉  .qdrawer   （悬浮球打开，有自己的 qd-head）
     · 合集抽屉  .setdrawer （会自己造 wrap + 遮罩 + × + 一排按钮）
     · 连接自检  #selfTest  （不是抽屉，是插在书单下面的一块 .panel，
                              位置在视口外、又被底部批量条压住 —— 
                              「不仅被悬浮条挡住，点击功能按钮居然无法直接看到」）
   「侧边栏在上传页至此已有至少三种，设计不统一，统统按照队列那版的做」。
   于是这个文件把"队列那版"抽成唯一实现：标题 + 说明 + 收起 · 下细分隔线 ·
   内容自己滚 · 从右侧滑出 · 点外部 / Esc 关闭。

   ⚠ 队列抽屉自己的 DOM **一个字都不动**：`#queueBox` 的 display 是 core.js /
     ui-queue.js 在写，把它的节点搬进这里必然踩到"轮询重渲染把抽屉内容清空"。
     它只是继续用 .qdrawer 这套样式 —— 样式就是"那版"，共用样式即共用设计。
   ⚠ 同一时刻只开一个：open() 会顺手把队列抽屉收起来，反之点球时这里也会被
     外部点击关掉（球不在抽屉里）。

   用法：
     PANEL.open('selftest', { title:'连接自检', badge:'检查中…', html:'…' })
     PANEL.open('set:xx',   { title:'某合集', badge:'4 卷', html:'…', onMount: fn })
     PANEL.open('result',   { title:'生成结果', node: $('result') })   ← 直接把既有节点搬进来
     PANEL.setBody(html) / PANEL.setBadge(text) / PANEL.close('selftest')
   ============================================================================ */
'use strict';

var PANEL = (function () {
  var wrap = null, bodyEl = null, titleEl = null, badgeEl = null, closeBtn = null, scrim = null;
  var cur = '';                 // 当前面板 id（'' = 关着）
  var curOpts = null;
  var openedAt = 0;             // 打开时刻：挡掉"触发按钮那一下点击"被当成点外部

  /* 被搬进抽屉的既有节点（#result 这类）。关闭时要原样还回去，
     否则下次再打开就是"节点在抽屉里、但父节点已经换人"的幽灵。 */
  var parked = null;            // { node, parent, next }

  /** 底部批量条（dock）的上沿；没有就返回 0。
   *
   *  底部批量条有 #libBatchActs（漫画库）、#aniBatchActs（动画库）、#onBatchActs（在线收藏）。
      哪个在屏幕上算哪个 —— 用 getComputedStyle 判可见性，
   *  因为它俩的显隐一头是 hidden 属性、一头是 display:none（页签隔离），
   *  单看 hidden 会漏。 */
  function dockTop() {
    var sel = ['#libBatchActs', '#aniBatchActs', '#onBatchActs'];
    var top = 0;
    for (var i = 0; i < sel.length; i++) {
      var el = document.querySelector(sel[i]);
      if (!el) continue;
      var cs = null;
      try { cs = window.getComputedStyle(el); } catch (e) { cs = null; }
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) continue;
      if (el.hidden || el.classList.contains('dock-leaving')) continue;
      var r = el.getBoundingClientRect();
      if (r.height < 4 || r.bottom < 0) continue;
      if (!top || r.top < top) top = r.top;
    }
    return top;
  }

 /** 抽屉与底部批量条怎么共存（.8， 定案 D 方案）
   *
   *  历史：以前是"抽屉满高压到 dock 上 → 把 dock 右缩 448px"，结果按钮挤成两行、
   *  窄窗口点不着。「侧边栏毕竟能下拉，悬浮条不好改」——
   *  所以反过来：**抽屉在竖直方向让位**（底边停在 dock 上沿 + 8px），
   *  并把宽度写成 CSS 变量 --dock-rise，dock 一个按钮都不收。
   *
   *  data-spopen 的语义也跟着简化成"右边有一块被抽屉占着"，只用来让悬浮球
   *  横向躲开 300px —— 它不再触发任何"dock 缩宽"的规则（那条已删）。
   */
  function syncBottomLock() {
    var open = !!document.querySelector('.qdrawer.open');
    var t = dockTop();
    var rise = t > 0 ? Math.max(0, Math.round(window.innerHeight - t + 8)) : 0;
    try { document.body.style.setProperty('--dock-rise', rise + 'px'); } catch (e) { /* 忽略 */ }
    var prev = document.body.getAttribute('data-spopen') || '';
    var now = open ? '1' : '';
    if (open) document.body.setAttribute('data-spopen', '1');
    else document.body.removeAttribute('data-spopen');
    /* 状态真变了才通知：悬浮球的落点跟着这个属性走（queue-ui.js 的 spOffset）。
       rise 变了也要通知 —— 球的最低落点同样按 dock 上沿算（切页签时两条 dock
       高度不一样，不重算它就会压在高度较小的那条上）。 */
    if (now !== prev || rise !== _lastRise) {
      _lastRise = rise;
      try { window.dispatchEvent(new Event('spdrawer:change')); } catch (e) { /* 忽略 */ }
    }
  }
  var _lastRise = -1;

  function watchSize(el) {
    if (!el || typeof ResizeObserver === 'undefined') return;
    try {
      new ResizeObserver(function () { syncBottomLock(); }).observe(el);
    } catch (e) { /* 老 Chromium 忽略 */ }
  }

  function build() {
    if (wrap) return;
    wrap = document.createElement('div');
    wrap.className = 'qdrawer spdrawer';
    wrap.id = 'spdrawer';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.innerHTML =
      '<div class="qdrawer-in">'
      + '<div class="qd-head">'
      + '<b id="spTitle"></b>'
      + '<span class="muted" id="spBadge"></span>'
      + '<span class="sp"></span>'
      + ICON.btn('close', '收起', 'id="spClose"')
      + '</div>'
      + '<div class="spbody" id="spBody"></div>'
      + '</div>';
    document.body.appendChild(wrap);
    scrim = document.createElement('div');
    scrim.className = 'sp-scrim';
    scrim.addEventListener('click', function () { close(); });
    document.body.appendChild(scrim);
    titleEl = wrap.querySelector('#spTitle');
    badgeEl = wrap.querySelector('#spBadge');
    bodyEl = wrap.querySelector('#spBody');
    closeBtn = wrap.querySelector('#spClose');
    closeBtn.onclick = function () { close(); };
    /* 高度是 auto：内容一多一少都会变，跟着重新判断要不要让位 */
    watchSize(wrap.querySelector('.qdrawer-in'));
    watchSize(document.querySelector('#qdrawer .qdrawer-in'));

    document.addEventListener('keydown', function (e) {
      if (!isOpen()) return;
      var k = e.key || e.keyCode;
      if (k === 'Escape' || k === 'Esc' || k === 27) {
        /* 上面还压着一层模态（选文件夹 / 确认框 / 取色器 / 导入）时，Esc 归那一层管：
           这里抢着关抽屉，界面看到的就是"按一下关的是下面那层"，再按一下才关弹层
           （2026-10-29 的原话：「按 esc 键更是先令侧边栏关闭，再关闭图种所示界面」）。 */
        if (modalOpen()) return;
        e.stopPropagation();
        close();
      }
    }, true);

    /* 点抽屉外面关。⚠ 不能用 mousedown：点 ⋯ 的 click 会先冒泡到这里、
       把刚打开的面板又关掉。这里用 click + 时间戳守卫，语义更清楚。
       ⚠ 不要排除悬浮球 / 队列抽屉：点球就是要看队列，此时通用抽屉必须让位
         （PANEL.open 那边也会主动关队列，两个方向都得通）。
       ⚠ 模态层不算"外面"：从面板里点「换…」叫出选文件夹，那个弹层挂在 body 上，
         点它里面任何一处（包括「取消」）都会被当成点外部 → 面板当场消失
         （2026-10-29：「点击取消后…原有的下载侧边栏不见了」）。 */
    document.addEventListener('click', function (e) {
      if (!isOpen()) return;
      if (Date.now() - openedAt < 80) return;
      var t = e.target;
      if (!t) return;
      if (wrap.contains(t)) return;
      if (modalOpen()) return;
      if (t.closest && t.closest('.modal')) return;
      close();
    });
  }

  /** 有没有压在抽屉上面的模态层（它们的显隐靠 hidden 属性）。 */
  function modalOpen() {
    var list = document.querySelectorAll('.modal');
    for (var i = 0; i < list.length; i++) {
      if (!list[i].hidden) return true;
    }
    return false;
  }

  function isOpen(id) {
    if (!cur) return false;
    return id ? cur === id : true;
  }

  function unpark() {
    if (!parked) return;
    var p = parked;
    parked = null;
    try {
      if (p.parent) {
        if (p.next && p.next.parentNode === p.parent) p.parent.insertBefore(p.node, p.next);
        else p.parent.appendChild(p.node);
      }
      /* 这几种节点本来就是"按需出现"，还回去后一律藏起来。
         下次要显示时调用方自己会写 display（renderResult 那套逻辑没改）。 */
      p.node.style.display = 'none';
    } catch (e) { /* 节点可能已经被移走，忽略 */ }
  }

  function setHead(title, badge) {
    if (titleEl) titleEl.textContent = title || '';
    if (badgeEl) badgeEl.textContent = badge || '';
  }

  function clearBody() {
    if (!bodyEl) return;
    unpark();
    bodyEl.innerHTML = '';
  }

  /**
   * @param {string} id    面板标识（同 id 再开 = 原地换内容，不重放滑出动画）
   * @param {object} opts  { title, badge, html, node, onMount, force }
   */
  function open(id, opts) {
    build();
    opts = opts || {};
    var same = (cur === id) && !opts.force;
    var wasOpen = isOpen();

    /* 同一时刻只开一个：队列抽屉正开着就先收起来（它是另一套 DOM，但必须让位） */
    if (typeof window.closeDrawer === 'function') {
      try { window.closeDrawer(); } catch (e) { /* 忽略 */ }
    }

    clearBody();
    cur = id || 'panel';
    curOpts = opts;
    setHead(opts.title, opts.badge);

    if (opts.node) {
      parked = { node: opts.node, parent: opts.node.parentNode, next: opts.node.nextSibling };
      opts.node.style.display = 'block';
      bodyEl.appendChild(opts.node);
    } else {
      bodyEl.innerHTML = opts.html || '';
    }

    if (typeof opts.onMount === 'function') {
      try { opts.onMount(bodyEl); } catch (e) { /* 单个面板挂载失败不该拖死整个抽屉 */ }
    }
    /* 抽屉已开着又切到另一类面板：只让主体区轻入场，抽屉外框不重放滑出。 */
    if (wasOpen && !same && window.ANIM && ANIM.paneIn) {
      ANIM.paneIn(bodyEl, { axis: 'y', dir: 1, dist: 4, ms: 140, from: .75 });
    }

    wrap.setAttribute('aria-hidden', 'false');
    if (!same) {
      /* 先量一次高度再加 open，避免"从 0 宽滑出"那一下被内容撑出跳动 */
      void wrap.offsetWidth;
    }
    wrap.classList.add('open');
    if (scrim) scrim.classList.add('on');
    openedAt = Date.now();
    syncBottomLock();
    requestAnimationFrame(syncBottomLock);
    setTimeout(syncBottomLock, 360);   // 宽度动画 300ms 跑完再量一次
    /* 让悬浮球重新算落点：抽屉占了右边 372px，球要往里缩 */
    try { window.dispatchEvent(new Event('spdrawer:change')); } catch (e) { /* 忽略 */ }
  }

  /** 只换内容，不动标题 / 不重放动画（自检"正在检查"→出结果就靠它） */
  function setBody(html, mountFn) {
    if (!isOpen()) return;
    clearBody();
    bodyEl.innerHTML = html || '';
    if (typeof mountFn === 'function') {
      try { mountFn(bodyEl); } catch (e) { /* 忽略 */ }
    }
  }

  function setBadge(text) {
    if (badgeEl) badgeEl.textContent = text || '';
  }

  function close(id) {
    if (!isOpen(id)) return;
    clearBody();
    cur = '';
    curOpts = null;
    if (wrap) {
      wrap.classList.remove('open');
      wrap.setAttribute('aria-hidden', 'true');
    }
    if (scrim) scrim.classList.remove('on');
    syncBottomLock();
    try { window.dispatchEvent(new Event('spdrawer:change')); } catch (e) { /* 忽略 */ }
  }

  function toggle(id, opts) {
    if (isOpen(id)) close(); else open(id, opts);
  }

  if (typeof window !== 'undefined') {
    window.syncDrawerLock = syncBottomLock;
    window.addEventListener('resize', syncBottomLock);
  }
  /* 模块加载时先观察队列抽屉：它不经过 build()，没人 observe 就永远量不到 */
  if (typeof document !== 'undefined') {
    var _q = document.querySelector('#qdrawer .qdrawer-in');
    if (_q) watchSize(_q);
  }

  return {
    open: open, close: close, toggle: toggle, syncBottomLock: syncBottomLock,
    setBody: setBody, setBadge: setBadge, isOpen: isOpen,
    get id() { return cur; }
  };
})();
