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
  const gridVars = [];
  const grids = [];
  const widths = env && env.gridW ? (Array.isArray(env.gridW) ? env.gridW : [env.gridW]) : [];
  for (const w of widths) {
    const gv = {};
    gridVars.push(gv);
    grids.push({
      clientWidth: w,
      style: {
        setProperty: (k, v) => { gv[k] = v; },
        removeProperty: (k) => { delete gv[k]; },
      },
    });
  }
  const ctx = vm.createContext({
    PREF: { thumbCols: (env && env.manual) || 0 },
    document: {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, removeProperty: (k) => { delete vars[k]; } } },
      querySelectorAll: () => grids,
      querySelector: (sel) => (sel === 'main' && env && env.mainW ? { clientWidth: env.mainW } : null),
    },
    window: { innerWidth: 1163 },
  });
  vm.runInContext(`${blockCode}\nthis._api = { _thumbColsFor, applyThumbSize };`, ctx);
  return { api: ctx._api, vars, grids, gridVars };
}

test('manual column count 5..8 is always respected and 3/4/2/99 fall back to auto (>=5)', () => {
  const { api } = loadCols();
  for (const n of [5, 6, 7, 8]) {
    assert.equal(api._thumbColsFor(300, n, 5), n);
    assert.equal(api._thumbColsFor(600, n, 5), n);
    assert.equal(api._thumbColsFor(2200, n, 8), n);
    assert.equal(api._thumbColsFor(5000, n, 0), n);
  }
  // invalid manual falls back to auto: 900 / 198 = 4.545 -> round 5
  for (const bad of [3, 4, 2, 99]) {
    const cols = api._thumbColsFor(900, bad, 5);
    assert.equal(cols, 5);
    assert.ok(cols >= 5, `invalid manual ${bad} must land in auto mode (>=5)`);
  }
  // auto at wider width: 2000 / 198 = 10.10 -> 10
  assert.equal(api._thumbColsFor(2000, 3, 0), 10);
});

test('auto mode uses ideal 198px columns (5..10 clamp) with +/-0.5 step +/-24px hysteresis around prev', () => {
  const { api } = loadCols();
  // no hysteresis: 990 / 198 = 5 exactly
  assert.equal(api._thumbColsFor(990, 0, 0), 5);
  // 1240 / 198 = 6.26 -> 6
  assert.equal(api._thumbColsFor(1240, 0, 0), 6);
  // 1390 / 198 = 7.02 -> 7
  assert.equal(api._thumbColsFor(1390, 0, 0), 7);
  // p=5 hysteresis band: [(5-0.5)*198-24, (5+0.5)*198+24] = [867, 1113]
  assert.equal(api._thumbColsFor(867, 0, 5), 5);
  assert.equal(api._thumbColsFor(900, 0, 5), 5);
  assert.equal(api._thumbColsFor(1100, 0, 5), 5);
  assert.equal(api._thumbColsFor(1113, 0, 5), 5);
  // past upper bound 1113: 1114 / 198 = 5.626 -> 6; 1150 / 198 = 5.808 -> 6
  assert.equal(api._thumbColsFor(1114, 0, 5), 6);
  assert.equal(api._thumbColsFor(1150, 0, 5), 6);
  // extreme narrow clamps to >=5, extreme wide clamps to <=10
  assert.equal(api._thumbColsFor(300, 0, 5), 5);
  assert.equal(api._thumbColsFor(300, 0, 0), 5);
  assert.equal(api._thumbColsFor(5000, 0, 0), 10);
  assert.equal(api._thumbColsFor(5000, 0, 6), 10);
  // prev outside 5..10 has no hysteresis: exact rounding samples
  assert.equal(api._thumbColsFor(1860, 0, 0), 9);
  assert.equal(api._thumbColsFor(2280, 0, 0), 10);
  assert.equal(api._thumbColsFor(0, 0, 0), 6);
});

test('applyThumbSize writes --thumb-cols on root and per grid and clears legacy pixel caps', () => {
  const { api, vars, gridVars } = loadCols({ gridW: 925, manual: 6 });
  vars['--thumb-min'] = '200px';
  vars['--thumb-max'] = '320px';
  api.applyThumbSize();
  assert.equal(vars['--thumb-cols'], '6');
  assert.equal(gridVars[0]['--thumb-cols'], '6');
  assert.equal(vars['--thumb-min'], undefined);
  assert.equal(vars['--thumb-max'], undefined);

  // each grid gets its own column count; small grid stays >=5 in auto mode
  const r = loadCols({ gridW: [1860, 600], manual: 0 });
  r.api.applyThumbSize();
  // 1860 / 198 = 9.39 -> 9; 600 / 198 = 3.03 -> clamp 5
  assert.equal(r.gridVars[0]['--thumb-cols'], '9');
  assert.equal(r.gridVars[1]['--thumb-cols'], '5');
  assert.equal(r.vars['--thumb-cols'], '9');
  assert.equal(r.vars['--thumb-min'], undefined);
  assert.equal(r.vars['--thumb-max'], undefined);
});
