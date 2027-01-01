'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function read(rel) {
  return fs.readFileSync(path.join(__dirname, rel), 'utf8');
}

test('static contract: menus go through MHMOTION.menuRequest with per-target keys', () => {
  const libJs = read('lib-controller/library.js');
  const batchJs = read('lib-actions/batch.js');
  const catsJs = read('rail-tags/cats.js');
  const setViewJs = read('lib-set-view.js');

  const libStart = libJs.indexOf('function showLibCtx(');
  assert.ok(libStart >= 0, 'showLibCtx not found');
  const libEnd = libJs.indexOf('function hideLibCtx(', libStart);
  const libBlock = libJs.slice(libStart, libEnd > libStart ? libEnd : undefined);
  assert.ok(!libBlock.includes('showPanel(m)'), 'showLibCtx must not call showPanel(m)');
  assert.ok(libBlock.includes('menuRequest'), 'showLibCtx must call MHMOTION.menuRequest');
  assert.ok(libBlock.includes("'lib:'"), 'showLibCtx must use lib: target key');

  assert.ok(batchJs.includes("P.open('libsetsel'"), 'batchSetMenu must open the collections drawer');
  assert.ok(catsJs.includes("'rt:'"), 'rtCtxMenu must use rt: target key');

  const hideStart = setViewJs.indexOf('function hideSetMenu(');
  assert.ok(hideStart >= 0, 'hideSetMenu not found');
  const hideEnd = setViewJs.indexOf('}', hideStart);
  const hideBlock = setViewJs.slice(hideStart, hideEnd + 1);
  assert.ok(hideBlock.includes('MHMOTION.hideMenu'), 'hideSetMenu must call MHMOTION.hideMenu');
  assert.ok(!hideBlock.includes('.remove()'), 'hideSetMenu must not remove the node');
});

function makeEnv() {
  const outFinishers = [];
  const win = {
    ANIM: {
      menuIn: function (el) { el.classList.add('show'); },
      menuOut: function (el) {
        el.classList.add('mh-menu-leave');
        outFinishers.push(function () {
          el.classList.remove('mh-menu-leave', 'show');
          const cb = el.__afterMenuClose;
          el.__afterMenuClose = null;
          if (cb) cb();
        });
      }
    },
    innerWidth: 1200,
    innerHeight: 800
  };
  const sandbox = {
    window: win,
    ANIM: win.ANIM,
    document: {
      addEventListener: function () {},
      querySelectorAll: function () { return []; }
    }
  };
  const base = read('core/base.js');
  const start = base.indexOf('var MHMOTION = (function () {');
  assert.ok(start >= 0, 'MHMOTION start not found');
  const end = base.indexOf('/* 右键菜单边界', start);
  assert.ok(end > start, 'MHMOTION end marker not found');
  const code = base.slice(start, end);
  vm.runInNewContext(code + '\nthis.MHMOTION = MHMOTION;', sandbox);

  const el = {
    classList: (function () {
      const s = new Set();
      return {
        add: function () { for (const n of arguments) s.add(n); },
        remove: function () { for (const n of arguments) s.delete(n); },
        contains: function (n) { return s.has(n); }
      };
    })(),
    style: {},
    addEventListener: function () {}
  };
  return { MHMOTION: sandbox.MHMOTION, el, outFinishers };
}

function spyCounter() {
  const fn = function () { fn.count += 1; };
  fn.count = 0;
  return fn;
}

function makeOpen(MHMOTION, el, count) {
  const fn = function () { count.count += 1; MHMOTION.showMenu(el); };
  return fn;
}

function makeClose(MHMOTION, el, count) {
  const fn = function () { count.count += 1; MHMOTION.hideMenu(el); };
  return fn;
}

test('menuRequest: first open opens and calls openFn once', () => {
  const { MHMOTION, el } = makeEnv();
  const openA = spyCounter();
  const closeA = spyCounter();
  const r = MHMOTION.menuRequest(el, 'A', makeOpen(MHMOTION, el, openA), makeClose(MHMOTION, el, closeA));
  assert.equal(r, 'opened');
  assert.equal(openA.count, 1);
  assert.equal(el.classList.contains('show'), true);
  assert.equal(closeA.count, 0);
});

