'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, 'core', 'layout.js'), 'utf8');
const start = src.indexOf('var THUMB_COL_IDEAL_W');
const end = src.indexOf('(function initThumbCols()');
assert.ok(start >= 0 && end > start, 'column controller block not found in core/layout.js');
const blockCode = src.slice(start, end);

function loadCols(env) {
  const vars = {};
  const ctx = vm.createContext({
    PREF: { thumbCols: (env && env.manual) || 0 },
    document: {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, removeProperty: (k) => { delete vars[k]; } } },
      querySelectorAll: () => (env && env.gridW ? [{ clientWidth: env.gridW }] : []),
      querySelector: (sel) => (sel === 'main' && env && env.mainW ? { clientWidth: env.mainW } : null),
    },
    window: { innerWidth: 1163 },
  });
  vm.runInContext(`${blockCode}\nthis._api = { _thumbColsFor, applyThumbSize };`, ctx);
  return { api: ctx._api, vars };
}

test('manual column count 3..8 is always respected and never changes with width', () => {
  const { api } = loadCols();
  for (const n of [3, 4, 5, 6, 7, 8]) {
    assert.equal(api._thumbColsFor(600, n, 5), n);
    assert.equal(api._thumbColsFor(2200, n, 8), n);
  }
  // invalid manual falls back to auto
  assert.equal(api._thumbColsFor(900, 2, 5), 5);
  assert.equal(api._thumbColsFor(900, 99, 5), 5);
});

test('auto mode hysteresis keeps N steady across small window drags and only shifts past wide bounds', () => {
  const { api } = loadCols();
  // min window content ~925px -> 5 columns
  const n0 = api._thumbColsFor(925, 0, 0);
  assert.equal(n0, 5);
  // small +/- 70px drags stay at 5 columns
  assert.equal(api._thumbColsFor(860, 0, n0), 5);
  assert.equal(api._thumbColsFor(1010, 0, n0), 5);
  // widening well past upper hysteresis bound switches to 6; narrowing back inside band keeps 6 (hysteresis)
  const n6 = api._thumbColsFor(1080, 0, n0);
  assert.equal(n6, 6);
  assert.equal(api._thumbColsFor(1030, 0, n6), 6);
  // extreme narrow clamps to >=3, extreme wide clamps to <=8
  assert.equal(api._thumbColsFor(300, 0, 5), 3);
  assert.equal(api._thumbColsFor(5000, 0, 6), 8);
});

test('applyThumbSize writes --thumb-cols on root and clears legacy pixel caps', () => {
  const { api, vars } = loadCols({ gridW: 925, manual: 6 });
  vars['--thumb-min'] = '200px';
  vars['--thumb-max'] = '320px';
  api.applyThumbSize();
  assert.equal(vars['--thumb-cols'], '6');
  assert.equal(vars['--thumb-min'], undefined);
  assert.equal(vars['--thumb-max'], undefined);
});
