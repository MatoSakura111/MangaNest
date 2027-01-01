'use strict';

/* ============================================================================
 动效—— 一套统一的"进出场"，别再各写一套
   ----------------------------------------------------------------------------
   「很多地方也没有动画，我搞动画的基本思维大概是越小的地方动画的
   曲线越快越不显眼（但是要有），越大的地方越是明显（比如切换上传页等五个界面，
   目前效果很好不用改）你自己看看哪些交互点没有做到，注意，很多 esc 的位置你肯定
   会漏掉动画效果。」

   口径（CSS 那边是同一套 keyframes，曲线统一 var(--ease-out) = easeOutQuint 无超调）：
     · 微（按钮/图标按压）     0s 切 --press-bg 底色、零位移；hover 只换色 120ms
     · 小（右键菜单）          120ms scale(.965) 淡入 / 120ms scale(.975) 淡出
     · 中（弹窗/确认框）       180ms 进 translateY(12px)+scale(.975) / 120ms 出 translateY(8px)
     · 大（主页面/详情子页）   方向性空间滑入（主页面 34~40px 级，.page 浮入 16px），时长 240~280ms
     · 列表（错峰入场）        armList+listIn 前 30 项 16ms 轻错峰 + 12px 浮起，单项 250ms，延迟封顶 160ms
   ⚠ 所有"关掉一层"的地方统一走这里：Esc / 取消 / 点外面 / 选完都算。
     直接 removeChild 或 hidden=true 就是硬切 —— 明确要求会漏的就是那些 Esc。
   ============================================================================ */
var MHMOTION = (function () {
  var reduce = false;
  try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
  catch (e) { reduce = false; }   // 老 WebView 没有 matchMedia：按"要动画"处理

  /** 动态弹层（createElement 出来的 .modal）：先播退场，再摘节点。
   *  菜单与模态框统一走 CSS keyframes + 状态类幂等切换（与 .dock 同原理），
   *  已打开时重复 enter/showMenu 不重播。 */
  function leave(el, done) {
    if (!el || !el.parentNode) { if (done) done(); return; }
    var drop = function () {
      if (el.parentNode) el.parentNode.removeChild(el);
      if (done) done();
    };
    if (reduce || !window.ANIM || !ANIM.modalOut) { drop(); return; }
    ANIM.modalOut(el, drop);
  }

  /** 静态弹层（#confirmBox 这种 hidden 切换的）：退场完再 hidden=true。
   *  用 __hideTok 记一代：这 130ms 里如果又被打开（enter 会 +1），就别关。 */
  function hide(el, done) {
    if (!el || el.hidden) { if (done) done(); return; }
    var tok = (el.__hideTok = (el.__hideTok || 0) + 1);
    var put = function () {
      if (el.__hideTok !== tok) { if (done) done(); return; }
      el.hidden = true;
      if (done) done();
    };
    if (reduce || !window.ANIM || !ANIM.modalOut) { put(); return; }
    ANIM.modalOut(el, put);
  }

  /** 打开静态弹层：幂等（已开不重播，退场中立即恢复）。 */
  function enter(el) {
    if (!el) return;
    el.__hideTok = (el.__hideTok || 0) + 1;
    el.hidden = false;
    if (window.ANIM && ANIM.modalIn) ANIM.modalIn(el);
  }

  /* 右键菜单：120ms 进 / 90ms 出（小件，比弹层快一档） */
  function showMenu(el) {
    if (!el) return;
    if (window.ANIM && ANIM.menuIn) { ANIM.menuIn(el); return; }
    el.classList.add('show');
  }
  function hideMenu(el) {
    if (!el) return;
    /* 外部主动关闭（Esc / 点外部 / 切页）时取消排队中的「先关后开」，不许稍后自己又弹出来 */
    if (!el.__ctxInnerClose) {
      el.__ctxPending = null;
      el.__afterMenuClose = null;
    }
    if (!el.classList.contains('show') && !el.classList.contains('mh-menu-leave')) return;
    if (window.ANIM && ANIM.menuOut) { ANIM.menuOut(el); return; }
    el.classList.remove('show');
  }

  function drainMenuSwitch(el) {
    var p = el.__ctxPending;
    el.__ctxPending = null;
    if (!p || !p.openFn) return;
    el.__ctxKey = p.key;
    el.__ctxCloseFn = p.closeFn || null;
    p.openFn();
  }

  /* 右键菜单目标请求协调器（限定范围：只协调 .ctxmenu 瞬态菜单）：
     - 同一目标已开着（同 key）再右键：toggle 关闭（自然淡出）；
     - 换到不同目标（不同 key）：旧菜单保持旧内容先自然淡出收掉，收完再渲染并打开新目标（严格先关后开）；
     - 淡出途中连点 A→B→C：只保留最新目标 C，旧菜单收完只开 C；
     - 淡出途中外部关闭（Esc / 点外部）：__ctxPending 被 hideMenu 清掉，绝不会延迟弹回。 */
  function menuRequest(el, key, openFn, closeFn) {
    if (!el || !openFn) return;
    key = String(key == null ? '' : key);
    var doClose = closeFn || function () { hideMenu(el); };
    var innerClose = function (customCloseFn) {
      el.__ctxInnerClose = true;
      try { (customCloseFn || doClose)(); } catch (e) { }
      el.__ctxInnerClose = false;
      if (el.classList.contains('show') && !el.classList.contains('mh-menu-leave')) {
        el.__ctxInnerClose = true;
        try { hideMenu(el); } finally { el.__ctxInnerClose = false; }
      }
    };
    var shown = el.classList.contains('show');
    var leaving = el.classList.contains('mh-menu-leave');
    /* 关旧菜单必须用「开旧菜单那一方」自己的 closeFn（各清各的 Esc 栈与状态变量），且带内部关闭保护 */
    var closeActive = function () { innerClose(el.__ctxCloseFn); };

    if (shown && !leaving && el.__ctxKey === key) {
      el.__ctxPending = null;
      el.__afterMenuClose = null;
      el.__ctxSeq = (el.__ctxSeq || 0) + 1;
      closeActive();
      return 'closed';
    }
    if (leaving) {
      if (el.__ctxKey === key) return 'closing';
      el.__ctxPending = { key: key, openFn: openFn, closeFn: closeFn || null };
      if (!el.__afterMenuClose) el.__afterMenuClose = function () { drainMenuSwitch(el); };
      return 'queued';
    }
    if (shown) {
      el.__ctxSeq = (el.__ctxSeq || 0) + 1;
      el.__ctxPending = { key: key, openFn: openFn, closeFn: closeFn || null };
      el.__afterMenuClose = function () { drainMenuSwitch(el); };
      closeActive();
      return 'switching';
    }
    el.__ctxSeq = (el.__ctxSeq || 0) + 1;
    el.__ctxPending = null;
    el.__afterMenuClose = null;
    el.__ctxKey = key;
    el.__ctxCloseFn = closeFn || null;
    openFn();
    return 'opened';
  }

  return { leave: leave, hide: hide, enter: enter,
           showMenu: showMenu, hideMenu: hideMenu, menuRequest: menuRequest, reduce: reduce };
})();

