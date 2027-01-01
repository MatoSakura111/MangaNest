'use strict';
/* FX6 R3-6：失败统计卡点击=筛选 error 桶，重试拆到卡片旁独立小按钮；
   新控件复用现有 dlh-card-acts / ghost small 类，不写内联样式或裸色值。 */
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

function matches(node, sel) {
  if (!node || typeof node.getAttribute !== 'function') return false;
  if (sel === '[data-dlf]') return node.getAttribute('data-dlf') != null;
  if (sel === '[data-dl-retry]') return node.getAttribute('data-dl-retry') != null;
  if (sel === '[data-dl-act]') return node.getAttribute('data-dl-act') != null;
  if (sel === '[data-btps]') return node.getAttribute('data-btps') != null;
  if (sel === '[data-btdel]') return node.getAttribute('data-btdel') != null;
  return false;
}

function mkNode(tag) {
  let html = '';
  const node = {
    tagName: String(tag || 'div').toUpperCase(), id: '', hidden: false, textContent: '', title: '',
    attrs: {}, className: '', style: {}, children: [], parentNode: null, classList: mkClassList(),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(child) {
      if (child.parentNode && child.parentNode.children) {
        const arr = child.parentNode.children;
        const i = arr.indexOf(child);
        if (i >= 0) arr.splice(i, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode.children) {
        const arr = child.parentNode.children;
        const i = arr.indexOf(child);
        if (i >= 0) arr.splice(i, 1);
      }
      const at = this.children.indexOf(ref);
      child.parentNode = this;
      if (at < 0) this.children.push(child);
      else this.children.splice(at, 0, child);
      return child;
    },
    closest(sel) {
      let n = this;
      while (n) {
        if (matches(n, sel)) return n;
        n = n.parentNode;
      }
      return null;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); },
  };
  return node;
}

function loadPage() {
  let retryMissingCalls = 0;
  let retryQueueCalls = 0;
  const toasts = [];
  const created = [];
  const rootHandlers = {};
  const statBtns = ['live', 'done', 'error'].map((k) => {
    const b = mkNode('button');
    b.id = 'stat-' + k;
    b.classList.add('dlh-stat');
    b.setAttribute('data-dlf', k);
    b.setAttribute('aria-pressed', 'false');
    return b;
  });
  const statError = statBtns[2];
  const statChild = mkNode('span');
  statError.appendChild(statChild);
  const statsBox = mkNode('div');
  statsBox.className = 'dlh-stats';
  statsBox.appendChild(statBtns[0]);
  statsBox.appendChild(statBtns[1]);
  statsBox.appendChild(statError);
  const filterBtns = ['all', 'live', 'done', 'error'].map((k) => {
    const b = mkNode('button');
    b.id = 'filter-' + k;
    b.setAttribute('data-dlf', k);
    b.setAttribute('aria-pressed', k === 'all' ? 'true' : 'false');
    if (k === 'all') b.classList.add('on');
    return b;
  });
  const els = {};
  const findRetry = () => {
    const stack = [statsBox];
    while (stack.length) {
      const n = stack.shift();
      if (n.getAttribute && n.getAttribute('data-dl-retry') != null) return n;
      for (const c of n.children || []) stack.push(c);
    }
    return null;
  };
  const tabRoot = {
    id: 'tab-dl',
    classList: mkClassList(),
    addEventListener(type, fn) { (rootHandlers[type] = rootHandlers[type] || []).push(fn); },
    querySelectorAll(sel) { return sel === '[data-dlf]' ? filterBtns.concat(statBtns) : []; },
    querySelector(sel) {
      if (sel === '.dlh-stats [data-dlf="error"]') return statError;
      if (sel === '[data-dl-retry]') return findRetry();
      return null;
    },
  };
  els['tab-dl'] = tabRoot;
  const getEl = (id) => els[id] || (els[id] = mkNode('div'));
  const document = {
    hidden: false,
    body: { dataset: { tab: 'dl' } },
    getElementById: getEl,
    createElement(tag) { const n = mkNode(tag); created.push({ tag, node: n }); return n; },
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const winHandlers = {};
  const ctx = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date, isFinite, parseFloat, parseInt,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    document,
    queueItems: [],
    MHDL: {
      running: false, dest: '',
      items: [
        { id: 1, title: '坏书甲', status: 'error', done: 0, pages: 4, error: '网络断开' },
        { id: 2, title: '好书乙', status: 'done', done: 3, pages: 3, format: 'folder' },
      ],
    },
    ANIDL: { items: [], poll() {} },
    post: () => Promise.resolve({ ok: true }),
    api: async () => ({ download: { items: [], running: false } }),
    retryMissing: () => { retryMissingCalls++; return Promise.resolve(); },
    retryFailedInQueue: () => { retryQueueCalls++; return Promise.resolve(); },
    toast(msg) { toasts.push(String(msg)); },
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
    appConfirm: async () => true,
    addEventListener(type, fn) { (winHandlers[type] = winHandlers[type] || []).push(fn); },
    dispatchEvent(ev) { (winHandlers[ev.type] || []).forEach((fn) => fn(ev)); return true; },
    CustomEvent: function (type, init) { this.type = type; this.detail = init && init.detail; },
    SEG: { sync() {} },
    redrawQueueNow() {},
  };
  ctx.get = getEl;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('ui-empty.js'), ctx);
  vm.runInContext(read('queue-ui/downloads.js'), ctx);
  vm.runInContext(read('queue-ui.js'), ctx);
  const click = (node) => {
    for (const fn of rootHandlers.click || []) {
      fn({ target: node, preventDefault() {}, stopPropagation() {} });
    }
  };
  return {
    ctx, els, getEl, statError, statChild, statBtns, filterBtns, created, click,
    retryBtn: findRetry,
    retries: () => retryMissingCalls,
    queueRetries: () => retryQueueCalls,
    toasts: () => toasts,
  };
}

