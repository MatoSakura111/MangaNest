'use strict';
/* 下载与队列页失败统计块：failed>0 时显示红色重试入口并整块触发重试，failed=0 保持原筛选且无重试入口。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function mkClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cs) => cs.forEach((c) => set.add(c)),
    remove: (...cs) => cs.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function mkEl(id) {
  let html = '';
  return {
    id, hidden: false, textContent: '', title: '', attrs: {}, style: {},
    classList: mkClassList(),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); },
  };
}

function loadPage() {
  let retryMissingCalls = 0;
  let retryQueueCalls = 0;
  const toastCalls = [];
  const rootHandlers = {};
  const statBtns = ['live', 'done', 'error'].map((k) => {
    const b = mkEl('stat-' + k);
    b.classList.add('dlh-stat');
    b.attrs['data-dlf'] = k;
    b.attrs['aria-pressed'] = 'false';
    return b;
  });
  const statError = statBtns[2];
  const filterBtns = ['all', 'live', 'done', 'error'].map((k) => {
    const b = mkEl('filter-' + k);
    b.attrs['data-dlf'] = k;
    b.attrs['aria-pressed'] = k === 'all' ? 'true' : 'false';
    if (k === 'all') b.classList.add('on');
    return b;
  });
  const tabRoot = {
    id: 'tab-dl',
    classList: mkClassList(),
    addEventListener(type, fn) { (rootHandlers[type] = rootHandlers[type] || []).push(fn); },
    querySelectorAll(sel) { return sel === '[data-dlf]' ? filterBtns.concat(statBtns) : []; },
    querySelector(sel) { return sel === '.dlh-stats [data-dlf="error"]' ? statError : null; },
  };
  const els = { 'tab-dl': tabRoot };
  const getEl = (id) => els[id] || (els[id] = mkEl(id));
  const document = {
    hidden: false,
    body: { dataset: { tab: 'dl' } },
    getElementById: getEl,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const winHandlers = {};
  const ctx = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date, isFinite, parseFloat, parseInt,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    document,
    queueItems: [],
    MHDL: { items: [], running: false, dest: '' },
    ANIDL: { items: [], poll() {} },
    post: () => Promise.resolve({ ok: true }),
    retryMissing: () => { retryMissingCalls++; return Promise.resolve(); },
    retryFailedInQueue: () => { retryQueueCalls++; return Promise.resolve(); },
    toast(msg) { toastCalls.push(String(msg)); },
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
    appConfirm: async () => true,
    addEventListener(type, fn) { (winHandlers[type] = winHandlers[type] || []).push(fn); },
    dispatchEvent(ev) { (winHandlers[ev.type] || []).forEach((fn) => fn(ev)); return true; },
    CustomEvent: function (type, init) { this.type = type; this.detail = init && init.detail; },
    SEG: { sync() {} },
  };
  ctx.get = getEl;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('ui-empty.js'), ctx);
  vm.runInContext(read('queue-ui/downloads.js'), ctx);
  vm.runInContext(read('queue-ui.js'), ctx);
  const click = (btn) => {
    for (const fn of rootHandlers.click || []) {
      fn({
        target: { closest: (sel) => (sel === '[data-dlf]' ? btn : null) },
        preventDefault() {}, stopPropagation() {},
      });
    }
  };
  return {
    ctx, getEl, statError, statBtns, filterBtns, click,
    retries: () => retryMissingCalls,
    queueRetries: () => retryQueueCalls,
    toasts: () => toastCalls,
  };
}

test('failed=0 时失败块无重试入口，仍走原筛选且不调用重试', () => {
  const h = loadPage();
  assert.equal(h.statError.classList.contains('has-retry'), false);
  assert.equal(h.statError.getAttribute('aria-label'), null);
  assert.equal(h.statError.getAttribute('title'), null);
  h.click(h.statError);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'error');
  assert.equal(h.retries(), 0);
  assert.equal(h.queueRetries(), 0);
});

test('failed>0 时失败块显示重试入口，整块点击调用 retryMissing 且不误改筛选', () => {
  const h = loadPage();
  h.ctx.MHDL.items = [{ id: 1, title: '坏书', status: 'error', error: '网络断开' }];
  h.ctx.MHDLPAGE.refresh();
  assert.equal(h.getEl('dlStatError').textContent, '1');
  assert.equal(h.statError.classList.contains('has-retry'), true);
  assert.equal(h.statError.getAttribute('aria-label'), '重试失败文件');
  assert.equal(h.statError.getAttribute('title'), '重试失败文件');

  h.click(h.statError);
  assert.equal(h.retries(), 1);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'all', '失败块重试不触发旧筛选');

  // 顶部筛选里的「失败」仍只做筛选，不误触重试
  h.click(h.filterBtns[3]);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'error');
  assert.equal(h.retries(), 1);

  // 进行中/已完成统计块点击仍是筛选
  h.ctx.MHDLPAGE.setFilter('all');
  h.click(h.statBtns[0]);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'live');
  assert.equal(h.retries(), 1);

  // 失败清零后重试入口隐藏
  h.ctx.MHDL.items = [];
  h.ctx.MHDLPAGE.refresh();
  assert.equal(h.statError.classList.contains('has-retry'), false);
  assert.equal(h.statError.getAttribute('aria-label'), null);
  assert.equal(h.statError.getAttribute('title'), null);
});

test('retryMissing 不可用时回退 retryFailedInQueue，再不可用则 toast 提示', () => {
  const h = loadPage();
  h.ctx.MHDL.items = [{ id: 2, title: '坏书2', status: 'error' }];
  h.ctx.MHDLPAGE.refresh();
  delete h.ctx.retryMissing;
  h.click(h.statError);
  assert.equal(h.queueRetries(), 1);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'all');
  delete h.ctx.retryFailedInQueue;
  h.click(h.statError);
  assert.equal(h.queueRetries(), 1);
  assert.equal(h.toasts().length, 1);
});
