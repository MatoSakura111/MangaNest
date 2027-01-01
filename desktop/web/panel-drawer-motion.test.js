'use strict';
/* 通用右侧抽屉 PANEL：纯 transform 位移开合 + 退场播完才清内容。
   真跑 ui-panel.js（node:vm），用轻量 mock DOM 校验：
   1) close() 不再立即清空，滑出结束（transitionend / 兜底定时器）后才清；
   2) close → 秒开时旧的延迟清理被令牌取消，绝不误清新内容；
   3) 连续开关不叠加兜底定时器；
   4) reduced-motion 下同步清空；
   5) 通过真实导出的 PANEL 接口（open/close/toggle/isOpen）驱动。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* ---- 轻量 mock DOM ---- */
function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    className: '',
    children: [],
    _html: '',
    _listeners: {},
    _childCache: {},
    attrs: {},
    parentNode: null,
    nextSibling: null,
    textContent: '',
    offsetWidth: 100,
  };
  const cls = new Set();
  el.classList = {
    add(...c) { c.forEach((x) => cls.add(x)); },
    remove(...c) { c.forEach((x) => cls.delete(x)); },
    contains(c) { return cls.has(c); },
    toggle(c, f) { const on = f === undefined ? !cls.has(c) : !!f; if (on) cls.add(c); else cls.delete(c); return on; },
    _set: cls,
  };
  const props = {};
  el.style = {
    setProperty(k, v) { props[k] = String(v); },
    getPropertyValue(k) { return Object.prototype.hasOwnProperty.call(props, k) ? props[k] : ''; },
    removeProperty(k) { delete props[k]; },
    _props: props,
  };
  el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
  el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null);
  el.removeAttribute = (k) => { delete el.attrs[k]; };
  el.addEventListener = (t, fn) => { (el._listeners[t] = el._listeners[t] || []).push(fn); };
  el.removeEventListener = (t, fn) => { const a = el._listeners[t]; if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } };
  el.dispatchEvent = (ev) => { const a = el._listeners[ev && ev.type] || []; for (const fn of a.slice()) fn(ev); return true; };
  el.appendChild = (ch) => { el.children.push(ch); ch.parentNode = el; return ch; };
  el.removeChild = (ch) => { const i = el.children.indexOf(ch); if (i >= 0) el.children.splice(i, 1); return ch; };
  el.contains = (n) => { if (n === el) return true; return el.children.some((c) => (c.contains ? c.contains(n) : c === n)); };
  el.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = String(v == null ? '' : v); el.children.length = 0; },
  });
  el.querySelector = (sel) => {
    if (el._childCache[sel]) return el._childCache[sel];
    const child = makeEl('div');
    child.id = sel.charAt(0) === '#' ? sel.slice(1) : '';
    child.parentNode = el;
    el._childCache[sel] = child;
    return child;
  };
  return el;
}
function makeNode(label) {
  const n = makeEl('span');
  n._label = label;
  return n;
}

