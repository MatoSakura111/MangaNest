import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(ROOT, 'web-shim', 'virtual-core.js'), 'utf8');

function loadCore(phone) {
  const ctx = {
    window: {},
    localStorage: { setItem() { }, getItem() { return null; } },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const C = {
    root: ctx.window,
    MHWEB: { device: { isMobile: () => phone }, idb: { get: async () => null, set: async () => { } } },
    DEFAULT_CONFIG: {},
    APP_VERSION: 'test',
  };
  return ctx.window.MHVAPI_CORE(C);
}

const DESKTOP_DEFAULTS = {
  presetName: 'glass',
  look: { accent: '#ff0000', darkMode: true },
  readerBg: 'pine',
  hasBg: true,
  bgVersion: 123,
  pdBarAlpha: 0.4,
  pdBarTone: 'dark',
};

test('siteSlot keeps desktop look/readerBg for phone visitors with a partial mobile slot', () => {
  const api = loadCore(true);
  const sd = Object.assign({}, DESKTOP_DEFAULTS, {
    mobile: { hasBg: true, bgVersion: 456, updatedAt: 1, bgFrom: 'own' },
  });
  const slot = api.siteSlot(sd);
  assert.deepEqual(slot.look, DESKTOP_DEFAULTS.look);
  assert.equal(slot.readerBg, 'pine');
  assert.equal(slot.presetName, 'glass');
  const wall = api.siteWall(sd);
  assert.equal(wall.hasBg, true);
  assert.equal(wall.mobileBlob, true, '手机档自己有图 → 取 ?profile=mobile');
});

test('siteSlot lets mobile override look when the mobile slot has its own', () => {
  const api = loadCore(true);
  const sd = Object.assign({}, DESKTOP_DEFAULTS, {
    mobile: { look: { accent: '#00ff00' }, readerBg: 'navy', hasBg: false, bgVersion: 0, bgFrom: 'desktop' },
  });
  const slot = api.siteSlot(sd);
  assert.equal(slot.look.accent, '#00ff00');
  assert.equal(slot.readerBg, 'navy');
  assert.equal(slot.presetName, 'glass', '手机档没写 presetName 时回退电脑档');
  const wall = api.siteWall(sd);
  assert.equal(wall.hasBg, true, 'bgFrom=desktop → 用电脑版壁纸');
  assert.equal(wall.mobileBlob, false);
});

test('siteSlot returns desktop slot untouched for desktop visitors', () => {
  const api = loadCore(false);
  const sd = Object.assign({}, DESKTOP_DEFAULTS, {
    mobile: { look: { accent: '#00ff00' }, hasBg: false, bgVersion: 0, bgFrom: 'own' },
  });
  const slot = api.siteSlot(sd);
  assert.equal(slot, sd);
  assert.deepEqual(slot.look, DESKTOP_DEFAULTS.look);
});
