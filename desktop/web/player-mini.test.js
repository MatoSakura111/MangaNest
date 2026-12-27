'use strict';
/* 小窗拖动回归（player/mini.js 真函数）：pointermove 用 rAF 合帧，每帧必须同时
   搬 DOM 壳 + watchStart/layoutOnce 同步洞与宿主视频窗（旧实现只改 left/top，
   watchLoop 450ms 后已停 → 灰壳走了黑视频留在原地）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function fakeNode(classes, tag) {
  const set = new Set(String(classes || '').split(/\s+/).filter(Boolean));
  const listeners = {};
  const node = {
    tagName: tag || 'DIV',
    id: '',
    hidden: false,
    style: {},
    children: [],
    parentNode: null,
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    classList: {
      add(...cs) { cs.forEach((c) => set.add(c)); },
      remove(...cs) { cs.forEach((c) => set.delete(c)); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
    },
    appendChild(child) {
      if (child && child.parentNode && child.parentNode !== node) child.parentNode.removeChild(child);
      node.children.push(child);
      if (child) child.parentNode = node;
      return child;
    },
    removeChild(child) {
      const i = node.children.indexOf(child);
      if (i >= 0) node.children.splice(i, 1);
      if (child && child.parentNode === node) child.parentNode = null;
      return child;
    },
    contains(other) { return other === node || node.children.indexOf(other) >= 0; },
    setAttribute(k, v) { node['attr_' + k] = v; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(type, ev) { (listeners[type] || []).forEach((fn) => fn(ev)); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
  };
  return node;
}

function makeMiniHarness() {
  const byId = new Map();
  const created = [];
  const rafQueue = [];
  let rafSeq = 0;
  const body = fakeNode('', 'BODY');
  const document = {
    body,
    getElementById(id) { return byId.get(id) || created.find((n) => n.id === id) || null; },
    createElement(tag) {
      const el = fakeNode('', String(tag || 'DIV').toUpperCase());
      created.push(el);
      const desc = Object.getOwnPropertyDescriptor(el, 'innerHTML');
      Object.defineProperty(el, 'innerHTML', {
        get() { return desc.get.call(el); },
        set(v) {
          desc.set.call(el, v);
          const re = /id="([^"]+)"/g;
          let m;
          while ((m = re.exec(String(v)))) {
            if (!byId.has(m[1])) byId.set(m[1], fakeNode(''));
          }
        },
      });
      return el;
    },
    addEventListener() {},
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    setTimeout() { return 0; }, clearTimeout() {},
    requestAnimationFrame(fn) { rafQueue.push(fn); return ++rafSeq; },
    cancelAnimationFrame(id) {
      const i = rafQueue.findIndex((_, k) => k + 1 === id);
      if (i >= 0) rafQueue.splice(i, 1);
    },
    CustomEvent: function CustomEvent(name, init) { this.type = name; this.detail = init && init.detail; },
    document,
    localStorage: { getItem() { return null; }, setItem() {} },
    innerWidth: 1280, innerHeight: 720,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(read('player/mini.js'), sandbox);
  const factory = sandbox.window.MHPD_MINI;
  assert.equal(typeof factory, 'function', 'player/mini.js 必须导出 window.MHPD_MINI');

  const counts = { watch: 0, layout: 0, closed: 0 };
  const S = {
    open: true, root: fakeNode('pdock'), wrap: fakeNode('modal anidetail pd-split'),
    mini: false, miniTab: '', pdMiniCfg: true, hostKind: 'detail', cardClosed: false, full: false,
  };
  const C = {
    S,
    ICON: { play: '', pip: '', restore: '', close: '' },
    $: (id) => document.getElementById(id),
    host: () => Promise.resolve({ ok: true }),
    clickDrop() {},
    close() { counts.closed++; },
    postJSON: () => Promise.resolve({ ok: true }),
    getJSON: () => Promise.resolve({ config: {} }),
    syncLayer() {},
    watchStart() { counts.watch++; },
    layoutOnce() { counts.layout++; },
    settle() {},
  };
  const mini = factory(C);
  const flushRaf = () => { const q = rafQueue.splice(0, rafQueue.length); q.forEach((fn) => fn(0)); };
  return { sandbox, document, S, C, mini, counts, rafQueue, flushRaf, getEl: (id) => document.getElementById(id) };
}

test('小窗拖动：pointermove 合帧到 rAF，每帧同时搬壳 + watchStart/layoutOnce；松手提交 left/top 并再同步', () => {
  const h = makeMiniHarness();
  const box = h.mini.ensureMiniHost();
  const grip = h.getEl('pdMiniGrip');
  assert.ok(box && grip, '小窗宿主与拖动手柄应已创建');

  let rect = { left: 100, top: 100, width: 320, height: 180 };
  box.getBoundingClientRect = () => rect;

  const ev = (o) => Object.assign({ button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} }, o);
  grip.fire('pointerdown', ev({ clientX: 150, clientY: 120 }));   // 抓在 (50,20)
  assert.equal(h.counts.layout, 0, 'pointerdown 不改位置');

  grip.fire('pointermove', ev({ clientX: 190, clientY: 150 }));   // → (140,130)
  assert.equal(h.rafQueue.length, 1, 'pointermove 只排一帧 rAF');
  grip.fire('pointermove', ev({ clientX: 200, clientY: 160 }));   // 同帧再动 → 合并
  assert.equal(h.rafQueue.length, 1, '同帧多次 pointermove 必须合并成一帧');
  assert.equal(h.counts.layout, 0, 'rAF 之前不写洞/不通知宿主');

  h.flushRaf();
  assert.equal(box.style.transform, 'translate3d(50px,40px,0)', '壳用 transform 搬到 (150,140) 的偏移');
  assert.ok(h.counts.layout >= 1, '每帧必须 layoutOnce 同步洞与宿主视频窗（旧实现为 0）');
  assert.ok(h.counts.watch >= 1, '每帧必须 watchStart 保活 450ms 跟随');

  const layoutBefore = h.counts.layout;
  grip.fire('pointermove', ev({ clientX: 5000, clientY: 5000 }));
  h.flushRaf();
  assert.equal(box.style.transform, 'translate3d(852px,432px,0)', '拖出窗口要夹回边界（1280-320-8 / 720-180-8）');
  assert.ok(h.counts.layout > layoutBefore, '夹边后同样同帧同步');

  grip.fire('pointerup', ev({}));
  assert.equal(box.style.transform, '', '松手清掉拖动 transform');
  assert.equal(box.style.left, '952px', '松手把 left 落到夹边后的位置');
  assert.equal(box.style.top, '532px', '松手把 top 落到夹边后的位置');
  assert.ok(h.counts.layout > layoutBefore, '松手补一次同步，不等 watchLoop 自己醒');
  assert.equal(h.S.mini, false, '拖动本身不改变 mini 状态');
});

test('小窗拖边缩放：锁 16:9、160×90 下限、屏宽高 1/5 上限、每帧同步、不写 localStorage', () => {
  const h = makeMiniHarness();
  let writes = 0;
  h.sandbox.localStorage.setItem = () => { writes++; };
  const box = h.mini.ensureMiniHost();
  const rs = h.getEl('pdMiniRs');
  assert.ok(box && rs, '小窗宿主与右下角缩放热区应已创建');

  const rect = { left: 900, top: 500, width: 320, height: 180 };
  box.getBoundingClientRect = () => ({
    left: rect.left, top: rect.top,
    width: parseFloat(box.style.width) || rect.width,
    height: parseFloat(box.style.height) || rect.height,
  });

  const ev = (o) => Object.assign({ button: 0, pointerId: 2, preventDefault() {}, stopPropagation() {} }, o);
  rs.fire('pointerdown', ev({ clientX: 1220, clientY: 680 }));
  rs.fire('pointermove', ev({ clientX: 1100, clientY: 612 }));
  assert.equal(h.rafQueue.length, 1, 'pointermove 只排一帧 rAF');
  h.flushRaf();
  const w1 = parseFloat(box.style.width), h1 = parseFloat(box.style.height);
  assert.ok(w1 < 320 && w1 >= 160, '宽度应缩小且不小于 160：' + w1);
  assert.ok(Math.abs(w1 / h1 - 16 / 9) < 0.03, '缩放锁 16:9');
  assert.ok(h.counts.layout >= 1, '缩放每帧同帧 layoutOnce');

  rs.fire('pointermove', ev({ clientX: 100, clientY: 100 }));
  h.flushRaf();
  assert.equal(parseFloat(box.style.width), 160, '最小宽 160');
  assert.equal(parseFloat(box.style.height), 90, '最小高 90');

  rs.fire('pointermove', ev({ clientX: 5000, clientY: 5000 }));
  h.flushRaf();
  assert.equal(parseFloat(box.style.width), 320, '上限不超过默认/屏宽 1/5');
  assert.equal(parseFloat(box.style.height), 180, '上限不超过默认/屏高 1/5');

  rs.fire('pointerup', ev({}));
  assert.equal(writes, 0, '缩放/拖动都不写 localStorage 位置或尺寸');
});
