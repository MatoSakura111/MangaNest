'use strict';

/* 工具头行吸顶判态（sticky-head.js）行为契约：
   1) 对 .anihead / #tab-lib .libhead / #onlinePane #onHead 三处各注册一次 observer 并插入哨兵；
   2) IO 进入/离开回调正确 toggle is-stuck（离开且头行有高度=吸顶）；
   3) 无 IntersectionObserver 环境下不启用、不抛错；
   4) destroy 断开 observer、移除哨兵、清空登记不泄漏。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const stickyJs = fs.readFileSync(path.join(__dirname, 'sticky-head.js'), 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    add: (...cs) => cs.forEach((c) => { if (c) set.add(c); }),
    remove: (...cs) => cs.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
    _set: set,
  };
}

function makeEl(tag) {
  const el = { tagName: String(tag || 'div').toUpperCase(), style: {}, parentNode: null, attrs: {}, _cls: new Set() };
  el.classList = makeClassList();
  Object.defineProperty(el, 'className', {
    get() { return Array.from(el._cls).join(' '); },
    set(v) { el._cls.clear(); String(v || '').split(/\s+/).forEach((c) => { if (c) el._cls.add(c); }); },
  });
  el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
  el.getAttribute = (k) => (k in el.attrs ? el.attrs[k] : null);
  return el;
}

function makeParent(children) {
  const p = {
    children: children.slice(),
    insertBefore(node, ref) {
      if (node.parentNode) node.parentNode.removeChild(node);
      const i = this.children.indexOf(ref);
      node.parentNode = this;
      if (i < 0) this.children.push(node); else this.children.splice(i, 0, node);
      return node;
    },
    removeChild(node) {
      const i = this.children.indexOf(node);
      if (i >= 0) this.children.splice(i, 1);
      node.parentNode = null;
      return node;
    },
  };
  children.forEach((c) => { c.parentNode = p; });
  return p;
}

function makeIOFactory() {
  const instances = [];
  function IO(cb, opts) {
    this.cb = cb;
    this.__cb = cb;
    this.opts = opts;
    this.targets = [];
    this.disconnected = false;
    instances.push(this);
  }
  IO.prototype.observe = function (t) { this.targets.push(t); };
  IO.prototype.unobserve = function () {};
  IO.prototype.disconnect = function () { this.disconnected = true; };
  return { IO, instances };
}

function buildEnv({ withIO = true } = {}) {
  const animeHead = makeEl('div'); animeHead.offsetHeight = 32;
  const libHead = makeEl('div'); libHead.offsetHeight = 32;
  const onHead = makeEl('div'); onHead.offsetHeight = 32;
  makeParent([animeHead]);
  makeParent([libHead]);
  makeParent([onHead]);

  const mainStub = {};
  const doc = {
    readyState: 'complete',
    querySelector(sel) { return sel === 'main' ? mainStub : null; },
    querySelectorAll(sel) {
      if (sel === '.anihead') return [animeHead];
      if (sel === '#tab-lib .libhead') return [libHead];
      if (sel === '#onlinePane #onHead') return [onHead];
      return [];
    },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
  };

  const winListeners = {};
  const win = {
    document: doc,
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
  };
  let ioInstances = [];
  if (withIO) {
    const f = makeIOFactory();
    win.IntersectionObserver = f.IO;
    ioInstances = f.instances;
  }

  const ctx = { window: win, document: doc, Math, Array, Object };
  vm.createContext(ctx);
  vm.runInContext(stickyJs, ctx, { filename: 'sticky-head.js' });

  return { window: win, document: doc, heads: { anime: animeHead, lib: libHead, online: onHead }, ioInstances, winListeners };
}

test('对三个头行各注册一次 observer 并在其前插入哨兵', () => {
  const env = buildEnv();
  assert.equal(env.window.MHSticky._observed.length, 3, '应观察 .anihead / #tab-lib .libhead / #onlinePane #onHead 三处');
  for (const key of ['anime', 'lib', 'online']) {
    const head = env.heads[key];
    const entry = head.__mhStickyHead;
    assert.ok(entry, `${key} 头行应已登记 observer`);
    assert.equal(entry.io.targets.length, 1, `${key} 的 observer 应恰好观察 1 个哨兵`);
    assert.ok(head.parentNode.children.indexOf(entry.sentinel) >= 0, `${key} 头行前应插入哨兵`);
    assert.ok(entry.io.targets[0] === entry.sentinel, `${key} 观察目标应为该哨兵`);
    assert.equal(entry.sentinel.getAttribute('aria-hidden'), 'true', '哨兵对无障碍树隐藏');
  }
});

test('IO 离开顶部时加 is-stuck，重新进入时移除；头行无高度（隐藏）时不加', () => {
  const env = buildEnv();
  const head = env.heads.anime;
  const io = head.__mhStickyHead.io;

  io.__cb([{ isIntersecting: false }]);
  assert.equal(head.classList.contains('is-stuck'), true, '哨兵滚出 main 顶部 → 吸顶态');

  io.__cb([{ isIntersecting: true }]);
  assert.equal(head.classList.contains('is-stuck'), false, '哨兵重新可见 → 取消吸顶态');

  head.offsetHeight = 0;
  io.__cb([{ isIntersecting: false }]);
  assert.equal(head.classList.contains('is-stuck'), false, '隐藏头行（高度 0）不得加吸顶态');
  head.offsetHeight = 32;
});

test('无 IntersectionObserver 环境不启用且不抛错', () => {
  const env = buildEnv({ withIO: false });
  assert.equal(env.window.MHSticky._observed.length, 0, '无 IO 时不应注册任何 observer');
  assert.doesNotThrow(() => env.window.MHSticky.init(), 'init 不得抛错');
  assert.doesNotThrow(() => env.window.MHSticky.rescan(), 'rescan 不得抛错');
  assert.doesNotThrow(() => env.window.MHSticky.destroy(), 'destroy 不得抛错');
});

test('destroy 断开 observer、移除哨兵并清空登记不泄漏', () => {
  const env = buildEnv();
  const head = env.heads.lib;
  const entry = head.__mhStickyHead;
  env.window.MHSticky.destroy();
  assert.equal(entry.io.disconnected, true, 'destroy 应断开 observer');
  assert.equal(head.parentNode.children.indexOf(entry.sentinel), -1, 'destroy 应移除哨兵');
  assert.equal(head.__mhStickyHead, null, 'destroy 应清掉头行登记标志');
  assert.equal(env.window.MHSticky._observed.length, 0, 'destroy 后登记表应清空');
});
