'use strict';
/* 下载页控制器定时器生命周期：仅 tab-dl 可见且非 document.hidden 时运行，幂等不叠加、切走即停。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function mkClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
    toggle(c, f) { const on = f === undefined ? !set.has(c) : !!f; if (on) set.add(c); else set.delete(c); return on; },
  };
}

function makeHarness(tabInit = 'lib') {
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
  let redraws = 0;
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
    redrawQueueNow() { redraws++; },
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
  const runIntervals = () => { for (const it of [...intervals.values()]) it.fn(); };
  return {
    ctx, intervals, document, filterBtns, runIntervals, redraws: () => redraws,
    getElById: getEl,    emitDoc(type) { if (docHandlers[type]) docHandlers[type]({ type }); },
    emitWin(type) { (winHandlers[type] || []).forEach((fn) => fn({ type, detail: document.body.dataset.tab })); },
    clickFilter(f) {
      const btn = filterBtns.find((b) => b.getAttribute('data-dlf') === f);
      (rootHandlers.click || []).forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-dlf]' ? btn : null) }, preventDefault() {}, stopPropagation() {} }));
    },
  };
}

test('非下载页且空闲时 ensureTick 不建定时器；切到 tab-dl 只建 1 个，切走立即停表', () => {
  const h = makeHarness('lib');
  h.ctx.MHDLPAGE.ensureTick();
  assert.equal(h.intervals.size, 0, 'lib 页空闲不起轮询');

  h.document.body.dataset.tab = 'dl';
  h.emitWin('mh:tabchange');
  assert.equal(h.intervals.size, 1, '进入下载页启动轮询');
  h.ctx.MHDLPAGE.ensureTick();
  h.ctx.MHDLPAGE.ensureTick();
  assert.equal(h.intervals.size, 1, '重复 ensureTick 不叠加 interval');

  h.document.body.dataset.tab = 'anime';
  h.emitWin('mh:tabchange');
  assert.equal(h.intervals.size, 0, '离开下载页立即停表，即使 BT 未完成也不后台空转');
});

test('document.hidden 时 interval 回调自动停表，恢复可见且仍在下载页时重启', () => {
  const h = makeHarness('dl');
  h.ctx.MHDLPAGE.ensureTick();
  assert.equal(h.intervals.size, 1);

  h.document.hidden = true;
  h.runIntervals();
  assert.equal(h.intervals.size, 0, '页面隐藏后停表');
  h.ctx.MHDLPAGE.ensureTick();
  assert.equal(h.intervals.size, 0, '隐藏时不重启');

  h.document.hidden = false;
  h.emitDoc('visibilitychange');
  assert.equal(h.intervals.size, 1, 'visibilitychange 恢复可见时自动重启');
});

test('点击筛选按钮与统计卡真实切换 curFilter、aria-pressed 并触发重画', () => {
  const h = makeHarness('dl');
  h.clickFilter('done');
  assert.equal(h.ctx.MHDLPAGE.filter(), 'done');
  assert.ok(h.ctx.SEG.calls.some((el) => el === h.getElById('dlFilter')), '切换筛选时调 SEG.sync 移动原生滑块');
  assert.equal(h.filterBtns[2].classList.contains('on'), true);
  assert.equal(h.filterBtns[2].getAttribute('aria-pressed'), 'true');
  assert.equal(h.filterBtns[0].getAttribute('aria-pressed'), 'false');
  const before = h.redraws();
  h.clickFilter('error');
  assert.equal(h.ctx.MHDLPAGE.filter(), 'error');
  assert.equal(h.redraws(), before + 1, '筛选变化触发上传队列重画');
  h.ctx.MHDLPAGE.setFilter('unknown');
  assert.equal(h.ctx.MHDLPAGE.filter(), 'all', '非法筛选值归一化为 all');
});