/* 右键菜单边界（只管 .ctxmenu 瞬态菜单，不碰阅读器/播放器）：
   1) 右键点在已打开菜单内部：阻止浏览器原生菜单弹出，菜单保持打开不关；
   2) 右键点在非菜单目标的空白处：把打开着的 .ctxmenu 菜单自然收起（卡片已处理并 preventDefault 的不插手）。 */
(function () {
  document.addEventListener('contextmenu', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('.ctxmenu')) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (ev.defaultPrevented) return;
    Array.prototype.forEach.call(document.querySelectorAll('.ctxmenu.show'), function (m) {
      if (window.MHMOTION) window.MHMOTION.hideMenu(m);
    });
  });
})();

/* 全站唯一 Esc 与模态历史栈分发器：
   所有弹层/页面栈统一经 MHESC.push(fn, opts) 注册，window 捕获阶段按后进先出
   一次只关最顶层；带 history:true 的弹层在打开时 pushState、关闭时成对 history.back()，
   避免历史栈泄漏幽灵条目。 */
window.MHESC = (function () {
  var stack = [];
  var nextId = 1;
  var suppressPop = 0;
  var backDelegate = null;

  function delegateOwnsHistory() {
    return !!(backDelegate && typeof backDelegate.ownsHistory === 'function' && backDelegate.ownsHistory());
  }

  function syncRouter() {
    try {
      if (window.MHROUTER && typeof window.MHROUTER.sync === 'function') window.MHROUTER.sync();
    } catch (e) { }
  }

  function push(fn, opts) {
    opts = opts || {};
    var id = nextId++;
    var removed = false;
    var entry = {
      id: id,
      fn: fn,
      modal: !!opts.modal,
      page: !!opts.page,
      /* dismiss：长按首页静默清栈时用（直接关页，不走带停靠播放器分层的返回 fn）。 */
      dismiss: typeof opts.dismiss === 'function' ? opts.dismiss : null,
      el: opts.el || null,
      tab: opts.tab !== undefined && opts.tab !== null ? String(opts.tab)
        : ((document.body && document.body.dataset && document.body.dataset.tab) || ''),
      hasHistory: false
    };
    function pop() {
      if (removed) return;
      removed = true;
      var i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
      if (entry.hasHistory) {
        entry.hasHistory = false;
        try {
          if (window.history && history.state && history.state.__mhModal === id) {
            suppressPop++;
            history.back();
          }
        } catch (e) { }
      }
      if (delegateOwnsHistory() && typeof backDelegate.onPop === 'function') {
        try { backDelegate.onPop(entry); } catch (e) { }
      }
      syncRouter();
    }
    entry.pop = pop;
    var delegated = delegateOwnsHistory();
    if (!delegated && opts.history && window.history && typeof window.history.pushState === 'function') {
      try {
        window.history.pushState({ __mhModal: id }, '', location.pathname);
        entry.hasHistory = true;
      } catch (e) { }
    }
    stack.push(entry);
    if (delegated && typeof backDelegate.onPush === 'function') {
      try { backDelegate.onPush(entry); } catch (e) { }
    }
    syncRouter();
    return pop;
  }

  function onActiveTab(it, tab) {
    var t = (tab !== undefined && tab !== null && tab !== '')
      ? String(tab)
      : ((document.body && document.body.dataset && document.body.dataset.tab) || '');
    return !it.tab || !t || it.tab === t;
  }

  function findLast(pred, tab) {
    for (var i = stack.length - 1; i >= 0; i--) {
      if (onActiveTab(stack[i], tab) && pred(stack[i])) return stack[i];
    }
    return null;
  }

  function hasSubpage(tab) {
    return !!findLast(function (it) { return it.page; }, tab);
  }

  function pageElements(tab) {
    var out = [];
    for (var i = 0; i < stack.length; i++) {
      var it = stack[i];
      if (it.page && onActiveTab(it, tab)) out.push(it.el || null);
    }
    return out;
  }

  function popModal(tab) {
    var top = findLast(function (it) { return it.modal; }, tab);
    if (!top) return false;
    top.fn();
    return true;
  }

  function popPage(tab) {
    var top = findLast(function (it) { return it.page; }, tab);
    if (!top) return false;
    top.fn();
    return true;
  }

  function popTop(tab) {
    var topModal = findLast(function (it) { return it.modal; }, tab);
    if (topModal) {
      topModal.fn();
      return true;
    }
    var top = findLast(function () { return true; }, tab);
    if (top) { top.fn(); return true; }
    return false;
  }

  /** 长按首页静默清空当前标签：先弹层，再整叠子页（优先 dismiss，不产生撤回条），
   *  最后兜底清理残留的临时入口（下拉 / 选择模式 / 在线面板），不碰其它标签。 */
  function clearTab(tab) {
    var t = (tab !== undefined && tab !== null && tab !== '')
      ? String(tab)
      : ((document.body && document.body.dataset && document.body.dataset.tab) || '');
    var count = 0;
    for (var g1 = 0; g1 < 128; g1++) {
      var m = findLast(function (it) { return it.modal; }, t);
      if (!m) break;
      count++;
      try { m.fn(); } catch (e) { }
      if (stack.indexOf(m) >= 0) { try { m.pop(); } catch (e) { } }
    }
    for (var g2 = 0; g2 < 128; g2++) {
      var p = findLast(function (it) { return it.page; }, t);
      if (!p) break;
      count++;
      var run = p.dismiss || p.fn;
      try { if (typeof run === 'function') run(); } catch (e) { }
      if (stack.indexOf(p) >= 0) { try { p.pop(); } catch (e) { } }
    }
    for (var g3 = 0; g3 < 128; g3++) {
      var r = findLast(function () { return true; }, t);
      if (!r) break;
      count++;
      try { if (typeof r.fn === 'function') r.fn(); } catch (e) { }
      if (stack.indexOf(r) >= 0) { try { r.pop(); } catch (e) { } }
    }
    syncRouter();
    return count;
  }

  /** 返回动作唯一实现：Esc 与 MHROUTER.back 共用。
   *  优先级：真弹层 → 导入框 → 移动端层 → 右键菜单 → 播放器（小窗且当前标签有子页时让位给子页）→ 当前标签栈顶。 */
  function backAction(tab) {
    var topModal = findLast(function (it) { return it.modal; }, tab);
    if (topModal) {
      topModal.fn();
      return true;
    }
    var imp = document.getElementById('importBox');
    if (imp && !imp.hidden) {
      MHMOTION.hide(imp);
      if (window.MHFOCUS) window.MHFOCUS.leave(imp);
      return true;
    }
    if (window.MHWEB && window.MHWEB.mobile
        && typeof window.MHWEB.mobile.isMobile === 'function'
        && window.MHWEB.mobile.isMobile()
        && typeof window.MHWEB.mobile.popLayer === 'function'
        && window.MHWEB.mobile.popLayer()) {
      return true;
    }
    var menu = document.getElementById('ctxMenu');
    if (menu && menu.classList.contains('show')) {
      MHMOTION.hideMenu(menu);
      return true;
    }
    var pl = window.MHPLAYER;
    var mini = !!(pl && typeof pl.isMini === 'function' && pl.isMini());
    var plOpen = !!(pl && pl.isOpen && pl.isOpen());
    /* 播放器自己压着的更上层（右键菜单/连播卡/抽屉/全屏）：Esc 弹层优先先收它。 */
    var plLayer = plOpen && typeof pl.hasLayer === 'function' && pl.hasLayer();
    /* 非小窗：若当前标签栈顶停靠在该页（详情/标签/选择模式等），Esc 先退当前标签栈顶，
       不直接关掉整个播放器；无 isDockedIn（旧桩）或未停靠时仍走播放器优先。 */
    if (plOpen && !mini) {
      if (typeof pl.isDockedIn === 'function') {
        var curTop = findLast(function () { return true; }, tab);
        if (curTop && !curTop.page) {
          curTop.fn();
          return true;
        }
        if (curTop && curTop.page && curTop.el && pl.isDockedIn(curTop.el)) {
          curTop.fn();
          return true;
        }
      }
      if (pl.escape) pl.escape();
      return true;
    }
    /* 小窗激活：Esc 绝不直接关小窗 / 停播放（关小窗只能走小窗上的关闭按钮等显式操作）。
       只有播放器真的压着更上层弹层时才让 pl.escape() 收那一层；其余情况放行给下方
       页面栈退子页，或干脆不处理（返回 false，Esc 对仅仅可见的小窗零副作用）。 */
    if (plOpen && mini && plLayer) {
      if (pl.escape) pl.escape();
      return true;
    }
    var top = findLast(function () { return true; }, tab);
    if (top) {
      top.fn();
      return true;
    }
    if (plOpen && !mini) {
      if (pl.escape) pl.escape();
      return true;
    }
    return false;
  }

  function isEditableTarget(el) {
    if (!el) return false;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable === true) return true;
    var role = el.getAttribute ? el.getAttribute('role') : null;
    return !!(role && String(role).toLowerCase() === 'textbox');
  }

  function dispatchEsc(ev) {
    if (ev && ev.isComposing) return false;
    var ae = document && document.activeElement;
    /* 焦点在弹层内输入/选择控件时：若当前标签最上层是真弹层，先把 Esc 交给弹层关闭，
       不被全局输入焦点守卫吞掉；普通页面输入框内仍放行原生 Esc（不弹页面栈）。 */
    if (isEditableTarget(ae) && !findLast(function (it) { return it.modal; })) return false;
    if (!backAction()) return false;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    return true;
  }

  window.addEventListener('keydown', function (ev) {
    var k = ev.key;
    if (k !== 'Escape' && k !== 'Esc' && k !== 27) return;
    if (ev.defaultPrevented) return;
    dispatchEsc(ev);
  }, true);

  window.addEventListener('popstate', function () {
    if (delegateOwnsHistory()) return;
    if (suppressPop > 0) {
      suppressPop--;
      return;
    }
    var topHist = findLast(function (it) { return it.hasHistory; });
    if (!topHist) return;
    topHist.hasHistory = false;
    topHist.fn();
  });

  return {
    push: push,
    size: function () { return stack.length; },
    hasModal: function (tab) { return !!findLast(function (it) { return it.modal; }, tab); },
    hasPage: function (tab) { return !!findLast(function (it) { return it.page; }, tab); },
    hasSubpage: hasSubpage,
    pageElements: pageElements,
    popModal: popModal,
    popPage: popPage,
    popTop: popTop,
    clearTab: clearTab,
    back: function (tab) { return backAction(tab); },
    setBackDelegate: function (d) { backDelegate = d || null; }
  };
})();

