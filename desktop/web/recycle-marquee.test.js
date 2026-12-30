'use strict';
/* 回收站滑动多选联动：
 * 测试 1：hooks 契约路径 —— vm 跑真实 manage.js RECYCLE，注入记录 hooks 的 MARQUEE.attach 桩。
 * 测试 2：真实鼠标拖动滑选端到端 —— vm 同时加载真实 marquee.js 与 RECYCLE，
 *        用齐全假 DOM 派发 mousedown/mousemove/mouseup 走真实 MARQUEE 引擎。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const RealDate = Date;
const RECYCLE_SRC = fs.readFileSync(path.join(WEB, 'lib-actions', 'manage.js'), 'utf8');
const MARQUEE_SRC = fs.readFileSync(path.join(WEB, 'marquee.js'), 'utf8');

function makeDate(getNow) {
  function FakeDate(a, b, c, d, e, f, g) {
    if (arguments.length === 0) return new RealDate(getNow());
    if (arguments.length === 1) return new RealDate(a);
    return new RealDate(a, b, c, d, e, f == null ? 0 : f, g == null ? 0 : g);
  }
  FakeDate.now = () => getNow();
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.prototype = RealDate.prototype;
  return FakeDate;
}

function makeClassList(store) {
  return {
    add(...c) { c.forEach((x) => store.add(x)); },
    remove(...c) { c.forEach((x) => store.delete(x)); },
    toggle(c, f) {
      if (f === undefined) { if (store.has(c)) { store.delete(c); return false; } store.add(c); return true; }
      if (f) store.add(c); else store.delete(c); return !!f;
    },
    contains(c) { return store.has(c); },
  };
}

function makeEl(id) {
  const cls = new Set();
  const listeners = {};
  const el = {
    id,
    _cls: cls,
    _attrs: {},
    _qsa: null,
    _closestMap: {},
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    style: {},
    dataset: {},
    classList: makeClassList(cls),
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { if (listeners[t]) listeners[t] = listeners[t].filter((x) => x !== fn); },
    fire(t, ev) { (listeners[t] || []).slice().forEach((fn) => fn(ev || {})); },
    querySelectorAll(sel) { return el._qsa ? el._qsa(sel) : []; },
    querySelector() { return null; },
    closest(sel) { return (el._closestMap && el._closestMap[sel]) || null; },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(el._attrs, n) ? el._attrs[n] : null; },
    setAttribute(n, v) { el._attrs[n] = v; },
  };
  return el;
}

function makeTimers() {
  let id = 1;
  let now = 0;
  const q = new Map();
  return {
    setTimeout(fn, ms) { const i = id++; q.set(i, { fn, at: now + (Number(ms) || 0) }); return i; },
    clearTimeout(i) { q.delete(i); },
    tick(ms) {
      now += ms;
      for (;;) {
        let best = null;
        for (const [i, t] of q) if (t.at <= now && (!best || t.at < best.t.at)) best = { i, t };
        if (!best) break;
        q.delete(best.i);
        best.t.fn();
      }
    },
    pending() { return q.size; },
  };
}

function sliceRecycle() {
  const start = RECYCLE_SRC.indexOf('var RECYCLE = (function');
  const retMock = 'return { render: render, refresh: refresh, leave: leave };';
  const rIdx = RECYCLE_SRC.indexOf(retMock, start);
  assert.ok(start > 0 && rIdx > start, '定位 RECYCLE IIFE 与三导出');
  const endIdx = RECYCLE_SRC.indexOf('})();', rIdx) + '})();'.length;
  return RECYCLE_SRC.slice(start, endIdx);
}

function baseItems(ids) {
  return ids.map((id, i) => ({
    id, kind: i === 0 ? 'anime' : 'manga', title: id.toUpperCase(), path: 'D:/' + id,
    deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false,
  }));
}

function makeCalls() {
  return { gets: [], posts: [], toasts: [], loadLibrary: 0, aniReload: 0, askMsgs: [] };
}

function makeCommonSrc(calls, opts) {
  const timers = opts.timers;
  return {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp, Math, isNaN,
    Map, Set,
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    esc: (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    api: async (url) => {
      calls.gets.push(url);
      const items = opts.items;
      return { ok: true, items, counts: { total: items.length, anime: items.filter((x) => x.kind === 'anime').length, manga: items.filter((x) => x.kind === 'manga').length, online: 0, lost: 0 } };
    },
    post: async (url, body) => {
      calls.posts.push({ url, body });
      return { ok: true, done: (body && body.ids) || [], failed: [], removedCount: 0 };
    },
    toast: (m) => calls.toasts.push(String(m)),
    ask: async (m) => { calls.askMsgs.push(String(m || '')); return true; },
    appConfirm: async (m) => { calls.askMsgs.push(String(m || '')); return true; },
    loadLibrary: () => { calls.loadLibrary++; },
    MHIDDEN: { forget: async () => {}, add: async () => {}, count: () => 0, list: () => [], isLoaded: () => true },
    Date: makeDate(() => 1700000000000),
    SEG: { sync() {} },
  };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/* ==================== 1) hooks 契约路径 ==================== */
