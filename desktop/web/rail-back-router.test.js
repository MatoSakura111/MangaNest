'use strict';
/* 顶栏全局返回键 + MHROUTER 回归：
   1) vm 加载真实 core/base.js 的 MHESC 与 core/router.js，验证 sync() 显隐与 back()/Esc 同路径；
   2) 小窗态 + 当前标签有子页时 Esc 先退子页，回根页再按才关小窗；
   3) overlay.js rescan 调 MHROUTER.sync；
   4) index.html / 10-shell.css / 调用点静态契约。 */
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
    getElementById(id) {
      if (id === 'railBack') return btn;
      return null;
    },
    addEventListener() {},
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document,
    MHMOTION: { hide() {}, hideMenu() {} },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  if (opts.PAGES) sandbox.window.PAGES = opts.PAGES;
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

test('1) MHROUTER.sync：根页隐藏、子页/播放器显示，push/pop 自动同步', () => {
  const { sandbox, body, btn, MHESC, MHROUTER } = loadStack();
  assert.ok(MHROUTER && typeof MHROUTER.sync === 'function' && typeof MHROUTER.back === 'function',
    'window.MHROUTER 应导出 sync/back');

  /* 根页：无子页无播放器 → 隐藏但占位（body 无 rail-back-on，按钮 aria-hidden） */
  assert.equal(MHROUTER.sync(), false, '根页 sync 应返回 false');
  assert.equal(body.classList.contains('rail-back-on'), false, '根页不应有 body.rail-back-on');
  assert.equal(btn.getAttribute('aria-hidden'), 'true', '根页返回键应 aria-hidden=true');
  assert.equal(btn.tabIndex, -1, '根页返回键不可聚焦');

  /* 压入当前标签子页：push 内自动调 sync → 显示 */
  let pop = null;
  pop = MHESC.push(() => { pop(); }, { page: true });
  assert.equal(body.classList.contains('rail-back-on'), true, '有子页时应显示返回键');
  assert.equal(btn.getAttribute('aria-hidden'), 'false', '有子页时 aria-hidden=false');
  assert.equal(btn.tabIndex, 0, '有子页时返回键可聚焦');
  pop();
  assert.equal(body.classList.contains('rail-back-on'), false, '子页弹出后自动隐藏');

  /* 播放器打开（含小窗）→ 显示；关闭 → 隐藏 */
  let open = true;
  sandbox.window.MHPLAYER = { isOpen: () => open, isMini: () => false, escape() {} };
  assert.equal(MHROUTER.sync(), true, '播放器开着应显示返回键');
  assert.equal(body.classList.contains('rail-back-on'), true);
  open = false;
  assert.equal(MHROUTER.sync(), false, '播放器关闭后隐藏');
  assert.equal(body.classList.contains('rail-back-on'), false);

  /* PAGES.hasPage 路径（非 MHESC page 标记的子页也能显示） */
  sandbox.window.PAGES = { hasPage: (tab) => tab === 'anime' };
  assert.equal(MHROUTER.sync(), true, 'PAGES.hasPage 为真时应显示返回键');
  sandbox.window.PAGES = { hasPage: () => false };
  assert.equal(MHROUTER.sync(), false, 'PAGES.hasPage 为假时隐藏');
});