var _shortcutEscPop = null;
function _mhShortcutScope() {
  var pl = window.MHPLAYER;
  if (pl && typeof pl.isOpen === 'function' && pl.isOpen()) return 'player';
  if (typeof readerState !== 'undefined' && readerState && readerState.open) return 'reader';
  var rl = document.getElementById('readerLayer');
  if (rl && !rl.hidden && rl.style.display === 'flex'
      && (typeof readerState === 'undefined' || !readerState)) return 'reader';
  return 'lib';
}
function _mhCloseShortcuts() {
  var m = document.getElementById('shortcutModal');
  if (_shortcutEscPop) { _shortcutEscPop(); _shortcutEscPop = null; }
  if (!m || m.hidden) return false;
  if (window.MHMOTION && MHMOTION.hide) MHMOTION.hide(m);
  else m.hidden = true;
  if (window.MHFOCUS) window.MHFOCUS.leave(m);
  return true;
}
/* == 快捷键速查单一真源（MHSHORTCUTS）== */
/* 三列速查项只在这一张表定义；打开速查弹层时 _mhRenderShortcuts 重绘 #shortcutGrid，
   index.html 的静态结构保留作无 JS 兜底，不再运行时补插行。 */
var _MHSHORTCUT_TABLE = [
  { scope: 'lib', title: '书架', rows: [
    ['快速搜索', 'Ctrl+K / /'],
    ['撤销上一次操作', 'Ctrl+Z'],
    ['全选可见条目', 'Ctrl+A'],
    ['打开快捷键表', '?']
  ] },
  { scope: 'reader', title: '阅读器', rows: [
    ['上一页 / 下一页', '← / → / Space'],
    ['自动阅读 开 / 关', 'F2'],
    ['打开阅读菜单', 'M'],
    ['切换全屏', 'F'],
    ['放大 / 缩小 / 重置', '+ / - / 0'],
    ['退出阅读', 'Esc']
  ] },
  { scope: 'player', title: '播放器', rows: [
    ['播放 / 暂停', 'Space'],
    ['快退 / 快进 / 长按倍速', '← / →'],
    ['音量 / 静音', '↑ / ↓ / M'],
    ['上一集 / 下一集', 'PageUp / PageDown'],
    ['跳过片头 / 片尾', 'S'],
    ['开关弹幕', 'D'],
    ['切换全屏', 'F'],
    ['退出当前浮层 / 关闭', 'Esc']
  ] }
];
function _mhRenderShortcuts(m) {
  var grid = m.querySelector('.sc-grid') || m.querySelector('#shortcutGrid');
  if (!grid) return;
  while (grid.firstChild) grid.removeChild(grid.firstChild);
  _MHSHORTCUT_TABLE.forEach(function (col) {
    var c = document.createElement('div');
    c.className = 'sc-col';
    c.setAttribute('data-sc-scope', col.scope);
    var title = document.createElement('div');
    title.className = 'sc-title';
    title.textContent = col.title;
    c.appendChild(title);
    col.rows.forEach(function (r) {
      var row = document.createElement('div');
      row.className = 'sc-row';
      var lab = document.createElement('span');
      lab.textContent = r[0];
      var kb = document.createElement('kbd');
      kb.textContent = r[1];
      row.appendChild(lab);
      row.appendChild(kb);
      c.appendChild(row);
    });
    grid.appendChild(c);
  });
}
/* == 快捷键速查单一真源 END == */
function _mhOpenShortcuts() {
  var m = document.getElementById('shortcutModal');
  if (!m) return;
  _mhRenderShortcuts(m);
  var scope = _mhShortcutScope();
  m.querySelectorAll('.sc-col[data-sc-scope]').forEach(function (c) {
    c.classList.toggle('on', c.getAttribute('data-sc-scope') === scope);
  });
  var cls = document.getElementById('shortcutClose');
  if (cls && !cls.__bound) {
    cls.__bound = true;
    cls.onclick = _mhCloseShortcuts;
    m.addEventListener('click', function (ev) { if (ev.target === m) _mhCloseShortcuts(); });
  }
  if (_shortcutEscPop) { _shortcutEscPop(); _shortcutEscPop = null; }
  _shortcutEscPop = window.MHESC.push(_mhCloseShortcuts, { modal: true });
  if (window.MHMOTION && MHMOTION.enter) MHMOTION.enter(m);
  else m.hidden = false;
  if (window.MHFOCUS) window.MHFOCUS.enter(m);
}
window.MHSHORTCUTS = { open: _mhOpenShortcuts, close: _mhCloseShortcuts };

