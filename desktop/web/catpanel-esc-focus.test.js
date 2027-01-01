'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;

function makeClassList(initial) {
  const set = new Set(initial || []);
  return {
    add(c) { set.add(c); },
    remove(c) { set.delete(c); },
    contains(c) { return set.has(c); },
    toggle(c, on) {
      const next = on === undefined ? !set.has(c) : !!on;
      if (next) set.add(c); else set.delete(c);
      return next;
    },
    _set: set,
  };
}

function addListener(map, type, fn) {
  (map[type] = map[type] || []).push(fn);
}

function loadLayoutEnv() {
  const winListeners = {};
  const docListeners = {};
  const panels = [];
  let swapBox = null;

  const win = {};
  const doc = {
    hidden: false,
    readyState: 'loading',
    body: { dataset: {} },
    activeElement: null,
    addEventListener(type, fn) { addListener(docListeners, type, fn); },
    removeEventListener() { },
    getElementById() { return null; },
    querySelector(sel) {
      if (sel === '.libcats[data-swap]') return swapBox && swapBox.dataset.swap ? swapBox : null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.catpanel.open') return panels.filter((p) => p.classList.contains('open'));
      if (sel === '.libcats[data-swap]') return swapBox && swapBox.dataset.swap ? [swapBox] : [];
      return [];
    },
    createElement() { return { style: {}, classList: makeClassList() }; },
    documentElement: {
      style: { removeProperty() { }, setProperty() { } },
      appendChild() { },
    },
    head: { appendChild() { } },
  };
  const noopConsole = { warn() { }, log() { }, error() { } };
  const ctx = {
    window: win,
    document: doc,
    console: noopConsole,
    setTimeout,
    clearTimeout,
    setInterval() { return 0; },
    clearInterval() { },
    requestAnimationFrame() { return 0; },
    cancelAnimationFrame() { },
    AbortController,
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    MutationObserver: class MutationObserver { observe() { } disconnect() { } },
    ResizeObserver: class ResizeObserver { observe() { } unobserve() { } disconnect() { } },
    getComputedStyle() { return { columnGap: '0', gap: '0' }; },
  };
  win.window = win;
  win.document = doc;
  win.console = noopConsole;
  win.matchMedia = function () { return { matches: false, addEventListener() { }, removeEventListener() { } }; };
  win.addEventListener = function (type, fn) { addListener(winListeners, type, fn); };
  win.removeEventListener = function () { };
  win.dispatchEvent = function () { };
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.setInterval = ctx.setInterval;
  win.clearInterval = ctx.clearInterval;
  win.requestAnimationFrame = ctx.requestAnimationFrame;
  win.cancelAnimationFrame = ctx.cancelAnimationFrame;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(WEB, 'core', 'base.js'), 'utf8'), ctx, { filename: 'core/base.js' });
  vm.runInContext(fs.readFileSync(path.join(WEB, 'core', 'layout.js'), 'utf8'), ctx, { filename: 'core/layout.js' });
  const fns = vm.runInContext('({ bindCatPanels, catEscPush, closeCatPanel })', ctx);
  fns.bindCatPanels();
  return {
    ctx, win, doc, winListeners, docListeners, panels, fns,
    setSwapBox(box) { swapBox = box; },
    mhEsc: vm.runInContext('window.MHESC', ctx),
    dispatchWindowKey(type, ev) {
      (winListeners[type] || []).slice().forEach((fn) => fn(ev));
    },
    dispatchDocKey(type, ev) {
      (docListeners[type] || []).slice().forEach((fn) => fn(ev));
    },
    dispatchWindowClick(ev) {
      (winListeners.click || []).slice().forEach((fn) => fn(ev));
    },
  };
}

function makeEscEvent() {
  return {
    key: 'Escape',
    isComposing: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { },
    stopImmediatePropagation() { },
  };
}

function makeBox() {
  const moreBtn = {
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
  };
  const swapButtons = [];
  const swapTargets = [];
  const box = {
    dataset: {},
    contains() { return false; },
    querySelector(sel) {
      if (sel === '.catmore') return moreBtn;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.swapbtn.on') return swapButtons.filter((b) => b.classList.contains('on'));
      if (sel === '.swaptarget') return swapTargets.filter((b) => b.classList.contains('swaptarget'));
      return [];
    },
    _moreBtn: moreBtn,
    _swapButtons: swapButtons,
    _swapTargets: swapTargets,
  };
  return box;
}

