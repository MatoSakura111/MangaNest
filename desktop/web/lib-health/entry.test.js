'use strict';

/* 两页「更多」菜单入口：漫画 openLibMore 与动画 openAnimeMore 都应有「库体检」一行，
   并把对应范围（漫画 / 动画）交给共享的 window.openLibHealth(scope)。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function mk(tag) {
  const n = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], dataset: {}, _attrs: {}, _handlers: {},
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      toggle(c, v) { const on = v === undefined ? !this._s.has(c) : !!v; if (on) this._s.add(c); else this._s.delete(c); return on; },
      contains(c) { return this._s.has(c); },
    },
  };
  Object.defineProperty(n, 'className', {
    get() { return Array.from(n.classList._s).join(' '); },
    set(v) { n.classList._s = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  Object.defineProperty(n, 'innerHTML', { get() { return n._h || ''; }, set(v) { n._h = String(v); n.children.length = 0; } });
  Object.defineProperty(n, 'textContent', { get() { return n._t || ''; }, set(v) { n._t = String(v); } });
  n.appendChild = (c) => { n.children.push(c); if (c) c.parentNode = n; return c; };
  n.removeChild = (c) => { const i = n.children.indexOf(c); if (i >= 0) n.children.splice(i, 1); return c; };
  n.addEventListener = (t, fn) => { (n._handlers[t] = n._handlers[t] || []).push(fn); };
  n.querySelectorAll = () => [];
  n.querySelector = () => null;
  n.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(n._attrs, k) ? n._attrs[k] : null);
  n.setAttribute = (k, v) => { n._attrs[k] = String(v); };
  n.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
  n.contains = () => false;
  return n;
}

function makeDocument() {
  const body = mk('body');
  body.getAttribute = () => '';
  return {
    createElement: mk,
    getElementById: () => mk('div'),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    body,
    hidden: false,
    documentElement: mk('html'),
  };
}

test('漫画「更多」：含「库体检」行，点击以漫画范围打开体检弹窗', () => {
  const calls = [];
  const doc = makeDocument();
  const window = {
    addEventListener: () => {},
    openLibHealth: (scope) => { calls.push(scope); return true; },
  };
  const ACTIONS = [];
  const MHCFG = { get: () => Promise.resolve({ config: {} }) };
  const ICON = { svg: () => '' };
  window.ICON = ICON;
  const sandbox = {
    window, document: doc, console, Promise, Math, JSON, Date, Array, Object, String, Number, Set, Map,
    ACTIONS, MHCFG, ICON,
    api: () => Promise.resolve({}),
    post: () => Promise.resolve({}),
    toast: () => {},
    escText: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    libMeta: () => ({}),
  };
  vm.createContext(sandbox);
  vm.runInContext(read('lib-actions/menu.js'), sandbox, { filename: 'menu.js' });

  let captured = null;
  let closed = 0;
  sandbox.PANEL = { open: (name, opts) => { captured = { name, opts }; }, close: () => { closed++; } };
  sandbox.SEL = { size: 0 };

  sandbox.openLibMore();
  assert.ok(captured, 'PANEL.open 应被调用');
  assert.equal(captured.name, 'libmore');
  assert.match(captured.opts.html, /data-a="health"/, '菜单应含库体检入口');
  assert.match(captured.opts.html, /库体检/, '菜单应显示「库体检」文案');

  const healthBtn = { dataset: { a: 'health' } };
  const host = { querySelectorAll: (sel) => (sel === '[data-a]' ? [healthBtn] : []) };
  captured.opts.onMount(host);
  assert.equal(typeof healthBtn.onclick, 'function', 'onMount 应给库体检按钮挂点击');
  healthBtn.onclick();
  assert.deepEqual(calls, ['manga'], '点击漫画「库体检」应以 manga 范围打开');
  assert.equal(closed, 1, '点击后应收起抽屉');
});

test('动画「更多」：含「库体检」行，点击以动画范围打开体检弹窗', () => {
  const calls = [];
  const doc = makeDocument();
  const body = mk('div');
  const icon = { svg: () => '' };
  const window = {
    addEventListener: () => {},
    openLibHealth: (scope) => { calls.push(scope); return true; },
    ICON: icon,
  };
  const AC = {
    body,
    view: () => 'thumb', sort: () => 'recent',
    data: () => null, selCount: () => 0,
    setView() {}, setSort() {}, setFilter() {}, syncFilterUI() {}, syncSelUI() {},
    load() {}, byDir() { return null; }, visibleSeries() { return []; },
  };
  const ACproxy = new Proxy(AC, { get(t, p) { return p in t ? t[p] : () => {}; } });
  const sandbox = {
    window, document: doc, console, Promise, Math, JSON, Date, Array, Object, String, Number, Set, Map,
    setTimeout, clearTimeout, requestAnimationFrame: () => {},
    localStorage: { getItem: () => null, setItem() {} },
    SEG: { sync() {}, all() {} },
    ICON: icon,
    esc: (s) => String(s == null ? '' : s),
  };
  vm.createContext(sandbox);
  vm.runInContext(read('anime/events.js'), sandbox, { filename: 'events.js' });
  assert.equal(typeof window.MHANIME_EVENTS, 'function', 'events.js 应导出工厂');
  window.MHANIME_EVENTS(ACproxy);
  assert.equal(typeof window.openAnimeMore, 'function', '工厂应挂出 openAnimeMore');

  let captured = null;
  let closed = 0;
  sandbox.PANEL = { open: (name, opts) => { captured = { name, opts }; }, close: () => { closed++; } };

  window.openAnimeMore();
  assert.ok(captured, 'PANEL.open 应被调用');
  assert.equal(captured.name, 'animemore');
  assert.match(captured.opts.html, /data-am="health"/, '动画菜单应含库体检入口');
  assert.match(captured.opts.html, /库体检/, '动画菜单应显示「库体检」文案');

  const healthBtn = { getAttribute: (k) => (k === 'data-am' ? 'health' : null) };
  const box = mk('div');
  captured.opts.onMount(box);
  assert.equal(typeof box.onclick, 'function', 'onMount 应设置菜单点击委托');
  box.onclick({ target: { closest: () => healthBtn } });
  assert.deepEqual(calls, ['anime'], '点击动画「库体检」应以 anime 范围打开');
  assert.equal(closed, 1, '点击后应收起抽屉');
});