/* 全局非 Esc 快捷键分发（弹窗 Tab 焦点锁、撤销、? 帮助、/ 与 Ctrl+K 快捷搜索）。 */
document.addEventListener('keydown', function (ev) {
  var k = ev.key;
  if (k === 'Escape' || k === 'Esc' || k === 27) return;
  if (ev.isComposing || ev.defaultPrevented) return;
  /* 状态栏路径输入框按 Enter 直接扫描当前目录（输入框本身是 INPUT，不会走到下面的全局快捷键）。 */
  if (k === 'Enter' && ev.target && ev.target.id === 'folder') {
    var sb = document.getElementById('scanBtn');
    if (sb && !sb.disabled && sb.getAttribute('aria-busy') !== 'true') { ev.preventDefault(); sb.click(); return; }
  }
  if (k === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey
      && window.MHFOCUS && typeof window.MHFOCUS.trapTab === 'function'
      && window.MHFOCUS.trapTab(ev)) {
    return;
  }
  var tgt = ev.target;
  var tag = tgt && tgt.tagName;
  if (tag === 'INPUT' || tag === 'SL-SWITCH' || tag === 'TEXTAREA' || tag === 'SELECT' || (tgt && tgt.isContentEditable)) return;

  /* 全局撤销（Ctrl+Z）：任意页签存在可撤销项且焦点不在可编辑控件内即可触发。 */
  if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey
      && String(k || '').toLowerCase() === 'z' && window.MHUNDO && window.MHUNDO.has()) {
    ev.preventDefault();
    window.MHUNDO.undoLatest();
    return;
  }

  if (k === '?' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    ev.preventDefault();
    var sm = document.getElementById('shortcutModal');
    if (sm && !sm.hidden) _mhCloseShortcuts();
    else _mhOpenShortcuts();
    return;
  }

  var isQuickSearch = (k === '/' && !ev.ctrlKey && !ev.metaKey && !ev.altKey)
    || ((ev.ctrlKey || ev.metaKey) && (k === 'k' || k === 'K') && !ev.altKey);
  if (isQuickSearch) {
    var scope = _mhShortcutScope();
    if (scope !== 'lib') return;
    ev.preventDefault();
    if (typeof currentTab === 'function' && currentTab() === 'anime') {
      var afq = document.querySelector('.modal.anifinder .afqin');
      if (afq) { afq.focus(); afq.select(); return; }
      var fb = document.getElementById('aniFind');
      if (fb) fb.click();
      return;
    }
    /* 在线源模式：/ 与 Ctrl+K 展开并聚焦在线搜索条（#onQ 现在收在可折叠搜索行里）。 */
    if (typeof currentTab === 'function' && currentTab() === 'lib'
        && window.ONLINE && typeof ONLINE.isOn === 'function' && ONLINE.isOn()
        && typeof ONLINE.focusSearch === 'function') {
      ONLINE.focusSearch();
      return;
    }
    var rt = document.getElementById('rtSearch');
    if (rt) { rt.focus(); rt.select(); }
  }
});