test('2) MHROUTER.back() 与 Esc 同路径：子页 pop、播放器非小窗优先、小窗有子页先退子页', () => {
  /* 2a. 无播放器：Esc 与 back() 都只弹当前标签子页 */
  {
    const { listeners, body, MHESC, MHROUTER } = loadStack();
    const log = [];
    let pop = null;
    pop = MHESC.push(() => { log.push('page'); pop(); }, { page: true });
    fireEscape(listeners);
    assert.deepEqual(log, ['page'], 'Esc 应弹子页');
    assert.equal(MHESC.size(), 0);
    assert.equal(body.classList.contains('rail-back-on'), false, '弹完后返回键隐藏');

    pop = MHESC.push(() => { log.push('page'); pop(); }, { page: true });
    assert.equal(MHROUTER.back(), true, 'back() 应返回 true');
    assert.deepEqual(log, ['page', 'page'], 'back() 应与 Esc 走同一子页 pop');
    assert.equal(MHESC.size(), 0);
  }

  /* 2b. 播放器非小窗：Esc 与 back() 都先交 MHPLAYER.escape，页面栈不动 */
  {
    const log = [];
    const pl = { isOpen: () => true, isMini: () => false, escape: () => log.push('player') };
    const { listeners, MHESC, MHROUTER } = loadStack({ MHPLAYER: pl });
    let pop = null;
    pop = MHESC.push(() => { log.push('page'); pop(); }, { page: true });
    fireEscape(listeners);
    assert.deepEqual(log, ['player'], '非小窗 Esc 优先播放器');
    assert.equal(MHESC.size(), 1, '页面栈保留');
    MHROUTER.back();
    assert.deepEqual(log, ['player', 'player'], 'back() 同样优先播放器');
    assert.equal(MHESC.size(), 1, '页面栈仍保留');
  }

  /* 2c. 小窗 + 当前标签有子页：先退子页，回根页后再按才关小窗；与 Esc 同路径 */
  {
    const log = [];
    let open = true;
    const pl = {
      isOpen: () => open,
      isMini: () => true,
      escape: () => { log.push('player'); open = false; },
    };
    const { listeners, body, MHESC, MHROUTER } = loadStack({ MHPLAYER: pl });
    let pop = null;
    pop = MHESC.push(() => { log.push('page'); pop(); }, { page: true });
    assert.equal(body.classList.contains('rail-back-on'), true, '小窗+子页返回键显示');

    fireEscape(listeners);
    assert.deepEqual(log, ['page'], '小窗态 Esc 先退当前标签子页');
    assert.equal(MHESC.size(), 0, '子页已退');
    assert.equal(body.classList.contains('rail-back-on'), true, '小窗仍在，返回键仍显示');

    MHROUTER.back();
    assert.deepEqual(log, ['page', 'player'], '回根页后 back() 才关小窗');
    assert.equal(body.classList.contains('rail-back-on'), false, '小窗关闭后返回键隐藏');
  }

  /* 2d. 小窗 + 子页：直接点返回键与 Esc 等价（先退子页） */
  {
    const log = [];
    const pl = { isOpen: () => true, isMini: () => true, escape: () => log.push('player') };
    const { MHESC, MHROUTER } = loadStack({ MHPLAYER: pl });
    let pop = null;
    pop = MHESC.push(() => { log.push('page'); pop(); }, { page: true });
    MHROUTER.back();
    assert.deepEqual(log, ['page'], '小窗态 back() 先退子页');
    MHROUTER.back();
    assert.deepEqual(log, ['page', 'player'], '根页再 back() 才关小窗');
  }

  /* 2e. 返回键点击绑定到 back() */
  {
    const { btn, body, MHROUTER } = loadStack();
    assert.equal(typeof btn.onclick, 'function', '#railBack 应绑定 onclick');
    assert.equal(typeof MHROUTER.back, 'function');
    assert.equal(body.classList.contains('rail-back-on'), false);
  }
});

test('3) overlay.js PAGES.rescan 调 MHROUTER.sync，并导出 hasPage', () => {
  const pages = [];
  const bodyClasses = new Set();
  const body = {
    dataset: { tab: 'lib' },
    classList: {
      toggle(c, force) {
        const on = force === undefined ? !bodyClasses.has(c) : !!force;
        if (on) bodyClasses.add(c); else bodyClasses.delete(c);
        return on;
      },
      contains(c) { return bodyClasses.has(c); },
    },
  };
  let syncCalls = 0;
  const sandbox = {
    console, Object, Array, String, Number, Math, Date, JSON, Set, Promise,
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    setTimeout() { return 0; }, clearTimeout() {},
    document: {
      readyState: 'complete',
      body,
      addEventListener() {},
      querySelectorAll(sel) {
        return sel === '.modal.page' ? pages : [];
      },
    },
    MHROUTER: { sync() { syncCalls++; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('overlay.js'), sandbox);
  const PAGES = sandbox.PAGES;
  assert.equal(typeof PAGES.hasPage, 'function', 'PAGES 应导出 hasPage');
  assert.equal(PAGES.hasPage(), false, '无页时 hasPage=false');
  assert.ok(syncCalls >= 1, '初始 scan 应调 MHROUTER.sync');

  const before = syncCalls;
  const page = {
    nodeType: 1, hidden: false, isConnected: true, __pgObs: null,
    classList: {
      set: new Set(['modal', 'page']),
      add(...cs) { cs.forEach((c) => this.set.add(c)); },
      remove(...cs) { cs.forEach((c) => this.set.delete(c)); },
      contains(c) { return this.set.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !this.set.has(c) : !!force;
        if (on) this.set.add(c); else this.set.delete(c);
        return on;
      },
    },
    attrs: {},
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); },
    setAttribute(n, v) { this.attrs[n] = String(v); },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n) ? this.attrs[n] : null; },
  };
  pages.push(page);
  PAGES.rescan();
  assert.equal(PAGES.hasPage(), true, '打开 page 后 hasPage=true');
  assert.ok(syncCalls > before, 'rescan 应再次调 MHROUTER.sync');
});