function loadHooksRecycle() {
  const timers = makeTimers();
  const items = baseItems(['r1', 'r2']);
  const calls = makeCalls();
  const els = {};
  ['tab-recycle', 'rcHead', 'rcList', 'rcEmpty', 'rcCount', 'rcSearch', 'rcFilters', 'rcClearLost', 'rcBatchActs',
    'rcSelAll', 'rcSelN', 'rcRestore', 'rcDismiss', 'rcPurge', 'rcClearSel'].forEach((id) => { els[id] = makeEl(id); });
  const emptyB = makeEl('rcEmptyB');
  els.rcEmpty.querySelector = (sel) => (sel === 'b' ? emptyB : null);
  const body = makeEl('body');
  const rows = new Map();
  function rowOf(id) {
    if (!rows.has(id)) {
      const r = makeEl('row-' + id);
      r._attrs['data-rc-id'] = id;
      r._attrs['data-id'] = id;
      const cb = { checked: false };
      r._cb = cb;
      r.querySelector = (sel) => (sel === 'input[data-rc-pick]' ? cb : null);
      rows.set(id, r);
    }
    return rows.get(id);
  }
  els.rcList._qsa = (sel) => ((sel === '.librow' || sel === '.librow[data-rc-id]') ? Array.from(rows.values()) : []);

  const document = {
    body,
    getElementById: (id) => els[id] || null,
    querySelector: () => null,
  };

  const sandbox = makeCommonSrc(calls, { timers, items });
  sandbox.document = document;
  sandbox.window = null;
  sandbox.window = sandbox;
  sandbox.window.ANI_RELOAD = function () { calls.aniReload++; };

  let attachCount = 0;
  let detachCount = 0;
  let seen = null;
  sandbox.MARQUEE = {
    attach(box, sel, hooks) {
      attachCount++;
      seen = { box, sel, hooks };
      box.dataset.mq = '1';
      return { detach() { detachCount++; } };   // 不自己清 mq，验证 leave 清理
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(sliceRecycle(), sandbox, { filename: 'manage.js#RECYCLE' });
  return {
    sandbox, RECYCLE: sandbox.RECYCLE, els, body, rowOf, timers, calls, items,
    getHooks: () => seen && seen.hooks,
    getSeen: () => seen,
    attachCount: () => attachCount,
    detachCount: () => detachCount,
  };
}

test('1) hooks 契约：isOn/set(90ms 节流落盘)/commit/leave 与 RECYCLE 联动', async () => {
  const h = loadHooksRecycle();
  h.RECYCLE.render();
  await flush();

  assert.equal(h.attachCount(), 1, 'render 应 attach 一次');
  const seen = h.getSeen();
  assert.equal(seen.box, h.els['tab-recycle'], 'attach 目标为 #tab-recycle（含头部与列表）');
  assert.equal(seen.sel, '.librow', '条目选择器为 .librow');
  const hooks = h.getHooks();
  assert.ok(hooks && typeof hooks.isOn === 'function' && typeof hooks.set === 'function' && typeof hooks.commit === 'function', 'hooks 三函数齐全');

  const r1 = h.rowOf('r1');
  const r2 = h.rowOf('r2');
  assert.equal(hooks.isOn(r1), false, '初始 isOn=false');

  hooks.set(r1, true);
  assert.equal(r1.classList.contains('sel'), true, 'set(r1,true) 切 .sel');
  assert.equal(r1._cb.checked, true, 'set(r1,true) 同步 checkbox');
  assert.equal(h.els.rcSelN.textContent, '0', '90ms 节流窗口内尚未落盘 picked');

  h.timers.tick(89);
  assert.equal(h.els.rcSelN.textContent, '0', '89ms 仍未落盘');
  h.timers.tick(1);
  assert.equal(h.els.rcSelN.textContent, '1', '满 90ms flush 后 picked/rcSelN 更新为 1');
  assert.equal(h.els.rcRestore.disabled, false, '有选中后按钮启用');
  assert.equal(h.els.rcBatchActs.hidden, false, '有选中后显示 dock');
  assert.equal(h.body.classList.contains('rc-dock-on'), true);

  hooks.commit([{ el: r1, on: true }, { el: r2, on: true }]);
  assert.equal(h.els.rcSelN.textContent, '2', 'commit 后 rcSelN=2');
  assert.equal(h.els.rcBatchActs.hidden, false, 'commit 后 dock 仍显示');
  assert.equal(h.els.rcRestore.disabled, false);
  assert.equal(h.els.rcDismiss.disabled, false);
  assert.equal(h.els.rcSelAll.textContent, '全不选', '2 项全选后全选钮文案变 全不选');

  h.RECYCLE.leave();
  assert.equal(h.detachCount(), 1, 'leave 调用句柄 detach');
  assert.equal(h.els['tab-recycle'].dataset.mq, undefined, 'leave 清掉 #tab-recycle.dataset.mq');
  assert.equal(h.els.rcBatchActs.hidden, true, 'leave 隐藏 dock');
  assert.equal(h.body.classList.contains('rc-dock-on'), false, 'leave 移除 rc-dock-on');
  assert.equal(h.body.classList.contains('has-selbar'), false, 'leave 移除 has-selbar');
});

/* ==================== 2) 真实 MARQUEE 鼠标拖动端到端 ==================== */
function makeWinTarget() {
  const m = new Map();
  return {
    addEventListener(type, fn) { if (!m.has(type)) m.set(type, new Set()); m.get(type).add(fn); },
    removeEventListener(type, fn) { if (m.has(type)) m.get(type).delete(fn); },
    fire(type, ev) { const s = m.get(type); if (s) Array.from(s).forEach((fn) => fn(ev || {})); },
    count(type) { return m.has(type) ? m.get(type).size : 0; },
  };
}

function loadRealDragRecycle() {
  const timers = makeTimers();
  const items = baseItems(['r1', 'r2', 'r3']);
  const calls = makeCalls();
  const els = {};
  ['tab-recycle', 'rcHead', 'rcList', 'rcEmpty', 'rcCount', 'rcSearch', 'rcFilters', 'rcClearLost', 'rcBatchActs',
    'rcSelAll', 'rcSelN', 'rcRestore', 'rcDismiss', 'rcPurge', 'rcClearSel'].forEach((id) => { els[id] = makeEl(id); });
  const emptyB = makeEl('rcEmptyB');
  els.rcEmpty.querySelector = (sel) => (sel === 'b' ? emptyB : null);
  const body = makeEl('body');

  const docTarget = makeWinTarget();
  const rows = [];

  function makeRow(id, top, height) {
    const cls = new Set();
    const attrs = { 'data-rc-id': id, 'data-id': id };
    const cb = { checked: false };
    const rect = { left: 0, top, right: 200, bottom: top + height, width: 200, height };
    const row = {
      id, _cb: cb, _rect: rect,
      classList: makeClassList(cls),
      getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
      setAttribute(n, v) { attrs[n] = v; },
      querySelector(sel) { return sel === 'input[data-rc-pick]' ? cb : null; },
      querySelectorAll() { return []; },
      closest(sel) {
        if (sel === '.librow' || sel === '.librow[data-rc-id]') return row;
        return null;
      },
      getBoundingClientRect() { return rect; },
      addEventListener() {},
      removeEventListener() {},
    };
    return row;
  }
  rows.push(makeRow('r1', 0, 50), makeRow('r2', 50, 50), makeRow('r3', 100, 50));

  const box = els['tab-recycle'];
  const boxTarget = makeWinTarget();
  box._boxTarget = boxTarget;
  box.addEventListener = boxTarget.addEventListener;
  box.removeEventListener = boxTarget.removeEventListener;
  box.fire = boxTarget.fire;
  box.count = boxTarget.count;
  box.querySelectorAll = (sel) => ((sel === '.librow' || sel === '.librow[data-rc-id]') ? rows : []);
  box.contains = (el) => rows.indexOf(el) >= 0 || el === box;
  box.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 180, width: 300, height: 180 });
  box.parentElement = body;

  const document = {
    body,
    hidden: false,
    visibilityState: 'visible',
    scrollingElement: null,
    documentElement: {},
    getElementById: (id) => els[id] || null,
    querySelector: () => null,
    elementFromPoint: (x, y) => {
      for (const r of rows) {
        const b = r._rect;
        if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return r;
      }
      return null;
    },
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
    fire: docTarget.fire,
    count: docTarget.count,
  };

  const sandbox = makeCommonSrc(calls, { timers, items });
  sandbox.document = document;
  sandbox.window = null;
  sandbox.window = sandbox;
  sandbox.window.ANI_RELOAD = function () { calls.aniReload++; };
  sandbox.innerWidth = 1000;
  sandbox.innerHeight = 800;
  const winTarget = makeWinTarget();
  sandbox.addEventListener = winTarget.addEventListener;
  sandbox.removeEventListener = winTarget.removeEventListener;
  sandbox.fire = winTarget.fire;
  sandbox.count = winTarget.count;
  sandbox.getComputedStyle = () => ({ overflowY: 'visible' });
  let rafSeq = 0;
  sandbox.requestAnimationFrame = () => ++rafSeq;
  sandbox.cancelAnimationFrame = () => {};

  vm.createContext(sandbox);
  vm.runInContext(MARQUEE_SRC, sandbox, { filename: 'marquee.js' });
  assert.ok(sandbox.MARQUEE && typeof sandbox.MARQUEE.attach === 'function', '真实 marquee.js 加载出 MARQUEE.attach');
  vm.runInContext(sliceRecycle(), sandbox, { filename: 'manage.js#RECYCLE' });
  assert.ok(sandbox.RECYCLE && typeof sandbox.RECYCLE.render === 'function', 'RECYCLE 已加载');

  const down = (row, x, y) => box.fire('mousedown', { button: 0, clientX: x, clientY: y, target: row, preventDefault() {} });
  const move = (x, y) => sandbox.fire('mousemove', { clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} });
  const up = () => sandbox.fire('mouseup', {});

  return {
    sandbox, RECYCLE: sandbox.RECYCLE, els, body, rows, document, box, timers, calls,
    down, move, up,
  };
}