/* ---- 错误留痕-----------------------------------------------------
   全站有近两百个 `catch (e) { }`：它们是"这一步失败也不影响继续用"的降级，
   本身没错，但**错误就此消失**，出问题时界面上只剩"没反应"。
   所以把出口收在一处：只要走 api()（所有后端请求都走），失败一定留痕。
   F12 里敲 `MHERR.list()` 看最近 50 条；不用再去翻那一堆空 catch。
   ⚠ 这里不是"再包一层兜底"：记录完照常 throw，调用方该失败还是失败。 */
const MH_ERR_MAX = 50;

function mhErr(path, msg) {
  const log = (window.__mhErrLog = window.__mhErrLog || []);
  log.push({ t: new Date().toISOString(), path: String(path), msg: String(msg) });
  if (log.length > MH_ERR_MAX) log.splice(0, log.length - MH_ERR_MAX);
  if (window.console && console.warn) console.warn('[api] ' + path + ' → ' + msg);
}

window.MHERR = {
  list: () => (window.__mhErrLog || []).slice(),
  clear: () => { window.__mhErrLog = []; },
};

/* UL 档提示：i 卡走 UL·i（gate16，1.33× 跳过放大），N/A 走完整 UL。
   片源高度由播放器状态提供；设置页没有片源时只给方向，不判红。 */
