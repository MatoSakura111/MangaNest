/* ============================================================================
   通用右侧抽屉 PANEL（.spdrawer / .spdrawer-in）
   标题 + 收起 · 内容滚动 · 右侧滑出 · 点外部 / Esc 关闭；底部避让走 --dock-rise。
   下载与上传任务统一在独立一级页 #tab-dl，不复用本抽屉 DOM。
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

  /* 退场清理：关闭时把内容留到滑出（transform）结束再清。
     closeGen 令牌防止"关闭 → 秒开"时那次延迟清理误清新内容。 */
  var closeGen = 0, closeTimer = null, closeTranHandler = null;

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

  /* 抽屉在竖直方向让位到底部批量条上沿 + 8px，--dock-rise 供抽屉高度避让。 */
  function syncBottomLock() {
    var open = isOpen();
    var t = dockTop();
    var rise = t > 0 ? Math.max(0, Math.round(window.innerHeight - t + 8)) : 0;
    try { document.body.style.setProperty('--dock-rise', rise + 'px'); } catch (e) { /* 忽略 */ }
    var prev = document.body.getAttribute('data-spopen') || '';
    var now = open ? '1' : '';
    if (open) document.body.setAttribute('data-spopen', '1');
    else document.body.removeAttribute('data-spopen');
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
    wrap.className = 'spdrawer';
    wrap.id = 'spdrawer';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-hidden', 'true');
    wrap.innerHTML =
      '<div class="spdrawer-in">'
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
    watchSize(wrap.querySelector('.spdrawer-in'));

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

    /* 点外部关（时间戳守卫防触发按钮那一击）：模态层与抽屉内部不算外面。 */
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

  function runMount(fn) {
    if (typeof fn !== 'function') return;
    try { fn(bodyEl); } catch (e) { /* 忽略 */ }
  }

  /* 清掉上一次未完成的退场清理（兜底定时器 + transitionend 监听）。 */
  function clearClosePending() {
    if (closeTimer) { try { clearTimeout(closeTimer); } catch (e) { /* 忽略 */ } closeTimer = null; }
    if (closeTranHandler && wrap) { try { wrap.removeEventListener('transitionend', closeTranHandler); } catch (e) { /* 忽略 */ } }
    closeTranHandler = null;
  }

  /**
   * @param {string} id    面板标识（同 id 再开 = 原地换内容，不重放滑出动画）
   * @param {object} opts  { title, badge, html, node, onMount, force }
   */
  function open(id, opts) {
    build();
    opts = opts || {};
    closeGen++;            // 令未完成的退场清理令牌失效，防止误清即将渲染的新内容
    clearClosePending();
    var same = (cur === id) && !opts.force;
    var wasOpen = isOpen();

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

    runMount(opts.onMount);
    /* 抽屉已开着又切到另一类面板：只让主体区轻入场，抽屉外框不重放滑出。 */
    if (wasOpen && !same && window.ANIM && ANIM.paneIn) {
      ANIM.paneIn(bodyEl, { axis: 'y', dir: 1 });
    }

    wrap.setAttribute('aria-hidden', 'false');
    /* 冷开（wasOpen=false）时节点可能刚 build 出来，先强制结算一次闭态样式，
       否则同一同步任务内直接加 .open 会让浏览器首次计算样式就没有闭态旧值、过渡不触发。
       纯 transform 开合：滑出中途重开（wasOpen=true）从当前插值位置顺滑折返，不强制回流。 */
    if (!wasOpen) void wrap.offsetWidth;
    wrap.classList.add('open');
    if (scrim) scrim.classList.add('on');
    /* 焦点契约：冷开时把焦点落到抽屉内首个真实控件（关闭钮），关闭时回焦触发按钮。 */
    if (!wasOpen && window.MHFOCUS) window.MHFOCUS.enter(wrap, closeBtn);
    openedAt = Date.now();
    syncBottomLock();
    requestAnimationFrame(syncBottomLock);
    setTimeout(syncBottomLock, 360);   // 滑入 280ms 跑完再量一次
    /* 抽屉宽度/开关状态变化：通知角标与外部联动刷新 */
    try { window.dispatchEvent(new Event('spdrawer:change')); } catch (e) { /* 忽略 */ }
  }

  /** 只换内容，不动标题 / 不重放动画（自检"正在检查"→出结果就靠它） */
  function setBody(html, mountFn) {
    if (!isOpen()) return;
    clearBody();
    bodyEl.innerHTML = html || '';
    runMount(mountFn);
  }

  function setBadge(text) {
    if (badgeEl) badgeEl.textContent = text || '';
  }

  function close(id) {
    if (!isOpen(id)) return;
    cur = '';
    curOpts = null;
    if (wrap) {
      wrap.classList.remove('open');
      wrap.setAttribute('aria-hidden', 'true');
    }
    if (window.MHFOCUS) window.MHFOCUS.leave(wrap);
    if (scrim) scrim.classList.remove('on');
    syncBottomLock();

    /* 退场播完才清内容：令牌 + transitionend / ~220ms 兜底，谁先到谁执行；
       期间若重新 open()，令牌失效 + 挂起清理被清掉，绝不误清新内容。 */
    var gen = ++closeGen;
    clearClosePending();
    var reduced = false;
    try { reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { reduced = false; }
    var finalize = function () {
      if (gen !== closeGen) return;   // 令牌已过期（期间又开过）
      if (isOpen()) return;           // 已重新打开
      clearClosePending();
      clearBody();
    };
    if (reduced || !wrap) {
      finalize();
    } else {
      closeTranHandler = function (ev) {
        if (!ev || ev.target !== wrap || ev.propertyName !== 'transform') return;
        finalize();
      };
      wrap.addEventListener('transitionend', closeTranHandler);
      closeTimer = setTimeout(function () { finalize(); }, 220);
    }
    try { window.dispatchEvent(new Event('spdrawer:change')); } catch (e) { /* 忽略 */ }
  }

  function toggle(id, opts) {
    if (isOpen(id)) close(); else open(id, opts);
  }

  if (typeof window !== 'undefined') {
    window.syncDrawerLock = syncBottomLock;
    window.addEventListener('resize', syncBottomLock);
  }

  return {
    open: open, close: close, toggle: toggle, syncBottomLock: syncBottomLock,
    setBody: setBody, setBadge: setBadge, isOpen: isOpen,
    get id() { return cur; }
  };
})();