test('有失败时点统计卡筛选出失败行，点独立重试按钮才触发重试且不改筛选', () => {
  const h = loadPage();
  const retry = h.retryBtn();
  assert.ok(retry, '卡片旁应生成独立重试按钮');
  assert.equal(retry.className, 'ghost small', '沿用现有按钮样式类');
  assert.equal(retry.hidden, false);
  assert.equal(retry.textContent, '重试失败（1）');
  assert.equal(retry.getAttribute('aria-label'), '重试失败文件');
  assert.equal(retry.getAttribute('title'), '重试失败文件');
  const wrap = retry.parentNode;
  assert.equal(wrap.className, 'dlh-card-acts', '复用现有布局类承载卡片+重试按钮');
  assert.equal(wrap.children[0], h.statError, '失败统计卡仍在原网格槽位');
  assert.equal(wrap.children[1], retry);
  assert.equal(retry.getAttribute('style'), null, '不写内联裸样式');
  assert.ok(h.created.every((c) => !c.node.attrs.style), '动态创建节点不写内联样式');

  assert.equal(h.statError.getAttribute('aria-label'), '筛选失败任务');
  assert.equal(h.statError.getAttribute('title'), '查看失败任务');

  // 点击统计卡内的子节点（图标/文字）也走 closest 筛选 error
  h.click(h.statChild);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'error');
  const listHtml = h.getEl('dlMangaList').innerHTML;
  assert.ok(listHtml.includes('坏书甲'), '筛选 error 后应显示失败行');
  assert.ok(!listHtml.includes('好书乙'), '筛选 error 后不应显示已完成行');
  assert.equal(h.statError.getAttribute('aria-pressed'), 'true');
  assert.equal(h.retries(), 0, '点统计卡不再触发重试');

  // 点重试按钮（含其内部子节点）触发重试，筛选保持 error
  const retryIcon = mkNode('path');
  retry.appendChild(retryIcon);
  h.click(retryIcon);
  assert.equal(h.retries(), 1);
  assert.equal(h.queueRetries(), 0);
  assert.equal(h.ctx.MHDLPAGE.filter(), 'error', '重试不改当前筛选');
});

test('失败清零后重试按钮隐藏，统计卡恢复普通无筛选提示', () => {
  const h = loadPage();
  const retry = h.retryBtn();
  h.ctx.MHDL.items = h.ctx.MHDL.items.filter((it) => it.status !== 'error');
  h.ctx.MHDLPAGE.setFilter('all');
  assert.equal(retry.hidden, true);
  assert.equal(h.statError.classList.contains('has-retry'), false);
  assert.equal(h.statError.getAttribute('aria-label'), null);
  assert.equal(h.statError.getAttribute('title'), null);
  assert.ok(h.getEl('dlMangaList').innerHTML.includes('好书乙'));
});
