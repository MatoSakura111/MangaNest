/* ============================================================================
  顶栏适配层
  ----------------------------------------------------------------------------
  ① 「继续阅读 / 继续观看」卡带跟着页签搬家：只移动同一个 #railResume 节点，
     动画页插到 .anihead 之后、#aniBody 之前，漫画页插到 #libContent 之前；
     其它页给 body 加 tab-no-resume（由 CSS 收起），不改它的 hidden。
     卡带里附带收起/展开按钮与标题文案（标题显示由 CSS 按页签切换）。
  ② 切页后重算分段滑块，并驱动顶栏导航的滑动胶囊指示器（.top-pill-glider）。
  ============================================================================ */
(function () {
  'use strict';

  var FOLD_KEY = 'mh_resume_collapsed';
  var TABS_WITH_RESUME = { lib: 1, anime: 1 };

  function byId(id) { return document.getElementById(id); }

  /* ---------------- 收起状态 ---------------- */
  function readFold() {
    try { return window.localStorage.getItem(FOLD_KEY) === '1'; }
    catch (e) { return false; }
  }
  function writeFold(v) {
    try { window.localStorage.setItem(FOLD_KEY, v ? '1' : '0'); } catch (e) { }
  }
  function applyFold(v) {
    if (!document.body) return;
    document.body.classList.toggle('resume-collapsed', !!v);
  }

  /* ---------------- 卡带里的收起按钮与标题 ---------------- */
  var SVG_CHEV = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M7 9.5l5-5 5 5"/><path d="M7 14.5l5 5 5-5"/></svg>';

  function findChrome(box) {
    var list = box.children || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].classList && list[i].classList.contains('rr-head')) return list[i];
    }
    return null;
  }

  function buildChrome() {
    var head = document.createElement('div');
    head.className = 'rr-head';

    var title = document.createElement('span');
    title.className = 'rr-fold-title';
    var tl = document.createElement('span');
    tl.className = 'rr-t-lib';
    tl.textContent = '继续阅读';
    var ta = document.createElement('span');
    ta.className = 'rr-t-anime';
    ta.textContent = '继续观看';
    title.appendChild(tl);
    title.appendChild(ta);

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rr-fold';
    btn.title = '收起 / 展开继续阅读';
    btn.setAttribute('aria-label', '收起或展开继续阅读');
    btn.setAttribute('aria-expanded', readFold() ? 'false' : 'true');
    btn.innerHTML = SVG_CHEV;
    btn.addEventListener('click', function () {
      if (!document.body) return;
      var next = !document.body.classList.contains('resume-collapsed');
      applyFold(next);
      writeFold(next);
      btn.setAttribute('aria-expanded', next ? 'false' : 'true');
    });

    head.appendChild(title);
    head.appendChild(btn);
    return head;
  }

  function ensureChrome(box) {
    if (!box) return;
    var head = findChrome(box);
    if (!head) head = buildChrome();
    if (box.firstChild !== head) box.insertBefore(head, box.firstChild);
  }

  function watchBox(box) {
    ensureChrome(box);
    if (typeof MutationObserver !== 'function') return;
    var mo = new MutationObserver(function () { ensureChrome(box); });
    mo.observe(box, { childList: true });
  }

  /* ---------------- 卡带随页签搬家 ---------------- */
  function placeResume(tab) {
    var box = byId('railResume');
    if (document.body) {
      var noResume = !!tab && !TABS_WITH_RESUME[tab];
      document.body.classList.toggle('tab-no-resume', noResume);
    }
    if (!box) return;

    if (tab === 'anime') {
      var anime = byId('tab-anime');
      if (!anime) return;
      var ah = anime.querySelector('.anihead');
      var ab = byId('aniBody');
      var next = null;
      if (ab && ab.parentNode === anime) next = ab;
      else if (ah && ah.parentNode === anime) next = ah.nextElementSibling;
      else next = anime.firstElementChild;
      if (box.parentNode === anime && box.nextElementSibling === next) return;
      if (next && next.parentNode === anime) anime.insertBefore(box, next);
      else anime.appendChild(box);
    } else if (tab === 'lib') {
      var lib = byId('tab-lib');
      if (!lib) return;
      var lc = byId('libContent');
      var nextLib = (lc && lc.parentNode === lib) ? lc : null;
      if (box.parentNode === lib && box.nextElementSibling === nextLib) return;
      if (nextLib) lib.insertBefore(box, nextLib);
      else lib.appendChild(box);
    }
  }

  /* ---------------- 切页后同步分段滑块 ---------------- */
  function syncSeg() {
    var run = function (opts) {
      try {
        var seg = window.SEG;
        if (seg && typeof seg.all === 'function') seg.all(opts);
      } catch (e) { }
    };
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    raf(function () { run(); });
    setTimeout(function () { run({ instant: true }); }, 80);
  }

  /* ---------------- 顶栏滑动胶囊指示器 ---------------- */
  var glider = null;
  var gliderRaf = 0;

  function activeNavBtn() {
    var main = byId('topNavMain');
    if (main) {
      var list = main.querySelectorAll('button[data-tab].active');
      for (var i = 0; i < list.length; i++) {
        if (list[i].offsetWidth > 0 && list[i].offsetHeight > 0) return list[i];
      }
    }
    var setBtn = byId('topSetBtn');
    if (setBtn && setBtn.classList && setBtn.classList.contains('active')
        && setBtn.offsetWidth > 0 && setBtn.offsetHeight > 0) return setBtn;
    var pref = byId('topNavPref');
    if (pref) {
      var plist = pref.querySelectorAll('button[data-tab].active');
      for (var j = 0; j < plist.length; j++) {
        if (plist[j].offsetWidth > 0 && plist[j].offsetHeight > 0) return plist[j];
      }
    }
    return null;
  }

  function updateGlider() {
    if (!glider) return;
    if (!glider.parentNode) { glider = null; return; }
    var btn = activeNavBtn();
    if (!btn) { glider.style.opacity = '0'; return; }
    var rb, bb;
    try {
      rb = glider.parentNode.getBoundingClientRect();
      bb = btn.getBoundingClientRect();
    } catch (e) { return; }
    if (!rb || !bb || !bb.width) { glider.style.opacity = '0'; return; }
    var left = Math.round(bb.left - rb.left);
    var width = Math.round(bb.width);
    glider.style.setProperty('--tx', left + 'px');
    glider.style.setProperty('--tw', width + 'px');
    glider.style.width = width + 'px';
    var tf = '';
    try { tf = window.getComputedStyle(glider).transform; } catch (e) { }
    if (!tf || tf === 'none') glider.style.left = left + 'px';
    glider.style.opacity = '1';
  }

  function scheduleGlider() {
    if (gliderRaf) return;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    gliderRaf = raf(function () {
      gliderRaf = 0;
      updateGlider();
    });
  }

  function initGlider() {
    var rail = document.querySelector('aside.rail');
    var main = byId('topNavMain');
    if (!rail || !main) return;
    var old = rail.querySelector('.top-pill-glider');
    if (old) { glider = old; return; }
    glider = document.createElement('span');
    glider.className = 'top-pill-glider';
    glider.setAttribute('aria-hidden', 'true');
    glider.style.pointerEvents = 'none';
    glider.style.setProperty('--tx', '0px');
    glider.style.setProperty('--tw', '0px');
    glider.style.opacity = '0';
    rail.appendChild(glider);
  }

  /* ---------------- 页签变化 ---------------- */
  var lastTab = null;

  function currentTab() {
    return (document.body && document.body.getAttribute('data-tab')) || '';
  }

  function onTabChange() {
    var tab = currentTab();
    if (tab === lastTab) return;
    lastTab = tab;
    placeResume(tab);
    syncOnlineMode();
    syncSeg();
    scheduleGlider();
    setTimeout(updateGlider, 120);
  }

  /* ---------------- 在线源模式：隐藏书架专属顶栏与继续阅读 ---------------- */
  function syncOnlineMode() {
    if (!document.body) return;
    var libSec = byId('tab-lib');
    var on = !!(libSec && libSec.classList && libSec.classList.contains('onlinemode'));
    if (!on && window.ONLINE && typeof window.ONLINE.isOn === 'function') {
      try { on = !!window.ONLINE.isOn(); } catch (e) { }
    }
    document.body.classList.toggle('online-mode-on', on);
  }

  /* ---------------- 顶栏槽位与工具搬家 ---------------- */
  var SLOT_IDS = ['tbSlotLib', 'tbSlotOnline', 'tbSlotAnime', 'tbSlotSet', 'tbSlotRecycle'];

  function ensureSlots() {
    var rail = document.querySelector('aside.rail');
    if (!rail) return null;
    var slots = {};
    for (var i = 0; i < SLOT_IDS.length; i++) {
      var id = SLOT_IDS[i];
      var el = byId(id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'tb-slot';
        el.id = id;
        rail.appendChild(el);
      }
      slots[id] = el;
    }
    return slots;
  }

  function moveTo(slot, node) {
    if (!slot || !node) return false;
    if (node.parentNode !== slot) slot.appendChild(node);
    return true;
  }

  function syncSegNode(node) {
    if (!node) return;
    try {
      if (window.SEG && typeof window.SEG.sync === 'function') window.SEG.sync(node);
    } catch (e) { }
  }

  function relabelView(seg, first, second) {
    if (!seg) return;
    var btns = seg.querySelectorAll('button[data-view],button[data-aview]');
    if (btns.length < 2) return;
    btns[0].textContent = first;
    btns[1].textContent = second;
  }

  /* 1. 本地书架槽：分类胶囊 + 视图分段 + 刷新 / 更多两颗图标 */
  function buildLibSlot(slot) {
    if (!slot) return;
    moveTo(slot, byId('libCatBtn'));
    var view = byId('viewSw');
    if (view) {
      relabelView(view, '网格', '列表');
      moveTo(slot, view);
    }
    moveTo(slot, byId('reloadLib'));
    moveTo(slot, byId('libMoreBtn'));
    syncSegNode(view);
  }

  /* 2. 在线源槽：#onHead 整体搬进顶栏，页面内不再有第二条工具栏 */
  function buildOnlineSlot(slot) {
    if (!slot) return;
    moveTo(slot, byId('onHead'));
  }

  /* 3. 动画槽：搜索胶囊 + 排序分段 + 视图分段 */
  var SVG_FIND = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="10.5" cy="10.5" r="6.3"></circle>'
    + '<path d="M15.2 15.2 20 20"></path></svg>';

  function ensureAniSearch(slot) {
    var btn = byId('tbAniSearchBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tb-ani-search';
      btn.id = 'tbAniSearchBtn';
      btn.title = '搜索资源（Mikan 中文名 / nyaa 英文名）';
      btn.setAttribute('aria-label', '搜索');
      btn.innerHTML = SVG_FIND + '<span>搜索</span>';
      btn.addEventListener('click', function () {
        var find = byId('aniFind');
        if (find) find.click();
      });
    }
    moveTo(slot, btn);
    return btn;
  }

  function buildAnimeSlot(slot) {
    if (!slot) return;
    ensureAniSearch(slot);
    var sort = byId('aniSortSw');
    moveTo(slot, sort);
    var view = byId('aniViewSw');
    if (view) {
      relabelView(view, '网格', '列表');
      moveTo(slot, view);
    }
    syncSegNode(sort);
    syncSegNode(view);
  }

  /* 4. 设置槽：分类分段 + 右侧动作。
     必须等 settings-redesign 绑定完（data-ws-bound="1"）再搬：
     它是在 boot 异步阶段用 tabSet.querySelector('.ws-nav') 缓存引用的。 */
  function moveSetTools() {
    var slot = byId('tbSlotSet');
    var set = byId('tab-set');
    if (!slot || !set) return false;
    var nav = set.querySelector('.ws-nav');
    var acts = set.querySelector('.ws-topacts');
    moveTo(slot, nav);
    moveTo(slot, acts);
    syncSegNode(nav);
    return !!(nav || acts);
  }

  function watchSetSlot() {
    var set = byId('tab-set');
    if (!set) return;
    var isBound = function () { return !!(set.dataset && set.dataset.wsBound === '1'); };
    if (isBound()) { moveSetTools(); return; }
    var done = false;
    var run = function () {
      if (done) return;
      done = true;
      moveSetTools();
    };
    if (typeof MutationObserver === 'function') {
      var mo = new MutationObserver(function () {
        if (isBound()) { mo.disconnect(); run(); }
      });
      mo.observe(set, { attributes: true, attributeFilter: ['data-ws-bound'] });
    }
    /* 兜底：settings-redesign 迟迟没绑定（例如被禁用）时仍把控件露出来 */
    setTimeout(function () { if (!done) run(); }, 4000);
  }

  /* 5. 回收站槽：标题 + 数量小字 + 4 颗文字按钮 */
  function buildRecycleSlot(slot) {
    if (!slot) return;
    if (!slot.querySelector('.tb-title')) {
      var title = document.createElement('b');
      title.className = 'tb-title';
      title.textContent = '回收站';
      slot.appendChild(title);
    }
    moveTo(slot, byId('rcCount'));
    moveTo(slot, byId('rcSelAll'));
    moveTo(slot, byId('rcAll'));
    moveTo(slot, byId('rcRestore'));
    moveTo(slot, byId('rcPurge'));
  }

  /* ---------------- 启动 ---------------- */
  /* 设置按钮图标：换成一眼能认出的经典齿轮（只换 svg，保留 span 与事件绑定） */
  var SVG_GEAR = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
    + '<circle cx="12" cy="12" r="3"/>'
    + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

  function swapSetIcon() {
    var btn = byId('topSetBtn');
    if (!btn) return;
    var sv = btn.querySelector('svg');
    if (sv) sv.outerHTML = SVG_GEAR;
  }

  function init() {
    if (!document.body) return;
    applyFold(readFold());
    swapSetIcon();

    syncOnlineMode();
    if (typeof MutationObserver === 'function') {
      var libSec = byId('tab-lib');
      if (libSec) {
        var moOn = new MutationObserver(function () { syncOnlineMode(); });
        moOn.observe(libSec, { attributes: true, attributeFilter: ['class'] });
      }
    }

    var slots = ensureSlots();
    if (slots) {
      buildLibSlot(slots.tbSlotLib);
      buildOnlineSlot(slots.tbSlotOnline);
      buildAnimeSlot(slots.tbSlotAnime);
      buildRecycleSlot(slots.tbSlotRecycle);
      watchSetSlot();
    }

    var box = byId('railResume');
    if (box) watchBox(box);

    lastTab = null;
    onTabChange();

    initGlider();
    scheduleGlider();
    setTimeout(updateGlider, 50);
    setTimeout(updateGlider, 200);

    window.addEventListener('mh:tabchange', onTabChange);
    window.addEventListener('resize', scheduleGlider);
    window.addEventListener('load', scheduleGlider);

    if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
      try {
        document.fonts.ready.then(function () { scheduleGlider(); });
      } catch (e) { }
    }

    if (typeof MutationObserver === 'function') {
      var mo = new MutationObserver(function () { onTabChange(); });
      mo.observe(document.body, { attributes: true, attributeFilter: ['data-tab'] });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