window.MHUL = {
  intel: function (vendor) { return Number(vendor) === 0x8086; },
  risky: function (vendor, height) {
    var h = Number(height) || 0;
    return h > 1080;
  },
  short: function (vendor) {
    return this.intel(vendor) ? 'UL·i 轻量链' : '4K 片源慎用';
  },
  hint: function (vendor, height) {
    var h = Number(height) || 0;
    if (this.intel(vendor)) {
      return h > 1080
        ? 'UL·i：还原仍是 UL；4K 片源仍很吃 GPU，容易出现错时。'
        : 'UL·i：还原仍是 UL，1080p 源跳过 1.33× 放大，成本约完整 UL 的一半。';
    }
    if (h > 1080) return 'UL 最吃 GPU，4K 片源上容易出现明显错时和卡顿；建议 L/M。';
    if (h > 0) return 'UL 最吃 GPU；1080p 源可先试 L/VL，4K 片源慎用。';
    return 'UL 最吃 GPU；4K 片源上容易出现明显错时和卡顿，1080p 源可先试 L/VL。';
  }
};

function apiFail(path, msg, status, body, extra) {
  const err = new Error(msg);
  err.path = String(path);
  err.status = status;
  err.statusCode = status;
  err.body = body;
  err.error = msg;
  if (extra) Object.keys(extra).forEach(function (k) { err[k] = extra[k]; });
  mhErr(path, msg);
  return err;
}

/* api() 默认超时 25s；长耗时接口（整库扫目录、搬迁/清理、备份恢复、联网抓取与安装等）
   走单独名单放宽到 120s。调用方仍可用 opts.timeout（毫秒，0 = 不设超时）覆盖；
   opts.signal 原样交给 fetch（调用方主动取消仍按 AbortError 原样 reject）。 */
