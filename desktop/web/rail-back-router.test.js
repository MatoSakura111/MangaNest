'use strict';
/* 顶栏全局返回键 + MHROUTER / PAGES / MHESC 行为回归：
   1) curTab 只认 body.dataset.tab；显隐只认当前标签子页或本页非小窗播放器；
   2) back() 与 Esc 同走 MHESC.back，非 DOM 顺序打开的子页按 Z→Y→X 退出；
   3) overlay.js PAGES 无内部 stack，纯 CSS 投影 page-top/page-under/page-sub；
   4) 顶栏返回槽位、毛玻璃 token 与库图标隔离静态契约。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeBtn() {
  const attrs = {};
  return {
    tabIndex: -1,
    onclick: null,
    __mhBackBound: false,
    setAttribute(n, v) { attrs[n] = String(v); },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
  };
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

  const listeners = [];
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
  const document = {
    readyState: 'complete',
    body,
    getElementById(id) { return id === 'railBack' ? btn : null; },
    addEventListener() {},
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document,
    MHMOTION: { hide() {}, hideMenu() {} },
    addEventListener(type, fn) { listeners.push({ type, fn }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  if (opts.MHPLAYER) sandbox.window.MHPLAYER = opts.MHPLAYER;
  vm.runInContext(read('core/router.js'), sandbox);
  return { sandbox, listeners, body, btn, MHESC: sandbox.window.MHESC, MHROUTER: sandbox.window.MHROUTER };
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

test('1) MHROUTER.sync：只认 MHESC 当前标签子页与非小窗播放器，PAGES/小窗单独开着不点亮', () => {
  const { sandbox, body, btn, MHESC, MHROUTER } = loadStack();
  assert.equal(MHROUTER.sync(), false);
  assert.equal(body.classList.contains('rail-back-on'), false);
  assert.equal(btn.getAttribute('aria-hidden'), 'true');
  assert.equal(btn.tabIndex, -1);

  let pop = null;
  pop = MHESC.push(() => { pop(); }, { page: true });
  assert.equal(body.classList.contains('rail-back-on'), true);
  assert.equal(btn.getAttribute('aria-hidden'), 'false');
  assert.equal(btn.tabIndex, 0);
  pop();
  assert.equal(body.classList.contains('rail-back-on'), false);

  sandbox.window.PAGES = { hasPage: () => true };
  assert.equal(MHROUTER.sync(), false, 'PAGES.hasPage 平行判断不再决定返回键显隐');

  let open = true;
  sandbox.window.MHPLAYER = { isOpen: () => open, isMini: () => false, escape() {} };
  assert.equal(MHROUTER.sync(), true, '本页非小窗播放器打开显示返回键');
  sandbox.window.MHPLAYER.isMini = () => true;
  assert.equal(MHROUTER.sync(), false, '小窗态根页无子页不亮返回键');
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
    assert.equal(h.body.classList.contains('rail-back-on'), false, '退掉子页后只剩小窗不亮返回键');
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

test('5) 静态契约：返回槽位、顶栏毛玻璃 token、子页库图标隐藏与脚本登记', () => {
  const html = read('index.html');
  const css = read('css/10-shell.css');
  const router = read('core/router.js');
  const base = read('core/base.js');
  const overlay = read('overlay.js');
  const nav = read('core/nav.js');

  const brand = html.match(/<div class="railbrand">[\s\S]*?<\/div>/);
  assert.ok(brand && brand[0].includes('id="railBack"') && brand[0].includes('class="railback"'));
  assert.ok(brand[0].includes('title="返回（Esc）"') && brand[0].includes('<span>返回</span>'));

  const idx = (s) => html.indexOf(s);
  for (const src of ['/core/base.js', '/core/undo.js', '/core/router.js', '/core/nav.js', '/overlay.js']) {
    assert.equal(html.split('src="' + src + '"').length - 1, 1, src + ' 必须在 index.html 登记一次');
  }
  assert.ok(idx('/core/base.js') < idx('/core/router.js') && idx('/core/router.js') < idx('/core/nav.js'));
  assert.equal(html.split('src="/mini-page.js"').length - 1, 0, 'mini-page.js 不在 index.html 登记（主页面不加载小窗脚本）');
  assert.equal(read('mini.html').split('src="/mini-page.js"').length - 1, 1, 'mini-page.js 由 mini.html 自引登记一次');

  assert.ok(/\.railbrand\{[^}]*flex:0 0 116px;width:116px;min-width:116px;max-width:116px/.test(css));
  assert.ok(/@media \(max-width: 960px\)\{[\s\S]*?\.railbrand\{flex-basis:96px;width:96px;min-width:96px;max-width:96px\}/.test(css));
  assert.ok(/body\.rail-back-on \.railback\{visibility:visible;pointer-events:auto\}/.test(css));
  const scrolledRule = /\.rail\.scrolled\{([^}]*)\}/.exec(css);
  assert.ok(scrolledRule && scrolledRule[1].includes('var(--glass-blur,0px)') && scrolledRule[1].includes('var(--chrome-bg)'), 'scrolled 毛玻璃走 --glass-blur 与玻璃底色 token');
  assert.ok(!/\.rail\.scrolled\{[^}]*blur\(24px\)/.test(css), 'scrolled 不写死 blur(24px)');
  assert.ok(/body\.page-sub #topViewBtn/.test(css) && /body\.page-sub #reloadLib/.test(css) && /body\.page-sub #libMoreBtn/.test(css),
    '导航子页隐藏三个库工具图标');
  assert.ok(!css.includes('!' + 'important'));

  assert.ok(router.includes('window.MHROUTER = (function') && router.includes("getElementById('railBack')"));
  assert.ok(!router.includes('window.currentTab'), 'router curTab 不再优先 window.currentTab');
  assert.ok(base.includes('window.MHROUTER') && base.includes('MHROUTER.sync'));
  assert.ok(base.includes('back: function (tab) { return backAction(tab); }'));
  assert.ok(overlay.includes('MHROUTER.sync') && nav.includes('MHROUTER.sync'));
});
