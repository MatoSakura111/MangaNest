'use strict';

/* detail/fill.js 下载中那一行的行为回归（真加载模块 + 迷你 DOM，非源码字符串断言）。
   覆盖：pendOfDir 只选真正活动下载任务（排除 paused/error/done/progress>=0.999）；
   全不活动时不渲染；本地已齐时撤掉旧的「正在下载」行；活动行带取消按钮与 hash。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const FILL_SRC = fs.readFileSync(path.join(__dirname, 'detail', 'fill.js'), 'utf8');
const D3_SRC = fs.readFileSync(path.join(__dirname, 'dedup-d3.js'), 'utf8');

/* 迷你 DOM：只实现 fill.js 在这条路径上用到的节点操作。 */
function makeEl(tag) {
  const e = {
    tagName: tag || 'div',
    className: '',
    innerHTML: '',
    textContent: '',
    children: [],
    parentNode: null,
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    insertBefore(c, ref) {
      c.parentNode = this;
      const i = this.children.indexOf(ref);
      if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c);
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    querySelector(sel) { return findIn(this, sel); },
    querySelectorAll() { return []; },
  };
  return e;
}

function findIn(el, sel) {
  if (sel === '[data-pendrow]') {
    return el.children.filter((c) => c.getAttribute('data-pendrow') !== null)[0] || null;
  }
  if (sel === '.eplist') return el._eplist || null;
  if (sel === '[data-fillbox]') return el._fillbox || null;
  if (sel === '.mbody') return el._mbody || el;
  if (sel === '[data-fillmsg]') return null;
  if (sel === 'span') { if (!el._span) el._span = makeEl('span'); return el._span; }
  return null;
}

function loadFill(opts) {
  opts = opts || {};
  const created = [];
  const apiCalls = [];
  const sandbox = {
    window: {},
    document: {
      hidden: false,
      createElement: (t) => { const e = makeEl(t); created.push(e); return e; },
    },
    Number, Math, String, Object, Array, JSON, Date, Promise,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    console,
  };
  sandbox.api = (p) => {
    apiCalls.push(p);
    if (String(p).indexOf('/api/anime/dl/list') === 0) {
      return Promise.resolve({ ok: true, engineStarted: true, items: opts.items || [] });
    }
    return Promise.resolve({ series: [] });
  };
  sandbox.post = () => Promise.resolve({ ok: true });
  sandbox.toast = () => {};
  vm.createContext(sandbox);
  vm.runInContext(D3_SRC, sandbox);
  vm.runInContext(FILL_SRC, sandbox, { filename: 'detail/fill.js' });
  const D = {
    ctx: { data: () => ({ series: [] }) },
    esc: (x) => String(x == null ? '' : x),
    api: sandbox.api,
    post: sandbox.post,
    toast: sandbox.toast,
    MHMOTION: {},
    pendLine: (p) => ('DL ' + (p && p.hash)),
    fillMissing: () => {},
    wireBrush: () => {},
  };
  const FILL = sandbox.window.MHANIME_DETAIL_FILL(D);
  const wrap = makeEl('div');
  const eplist = makeEl('div');
  eplist.className = 'eplist';
  eplist.parentNode = wrap;
  wrap._eplist = eplist;
  const K = {
    s: opts.s || { dir: 'D:\\A', online: false, name: 't', count: 0 },
    wrap,
    haveEps: opts.haveEps || [],
    missing: opts.missing || [],
    bindResearch: () => {},
    bindCancelDl: () => {},
    isClosed: () => false,
    isInLib: () => true,
    setBgm: () => {},
  };
  const fill = FILL.create(K);
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return { fill, wrap, created, apiCalls, flush };
}

test('pendOfDir 只选真正活动任务：排除 paused/error/done/progress>=0.999', async () => {
  const dir = 'D:\\A';
  const items = [
    { hash: 'paused1', path: dir, progress: 0.5, state: 'paused' },
    { hash: 'err1', path: dir, progress: 0.3, state: 'error' },
    { hash: 'done1', path: dir, progress: 1, done: true },
    { hash: 'near', path: dir, progress: 0.999, state: 'live' },
    { hash: 'live1', path: dir, progress: 0.11, state: 'live', added: 5 },
  ];
  const h = loadFill({ items, s: { dir, online: false, name: 't', count: 0 }, haveEps: [] });
  h.fill.liveTick();
  await h.flush();
  const row = h.wrap.querySelector('[data-pendrow]');
  assert.ok(row, '渲染出下载行');
  assert.equal(row.getAttribute('data-hash'), 'live1', '只选中 live 任务');
  assert.ok(row.innerHTML.includes('data-a="dlcancel"'), '行内带取消按钮');
  assert.ok(row.innerHTML.includes('data-hash="live1"'), '取消按钮带任务 hash');
});

test('pendOfDir 全是挂起/错误/完成时不渲染正在下载行', async () => {
  const dir = 'D:\\A';
  const items = [
    { hash: 'a', path: dir, progress: 0.5, state: 'paused' },
    { hash: 'b', path: dir, progress: 0.3, state: 'error' },
    { hash: 'c', path: dir, done: true, progress: 1 },
  ];
  const h = loadFill({ items, s: { dir, online: false, name: 't', count: 0 }, haveEps: [] });
  h.fill.liveTick();
  await h.flush();
  assert.equal(h.wrap.querySelector('[data-pendrow]'), null, '无下载行');
});

test('本地已齐（放送数已覆盖）时撤掉旧的正在下载行', async () => {
  const dir = 'D:\\A';
  const haveEps = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const h = loadFill({
    items: [{ hash: 'live1', path: dir, progress: 0.11, state: 'live' }],
    s: { dir, online: false, name: 't', count: 12, bgmAired: 12 },
    haveEps,
  });
  const pre = makeEl('div');
  pre.setAttribute('data-pendrow', '1');
  pre.setAttribute('data-hash', 'live1');
  pre.parentNode = h.wrap;
  h.wrap.children.push(pre);
  assert.ok(h.wrap.querySelector('[data-pendrow]'), '预置旧行存在');
  h.fill.liveTick();
  await h.flush();
  assert.equal(h.wrap.querySelector('[data-pendrow]'), null, '本地已齐后旧行被撤掉');
});
