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
  return {
    id,
    classList: {
      add: (...cs) => cs.forEach((c) => cls.add(c)),
      remove: (...cs) => cs.forEach((c) => cls.delete(c)),
      contains: (c) => cls.has(c),
      toggle: (c, on) => { if (on) cls.add(c); else cls.delete(c); },
    },
    style: {},
    parentNode: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 500 }),
  };
}

test('non-wallpaper tab switch: zero overlap AND no low-opacity white-flash start, motion retained', () => {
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
      body: { classList: { contains: () => false } },
      querySelector: (sel) => (sel === 'main' ? main : null),
      getElementById: () => null,
      createElement: () => ({ style: {}, appendChild() {} }),
      querySelectorAll: () => [],
    },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    Math,
  };
  const tweenFn = animJs.match(/function tween\(ms, step, done, easeFn\) \{[\s\S]*?\n  \}/)[0];
  const easeFn = animJs.match(/function ease\(p\) \{[^}]*\}/)[0];
  const reducedFn = animJs.match(/function reduced\(\) \{[\s\S]*?\n  \}/)[0];
  const code = 'var ANIM = { easeOutCubic: function(p){ return 1 - Math.pow(1-p, 3); } }; window.ANIM = ANIM;\n'
    + easeFn + '\n' + reducedFn + '\n' + tweenFn + '\nANIM.tween = tween;\n'
    + tabfadeJs.slice(tabfadeJs.indexOf('(function () {'));
  vm.runInNewContext(code, ctx);

  assert.equal(ctx.window.ANIM.switchTab(s2, { scrollTop: 0 }), true);

  let clock = 0;
  const s2Ops = [];
  let overlapFrames = 0;
  while (clock < 300) {
    clock += 10;
    rafQ.splice(0).forEach((cb) => cb(clock));
    const v1 = s1.classList.contains('active') ? parseFloat(s1.style.opacity === '' ? '1' : s1.style.opacity) : 0;
    const v2 = s2.classList.contains('active') ? parseFloat(s2.style.opacity === '' ? '1' : s2.style.opacity) : 0;
    if (v2 > 0.01) s2Ops.push(v2);
    if (v1 > 0.01 && v2 > 0.01) overlapFrames++;
  }

  assert.equal(overlapFrames, 0, `zero overlapping visible pages expected, got ${overlapFrames}`);
  assert.ok(s2Ops.length > 3, 'enter animation frames ran');
  assert.ok(s2Ops[0] >= 0.85, `new page starts >=0.86 opacity (no white washout), got ${s2Ops[0]}`);
  assert.ok(s2Ops.some((o) => o > 0.86 && o < 1), 'smooth fade to 1 ran');
  assert.equal(s1.classList.contains('active'), false, 'old page inactive');
  assert.equal(s2.classList.contains('active'), true, 'new page active');
  assert.equal(s2.style.opacity, '', 'inline opacity cleaned at end');
  assert.equal(s2.style.transform, '', 'inline transform cleaned at end');
});

test('viewSwap valley >= 0.45 (no bare white flash, clean swap point) and paneIn floor >= 0.55', () => {
  const rafQ = [];
  const ctx = {
    window: { matchMedia: () => ({ matches: false }) },
    document: { getElementById: () => null },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    cancelAnimationFrame: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    Math,
  };
  const easeOut = animJs.match(/function easeOutCubic\(p\) \{[^}]*\}/)[0];
  const easeQuint = animJs.match(/function easeOutQuint\(p\) \{[^}]*\}/)[0];
  const easeFn = animJs.match(/function ease\(p\) \{[^}]*\}/)[0];
  const reducedFn = animJs.match(/function reduced\(\) \{[\s\S]*?\n  \}/)[0];
  const tweenFn = animJs.match(/function tween\(ms, step, done, easeFn\) \{[\s\S]*?\n  \}/)[0];
  const viewSwapStart = animJs.indexOf('  ANIM.viewSwap = function');
  const viewSwapEnd = animJs.indexOf('  /* ---------------------------------------------- 2c.');
  const paneStart = animJs.indexOf('  ANIM.paneIn = function');
  const paneEnd = animJs.indexOf('  /* ------------------------------------------------------------ 3.');
  const code = 'var ANIM = {};\n' + easeFn + '\n' + easeOut + '\n' + easeQuint + '\n' + reducedFn + '\n' + tweenFn + '\n'
    + animJs.slice(viewSwapStart, viewSwapEnd) + animJs.slice(paneStart, paneEnd) + '\nthis.ANIM = ANIM;';
  vm.runInNewContext(code, ctx);

  let clock = 0;
  const pump = (frames) => {
    for (let f = 0; f < frames; f++) {
      clock += 16;
      rafQ.splice(0).forEach((cb) => cb(clock));
    }
  };

  const ops = [];
  const box = { style: {} };
  Object.defineProperty(box.style, 'opacity', {
    get() { return this._op || ''; },
    set(v) { this._op = v; if (v !== '') ops.push(Number(v)); },
  });
  ctx.ANIM.viewSwap(box, () => {});
  pump(50);
  assert.ok(Math.min(...ops) >= 0.44 && Math.min(...ops) <= 0.46, `viewSwap valley ~0.45, got ${Math.min(...ops)}`);
  assert.equal(box.style.opacity, '');

  const rec = [];
  const pEl = { style: { transform: '', willChange: '' } };
  Object.defineProperty(pEl.style, 'opacity', {
    get() { return this._op || ''; },
    set(v) { this._op = v; if (v !== '') rec.push(Number(v)); },
  });
  ctx.ANIM.paneIn(pEl, { axis: 'y', dist: 6, ms: 160, from: 0.2 });
  assert.ok(rec[0] >= 0.55, `paneIn floor 0.55, got ${rec[0]}`);
  pump(30);
  assert.equal(pEl.style.opacity, '');
});
