import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

function loadHelpers() {
  const ctx = { console, Math, Number, String, Boolean, Object, Array, JSON, Error, isFinite };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'webapp/web-shim/virtual-anime-helpers.js'), 'utf8'),
    ctx,
    { filename: 'virtual-anime-helpers.js' }
  );
  return ctx;
}

test('virtual-anime-helpers 与 anime1 统一完播阈值（短片 95%/3s，长片 90%/90s）', () => {
  const ctx = loadHelpers();
  const h = ctx.MHVAPI_ANIME_HELPERS({});
  const cases = [
    [1368, 1440, false, true],
    [1320, 1440, false, true],
    [1295, 1440, false, false],
    [39, 40, false, true],
    [30, 40, false, false],
    [57, 60, false, true],
    [55, 60, false, false],
    [0, 0, true, true],
    [0, 0, false, false],
    [5, 0, false, false],
    [0, 40, false, false],
  ];
  for (const [pos, dur, flag, want] of cases) {
    assert.equal(h.animeIsEpDone(pos, dur, flag), want, `${pos}/${dur}/${flag}`);
  }
  assert.equal(h.animeFurthestOnline({ ep: 2, pos: 39, duration: 40, eps: {} }).done, true);
  assert.equal(h.animeFurthestOnline({ ep: 2, pos: 30, duration: 40, eps: {} }).done, false);
});

test('virtual-anime-helpers 运行期薄代理到 MHWEB.animeIdentity.isEpDone', () => {
  const ctx = loadHelpers();
  const h = ctx.MHVAPI_ANIME_HELPERS({});
  const calls = [];
  ctx.MHWEB = {
    animeIdentity: {
      isEpDone(pos, dur, flag) { calls.push([pos, dur, flag]); return true; }
    }
  };
  assert.equal(h.animeIsEpDone(30, 40, false), true);
  assert.deepEqual(calls, [[30, 40, false]]);
});

test('SRC-04: play.js pfMaxAge/pfExpiresAt 按 expiresIn 秒收敛到 min(8min, expiresIn*1000)', () => {
  const ctx = {
    console, Math, Number, String, Boolean, Object, Array, JSON, Error, isFinite,
    Promise, Date, setTimeout, clearTimeout
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.addEventListener = () => {};
  ctx.MHANIME_ONSRC_SWITCH = () => ({ onsrcCtx() { return {}; }, armFail() {} });
  vm.createContext(ctx);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'desktop/web/onsrc/play.js'), 'utf8'),
    ctx,
    { filename: 'play.js' }
  );
  const mod = ctx.MH_ONSRC_PLAY({
    api: () => Promise.resolve({ sources: [] }),
    post: () => Promise.resolve({}),
    toast() {},
  });
  assert.equal(mod.pfMaxAge(60), 60000);
  assert.equal(mod.pfMaxAge(1000), 480000, 'capped at 8 minutes');
  assert.equal(mod.pfMaxAge('120'), 120000);
  assert.equal(mod.pfMaxAge(0), 480000, 'missing/zero falls back to 8 minutes');
  assert.equal(mod.pfMaxAge(-5), 480000);
  assert.equal(mod.pfMaxAge(null), 480000);
  assert.equal(mod.pfExpiresAt({ at: 1000, expiresIn: 60 }), 61000);
  assert.equal(mod.pfExpiresAt({ at: 1000, expiresIn: 60, exp: 5000 }), 5000);
  assert.equal(mod.pfExpiresAt({ at: 1000 }), 481000);
  assert.equal(mod.pfExpiresAt(null), 0);
});