test('2) 真实 marquee.js 鼠标拖动滑选端到端：勾选 3 行 → commit → 反向拖取消', async () => {
  const h = loadRealDragRecycle();
  const [r0, r1, r2] = h.rows;
  h.RECYCLE.render();
  await flush();

  assert.equal(h.box.dataset.mq, '1', '真实 MARQUEE.attach 给 #tab-recycle 置 dataset.mq');
  assert.equal(h.box.count('mousedown'), 1, '#tab-recycle 绑上真实 mousedown');
  assert.equal(h.box.count('dragstart'), 1, '#tab-recycle 绑上 dragstart 拦截');
  assert.equal(h.sandbox.count('blur'), 1, 'window blur 监听 1 个');
  assert.equal(h.document.count('visibilitychange'), 1, 'document visibilitychange 监听 1 个');
  assert.equal(h.els.rcSelN.textContent, '0');

  // 按下 row0 起点
  h.down(r0, 10, 10);
  // 位移小于 4px：不进入拖动、不改选中
  h.move(13, 12);
  assert.equal(r0.classList.contains('sel'), false, '未超阈值不选中');
  assert.equal(h.els.rcSelN.textContent, '0');

  // 超阈值：矩形命中 row0 + row1
  h.move(10, 60);
  assert.equal(r0.classList.contains('sel'), true, '拖动开始后 row0 选中');
  assert.equal(r1.classList.contains('sel'), true, '矩形命中 row1 选中');
  assert.equal(r2.classList.contains('sel'), false, '矩形未到 row2 尚不选中');
  assert.equal(r0._cb.checked, true, 'row0 checkbox 同步');
  assert.equal(h.els.rcSelN.textContent, '0', '拖动中尚未 commit 落盘');

  // 继续拖到 row2 下方
  h.move(10, 160);
  assert.equal(r2.classList.contains('sel'), true, '矩形命中 row2 选中');
  assert.equal(r2._cb.checked, true, 'row2 checkbox 同步');

  // 松手 → commit 落盘
  h.up();
  assert.equal(r0.classList.contains('sel'), true);
  assert.equal(r1.classList.contains('sel'), true);
  assert.equal(r2.classList.contains('sel'), true);
  assert.equal(r0._cb.checked && r1._cb.checked && r2._cb.checked, true, '三行 checkbox 全 checked');
  assert.equal(h.els.rcSelN.textContent, '3', 'commit 后 #rcSelN=3');
  assert.equal(h.els.rcBatchActs.hidden, false, '有选中显示 dock');
  assert.equal(h.els.rcRestore.disabled, false, '批量按钮启用（picked/pickedList 同步）');
  assert.equal(h.els.rcDismiss.disabled, false, 'dismiss 按钮启用');
  assert.equal(h.els.rcSelAll.textContent, '全不选', '全选文案同步为 全不选');
  assert.equal(h.body.classList.contains('rc-dock-on'), true, 'body 加 rc-dock-on');
  assert.equal(h.body.classList.contains('has-selbar'), true, 'body 加 has-selbar');
  assert.equal(h.timers.pending(), 1, '仅剩 mouseup 吞 click 的 0ms 定时器（90ms 预览定时器已被 commit 清掉）');

  // 反向拖：从已选中的 row0 起笔，目标为取消（target=false），在 row0 内部松手
  h.down(r0, 10, 10);
  h.move(10, 22);
  h.up();
  assert.equal(r0.classList.contains('sel'), false, '反向拖取消 row0 选中');
  assert.equal(r0._cb.checked, false, 'row0 checkbox 取消勾选');
  assert.equal(r1.classList.contains('sel'), true, 'row1 保持选中');
  assert.equal(r2.classList.contains('sel'), true, 'row2 保持选中');
  assert.equal(h.els.rcSelN.textContent, '2', '取消后 #rcSelN=2');
  assert.equal(h.els.rcBatchActs.hidden, false, '仍有选中 dock 保持显示');
  assert.equal(h.els.rcDismiss.disabled, false, '仍有选中按钮保持启用');
  assert.equal(h.els.rcSelAll.textContent, '全选', '非全选后文案回到 全选');

  // 离开页面清理
  h.RECYCLE.leave();
  assert.equal(h.box.dataset.mq, undefined, 'leave 后 dataset.mq 清掉');
  assert.equal(h.box.count('mousedown'), 0, 'leave 后 mousedown 监听移除');
  assert.equal(h.box.count('dragstart'), 0, 'leave 后 dragstart 监听移除');
  assert.equal(h.sandbox.count('blur'), 0, 'leave 后 window blur 监听移除');
  assert.equal(h.document.count('visibilitychange'), 0, 'leave 后 visibilitychange 监听移除');
  assert.equal(h.els.rcBatchActs.hidden, true, 'leave 隐藏 dock');
  assert.equal(h.body.classList.contains('rc-dock-on'), false);
  assert.equal(h.body.classList.contains('has-selbar'), false);
});