function makePanel(box, env) {
  const panel = {
    offsetParent: {},
    parentNode: box,
    classList: makeClassList(['open']),
  };
  env.panels.push(panel);
  return panel;
}

test('R4-3: .catpanel 打开走 MHESC 栈，Esc 一次只关最上层且同步弹栈', () => {
  const env = loadLayoutEnv();
  const box1 = makeBox();
  const box2 = makeBox();
  const p1 = makePanel(box1, env);
  const p2 = makePanel(box2, env);

  env.fns.catEscPush(p1, box1);
  env.fns.catEscPush(p2, box2);
  assert.equal(env.mhEsc.size(), 2, '每个打开的 .catpanel 各占一层 Esc 栈');

  env.dispatchWindowKey('keydown', makeEscEvent());
  assert.equal(p2.classList.contains('open'), false, '一次 Esc 只关最上层 .catpanel');
  assert.equal(box2._moreBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(p1.classList.contains('open'), true, '下层 .catpanel 保留');
  assert.equal(env.mhEsc.size(), 1, '被关的面板同步弹栈');

  env.dispatchWindowKey('keydown', makeEscEvent());
  assert.equal(p1.classList.contains('open'), false);
  assert.equal(env.mhEsc.size(), 0);

  env.dispatchWindowKey('keydown', makeEscEvent());
  assert.equal(env.mhEsc.size(), 0, '栈空后 Esc 不穿透报错');
});

test('R4-3: core/layout.js 不再挂独立 document Escape 监听', () => {
  const env = loadLayoutEnv();
  const box = makeBox();
  const panel = makePanel(box, env);
  env.fns.catEscPush(panel, box);

  env.dispatchDocKey('keydown', makeEscEvent());
  assert.equal(panel.classList.contains('open'), true, 'document 级监听不应直接关 .catpanel');
  assert.equal(env.mhEsc.size(), 1, 'Esc 栈未被绕过清理');

  env.dispatchWindowKey('keydown', makeEscEvent());
  assert.equal(panel.classList.contains('open'), false, '统一由 MHESC 分发关闭');
  assert.equal(env.mhEsc.size(), 0);
});

test('R4-3: 互换态取消优先于关浮层，取消后再按 Esc 才关闭', () => {
  const env = loadLayoutEnv();
  const box = makeBox();
  box.dataset.swap = '奇幻';
  const swapBtn = { classList: makeClassList(['swapbtn', 'on']) };
  const targetChip = { classList: makeClassList(['swaptarget']) };
  box._swapButtons.push(swapBtn);
  box._swapTargets.push(targetChip);
  env.setSwapBox(box);
  const panel = makePanel(box, env);
  env.fns.catEscPush(panel, box);

  env.dispatchWindowKey('keydown', makeEscEvent());
  assert.equal('swap' in box.dataset, false, '第一次 Esc 只取消互换态');
  assert.equal(swapBtn.classList.contains('on'), false);
  assert.equal(targetChip.classList.contains('swaptarget'), false);
  assert.equal(panel.classList.contains('open'), true, '取消互换时面板保持打开');
  assert.equal(env.mhEsc.size(), 1, '面板仍占 Esc 栈');

  env.dispatchWindowKey('keydown', makeEscEvent());
  assert.equal(panel.classList.contains('open'), false);
  assert.equal(env.mhEsc.size(), 0);
});

test('R4-3: 点面板外关闭时同步弹掉对应 Esc 栈条目', () => {
  const env = loadLayoutEnv();
  const box = makeBox();
  const panel = makePanel(box, env);
  env.fns.catEscPush(panel, box);
  assert.equal(env.mhEsc.size(), 1);

  const ev = {
    target: {},
    defaultPrevented: false,
    stopPropagation() { },
    preventDefault() { this.defaultPrevented = true; },
  };
  env.dispatchWindowClick(ev);
  assert.equal(panel.classList.contains('open'), false);
  assert.equal(env.mhEsc.size(), 0, '外部点击关闭后不残留幽灵 Esc 条目');
  assert.equal(ev.defaultPrevented, true, '外部点击不穿透');
});

function loadRailEnv() {
  const calls = [];
  const escEntries = [];
  const winListeners = {};
  const docListeners = {};

  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      attrs: {},
      style: {},
      children: [],
      classList: makeClassList(),
      textContent: '',
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      removeAttribute(k) { delete this.attrs[k]; },
      appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); },
      addEventListener(type, fn) { addListener(this._listeners || (this._listeners = {}), type, fn); },
      getBoundingClientRect() { return { left: 100, right: 140, bottom: 50 }; },
      contains(t) { return t === this || this.children.indexOf(t) >= 0; },
      focus() { this.focused = true; },
    };
    return el;
  }

  const catBtn = makeEl('button');
  catBtn.setAttribute('aria-expanded', 'false');
  const tags = makeEl('div');
  const firstBtn = makeEl('button');
  tags.appendChild(firstBtn);
  const flyEl = makeEl('div');
  flyEl.id = 'rtFly';
  flyEl.querySelector = function (sel) {
    if (/#|button|\[tabindex/.test(sel)) return firstBtn;
    return null;
  };

  const body = {
    dataset: { tab: 'lib' },
    classList: makeClassList(),
    appendChild() { },
  };
  const doc = {
    body,
    hidden: false,
    addEventListener(type, fn) { addListener(docListeners, type, fn); },
    createElement(tag) { return tag === 'div' ? flyEl : makeEl(tag); },
    getElementById() { return null; },
    querySelectorAll() { return []; },
  };
  const win = {};
  const ctx = {
    window: win,
    document: doc,
    console: { warn() { }, log() { }, error() { } },
    get(id) {
      if (id === 'libCatBtn') return catBtn;
      if (id === 'railTags') return tags;
      if (id === 'railTagsHost') return null;
      return null;
    },
    MutationObserver: class MutationObserver { observe() { } disconnect() { } },
    setTimeout,
    clearTimeout,
  };
  win.window = win;
  win.document = doc;
  win.addEventListener = function (type, fn) { addListener(winListeners, type, fn); };
  win.removeEventListener = function () { };
  win.MHFOCUS = {
    enter(container, preferred) { calls.push({ op: 'enter', container, preferred }); },
    leave(container) { calls.push({ op: 'leave', container }); },
  };
  win.MHESC = {
    push(fn, opts) {
      const entry = { fn, opts, active: true };
      escEntries.push(entry);
      return function () {
        if (!entry.active) return;
        entry.active = false;
        const i = escEntries.indexOf(entry);
        if (i >= 0) escEntries.splice(i, 1);
      };
    },
    size() { return escEntries.length; },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(WEB, 'rail-compact.js'), 'utf8'), ctx, { filename: 'rail-compact.js' });
  return { win, doc, catBtn, tags, flyEl, firstBtn, calls, escEntries, winListeners, ctx };
}

