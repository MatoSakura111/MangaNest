'use strict';
/* 分段选择控件统一向原生 #aniSortSw 的 .seg + .seg-thumb 看齐：
   行为断言（真实 queue-ui.js + downloads.js 点击 data-dlf=done 时真实调 SEG.sync(#dlFilter)），
   以及两处 .seg 覆盖参数化同心公式的静态契约断言。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function mkClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle(c, f) { const on = f === undefined ? !set.has(c) : !!f; if (on) set.add(c); else set.delete(c); return on; },
  };
}

function makeHarness(tabInit = 'dl') {
  let nextId = 1;
  const intervals = new Map();
  const winHandlers = {};
  const docHandlers = {};
  const filterBtns = ['all', 'live', 'done', 'error'].map((k) => ({
    attrs: { 'data-dlf': k, 'aria-pressed': k === 'all' ? 'true' : 'false' },
    classList: mkClassList(),
    getAttribute(n) { return this.attrs[n] || null; },
    setAttribute(n, v) { this.attrs[n] = String(v); },
  }));
  if (filterBtns[0]) filterBtns[0].classList.add('on');
  const rootHandlers = {};
  const tabRoot = {
    classList: mkClassList(),
    addEventListener(type, fn) { (rootHandlers[type] = rootHandlers[type] || []).push(fn); },
    querySelectorAll(sel) { return sel === '[data-dlf]' ? filterBtns : []; },
  };
  const els = { 'tab-dl': tabRoot };
  const getEl = (id) => els[id] || (els[id] = {
    id, hidden: false, textContent: '', innerHTML: '', title: '', classList: mkClassList(),
    addEventListener(type, fn) { (rootHandlers[type] = rootHandlers[type] || []).push(fn); },
    querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null,
  });
  const document = {
    hidden: false,
    body: { dataset: { tab: tabInit } },
    getElementById: getEl,
    querySelectorAll: () => [],
    addEventListener(type, fn) { docHandlers[type] = fn; },
  };
  const ctx = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date, isFinite,
    setInterval(fn, ms) { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn) { fn(); return 1; }, clearTimeout() {},
    document,
    queueItems: [],
    MHDL: { items: [], running: false },
    ANIDL: { items: [], poll() {} },
    api: async () => ({ download: { items: [], running: false } }),
    pollQueue() {},
    redrawQueueNow() {},
    SEG: { calls: [], sync(el) { this.calls.push(el); } },
    toast() {}, esc: (s) => String(s), fmtBytes: (n) => String(n),
    addEventListener(type, fn) { (winHandlers[type] = winHandlers[type] || []).push(fn); },
    dispatchEvent(ev) { (winHandlers[ev.type] || []).forEach((fn) => fn(ev)); },
    CustomEvent: function (type, init) { this.type = type; this.detail = init && init.detail; },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('lib-dom.js'), ctx);
  vm.runInContext(read('ui-empty.js'), ctx);
  vm.runInContext(read('queue-ui/downloads.js'), ctx);
  vm.runInContext(read('queue-ui.js'), ctx);
  return {
    ctx, filterBtns, getElById: getEl,
    clickFilter(f) {
      const btn = filterBtns.find((b) => b.getAttribute('data-dlf') === f);
      (rootHandlers.click || []).forEach((fn) => fn({
        target: { closest: (sel) => (sel === '[data-dlf]' ? btn : null) },
        preventDefault() {}, stopPropagation() {},
      }));
    },
  };
}

test('点击 #tab-dl 的 data-dlf=done 按钮时真实调用 window.SEG.sync 且传入 #dlFilter 元素', () => {
  const h = makeHarness('dl');
  const dlFilter = h.getElById('dlFilter');
  h.ctx.SEG.calls.length = 0;              // 排除初始化那次，只验证点击后确有调用
  h.clickFilter('done');
  assert.equal(h.ctx.MHDLPAGE.filter(), 'done');
  assert.ok(h.ctx.SEG.calls.length >= 1, '切换筛选后应调用 SEG.sync');
  assert.ok(h.ctx.SEG.calls.some((el) => el === dlFilter), 'SEG.sync 的入参必须是 #dlFilter 元素');
});

test('#dlFilter 在 index.html 中属于 class="seg" 且紧跟包含 .seg-thumb', () => {
  const html = read('index.html');
  const m = html.match(/<div class="([^"]*)" id="dlFilter"[^>]*>\s*<span class="seg-thumb"/);
  assert.ok(m, '#dlFilter 应是 seg 容器且紧随 <span class="seg-thumb">');
  assert.ok(/^seg(\s|$)/.test(m[1]), '#dlFilter 的 class 应以 seg 起头，实际为 "' + m[1] + '"');
});

test('08b-interactions2.css 基座含同心圆角公式 calc(var(--seg-r) - var(--seg-pad))', () => {
  const css = read('css/08b-interactions2.css');
  assert.ok(css.includes('calc(var(--seg-r) - var(--seg-pad))'), '基座 .seg 必须用同心公式算内半径');
});

function block(css, selector) {
  const i = css.indexOf(selector + '{');
  assert.ok(i >= 0, '找不到选择器块：' + selector);
  const j = css.indexOf('}', i);
  return css.slice(i, j + 1);
}

test('08c-online.css #onHead .onscope-seg 走 --seg-pad:2px 且不再写死 padding:2px / background / border-radius', () => {
  const css = read('css/08c-online.css');
  const b = block(css, '#onHead .onscope-seg');
  assert.ok(b.includes('--seg-pad:2px'), '应设 --seg-pad:2px');
  assert.ok(!/padding\s*:\s*2px/.test(b), '不应再写死 padding:2px（改由基座吃）');
  assert.ok(!/background\s*:\s*rgba\(128,140,155/.test(b), '不应再重复写死 track 背景色');
  assert.ok(!/border-radius\s*:\s*\d+px/.test(b), '不应再写死 border-radius（由基座 --seg-r 给）');
  const btn = block(css, '#onHead .onscope-seg button');
  assert.ok(!/border-radius\s*:\s*8px/.test(btn), '按钮 border-radius:8px 应删掉，由基座同心公式算出');
});

test('14-detail-c.css .andetseg 走 --seg-pad:2px/--seg-r:10px，按钮 26px 高', () => {
  const css = read('css/14-detail-c.css');
  const b = block(css, '.modal.anidetail.dl-c .cardmain .andetseg');
  assert.ok(b.includes('--seg-pad:2px'), '.andetseg 应设 --seg-pad:2px');
  assert.ok(b.includes('--seg-r:10px'), '.andetseg 应设 --seg-r:10px');
  assert.ok(!/padding\s*:\s*2px/.test(b), '.andetseg 不应再写死 padding:2px');
  assert.ok(!/border-radius\s*:\s*10px/.test(b), '.andetseg 不应再写死 border-radius:10px');
  assert.ok(!/background\s*:\s*rgba\(128,140,155/.test(b), '.andetseg 不应再写死 track 背景色');
  const btn = block(css, '.modal.anidetail.dl-c .cardmain .andetseg button');
  assert.ok(/height\s*:\s*26px/.test(btn), '按钮高度应为 26px（26+2*2+2px 边框=32px 等高 oskeep）');
  assert.ok(/line-height\s*:\s*26px/.test(btn), '按钮 line-height 应为 26px');
});

test('两个改过的 CSS 禁用强制优先级声明', () => {
  const bang = '!' + 'important';
  for (const rel of ['css/08c-online.css', 'css/14-detail-c.css']) {
    const css = read(rel);
    assert.ok(!css.includes(bang), rel + ' 不应含强制优先级声明');
  }
});