test('3) 起笔防阻断：行标题文字/头部空白可起笔并 preventDefault，dragstart 被拦截，交互控件仍放行', async () => {
  const h = loadRealDragRecycle();
  const [r0, r1, r2] = h.rows;
  h.RECYCLE.render();
  await flush();
  const headBlank = { closest() { return null; } };
  const titleOf = (row) => ({ closest(sel) { return (sel === '.librow' || sel === '.librow[data-rc-id]') ? row : null; } });
  const input = { closest(sel) { return sel.indexOf('input') >= 0 ? input : null; } };
  let prevented = false;
  const downOn = (target, x, y) => {
    prevented = false;
    h.box.fire('mousedown', { button: 0, clientX: x, clientY: y, target, preventDefault() { prevented = true; } });
    return prevented;
  };

  // 交互控件（搜索框/按钮）照常放行，不起笔也不 preventDefault
  assert.equal(downOn(input, 10, 10), false, '输入框 mousedown 不被 preventDefault');
  h.move(10, 160);
  assert.equal(r0.classList.contains('sel'), false, '输入框起笔不进入框选');
  h.up();

  // 头部非控件空白处起笔：preventDefault + 拖选命中 r0/r1
  assert.equal(downOn(headBlank, 10, 5), true, '头部空白起笔调用 preventDefault');
  h.move(10, 60);
  h.up();
  assert.equal(r0.classList.contains('sel') && r1.classList.contains('sel'), true, '头部起笔拖选命中 r0+r1');
  assert.equal(r2.classList.contains('sel'), false, '头部起笔未到 r2');

  // 行标题文字起笔反向拖：取消 r0，preventDefault 防原生选字打断
  assert.equal(downOn(titleOf(r0), 10, 10), true, '行标题起笔调用 preventDefault');
  h.move(10, 22);
  h.up();
  assert.equal(r0.classList.contains('sel'), false, '行标题起笔反向拖取消 r0');
  assert.equal(r1.classList.contains('sel'), true, 'r1 保持选中');

  // 行标题文字起笔正向拖：选中 r2
  assert.equal(downOn(titleOf(r2), 10, 120), true, '行标题起笔调用 preventDefault');
  h.move(10, 130);
  h.up();
  assert.equal(r2.classList.contains('sel'), true, '行标题起笔正向拖选中 r2');

  // dragstart：非输入控件被拦截，输入框放行
  prevented = false;
  h.box.fire('dragstart', { target: r0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, '列表/头部 dragstart 被拦截');
  prevented = false;
  h.box.fire('dragstart', { target: input, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, '输入框 dragstart 放行');
});
