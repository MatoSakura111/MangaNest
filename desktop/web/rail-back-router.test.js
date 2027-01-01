'use strict';
/* 顶栏全局返回键 + 首页键 + MHROUTER / PAGES / MHESC 行为回归：
   1) curTab 只认 body.dataset.tab；返回/首页显隐只认当前标签子页或本页非小窗播放器，两键永远同显同隐；
   2) back() 与 Esc 同走 MHESC.back，非 DOM 顺序打开的子页按 Z→Y→X 退出；
   3) overlay.js PAGES 无内部 stack，纯 CSS 投影 page-top/page-under/page-sub；
   4) 顶栏返回/首页槽位、毛玻璃 token 与库图标隔离静态契约；
   5) home() 静默清瞬态层/阅读器/弹层与整叠子页、关闭非小窗播放器、保留小窗、回当前标签根页顶部；
   6) 首页键长按 500ms 圆环触发；短按/位移 >8px/抬起/失焦/隐藏取消，隐藏态与重复按下行为正确。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeBtn() {
  const attrs = {};
  const classes = new Set();
  const listeners = {};
  return {
    tabIndex: -1,
    onclick: null,
    __mhBackBound: false,
    __mhHomeBound: false,
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      contains(c) { return classes.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
    },
    setAttribute(n, v) { attrs[n] = String(v); },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      const a = listeners[type];
      if (!a) return;
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    dispatch(type, ev) { (listeners[type] || []).slice().forEach((fn) => fn(ev || {})); },
  };
}

function makeScheduler() {
  let now = 0, seq = 1;
  const timers = new Map();
  function setTimeout(fn, ms) {
    const id = seq++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
    return id;
  }
  function clearTimeout(id) { timers.delete(id); }
  function advance(ms) {
    const target = now + ms;
    for (let guard = 0; guard < 500; guard++) {
      let bestId = 0, best = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!best || t.at < best.at || (t.at === best.at && id < bestId))) {
          best = t; bestId = id;
        }
      }
      if (!best) break;
      timers.delete(bestId);
      now = best.at;
      best.fn();
    }
    now = target;
  }
  return { setTimeout, clearTimeout, advance };
}

function loadStack(opts) {
  opts = opts || {};
  const base = read('core/base.js');
  const start = base.indexOf('window.MHESC = (function () {');
  assert.ok(start >= 0, 'core/base.js 应包含 window.MHESC IIFE');
  const end = base.indexOf('var _shortcutEscPop', start);
  assert.ok(end > start, '应能定位 MHESC IIFE 末尾');
  const code = base.slice(start, end);
  assert.ok(/\}\)\(\);\s*$/.test(code), '截取必须完整结束在 })();');

  const sched = makeScheduler();
  const listeners = [];
  const docListeners = [];
  const bodyClasses = new Set();
  const body = {
    dataset: { tab: opts.tab || 'anime' },
    classList: {
      contains(c) { return bodyClasses.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !bodyClasses.has(c) : !!force;
        if (on) bodyClasses.add(c); else bodyClasses.delete(c);
        return on;
      },
      add(c) { bodyClasses.add(c); },
      remove(c) { bodyClasses.delete(c); },
    },
  };
  const btn = makeBtn();
  const homeBtn = makeBtn();
  const extra = opts.elements || {};
  const doc = {
    readyState: 'complete',
    body,
    hidden: false,
    getElementById(id) {
      if (id === 'railBack') return btn;
      if (id === 'railHome') return homeBtn;
      return Object.prototype.hasOwnProperty.call(extra, id) ? extra[id] : null;
    },
    querySelector(sel) {
      if (sel === 'main') return opts.main || null;
      return opts.querySelector ? opts.querySelector(sel) : null;
    },
    querySelectorAll(sel) {
      if (sel === '.ctxmenu.show') return opts.menus || [];
      return opts.querySelectorAll ? opts.querySelectorAll(sel) : [];
    },
    addEventListener(type, fn) { docListeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const i = docListeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) docListeners.splice(i, 1);
    },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON, Set,
    document: doc,
    setTimeout: sched.setTimeout,
    clearTimeout: sched.clearTimeout,
    MHMOTION: { hide() { }, hideMenu() { } },
    addEventListener(type, fn) { listeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  Object.assign(sandbox, opts.globals || {});
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  if (opts.MHPLAYER) sandbox.window.MHPLAYER = opts.MHPLAYER;
  vm.runInContext(read('core/router.js'), sandbox);
  function fireWindow(type, ev) {
    listeners.filter((l) => l.type === type).slice().forEach((l) => l.fn(ev || {}));
  }
  function fireDoc(type, ev) {
    docListeners.filter((l) => l.type === type).slice().forEach((l) => l.fn(ev || {}));
  }
  return {
    sandbox, doc, listeners, docListeners, body, btn, homeBtn, main: opts.main || null,
    MHESC: sandbox.window.MHESC, MHROUTER: sandbox.window.MHROUTER,
    advance: sched.advance, fireWindow, fireDoc,
  };
}

function fireEscape(listeners) {
  const ev = {
    key: 'Escape',
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  };
  for (const l of listeners) if (l.type === 'keydown') l.fn(ev);
  return ev;
}

test('1) MHROUTER.sync：返回/首页同显同隐，只认 MHESC 当前标签子页与非小窗播放器，PAGES/小窗单独开着不点亮', () => {
  const { sandbox, body, btn, homeBtn, MHESC, MHROUTER } = loadStack();
  assert.equal(MHROUTER.sync(), false);
  assert.equal(body.classList.contains('rail-back-on'), false);
  for (const b of [btn, homeBtn]) {
    assert.equal(b.getAttribute('aria-hidden'), 'true');
    assert.equal(b.tabIndex, -1);
  }

  let pop = null;
  pop = MHESC.push(() => { pop(); }, { page: true });
  assert.equal(body.classList.contains('rail-back-on'), true);
  for (const b of [btn, homeBtn]) {
    assert.equal(b.getAttribute('aria-hidden'), 'false');
    assert.equal(b.tabIndex, 0);
  }
  pop();
  assert.equal(body.classList.contains('rail-back-on'), false);
  for (const b of [btn, homeBtn]) {
    assert.equal(b.getAttribute('aria-hidden'), 'true');
    assert.equal(b.tabIndex, -1);
  }

  sandbox.window.PAGES = { hasPage: () => true };
  assert.equal(MHROUTER.sync(), false, 'PAGES.hasPage 平行判断不再决定返回/首页显隐');

  let open = true;
  sandbox.window.MHPLAYER = { isOpen: () => open, isMini: () => false, escape() { } };
  assert.equal(MHROUTER.sync(), true, '本页非小窗播放器打开显示返回/首页键');
  assert.equal(homeBtn.getAttribute('aria-hidden'), 'false');
  sandbox.window.MHPLAYER.isMini = () => true;
  assert.equal(MHROUTER.sync(), false, '小窗态根页无子页不亮返回/首页键');
  assert.equal(homeBtn.getAttribute('aria-hidden'), 'true');
  assert.equal(body.classList.contains('rail-back-on'), false);
  open = false;
  assert.equal(MHROUTER.sync(), false, '播放器关闭后隐藏');
});

test('2) curTab 只读 body.dataset.tab：切页动画期 window.currentTab 返回旧标签也不误判', () => {
  const { sandbox, body, MHESC, MHROUTER } = loadStack({ tab: 'lib' });
  sandbox.window.currentTab = () => 'lib';
  body.dataset.tab = 'anime';
  let pop = null;
  pop = MHESC.push(() => { pop(); }, { page: true });
  assert.equal(MHROUTER.sync(), true, '按 body.dataset.tab=anime 找到该标签子页');
  assert.equal(MHROUTER.back(), true);
  assert.equal(MHESC.size(), 0, '退掉的是 anime 当前标签子页');
  assert.equal(MHROUTER.sync(), false);
});

test('3) MHROUTER.back() 与 Esc 同路径：非 DOM 顺序打开按 Z→Y→X 退出，跨标签互不串栈', () => {
  const log = [];
  const { body, MHESC, MHROUTER } = loadStack({ tab: 'anime' });
  const mk = (tag) => ({ tag, getAttribute: (n) => (n === 'data-mh-tab' ? 'anime' : null) });
  const X = mk('X'), Y = mk('Y'), Z = mk('Z');
  for (const [label, el] of [['X', X], ['Y', Y], ['Z', Z]]) {
    let pop = null;
    pop = MHESC.push(() => { log.push(label); pop(); }, { page: true, el, tab: 'anime' });
  }
  body.dataset.tab = 'lib';
  let popB = null;
  popB = MHESC.push(() => { log.push('B'); popB(); }, { page: true, tab: 'lib' });
  assert.equal(MHROUTER.sync(), true, 'lib 有自己的子页');
  assert.equal(MHROUTER.back(), true);
  assert.deepEqual(log, ['B']);

  body.dataset.tab = 'anime';
  MHROUTER.sync();
  assert.equal(MHROUTER.back(), true);
  assert.equal(MHROUTER.back(), true);
  assert.equal(MHROUTER.back(), true);
  assert.deepEqual(log, ['B', 'Z', 'Y', 'X'], '严格按打开顺序后进先出 Z→Y→X');
  assert.equal(MHESC.size(), 0);

  /* 非小窗播放器优先于子页；小窗+当前标签子页时先退子页 */
  {
    const escLog = [];
    const pl = { isOpen: () => true, isMini: () => false, escape: () => escLog.push('player') };
    const h = loadStack({ MHPLAYER: pl });
    let p = null;
    p = h.MHESC.push(() => { escLog.push('page'); p(); }, { page: true });
    fireEscape(h.listeners);
    assert.deepEqual(escLog, ['player']);
    assert.equal(h.MHESC.size(), 1);
    h.MHROUTER.back();
    assert.deepEqual(escLog, ['player', 'player']);
  }
  {
    const escLog = [];
    let open = true;
    const pl = { isOpen: () => open, isMini: () => true, escape: () => { escLog.push('player'); open = false; } };
    const h = loadStack({ MHPLAYER: pl });
    let p = null;
    p = h.MHESC.push(() => { escLog.push('page'); p(); }, { page: true });
    fireEscape(h.listeners);
    assert.deepEqual(escLog, ['page']);
    assert.equal(h.body.classList.contains('rail-back-on'), false, '退掉子页后只剩小窗不亮返回/首页键');
    const handledAgain = h.MHROUTER.back();
    assert.equal(handledAgain, false, '小窗激活且无子页时返回不处理（不关小窗/不停播放）');
    assert.deepEqual(escLog, ['page'], '小窗激活时再按返回不调用 player.escape，绝不关小窗/停播放');
    assert.equal(open, true, '小窗保持可见，未被 Esc 关闭');
    assert.equal(h.btn.onclick !== null, true);
  }
});