const MH_API_TIMEOUT_MS = 25000;
const MH_API_LONG_TIMEOUT_MS = 120000;
const MH_API_LONG_PATHS = [
  /^\/api\/manga(\?|$)/,
  /^\/api\/library\/(relocate|move_store|gen_missing|download|delete|category\/delete)(\?|$)/,
  /^\/api\/scan-one(\?|$)/,
  /^\/api\/telegraph\/import(\?|$)/,
  /^\/api\/data\/(backup|restore)(\?|$)/,
  /^\/api\/snapshot\/(import|export_to)(\?|$)/,
  /^\/api\/cache\/purge(\?|$)/,
  /^\/api\/update\/(check|download)(\?|$)/,
  /^\/api\/store\/probe(\?|$)/,
  /^\/api\/webdav\/(test|list)(\?|$)/,
  /^\/api\/(sync\/cloud|cloud\/(import|delete|backfill|audit))(\?|$)/,
  /^\/api\/book\/meta(\/batch|\/plan)?(\?|$)/,
  /^\/api\/(selfcheck|diagnostics|data\/health)(\?|$)/,
  /^\/api\/anime\/(scan|fill|fill\/warm|dl|torrent\/peek|resources|delete|purge|onsrc\/.+|plugins\/superres\/install|enhance\/install|bt\/(prepare|scout|open|cache\/clear))(\?|$)/,
  /^\/api\/(online\/(fetch|probe|install|install_seed|dl\/(page|start|finish))|online_dl\/(page|start|finish))(\?|$)/,
  /^\/api\/online_img(\?|$)/,
];
function mhApiTimeoutMs(path, opts) {
  if (opts && opts.timeout !== undefined && opts.timeout !== null) {
    const n = Number(opts.timeout);
    if (isFinite(n) && n >= 0) return n;
  }
  const p = String(path || '');
  for (let i = 0; i < MH_API_LONG_PATHS.length; i++) {
    if (MH_API_LONG_PATHS[i].test(p)) return MH_API_LONG_TIMEOUT_MS;
  }
  return MH_API_TIMEOUT_MS;
}
async function api(path, opts) {
  opts = opts || {};
  /* 204 / 空 body / JSON null 仅允许声明为 void 的调用路径放行 null；
     其余调用方必须拿到真实 JSON，否则拒绝，避免把静默空成功当数据。 */
  const allowEmpty = !!(opts.void === true || opts.allowNull === true || opts.allowEmpty === true);
  const fetchOpts = Object.assign({}, opts);
  delete fetchOpts.void;
  delete fetchOpts.allowNull;
  delete fetchOpts.allowEmpty;
  delete fetchOpts.timeout;
  const timeoutMs = mhApiTimeoutMs(path, opts);
  let controller = null, timer = null, timeoutErr = null;
  if (timeoutMs > 0 && !fetchOpts.signal && typeof AbortController === 'function') {
    controller = new AbortController();
    fetchOpts.signal = controller.signal;
  }
  const run = async function () {
    let r;
    try {
      r = await fetch(path, fetchOpts);
    } catch (e) {
      if (timeoutErr) throw timeoutErr;
      /* 主动中止的请求（快速搜索取消等）不记入错误日志，原样向上抛 */
      if (e && e.name === 'AbortError') throw e;
      /* 连不上（后端没起 / 端口被占 / 断网）—— 这是最常见的一类"界面空白" */
      mhErr(path, '连不上：' + ((e && e.message) || e));
      throw e;
    }
    const text = await r.text();
    const ct = (r.headers && typeof r.headers.get === 'function' && r.headers.get('content-type')) || '';
    const isHtml = /text\/html|application\/xhtml/i.test(ct) || /^\s*</.test(text || '');
    if (r.status === 204 || !text || !text.trim()) {
      if (allowEmpty) return null;
      throw apiFail(path, 'HTTP ' + r.status + ' 空响应（未声明 void）', r.status, null, { empty: true });
    }
    if (isHtml) {
      throw apiFail(path, 'HTTP ' + r.status + ' 返回 HTML 非 JSON 响应', r.status, text, { contentType: ct, html: true });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw apiFail(path, 'HTTP ' + r.status + ' 返回非 JSON 响应', r.status, text, {
        contentType: ct, parseError: String((e && e.message) || e),
      });
    }
    if (!r.ok) {
      const msg = (data && (data.error || data.message)) || ('HTTP ' + r.status);
      throw apiFail(path, msg, r.status, data, { ok: false });
    }
    if (data && typeof data === 'object' && data.ok === false) {
      const msg = data.error || data.message || ('HTTP ' + r.status + ' 业务失败（ok:false）');
      throw apiFail(path, msg, r.status, data, { ok: false });
    }
    if (data === null) {
      if (allowEmpty) return null;
      throw apiFail(path, 'HTTP ' + r.status + ' 返回 null（未声明 void）', r.status, null, { empty: true });
    }
    return data;
  };
  if (timeoutMs <= 0) return run();
  const timeoutP = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      timeoutErr = apiFail(path, '请求超时（' + Math.round(timeoutMs / 100) / 10 + ' 秒）', 0, null,
        { timeout: true, timeoutMs: timeoutMs });
      if (controller) { try { controller.abort(); } catch (e) { } }
      reject(timeoutErr);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(), timeoutP]);
  } catch (e) {
    if (timeoutErr && e && e.name === 'AbortError') throw timeoutErr;
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** `/api/library` 为省字节去掉了 `folder` / `key`（每本 234 字节）。
    这里按 `path` 补回来，规则和后端 media.book_key / os.path.dirname 一致：
      · 分话书的 path 是 `<包>#<子目录>`，父目录要按 `#` 前面那段算
      · key = `f:`（图集）/ `p:`（归档）+ 小写正斜杠路径
    补在数据入口一处，下游所有读 `b.folder` / `b.key` 的代码都不用改。 */
function hydrateBookFields(list) {
  (list || []).forEach(function (b) {
    if (!b) return;
    if (b.folder === undefined) {
      var real = String(b.path || '').split('#')[0];
      var i = Math.max(real.lastIndexOf('/'), real.lastIndexOf('\\'));
      b.folder = i > 0 ? real.slice(0, i) : '';
    }
    if (b.key === undefined) {
      var p = String(b.path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      /* 云端整包书本地没有文件，archiveFile 一定是 false；这时要看 archiveKind。
         只看 archiveFile 会把 p: 算成 f:，合集折叠/重绑就认错人。 */
      var isPack = !!b.archiveFile || !!b.archiveKind;
      b.key = (isPack ? 'p:' : 'f:') + p;
    }
  });
  return list;
}

const post = (p, b, opts) => api(p, Object.assign({}, opts || {}, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}),
})).then(function (res) {
  if (p === '/api/config' && window.MHCFG) {
    window.MHCFG.notify(res);
  }
  return res;
});