test('R4-4: #rtFly 补齐 dialog 语义并在打开/关闭时进出焦点陷阱', () => {
  const env = loadRailEnv();
  assert.equal(env.flyEl.getAttribute('role'), 'dialog');
  assert.equal(env.flyEl.getAttribute('aria-modal'), 'true');
  assert.equal(env.flyEl.getAttribute('tabindex'), '-1');
  assert.equal(env.flyEl.getAttribute('aria-label'), '分类筛选');

  env.win.MHRT.open();
  assert.equal(env.flyEl.classList.contains('open'), true);
  assert.equal(env.catBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(env.escEntries.length, 1, 'openFly 入 MHESC 栈');
  assert.equal(env.escEntries[0].opts.modal, false);
  const enter = env.calls.find((c) => c.op === 'enter');
  assert.ok(enter, 'openFly 调 MHFOCUS.enter');
  assert.equal(enter.container, env.flyEl);
  assert.equal(enter.preferred, env.firstBtn, '首选焦点是浮层内首个控件');

  env.win.MHRT.close();
  assert.equal(env.flyEl.classList.contains('open'), false);
  assert.equal(env.catBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(env.escEntries.length, 0, 'closeFly 弹掉 Esc 栈');
  const leave = env.calls.find((c) => c.op === 'leave');
  assert.ok(leave, 'closeFly 调 MHFOCUS.leave');
  assert.equal(leave.container, env.flyEl);
});

test('R4-4: Esc 经 MHESC 回调关闭 rtFly 并退出焦点陷阱、弹栈', () => {
  const env = loadRailEnv();
  env.win.MHRT.open();
  assert.equal(env.escEntries.length, 1);
  /* 模拟 MHESC 分发：只调用顶层 fn，不自动出栈，由 closeFly 自己 pop */
  env.escEntries[0].fn();
  assert.equal(env.flyEl.classList.contains('open'), false);
  assert.equal(env.catBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(env.escEntries.length, 0);
  assert.ok(env.calls.some((c) => c.op === 'leave' && c.container === env.flyEl));
});