test('menuRequest: same key while shown closes (toggle), no re-open', () => {
  const { MHMOTION, el, outFinishers } = makeEnv();
  const openA = spyCounter();
  const closeA = spyCounter();
  const openFnA = makeOpen(MHMOTION, el, openA);
  const closeFnA = makeClose(MHMOTION, el, closeA);
  MHMOTION.menuRequest(el, 'A', openFnA, closeFnA);
  assert.equal(openA.count, 1);
  const r = MHMOTION.menuRequest(el, 'A', openFnA, closeFnA);
  assert.equal(r, 'closed');
  assert.equal(closeA.count, 1);
  assert.equal(openA.count, 1);
  assert.equal(outFinishers.length, 1);
  outFinishers.shift()();
  assert.equal(el.classList.contains('show'), false);
});

test('menuRequest: switching target closes old first, opens new only after fade-out', () => {
  const { MHMOTION, el, outFinishers } = makeEnv();
  const openA = spyCounter();
  const openB = spyCounter();
  /* 真实调用方 A/B 的 closeFn 语义相同（都是收起同一个 #ctxMenu），这里共用一个 close 计数 */
  const closeCnt = spyCounter();
  const closeFn = makeClose(MHMOTION, el, closeCnt);
  MHMOTION.menuRequest(el, 'A', makeOpen(MHMOTION, el, openA), closeFn);
  assert.equal(openA.count, 1);
  const r = MHMOTION.menuRequest(el, 'B', makeOpen(MHMOTION, el, openB), closeFn);
  assert.equal(r, 'switching');
  assert.equal(openB.count, 0);
  assert.equal(openA.count, 1);
  assert.equal(closeCnt.count, 1);
  assert.equal(outFinishers.length, 1);
  outFinishers.shift()();
  assert.equal(openB.count, 1);
  assert.equal(el.classList.contains('show'), true);
});

test('menuRequest: rapid A -> B -> C during fade-out only opens C', () => {
  const { MHMOTION, el, outFinishers } = makeEnv();
  const openA = spyCounter();
  const openB = spyCounter();
  const openC = spyCounter();
  const closeA = spyCounter();
  const closeB = spyCounter();
  const closeC = spyCounter();
  MHMOTION.menuRequest(el, 'A', makeOpen(MHMOTION, el, openA), makeClose(MHMOTION, el, closeA));
  const rB = MHMOTION.menuRequest(el, 'B', makeOpen(MHMOTION, el, openB), makeClose(MHMOTION, el, closeB));
  assert.equal(rB, 'switching');
  const rC = MHMOTION.menuRequest(el, 'C', makeOpen(MHMOTION, el, openC), makeClose(MHMOTION, el, closeC));
  assert.equal(rC, 'queued');
  let guard = 0;
  while (outFinishers.length && guard++ < 10) outFinishers.shift()();
  assert.equal(openB.count, 0);
  assert.equal(openC.count, 1);
  assert.equal(el.__ctxKey, 'C');
});

test('menuRequest: external hideMenu during fade-out cancels queued open', () => {
  const { MHMOTION, el, outFinishers } = makeEnv();
  const openA = spyCounter();
  const closeA = spyCounter();
  const openB = spyCounter();
  const closeB = spyCounter();
  MHMOTION.menuRequest(el, 'A', makeOpen(MHMOTION, el, openA), makeClose(MHMOTION, el, closeA));
  const rB = MHMOTION.menuRequest(el, 'B', makeOpen(MHMOTION, el, openB), makeClose(MHMOTION, el, closeB));
  assert.equal(rB, 'switching');
  MHMOTION.hideMenu(el);
  let guard = 0;
  while (outFinishers.length && guard++ < 10) outFinishers.shift()();
  assert.equal(openB.count, 0);
});