/* ---- 装配沙箱并真跑 ui-panel.js ---- */
function load(opts) {
  opts = opts || {};
  const state = { reduce: !!opts.reduce };

  let now = 0, seq = 1;
  const timers = new Map();
  const setTimeoutFake = (fn, ms) => { const id = seq++; timers.set(id, { fn, at: now + (Number(ms) || 0), id }); return id; };
  const clearTimeoutFake = (id) => { timers.delete(id); };
  const advance = (ms) => {
    now += Number(ms) || 0;
    let guard = 0;
    for (;;) {
      if (++guard > 100000) break;
      let next = null;
      for (const t of timers.values()) {
        if (t.at <= now && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (!next) break;
      timers.delete(next.id);
      next.fn();
    }
  };

  const body = makeEl('body');
  const docListeners = {};
  const document = {
    body,
    createElement: (t) => makeEl(t),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: (t, fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
    removeEventListener: () => {},
  };

  const winHandlers = {};
  const changeEvents = [];
  const sandbox = {
    console, Math, JSON, Number, String, Array, Object, Boolean, isFinite, parseFloat, Date,
    document,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    requestAnimationFrame: (fn) => { try { fn(now); } catch (e) { /* 忽略 */ } return 1; },
    matchMedia: (q) => ({ matches: state.reduce, media: String(q), addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    innerHeight: 900,
    addEventListener: (t, fn) => { (winHandlers[t] = winHandlers[t] || []).push(fn); },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      if (ev && ev.type === 'spdrawer:change') changeEvents.push(ev);
      const a = winHandlers[ev && ev.type] || [];
      for (const fn of a.slice()) fn(ev);
      return true;
    },
    Event: class Event { constructor(type) { this.type = type; } },
    CustomEvent: class CustomEvent { constructor(type, d) { this.type = type; this.detail = d && d.detail; } },
    ICON: { btn: () => '<button id="spClose"></button>' },
    ANIM: { paneIn: () => {} },
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(read('ui-panel.js'), sandbox);

  const wrapEl = () => document.body.children.find((c) => c.className === 'spdrawer') || null;
  const bodyEl = () => { const w = wrapEl(); return w ? w.querySelector('#spBody') : null; };

  return {
    PANEL: sandbox.PANEL,
    sandbox,
    document,
    body,
    wrapEl,
    bodyEl,
    node: makeNode,
    advance,
    changeEvents,
    pendingTimers: () => timers.size,
    setReduce: (v) => { state.reduce = !!v; },
    fireTransitionEnd: () => {
      const w = wrapEl();
      if (w) w.dispatchEvent({ type: 'transitionend', target: w, propertyName: 'transform' });
    },
  };
}

function bodyChildLabels(h) {
  return h.bodyEl().children.map((c) => c._label || c.id || '?');
}

test('关闭后内容不立即清空；180ms 滑出结束后才清空', () => {
  const h = load();
  h.PANEL.open('a', { title: 'A', node: h.node('A') });
  const w = h.wrapEl();
  assert.equal(w.classList.contains('open'), true, '打开后 .open');
  assert.equal(h.PANEL.isOpen(), true);
  assert.equal(w.getAttribute('aria-hidden'), 'false');
  assert.equal(h.body.getAttribute('data-spopen'), '1');
  assert.deepEqual(bodyChildLabels(h), ['A']);

  h.PANEL.close();
  assert.equal(w.classList.contains('open'), false, '关闭后移除 .open');
  assert.equal(h.PANEL.isOpen(), false);
  assert.equal(w.getAttribute('aria-hidden'), 'true');
  assert.equal(h.body.getAttribute('data-spopen'), null, '关闭后移除 data-spopen');
  h.advance(0);
  assert.deepEqual(bodyChildLabels(h), ['A'], '关闭后立刻（0ms）内容子节点仍在，没被立即清空');

  h.advance(220);
  assert.deepEqual(bodyChildLabels(h), [], '退场兜底定时器到点后内容清空');
});

test('transitionend 也能触发清空（不必等兜底定时器）', () => {
  const h = load();
  h.PANEL.open('a', { node: h.node('A') });
  h.PANEL.close();
  h.advance(0);
  assert.deepEqual(bodyChildLabels(h), ['A']);
  h.fireTransitionEnd();
  assert.deepEqual(bodyChildLabels(h), [], 'transform 的 transitionend 一到即清空');
});

test('关闭后 50ms 内重新打开：旧的延迟清空被取消，不误清新内容', () => {
  const h = load();
  h.PANEL.open('a', { node: h.node('A') });
  h.PANEL.close();
  h.advance(50);                       // 仍 < 220ms，旧 close 兜底未触发
  assert.deepEqual(bodyChildLabels(h), ['A']);

  h.PANEL.open('b', { node: h.node('B') });   // 秒开同一抽屉换新内容
  const w = h.wrapEl();
  assert.deepEqual(bodyChildLabels(h), ['B'], '重开后展示新内容，旧内容已清');
  assert.equal(w.classList.contains('open'), true);
  assert.equal(h.PANEL.isOpen(), true);
  assert.equal(h.PANEL.id, 'b');
  assert.equal(w.getAttribute('aria-hidden'), 'false');
  assert.equal(h.body.getAttribute('data-spopen'), '1');

  h.advance(500);                      // 越过旧 close 的 220ms 哨点
  assert.deepEqual(bodyChildLabels(h), ['B'], '旧的延迟清空未误删新内容');
  assert.ok(h.changeEvents.length >= 2, 'spdrawer:change 随开关派发');
});

test('连续多次开关不叠加兜底定时器导致提前清空新内容', () => {
  const h = load();
  h.PANEL.open('a', { node: h.node('A') });
  h.PANEL.close();
  h.PANEL.open('a2', { node: h.node('A2') });
  h.PANEL.close();
  h.PANEL.open('a3', { node: h.node('A3') });
  h.advance(1000);
  assert.deepEqual(bodyChildLabels(h), ['A3'], '多次开关后仍是最后一次渲染的内容，无提前清空');
  assert.equal(h.wrapEl().classList.contains('open'), true);
});

test('reduced-motion：close 同步清空内容', () => {
  const h = load({ reduce: true });
  h.PANEL.open('a', { node: h.node('A') });
  assert.deepEqual(bodyChildLabels(h), ['A']);
  h.PANEL.close();
  assert.deepEqual(bodyChildLabels(h), [], 'reduced-motion 下关闭即同步清空');
  h.advance(500);
  assert.deepEqual(bodyChildLabels(h), [], '无残留延迟副作用');
  h.PANEL.open('b', { node: h.node('B') });
  assert.deepEqual(bodyChildLabels(h), ['B'], '之后重开仍正常渲染');
  assert.equal(h.PANEL.isOpen(), true);
});

/* 记录 wrap 的闭态几何读取与 .open 添加顺序（build 时 wrap 才被 append，故包住 appendChild）。 */
function instrumentWrap(h) {
  const rec = [];
  const origAppend = h.body.appendChild;
  h.body.appendChild = function (ch) {
    const r = origAppend.call(h.body, ch);
    if (ch && ch.className === 'spdrawer' && !ch._motionInstr) {
      ch._motionInstr = true;
      let w = 100;
      Object.defineProperty(ch, 'offsetWidth', {
        configurable: true,
        get() { rec.push(ch.classList.contains('open') ? 'measure:open' : 'measure:closed'); return w; },
        set(v) { w = v; },
      });
      const add = ch.classList.add;
      ch.classList.add = function (...c) {
        if (c.indexOf('open') >= 0) rec.push('add:open');
        return add.apply(ch.classList, c);
      };
    }
    return r;
  };
  return rec;
}

test('首次冷开：先结算闭态几何再添加 .open，过渡才有闭→开起点', () => {
  const h = load();
  const rec = instrumentWrap(h);
  h.PANEL.open('a', { node: h.node('A') });
  assert.equal(h.PANEL.isOpen(), true);
  const m = rec.indexOf('measure:closed');
  const a = rec.indexOf('add:open');
  assert.ok(m >= 0, '首次打开必须发生一次闭态几何测量');
  assert.ok(a >= 0, '首次打开添加了 .open');
  assert.ok(m < a, `闭态测量应早于添加 .open，实际顺序：${rec.join(',')}`);
  assert.equal(h.PANEL.isOpen('a'), true);
});

test('抽屉已打开时切到另一面板：不强制闭态回流、不重播外框滑出', () => {
  const h = load();
  const rec = instrumentWrap(h);
  h.PANEL.open('a', { node: h.node('A') });
  rec.length = 0;
  h.PANEL.open('other', { node: h.node('B') });
  assert.equal(h.PANEL.id, 'other');
  assert.deepEqual(bodyChildLabels(h), ['B']);
  assert.equal(h.wrapEl().classList.contains('open'), true);
  assert.equal(rec.indexOf('measure:closed'), -1, `已打开时不应再强制闭态回流，实际顺序：${rec.join(',')}`);
});

test('真实 PANEL 接口 toggle/isOpen 驱动开合', () => {
  const h = load();
  h.PANEL.toggle('x', { node: h.node('X') });
  assert.equal(h.PANEL.isOpen(), true);
  assert.equal(h.PANEL.isOpen('x'), true);
  assert.equal(h.wrapEl().classList.contains('open'), true);
  h.PANEL.toggle('x', { node: h.node('X2') });
  assert.equal(h.PANEL.isOpen(), false);
  assert.equal(h.wrapEl().classList.contains('open'), false);
});

test('抽屉：容器声明 dialog 语义，打开进入焦点、关闭释放焦点（MHFOCUS 契约）', () => {
  const h = load();
  const calls = [];
  h.sandbox.MHFOCUS = {
    enter(c) { calls.push(['enter', c]); },
    leave(c) { calls.push(['leave', c]); },
  };
  h.PANEL.open('a', { node: h.node('A') });
  const w = h.wrapEl();
  assert.equal(w.getAttribute('role'), 'dialog', 'role=dialog');
  assert.equal(w.getAttribute('aria-modal'), 'true', 'aria-modal=true');
  assert.equal(calls.filter((x) => x[0] === 'enter').length, 1, '冷开进入焦点一次');
  assert.equal(calls[0][1], w, 'enter 传入抽屉外壳');
  h.PANEL.close();
  assert.equal(calls.filter((x) => x[0] === 'leave').length, 1, '关闭释放焦点一次');
});
