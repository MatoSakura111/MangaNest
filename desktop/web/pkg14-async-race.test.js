'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], className: '', innerHTML: '', textContent: '', style: {}, dataset: {},
    parentNode: null, onclick: null, disabled: false, checked: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    insertBefore(c) { c.parentNode = el; el.children.unshift(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); c.parentNode = null; return c; },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); },
    setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, removeEventListener() {},
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; },
    getClientRects() { return []; },
    querySelectorAll() { return []; },
  };
  const map = new Map();
  el.querySelector = function (sel) {
    if (!map.has(sel)) map.set(sel, makeEl('div'));
    return map.get(sel);
  };
  return el;
}

async function openEnhancePrompt(getJSONImpl) {
  const body = makeEl('body');
  const doc = { body, hidden: false, createElement: (t) => makeEl(t), addEventListener() {}, removeEventListener() {} };
  const fakeTimers = new Map();
  let fakeTimerSeq = 0;
  const ctx = {
    console: { log() {}, warn() {}, error() {} }, document: doc,
    setTimeout, clearTimeout, Promise,
    setInterval: (fn) => { const id = ++fakeTimerSeq; fakeTimers.set(id, fn); return id; },
    clearInterval: (id) => { fakeTimers.delete(id); },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('player/enhance-prompt.js'), ctx);
  const C = {
    S: {}, ICON: { close: 'x' },
    getJSON: async (url) => {
      if (url === '/api/config') return { config: {} };
      return getJSONImpl(url);
    },
    postJSON: async () => ({ ok: true }),
  };
  ctx.MHPD_ENH_PROMPT(C);
  const p = ctx.MHPD_ENH_PROMPT(C).maybePromptEnhanceOnce();
  await flush();
  return { body, p, wrap: body.children[0] };
}

test('FE-21 enhance-prompt query failure renders retry state, never install button', async () => {
  const { body, wrap } = await openEnhancePrompt(async () => { throw new Error('500 not_impl'); });
  assert.ok(wrap, 'modal should render');
  assert.match(wrap.innerHTML, /状态查询失败，点击重试/);
  assert.doesNotMatch(wrap.innerHTML, /下载插帧包/);
  assert.doesNotMatch(wrap.innerHTML, /data-ob="enhdl"/);
  assert.equal(wrap.querySelector('[data-ob="enhretry"]').onclick !== null, true, 'retry button wired');
  wrap.querySelector('[data-ob="close"]').onclick();
  assert.equal(body.children.length, 0);
});

test('FE-21 enhance-prompt success installed:false offers install; installed:true shows installed tag', async () => {
  const a = await openEnhancePrompt(async (url) => url.indexOf('plugins') >= 0 ? { superResInstalled: false } : { installed: false });
  assert.match(a.wrap.innerHTML, /下载插帧包/);
  assert.match(a.wrap.innerHTML, /data-ob="enhdl"/);
  assert.doesNotMatch(a.wrap.innerHTML, /状态查询失败/);
  a.wrap.querySelector('[data-ob="close"]').onclick();

  const b = await openEnhancePrompt(async (url) => url.indexOf('plugins') >= 0 ? { superResInstalled: true } : { installed: true });
  assert.match(b.wrap.innerHTML, /已安装/);
  assert.doesNotMatch(b.wrap.innerHTML, /下载插帧包/);
  assert.doesNotMatch(b.wrap.innerHTML, /状态查询失败/);
  b.wrap.querySelector('[data-ob="close"]').onclick();
});

test('FE-18 marquee re-attach on replaced box keeps window blur/document visibilitychange at 1', () => {
  const listeners = new Map();
  function mkTarget(name) {
    const m = new Map();
    return {
      addEventListener(type, fn) { if (!m.has(type)) m.set(type, new Set()); m.get(type).add(fn); },
      removeEventListener(type, fn) { if (m.has(type)) m.get(type).delete(fn); },
      count(type) { return m.has(type) ? m.get(type).size : 0; },
    };
  }
  const win = mkTarget('window');
  const doc = mkTarget('document');
  doc.body = { classList: { add() {}, remove() {} } };
  const ctx = { window: win, document: doc, console, getComputedStyle: () => ({ overflowY: 'auto' }), setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
  win.window = win;
  vm.createContext(ctx);
  vm.runInContext(read('marquee.js'), ctx);
  const mkBox = () => ({ dataset: {}, addEventListener() {}, removeEventListener() {} });
  const box1 = mkBox();
  const box2 = mkBox();
  const h1 = ctx.MARQUEE.attach(box1, '.thumbcell', {});
  assert.equal(win.count('blur'), 1);
  assert.equal(doc.count('visibilitychange'), 1);
  const h2 = ctx.MARQUEE.attach(box2, '.thumbcell', {});
  assert.equal(win.count('blur'), 1, 'blur listener must not grow on re-render');
  assert.equal(doc.count('visibilitychange'), 1, 'visibilitychange listener must not grow');
  assert.equal(box1.dataset.mq, undefined, 'old box detached');
  assert.equal(box2.dataset.mq, '1');
  h2.detach();
  assert.equal(win.count('blur'), 0);
  assert.equal(doc.count('visibilitychange'), 0);
  assert.equal(box2.dataset.mq, undefined);
});
