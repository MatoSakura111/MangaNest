'use strict';
/* 播放器控制层打磨（B4-3）行为测试：OSD 统一通道/时长、右键菜单键盘路由、片尾卡入场状态。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function osdHarness() {
  const timeouts = new Map();
  let seq = 1;
  function mkEl() {
    const classes = new Set();
    return {
      textContent: '', hidden: false, innerHTML: '',
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, f) {
          if (f === undefined) { if (classes.has(c)) { classes.delete(c); return false; } classes.add(c); return true; }
          if (f) classes.add(c); else classes.delete(c);
          return !!f;
        },
        contains(c) { return classes.has(c); },
      },
      querySelector(sel) { return sel === '.pdosd-i' ? this._i : this._t; },
    };
  }
  const els = { pdSub: mkEl(), pdOsd: mkEl() };
  els.pdOsd._i = mkEl();
  els.pdOsd._t = mkEl();
  const ctx = {
    console, Date,
    setTimeout(fn, ms) { const id = seq++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
  };
  ctx.window = ctx;
  ctx.$ = (id) => els[id] || null;
  vm.createContext(ctx);
  vm.runInContext(read('paint-osd.js'), ctx);
  const S = { sayText: '', sayUntil: 0, msgT: 0, osdT: 0, bars: true };
  const api = ctx.MHPD_PAINT_OSD({ S, $: ctx.$ });
  return { api, S, els, timeouts };
}

test('OSD/say 统一通道与时长：图标 620ms、带文案 1000ms、错误 1600ms，栏露着也走 OSD', () => {
  const h = osdHarness();
  const durations = () => [...h.timeouts.values()].map((x) => x.ms).sort((a, b) => a - b);

  h.api.say('播放速度 1.5×', 2200);
  assert.equal(h.els.pdSub.textContent, '播放速度 1.5×', '顶栏保留状态文字');
  assert.equal(h.els.pdOsd.classList.contains('on'), true, '栏露着时 OSD 同样显示');
  assert.equal(h.els.pdOsd._t.textContent, '播放速度 1.5×');
  assert.equal(h.els.pdOsd._t.hidden, false);
  assert.deepEqual(durations(), [1000, 2200], '普通文案 OSD 1000ms + 顶栏 2200ms');

  h.api.say('截图失败：磁盘满', 5000);
  assert.deepEqual(durations(), [1600, 5000], '错误提示 OSD 1600ms');

  h.api.osd('<svg></svg>');
  assert.deepEqual(durations(), [620, 5000], '纯图标 OSD 620ms');
  assert.equal(h.els.pdOsd.classList.contains('icon-only'), true);
});

function keysCtxHarness(ctxOpen, ctxHandled) {
  const listeners = {};
  let calls = 0;
  let lastKey = null;
  const S = { open: true, st: {}, queue: { index: 0, items: [] }, dragSeek: false, volDragging: false, menu: '' };
  const win = {
    console,
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter((x) => x !== f); },
    MHInput: {
      dirOf() { return 0; },
      create() {
        return {
          reset() { return []; }, tick() { return []; },
          snapshot() { return { state: 'idle' }; }, keydown() { return []; },
          keyup() { return []; }, setPaused() { return []; },
          setBlocked() { return []; }, setDuration() { return []; },
        };
      },
    },
  };
  const doc = { activeElement: null, querySelector() { return null; }, querySelectorAll() { return []; } };
  const ctx = {
    window: win, document: doc, console, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval() {},
    performance: { now: () => 0 },
  };
  vm.createContext(ctx);
  vm.runInContext(read('keys.js'), ctx);
  const C = new Proxy({
    S, $: () => null, VOL_SCALE: 2,
    ctxOpen: () => ctxOpen,
    ctxKey: (e) => { lastKey = e.key; return ctxHandled; },
    host() { calls++; return Promise.resolve({}); },
    isPaused: () => false, osd() {}, say() {}, tick() {},
    fmt: String, fill() {}, volUI() {}, pushVol() {}, cancelVol() {},
    setFull() {}, queueHas: () => false,
  }, { get(t, k) { return k in t ? t[k] : () => undefined; } });
  const keys = ctx.window.MHPD_KEYS(C);
  keys.bindKeys();
  return {
    fire(key) {
      const ev = {
        key, code: key, target: { tagName: 'DIV' },
        ctrlKey: false, metaKey: false, altKey: false, repeat: false, isComposing: false,
        defaultPrevented: false, stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
      };
      (listeners.keydown || []).forEach((fn) => fn(ev));
      return ev;
    },
    unbind() { keys.unbindKeys(); },
    get lastKey() { return lastKey; },
    get calls() { return calls; },
  };
}

test('右键菜单打开时方向键/Enter 交给 ctxKey，未处理不吞键，关闭后快捷键照常', () => {
  let h = keysCtxHarness(true, true);
  try {
    const ev = h.fire('ArrowDown');
    assert.equal(h.lastKey, 'ArrowDown');
    assert.equal(ev.defaultPrevented, true);
    assert.equal(ev.stopped, true);
    assert.equal(h.calls, 0, '菜单导航不误触播放命令');
  } finally { h.unbind(); }

  h = keysCtxHarness(true, false);
  try {
    const ev = h.fire('ArrowDown');
    assert.equal(ev.defaultPrevented, false);
    assert.equal(ev.stopped, false);
  } finally { h.unbind(); }

  h = keysCtxHarness(false, true);
  try {
    const ev = h.fire('f');
    assert.equal(ev.defaultPrevented, true, '菜单关闭后 F 键仍由播放器处理');
  } finally { h.unbind(); }
});

function cardHarness() {
  const attrs = {};
  const cls = new Set();
  const card = {
    hidden: true,
    classList: {
      add(c) { cls.add(c); }, remove(c) { cls.delete(c); },
      toggle(c, f) { if (f) cls.add(c); else cls.delete(c); return !!f; },
      contains(c) { return cls.has(c); },
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] === undefined ? null : attrs[k]; },
  };
  const els = {
    pdNextCard: card,
    pdNextTitle: { textContent: '' },
    pdNextBar: { style: {} },
    pdNextSec: { textContent: '' },
    pdSkip: { hidden: false },
  };
  const S = {
    nextCard: 'hidden', nextCardKey: '', nextCardCfg: true, dragSeek: false, menu: '',
    queue: { index: 0, items: [{ label: '第 1 集' }, { label: '第 2 集' }] },
  };
  const ctx = { console, Date, Math, Number, String, Array, Promise, setTimeout, clearTimeout };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('chapters-next.js'), ctx);
  const C = { S, $: (id) => els[id] || null, queueHas: () => true, ctxOpen: () => false };
  return { api: ctx.MHPD_CHAPTERS(C), S, card, els, attrs };
}

test('片尾连播卡：显示时挂 show 与 aria-live=polite，隐藏时摘掉 show', () => {
  const h = cardHarness();
  h.api.paintNextCard({ media: 'ep1', ended: false }, 100, 140);
  assert.equal(h.card.hidden, true, '剩余 >15s 不弹卡');
  assert.equal(h.card.classList.contains('show'), false);
  assert.equal(h.attrs['aria-live'], 'polite');
  assert.equal(h.attrs.role, 'status');

  h.api.paintNextCard({ media: 'ep1', ended: false }, 131, 140);
  assert.equal(h.card.hidden, false, '剩余 ≤15s 弹卡');
  assert.equal(h.card.classList.contains('show'), true, '入场状态类 show');
  assert.equal(h.els.pdNextTitle.textContent, '下一集 · 第 2 集');
  assert.equal(h.els.pdSkip.hidden, true, '卡片出现时收起跳过按钮');

  h.api.hideNextCard();
  assert.equal(h.card.hidden, true);
  assert.equal(h.card.classList.contains('show'), false);
});