function makePageNode(classes, domOrder) {
  const set = new Set(classes.split(/\s+/).filter(Boolean));
  return {
    domOrder, nodeType: 1, hidden: false, isConnected: true, __pgObs: null,
    classList: {
      add(...cs) { cs.forEach((c) => set.add(c)); },
      remove(...cs) { cs.forEach((c) => set.delete(c)); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !set.has(c) : !!force;
        if (on) set.add(c); else set.delete(c);
        return on;
      },
    },
    attrs: {},
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; },
  };
}

test('4) overlay.js PAGES 无内部 stack：按 MHESC 顺序投影 page-top，page-sub 只命中导航子页', () => {
  const Z = makePageNode('modal page', 0); // DOM 顺序最前，但最后打开
  const X = makePageNode('modal page', 2); // DOM 顺序最后，但最先打开
  const Y = makePageNode('modal page', 1);
  const pages = [Z, X, Y]; // 故意按非打开顺序排列 DOM
  const bodyClasses = new Set();
  const body = {
    dataset: { tab: 'anime' },
    classList: {
      toggle(c, force) { const on = force === undefined ? !bodyClasses.has(c) : !!force; if (on) bodyClasses.add(c); else bodyClasses.delete(c); return on; },
      contains(c) { return bodyClasses.has(c); },
    },
  };
  let syncCalls = 0;
  const sandbox = {
    console, Object, Array, String, Number, Math, Date, JSON, Set, Promise,
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    setTimeout() { return 0; }, clearTimeout() {},
    document: {
      readyState: 'complete', body, addEventListener() {},
      querySelectorAll(sel) { return sel === '.modal.page' ? pages : []; },
    },
    addEventListener() {},
    MHROUTER: { sync() { syncCalls++; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  /* 加载 MHESC IIFE 供 PAGES 查询打开顺序 */
  const base = read('core/base.js');
  vm.runInContext(base.slice(base.indexOf('window.MHESC = (function () {'), base.indexOf('var _shortcutEscPop')).trim(), sandbox);
  vm.runInContext(read('overlay.js'), sandbox);
  const PAGES = sandbox.PAGES;
  const MHESC = sandbox.MHESC;

  let px = null, py = null, pz = null;
  px = MHESC.push(() => px(), { page: true, el: X, tab: 'anime' });
  py = MHESC.push(() => py(), { page: true, el: Y, tab: 'anime' });
  pz = MHESC.push(() => pz(), { page: true, el: Z, tab: 'anime' });
  PAGES.rescan();
  assert.equal(Z.classList.contains('page-top'), true, '后开的 Z 即使 DOM 靠前也是栈顶');
  assert.equal(X.classList.contains('page-under'), true);
  assert.equal(Y.classList.contains('page-under'), true);
  assert.equal(body.classList.contains('page-sub'), true, '导航子页态投影 page-sub');
  assert.equal(PAGES.hasPage('lib'), false, '其它标签 hasPage 不误报');
  assert.ok(syncCalls >= 1, 'PAGES rescan 后同步 MHROUTER');

  X.hidden = Y.hidden = Z.hidden = true;
  px(); py(); pz();
  PAGES.rescan();
  assert.equal(body.classList.contains('page-sub'), false);
  assert.equal(body.classList.contains('has-page'), false);

  const dock = makePageNode('modal page pd-split', 3);
  pages.push(dock);
  PAGES.rescan();
  assert.equal(dock.classList.contains('page-under'), false, '播放器停靠 layered 页不被压');
  assert.equal(body.classList.contains('page-sub'), false, '播放器停靠 pd-split 不投影导航子页类');
  assert.equal(body.classList.contains('has-page'), true);

  const src = read('overlay.js');
  assert.ok(!src.includes('var stack = []'), 'PAGES 不再私养 stack 数组');
});

test('5) 静态契约：返回/首页槽位、圆环、毛玻璃 token、子页库图标隐藏与脚本登记', () => {
  const html = read('index.html');
  const css = read('css/10-shell.css');
  const router = read('core/router.js');
  const base = read('core/base.js');
  const overlay = read('overlay.js');
  const nav = read('core/nav.js');

  const brand = html.match(/<div class="railbrand">[\s\S]*?<\/div>/);
  assert.ok(brand && brand[0].includes('id="railBack"') && brand[0].includes('class="railback"'));
  const backTag = brand[0].match(/<button[^>]*id="railBack"[^>]*>/);
  assert.ok(backTag && backTag[0].includes('aria-label="返回（Esc）"') && !/\stitle=/.test(backTag[0]),
    '返回键用 aria-label 无障碍名且无 title 浮签');
  assert.ok(brand[0].includes('<span>返回</span>'));
  assert.ok(brand[0].includes('id="railHome"') && brand[0].includes('class="railback railhome"'),
    '首页键与返回键同源 .railback 且同处品牌槽位');
  const homeTag = brand[0].match(/<button[^>]*id="railHome"[^>]*>/);
  assert.ok(homeTag && homeTag[0].includes('aria-label="长按回到首页"') && !/\stitle=/.test(homeTag[0]),
    '首页键用 aria-label 无障碍名且无 title 浮签');
  assert.ok(brand[0].includes('<span>首页</span>'), '首页键需两字标签');
  assert.ok(brand[0].includes('viewBox="0 0 24 24"') && brand[0].includes('railhome-ring'),
    '首页键沿用同源 24×24 线性图标并带进度环');
  assert.ok(brand[0].includes('pathLength="100"') && brand[0].includes('rotate(-90 12 12)'),
    '圆环从 12 点顺时针起笔且归一化长度 100');

  const idx = (s) => html.indexOf(s);
  for (const src of ['/core/base.js', '/core/undo.js', '/core/router.js', '/core/nav.js', '/overlay.js']) {
    assert.equal(html.split('src="' + src + '"').length - 1, 1, src + ' 必须在 index.html 登记一次');
  }
  assert.ok(idx('/core/base.js') < idx('/core/router.js') && idx('/core/router.js') < idx('/core/nav.js'));
  assert.equal(html.split('src="/mini-page.js"').length - 1, 0, 'mini-page.js 不在 index.html 登记（主页面不加载小窗脚本）');
  assert.equal(read('mini.html').split('src="/mini-page.js"').length - 1, 1, 'mini-page.js 由 mini.html 自引登记一次');

  assert.ok(/\.railbrand\{[^}]*flex:0 0 140px;width:140px;min-width:140px;max-width:140px/.test(css));
  assert.ok(/@media \(max-width: 960px\)\{[\s\S]*?\.railbrand\{flex-basis:140px;width:140px;min-width:140px;max-width:140px\}/.test(css));
  assert.ok(/body\.rail-back-on \.railback\{visibility:visible;pointer-events:auto\}/.test(css));
  assert.ok(/\.railback\.railhome\{left:71px/.test(css), '首页键在返回键右侧固定间隔，不占其他槽位');
  assert.ok(/\.railhome\.holding\{background:var\(--press-bg\)/.test(css));
  assert.ok(/\.railhome\.holding \.railhome-ico\{color:var\(--accent\)\}/.test(css));
  assert.ok(/\.railhome\.holding \.railhome-ring\{opacity:1;animation:railHomeRing 500ms linear forwards\}/.test(css));
  assert.ok(/@keyframes railHomeRing\{from\{stroke-dashoffset:100\}to\{stroke-dashoffset:0\}\}/.test(css));
  assert.ok(/@media \(prefers-reduced-motion:reduce\)\{[\s\S]*?\.railhome\.holding \.railhome-ring\{animation:none;stroke-dashoffset:0\}/.test(css));
  const scrolledRule = /\.rail\.scrolled\{([^}]*)\}/.exec(css);
  assert.ok(scrolledRule && scrolledRule[1].includes('var(--glass-blur,0px)') && scrolledRule[1].includes('var(--chrome-bg)'), 'scrolled 毛玻璃走 --glass-blur 与玻璃底色 token');
  assert.ok(!/\.rail\.scrolled\{[^}]*blur\(24px\)/.test(css), 'scrolled 不写死 blur(24px)');
  assert.ok(/body\.page-sub #topViewBtn/.test(css) && /body\.page-sub #reloadLib/.test(css) && /body\.page-sub #libMoreBtn/.test(css),
    '导航子页隐藏三个库工具图标');
  assert.ok(!css.includes('!' + 'important'));

  assert.ok(router.includes('window.MHROUTER = (function') && router.includes("getElementById('railBack')"));
  assert.ok(router.includes("getElementById('railHome')") && router.includes('home: home'), 'router 应绑定首页键并导出 home');
  assert.ok(router.includes('HOLD_MS = 500') && router.includes('HOLD_SLOP = 8'));
  assert.ok(!router.includes('window.currentTab'), 'router curTab 不再优先 window.currentTab');
  assert.ok(base.includes('window.MHROUTER') && base.includes('MHROUTER.sync'));
  assert.ok(base.includes('back: function (tab) { return backAction(tab); }'));
  assert.ok(base.includes('clearTab: clearTab'), 'MHESC 应导出静默清栈 clearTab');
  assert.ok(overlay.includes('MHROUTER.sync') && nav.includes('MHROUTER.sync'));
});

test('6) MHROUTER.home：清瞬态/阅读器/弹层与整叠子页，关闭非小窗播放器，保留小窗，回根页顶部', async () => {
  const log = [];
  const main = { scrollTop: 240 };
  let rescans = 0;
  const ctxMenu = {
    id: 'ctxMenu', hidden: false,
    classList: { contains: (c) => c === 'show', remove() { } },
  };
  const aniCtx = {
    id: 'aniCtx', hidden: true, classList: { contains: () => false, remove() { } },
  };
  let plOpen = true;
  const h = loadStack({
    tab: 'anime',
    main,
    menus: [ctxMenu],
    elements: { ctxMenu, aniCtx },
    globals: {
      MHEPLIST: { closePop: () => log.push('eplist') },
      MHRT: { close: () => log.push('rt') },
      PANEL: { isOpen: () => true, close: () => log.push('panel') },
      MHMOTION: {
        hideMenu: (m) => log.push('menu:' + (m && m.id)),
        hide: () => log.push('hide'),
      },
      PAGES: { rescan: () => { rescans++; } },
      readerState: { open: true },
      readerClose: () => log.push('reader'),
    },
    MHPLAYER: {
      isOpen: () => plOpen,
      isMini: () => false,
      close: () => {
        log.push('player');
        /* 模拟真实 close()：退场落定后 S.open=false 并 resolve Promise */
        return Promise.resolve().then(() => { plOpen = false; });
      },
    },
  });

  let popX, popY, popModal, popChild, popLib;
  popX = h.MHESC.push(() => { log.push('pageX'); }, { page: true, tab: 'anime' });
  popY = h.MHESC.push(() => { log.push('onBackY'); popY(); }, {
    page: true, tab: 'anime',
    dismiss: () => { log.push('dismissY'); /* 故意不调 pop，验证 clearTab 兜底 */ },
  });
  popModal = h.MHESC.push(() => { log.push('modal'); popModal(); }, { modal: true, tab: 'anime' });
  popChild = h.MHESC.push(() => { log.push('child'); popChild(); }, { tab: 'anime' });
  popLib = h.MHESC.push(() => { log.push('lib'); popLib(); }, { page: true, tab: 'lib' });
  assert.equal(h.MHESC.hasSubpage('anime'), true);

  h.MHROUTER.home();
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(log, ['eplist', 'rt', 'menu:ctxMenu', 'panel', 'reader', 'player', 'modal', 'dismissY', 'pageX', 'child']);
  assert.equal(h.MHESC.hasSubpage('anime'), false, '当前标签整叠子页被静默清空');
  assert.equal(h.MHESC.size(), 1, '其它标签 lib 的子页不受影响');
  assert.equal(h.MHESC.hasSubpage('lib'), true);
  assert.equal(main.scrollTop, 0, '回当前标签根页顶部');
  assert.equal(rescans >= 1, true, '清栈后重扫 PAGES 投影');
  assert.equal(h.body.classList.contains('rail-back-on'), false, '当前标签已回根页，返回/首页键收起');
  assert.equal(h.homeBtn.getAttribute('aria-hidden'), 'true');
  assert.equal(h.homeBtn.tabIndex, -1);

  /* 小窗（跨标签）打开时：清本标签子页但不关小窗/不停播放 */
  const miniLog = [];
  let miniClosed = 0;
  let miniOpen = true;
  const h2 = loadStack({
    tab: 'anime',
    MHPLAYER: {
      isOpen: () => miniOpen, isMini: () => true,
      close: () => { miniClosed++; },
    },
    globals: {
      PAGES: { rescan() { } },
      MHEPLIST: { closePop() { } },
      MHRT: { close() { } },
    },
  });
  let pMini = null;
  pMini = h2.MHESC.push(() => { miniLog.push('page'); pMini(); }, { page: true, tab: 'anime' });
  assert.equal(h2.MHROUTER.shouldShow(), true);
  h2.MHROUTER.home();
  assert.deepEqual(miniLog, ['page']);
  assert.equal(miniClosed, 0, '小窗绝不被 home 关闭');
  assert.equal(miniOpen, true, '小窗继续播放');
  assert.equal(h2.body.classList.contains('rail-back-on'), false, '只剩小窗的根页不亮返回/首页键');
});

test('7) 首页键长按：500ms 圆环触发；短按/位移>8px/抬起/失焦/隐藏取消；隐藏态忽略', () => {
  const h = loadStack({
    tab: 'anime',
    main: { scrollTop: 88 },
    globals: { PAGES: { rescan() { } }, MHEPLIST: { closePop() { } }, MHRT: { close() { } } },
  });
  let closed = 0;
  function openPage() {
    let pop = null;
    pop = h.MHESC.push(() => { closed++; pop(); }, { page: true, tab: 'anime' });
    return pop;
  }
  const down = (opts) => h.homeBtn.dispatch('pointerdown', Object.assign({ button: 0, clientX: 100, clientY: 100 }, opts || {}));
  const clickEv = () => {
    const ev = { preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
    return ev;
  };

  /* 短按（<500ms）不触发首页，尾随 click 被拦截 */
  let pop = openPage();
  assert.equal(h.body.classList.contains('rail-back-on'), true);
  assert.equal(h.MHROUTER.shouldShow(), true);
  down();
  assert.equal(h.homeBtn.classList.contains('holding'), true, '按下即亮起进度环类');
  h.advance(499);
  assert.equal(closed, 0, '未满 500ms 不触发');
  assert.equal(h.homeBtn.classList.contains('holding'), true, '按住期间圆环持续');
  h.fireWindow('pointerup', {});
  assert.equal(h.homeBtn.classList.contains('holding'), false, '抬起立即重置圆环');
  h.advance(500);
  assert.equal(closed, 0, '短按松开后计时器已取消');
  const c0 = clickEv();
  h.homeBtn.dispatch('click', c0);
  assert.equal(c0.prevented, true);
  assert.equal(c0.stopped, true);
  assert.equal(h.main.scrollTop, 88, '未触发时不滚动');

  /* 位移 <=8px 仍算长按：满 500ms 触发 home；尾随 click 不产生副作用 */
  h.fireWindow('pointermove', {}); // 无坐标移动不误取消
  down();
  h.fireWindow('pointermove', { clientX: 108, clientY: 108 }); // 8px 内允许
  h.advance(499);
  assert.equal(closed, 0);
  h.advance(1);
  assert.equal(closed, 1, '满 500ms 触发并静默关闭当前标签子页');
  assert.equal(h.homeBtn.classList.contains('holding'), false, '触发后圆环收掉');
  assert.equal(h.main.scrollTop, 0, '触发后回到根页顶部');
  assert.equal(h.body.classList.contains('rail-back-on'), false, '回根页后返回/首页键收起');
  const c1 = clickEv();
  h.homeBtn.dispatch('click', c1);
  assert.equal(c1.prevented, true, '长按触发后的尾随 click 被吞掉');
  assert.equal(c1.stopped, true);
  assert.equal(closed, 1, '尾随 click 不二次触发');

  /* 位移 >8px 取消 */
  pop = openPage();
  down();
  h.fireWindow('pointermove', { clientX: 109, clientY: 100 });
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 1, '位移超过 8px 取消长按');
  h.fireWindow('pointerup', {});

  /* pointerleave / pointercancel / 窗口 blur / 页面隐藏 均取消 */
  pop(); pop = openPage();
  down();
  h.homeBtn.dispatch('pointerleave', {});
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 1);
  h.fireWindow('pointerup', {});

  down();
  h.fireWindow('pointercancel', {});
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 1);
  h.fireWindow('pointerup', {});

  down();
  h.fireWindow('blur', {});
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 1);
  h.fireWindow('pointerup', {});

  down();
  h.doc.hidden = true;
  h.fireDoc('visibilitychange', {});
  h.doc.hidden = false;
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 1);
  h.fireWindow('pointerup', {});

  /* 右键/中键不启动长按 */
  down({ button: 2 });
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  down({ button: 1 });
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 1);

  /* 按住期间再次按下：重置计时，不会提前触发 */
  down();
  h.advance(300);
  down();
  h.advance(499);
  assert.equal(closed, 1, '重新计时后 499ms 不触发');
  h.advance(1);
  assert.equal(closed, 2, '重按满 500ms 才触发');
  h.fireWindow('pointerup', {});

  /* 切标签事件取消正在进行的按住 */
  pop = openPage();
  down();
  assert.equal(h.homeBtn.classList.contains('holding'), true);
  h.fireWindow('mh:tabchange', { detail: 'anime' });
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(600);
  assert.equal(closed, 2);
  h.fireWindow('pointerup', {});

  /* 显隐投影关闭（如子页退出）同步取消按住 */
  down();
  assert.equal(h.homeBtn.classList.contains('holding'), true);
  pop();
  assert.equal(h.body.classList.contains('rail-back-on'), false);
  assert.equal(h.homeBtn.classList.contains('holding'), false, 'sync 隐藏按钮时取消长按');
  h.advance(600);
  assert.equal(closed, 2);
  h.fireWindow('pointerup', {});

  /* 根页无子页（按钮隐藏态）按下不启动 */
  down();
  assert.equal(h.homeBtn.classList.contains('holding'), false);
  h.advance(800);
  assert.equal(closed, 2);
  h.fireWindow('pointerup', {});
});
