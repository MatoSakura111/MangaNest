'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const animJs = fs.readFileSync(path.join(__dirname, 'anim.js'), 'utf8');
const tabfadeJs = fs.readFileSync(path.join(__dirname, 'anim', 'tabfade.js'), 'utf8');

function makeSection(id, active) {
  const cls = new Set(active ? ['active'] : []);
  const opWrites = [];
  const style = {};
  Object.defineProperty(style, 'opacity', {
    configurable: true,
    get() { return this._op === undefined ? '' : this._op; },
    set(v) { this._op = v; if (v !== '') opWrites.push(Number(v)); },
  });
  return {
    id,
    opWrites,
    classList: {
      add: (...cs) => cs.forEach((c) => cls.add(c)),
      remove: (...cs) => cs.forEach((c) => cls.delete(c)),
      contains: (c) => cls.has(c),
      toggle: (c, on) => { if (on) cls.add(c); else cls.delete(c); },
    },
    style,
    parentNode: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 500 }),
  };
}

function buildAnimSandbox() {
  const rafQ = [];
  const ctx = {
    window: { matchMedia: () => ({ matches: false }), dispatchEvent: () => true },
    Event: function (n) { this.type = n; },
    document: {
      readyState: 'complete',
      body: { classList: { contains: () => false } },
      querySelector: () => null,
      getElementById: () => null,
      createElement: () => ({ style: {}, appendChild() {} }),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    Math,
  };
  vm.createContext(ctx);
  vm.runInContext(animJs, ctx, { filename: 'anim.js' });
  let clock = 0;
  const pump = (frames) => {
    for (let f = 0; f < frames; f++) {
      clock += 16;
      rafQ.splice(0).forEach((cb) => cb(clock));
    }
  };
  return { ANIM: ctx.window.ANIM, rafQ, pump };
}

test('non-wallpaper tab switch: pure directional slide, zero opacity flash, zero overlap', () => {
  const rafQ = [];
  const s1 = makeSection('tab-lib', true);
  const s2 = makeSection('tab-anime', false);
  const all = [s1, s2];
  const main = {
    style: {},
    scrollTop: 0,
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    querySelectorAll: (sel) => (sel === 'section' ? all : []),
    getBoundingClientRect: () => ({ left: 200, top: 40, width: 960, height: 700 }),
  };
  s1.parentNode = main; s2.parentNode = main;

  const win = { matchMedia: () => ({ matches: false }), dispatchEvent: () => true };
  const ctx = {
    window: win,
    Event: function (n) { this.type = n; },
    document: {
      readyState: 'complete',
      body: { classList: { contains: () => false } },
      querySelector: (sel) => (sel === 'main' ? main : null),
      getElementById: () => null,
      createElement: () => ({ style: {}, appendChild() {} }),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    Math,
  };
  vm.createContext(ctx);
  vm.runInContext(animJs, ctx, { filename: 'anim.js' });
  vm.runInContext(tabfadeJs, ctx, { filename: 'tabfade.js' });

  assert.equal(ctx.window.ANIM.switchTab(s2, { scrollTop: 0, dir: 1 }), true);
  const startM = /translateX\((-?[\d.]+)px\)/.exec(s2.style.transform || '');
  assert.ok(startM && Number(startM[1]) > 30 && Number(startM[1]) <= 34.01,
    `dir=1 新页应从 +34px 方向滑入，实际 ${s2.style.transform}`);
  assert.equal(s2.style.opacity, '', '无壁纸切页起始不得写 opacity');

  let clock = 0;
  const xs = [];
  let overlapFrames = 0;
  while (clock < 300 && rafQ.length) {
    clock += 10;
    rafQ.splice(0).forEach((cb) => cb(clock));
    const v1 = s1.classList.contains('active') ? parseFloat(s1.style.opacity === '' ? '1' : s1.style.opacity) : 0;
    const v2 = s2.classList.contains('active') ? parseFloat(s2.style.opacity === '' ? '1' : s2.style.opacity) : 0;
    if (v1 > 0.01 && v2 > 0.01) overlapFrames++;
    assert.equal(s2.style.opacity, '', '无壁纸新页任何一帧不得写 opacity（消除泛白/虚影）');
    const m = /translateX\((-?[\d.]+)px\)/.exec(s2.style.transform || '');
    if (m) xs.push(Number(m[1]));
  }

  assert.equal(overlapFrames, 0, `zero overlapping visible pages expected, got ${overlapFrames}`);
  assert.ok(xs.length > 3, 'enter animation frames ran');
  for (let i = 0; i < xs.length; i++) {
    assert.ok(xs[i] >= -0.001, `新页位移不得越过终点超调，第 ${i} 帧 ${xs[i]}`);
    if (i > 0) assert.ok(xs[i] <= xs[i - 1] + 0.01, `新页位移应单调收拢，第 ${i} 帧 ${xs[i]}`);
  }
  assert.equal(s2.opWrites.length, 0, '无壁纸切页全程 opacity 零写入');
  assert.equal(s1.classList.contains('active'), false, 'old page inactive');
  assert.equal(s2.classList.contains('active'), true, 'new page active');
  assert.equal(s2.style.opacity, '', 'inline opacity cleaned at end');
  assert.equal(s2.style.transform, '', 'inline transform cleaned at end');
});

test('viewSwap valley >= 0.8 (no bare white flash, clean swap point) and paneIn floor >= 0.78', () => {
  const { ANIM, pump } = buildAnimSandbox();

  const ops = [];
  const box = { style: {} };
  Object.defineProperty(box.style, 'opacity', {
    get() { return this._op || ''; },
    set(v) { this._op = v; if (v !== '') ops.push(Number(v)); },
  });
  let swaps = 0;
  let opAtSwap = null;
  ANIM.viewSwap(box, () => { swaps++; opAtSwap = Number(box.style.opacity); });
  pump(50);
  assert.equal(swaps, 1, 'viewSwap 应恰好调用一次 swap');
  assert.ok(opAtSwap >= 0.82 && opAtSwap <= 0.86, `swap 应发生在 ~0.84 高谷值帧，实际 ${opAtSwap}`);
  const minOp = Math.min(...ops);
  assert.ok(minOp >= 0.82 && minOp <= 0.86, `viewSwap valley 不得低于 0.82，实际 ${minOp}`);
  assert.equal(box.style.opacity, '');

  const rec = [];
  const pEl = { style: { transform: '', willChange: '' } };
  Object.defineProperty(pEl.style, 'opacity', {
    get() { return this._op || ''; },
    set(v) { this._op = v; if (v !== '') rec.push(Number(v)); },
  });
  ANIM.paneIn(pEl, { axis: 'y', dist: 6, ms: 160, from: 0.2 });
  assert.ok(rec[0] >= 0.78, `paneIn floor 应 ≥0.78，实际 ${rec[0]}`);
  for (let i = 1; i < rec.length; i++) assert.ok(rec[i] >= rec[i - 1] - 1e-6, 'paneIn 透明度应单调上升');
  pump(30);
  assert.equal(pEl.style.opacity, '');
});