/** 共享配置缓存（T5.1）：合并冷启并发 /api/config，POST /api/config 后自动失效并广播 mh:configchange。 */
window.MHCFG = (function () {
  var _cache = null;
  var _inflight = null;
  function get(force) {
    if (!force && _cache) return Promise.resolve(_cache);
    if (!force && _inflight) return _inflight;
    _inflight = api('/api/config').then(function (data) {
      _cache = data;
      _inflight = null;
      return data;
    }, function (err) {
      _inflight = null;
      throw err;
    });
    return _inflight;
  }
  function invalidate() { _cache = null; }
  function notify(cfg) {
    _cache = null;
    try {
      window.dispatchEvent(new CustomEvent('mh:configchange', { detail: cfg || null }));
    } catch (e) { }
  }
  return { get: get, invalidate: invalidate, notify: notify };
})();

/** 共享状态缓存（T5.1）：合并冷启并发 /api/status。 */
window.MHSTATUS = (function () {
  var _p = null, _t = 0;
  return {
    get: function (force) {
      var now = Date.now();
      if (!force && _p && (now - _t) < 2000) return _p;
      _t = now;
      _p = api('/api/status').catch(function (e) { _p = null; throw e; });
      return _p;
    }
  };
})();

/** 用系统默认浏览器打开外链（桌面端走 /api/openurl，纯网页版走 window.open）。 */
function openExternal(url) {
  var u = String(url || '').trim();
  if (!u) return;
  if (!/^https?:\/\//i.test(u)) return;
  if (window.MH_WEB) {
    try { window.open(u, '_blank', 'noopener'); } catch (e) { }
    return;
  }
  post('/api/openurl', { url: u })
    .then(function (r) {
      if (!r || !r.ok) toast('打不开：' + ((r && r.error) || '未知原因'));
    })
    .catch(function (e) { toast('打不开：' + ((e && e.message) || e)); });
}

/** 同源本地脚本按需加载（唯一实现）：只接受以 / 开头的本地路径，失败可重试。 */
window.MHLOAD = (function () {
  var pending = {};
  function script(src) {
    var s = String(src || '');
    if (!/^\/[A-Za-z0-9_\-./]+\.js$/.test(s)) return Promise.reject(new Error('非法脚本路径'));
    if (pending[s]) return pending[s];
    var p = new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = s;
      el.async = true;
      el.onload = function () { resolve(s); };
      el.onerror = function () {
        if (el.parentNode) el.parentNode.removeChild(el);
        delete pending[s];
        reject(new Error('加载失败：' + s));
      };
      (document.head || document.documentElement).appendChild(el);
    });
    pending[s] = p;
    return p;
  }
  function pinyin() {
    if (window.PY && typeof window.PY.ofText === 'function') return Promise.resolve(window.PY);
    return script('/pinyin.js').then(function () {
      if (!window.PY || typeof window.PY.ofText !== 'function') throw new Error('拼音表未就绪');
      return window.PY;
    });
  }
  function sortable() {
    if (window.Sortable) return Promise.resolve(window.Sortable);
    return script('/Sortable.min.js').then(function () {
      if (!window.Sortable) throw new Error('排序库未就绪');
      return window.Sortable;
    });
  }
  return { script: script, pinyin: pinyin, sortable: sortable };
})();

/* 可见时轮询：页面隐藏时跳过本轮回调，返回原生 interval ID，
   原代码的 clearInterval(句柄) 一字不改即可正常停表；不另存注册表，不会泄漏或复活已停轮询。 */
function mhVisibleEvery(fn, ms) {
  return setInterval(function () {
    if (typeof document !== 'undefined' && document.hidden) return;
    return fn();
  }, ms);
}

