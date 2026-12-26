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
  // invalid manual falls back to auto: 900 / 208 = 4.327 -> round 4 (prev=5 hysteresis band is [912,1168], 900 outside)
  assert.equal(api._thumbColsFor(900, 2, 5), 4);
  assert.equal(api._thumbColsFor(900, 99, 5), 4);
});

test('auto mode uses ideal 208px columns (3..10 clamp) with +/-0.5 step +/-24px hysteresis around prev', () => {
  const { api } = loadCols();
  // prev=0 (no hysteresis): 925 / 208 = 4.447 -> 4
  const n0 = api._thumbColsFor(925, 0, 0);
  assert.equal(n0, 4);
  // p=4 hysteresis band: [(4-0.5)*208-24, (4+0.5)*208+24] = [704, 960]
  assert.equal(api._thumbColsFor(860, 0, n0), 4);
  assert.equal(api._thumbColsFor(940, 0, n0), 4);
  // past upper bound 960: 1010 / 208 = 4.855 -> 5
  const n5 = api._thumbColsFor(1010, 0, n0);
  assert.equal(n5, 5);
  // p=5 hysteresis band: [(5-0.5)*208-24, (5+0.5)*208+24] = [912, 1168]; 960 inside keeps 5
  assert.equal(api._thumbColsFor(960, 0, n5), 5);
  // extreme narrow clamps to >=3, extreme wide clamps to <=10
  assert.equal(api._thumbColsFor(300, 0, 5), 3);
  assert.equal(api._thumbColsFor(5000, 0, 6), 10);
  // exact rounding samples without hysteresis
  assert.equal(api._thumbColsFor(1860, 0, 0), 9);
  assert.equal(api._thumbColsFor(2280, 0, 0), 10);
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