test('4) 静态契约：顶栏返回槽位、脚本登记、设置项与调用点', () => {
  const html = read('index.html');
  const css = read('css/10-shell.css');
  const router = read('core/router.js');
  const base = read('core/base.js');
  const overlay = read('overlay.js');
  const nav = read('core/nav.js');

  /* index.html 结构 */
  const brand = html.match(/<div class="railbrand">[\s\S]*?<\/div>/);
  assert.ok(brand, 'index.html 应有 .railbrand 槽位');
  assert.ok(brand[0].includes('id="railBack"'), '.railbrand 内应有 #railBack');
  assert.ok(brand[0].includes('class="railback"'), '#railBack 应有 .railback');
  assert.ok(brand[0].includes('title="返回（Esc）"'), '返回键 title 应为 返回（Esc）');
  assert.ok(brand[0].includes('aria-label="返回（Esc）"'), '返回键 aria-label 应为 返回（Esc）');
  assert.ok(brand[0].includes('<span>返回</span>'), '返回键文字应为 返回');
  assert.ok(brand[0].includes('M19.4 12H5') && brand[0].includes('M11.2 5.8 5 12l6.2 6.2'),
    '返回键应使用与 ICONS.back 同源的箭头路径');
  assert.ok(brand[0].includes('railbrand-mark') && brand[0].includes('railbrand-txt'),
    '品牌图标/字标应保留在同一槽位');
  assert.ok(brand[0].indexOf('railBack') < brand[0].indexOf('railbrand-mark'), '返回键与品牌同槽位');

  /* 脚本登记一次且顺序：base → undo → router → nav → overlay */
  const idx = (s) => html.indexOf(s);
  for (const src of ['/core/base.js', '/core/undo.js', '/core/router.js', '/core/nav.js', '/overlay.js']) {
    assert.equal(html.split('src="' + src + '"').length - 1, 1, src + ' 必须在 index.html 登记一次');
  }
  assert.ok(idx('/core/base.js') < idx('/core/router.js'), 'router.js 应在 base.js 之后');
  assert.ok(idx('/core/router.js') < idx('/core/nav.js'), 'router.js 应在 nav.js 之前');
  assert.ok(idx('/core/router.js') < idx('/overlay.js'), 'router.js 应在 overlay.js 之前');
  assert.ok(idx('/core/base.js') < idx('/core/undo.js'), 'undo.js 应在 core 脚本区（base.js 之后）');

  /* 设置项占位 */
  assert.ok(html.includes('<label class="check"><input type="checkbox" id="pdPeekSw" checked><span>停靠时左页默认收起</span></label>'),
    'index.html 应有 #pdPeekSw 复选框');

  /* CSS 归属 10-shell.css：固定槽宽 + visibility 切换 + 窄窗 96px + 无 !important */
  assert.ok(/\.railbrand\{[^}]*flex:0 0 116px;width:116px;min-width:116px;max-width:116px/.test(css),
    '.railbrand 应固定 116px 槽宽');
  assert.ok(/@media \(max-width: 960px\)\{[\s\S]*?\.railbrand\{flex-basis:96px;width:96px;min-width:96px;max-width:96px\}/.test(css),
    '960 窄窗 .railbrand 应收窄到 96px');
  const backRule = /\.railback\{([^}]*)\}/.exec(css);
  assert.ok(backRule, '10-shell.css 应有 .railback 规则');
  assert.ok(/visibility:hidden/.test(backRule[1]), '.railback 默认 visibility:hidden 占位');
  assert.ok(!/display\s*:\s*none/.test(backRule[1]), '.railback 不得用 display:none');
  assert.ok(/body\.rail-back-on \.railback\{visibility:visible;pointer-events:auto\}/.test(css),
    'body.rail-back-on 应显示返回键');
  assert.ok(/body\.rail-back-on \.railbrand-mark,\s*\n?body\.rail-back-on \.railbrand-txt\{visibility:hidden\}/.test(css),
    'body.rail-back-on 应隐藏品牌图标与文字（visibility）');
  assert.ok(!css.includes('!important'), '10-shell.css 不得含 !important');

  /* router API 与调用点 */
  assert.ok(router.includes('window.MHROUTER = (function'), 'router.js 应挂 window.MHROUTER');
  assert.ok(/return \{ back: back, sync: sync/.test(router), 'MHROUTER 应导出 back/sync');
  assert.ok(router.includes("getElementById('railBack')"), 'router.js 应绑定 #railBack');
  assert.ok(base.includes('window.MHROUTER') && base.includes('MHROUTER.sync'), 'base.js push/pop 应调 MHROUTER.sync');
  assert.ok(base.includes('back: function (tab) { return backAction(tab); }'), 'MHESC 应导出 back(tab)');
  assert.ok(/pl\.isMini/.test(base) && /hasSubpage\(tab\)/.test(base), 'base.js Esc 应处理小窗+子页优先级');
  assert.ok(overlay.includes('MHROUTER.sync'), 'overlay.js rescan 应调 MHROUTER.sync');
  assert.ok(nav.includes('MHROUTER.sync'), 'core/nav.js gotoTab 应调 MHROUTER.sync');
});
