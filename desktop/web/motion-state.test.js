'use strict';

/* motion-state.test.js — 菜单/模态框「状态驱动显隐」契约与行为测试
   对应施工：anim.js 的 menuIn/menuOut/modalIn/modalOut 改为纯 CSS keyframes + 状态类。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const animJs = fs.readFileSync(path.join(__dirname, 'anim.js'), 'utf8');
const controlsCss = fs.readFileSync(path.join(__dirname, 'css', '05c-controls.css'), 'utf8');
const tokensCss = fs.readFileSync(path.join(__dirname, 'css', '05b-tokens.css'), 'utf8');
const baseJs = fs.readFileSync(path.join(__dirname, 'core', 'base.js'), 'utf8');

function fnSrc(src, marker, nextMarker) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `missing ${marker}`);
  const end = src.indexOf(nextMarker, start + marker.length);
  assert.ok(end > start, `missing ${nextMarker} after ${marker}`);
  return src.slice(start, end);
}

test('static: menu/modal motion is CSS-class driven, no rAF tween left', () => {
  assert.ok(animJs.includes('mh-menu-leave'), 'anim.js must use mh-menu-leave');
  assert.ok(animJs.includes('mh-modal-out'), 'anim.js must use mh-modal-out');

  const menuIn = fnSrc(animJs, 'ANIM.menuIn = function', 'ANIM.menuOut = function');
  const menuOut = fnSrc(animJs, 'ANIM.menuOut = function', 'function finishModalOut');
  const modalIn = fnSrc(animJs, 'ANIM.modalIn = function', 'ANIM.modalOut = function');
  const modalOut = fnSrc(animJs, 'ANIM.modalOut = function', 'ANIM.watchModals = function');
  for (const [name, src] of [['menuIn', menuIn], ['menuOut', menuOut], ['modalIn', modalIn], ['modalOut', modalOut]]) {
    assert.ok(!src.includes('tween('), `${name} must not call tween(`);
  }

  assert.ok(controlsCss.includes('mhMenuIn'), '05c-controls.css must define mhMenuIn');
  assert.ok(controlsCss.includes('.ctxmenu.mh-menu-leave'), '05c-controls.css must style .ctxmenu.mh-menu-leave');
  assert.ok(tokensCss.includes('mhModalBgOut'), '05b-tokens.css must define mhModalBgOut');
  assert.ok(tokensCss.includes('.mh-modal-hold'), '05b-tokens.css must style .mh-modal-hold');

  const enter = fnSrc(baseJs, 'function enter(el)', '/* 右键菜单');
  assert.ok(enter.includes('ANIM.modalIn(el)'), 'enter(el) must call ANIM.modalIn(el)');
});

function extractSandbox(reducedMotion) {
  const start = animJs.indexOf('/* 瞬态菜单与模态框');
  const end = animJs.indexOf('ANIM.watchModals', start);
  assert.ok(start >= 0 && end > start, 'cannot locate motion segment in anim.js');
  const segment = animJs.slice(start, end);
  const prefix = [
    'var ANIM = {};',
    'ANIM.floatIn = function () {};',
    'var window = { matchMedia: function () { return { matches: ' + (reducedMotion ? 'true' : 'false') + ' }; } };',
    'var document = { querySelectorAll: function () { return []; }, querySelector: function () { return null; } };',
    'function reduced() { try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) { return false; } }',
  ].join('\n');
  const sandbox = { window: null, document: null, ANIM: null, setTimeout: setTimeout, clearTimeout: clearTimeout };
  vm.runInNewContext(prefix + '\n' + segment, sandbox);
  return sandbox.ANIM;
}

function makeEl() {
  const classes = new Set();
  const listeners = {};
  return {
    hidden: true,
    style: {},
    classList: {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
    },
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    emit: (type, ev) => (listeners[type] || []).forEach((fn) => fn(ev)),
    querySelector: () => null,
    firstElementChild: null,
    classes,
  };
}

test('menu: menuIn is idempotent, menuOut waits for mhMenuOut before hiding', () => {
  const ANIM = extractSandbox(false);
  const el = makeEl();

  ANIM.menuIn(el);
  assert.equal(el.classes.has('show'), true, 'first menuIn adds .show');
  ANIM.menuIn(el);
  assert.equal(el.classes.has('show'), true, 'repeated menuIn keeps .show');
  assert.equal(el.classes.has('mh-menu-leave'), false, 'repeated menuIn does not leave');

  let closed = 0;
  ANIM.menuOut(el, () => { closed++; });
  assert.equal(el.classes.has('show'), true, '.show still present during exit');
  assert.equal(el.classes.has('mh-menu-leave'), true, 'exit class applied');
  assert.equal(closed, 0, 'done not called before animationend');

  el.emit('animationend', { target: el, animationName: 'mhMenuOut' });
  assert.equal(el.classes.has('show'), false, '.show removed after mhMenuOut ends');
  assert.equal(el.classes.has('mh-menu-leave'), false, 'exit class removed after mhMenuOut ends');
  assert.equal(el.style.pointerEvents, '', 'pointerEvents reset');
  assert.equal(closed, 1, 'done called once');
});

test('menu: menuIn during exit cancels exit and never closes late', async () => {
  const ANIM = extractSandbox(false);
  const el = makeEl();
  ANIM.menuIn(el);

  let closed = 0;
  ANIM.menuOut(el, () => { closed++; });
  assert.equal(el.classes.has('mh-menu-leave'), true);

  ANIM.menuIn(el);
  assert.equal(el.classes.has('mh-menu-hold'), true, 'hold class applied on reopen');
  assert.equal(el.classes.has('mh-menu-leave'), false, 'leave class removed on reopen');
  assert.equal(el.classes.has('show'), true, '.show kept on reopen');

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(el.classes.has('show'), true, '.show still present after old timer window');
  assert.equal(el.classes.has('mh-menu-leave'), false, 'no leave class resurfaces');
  assert.equal(closed, 0, 'old exit callback never fires after reopen');
});

test('modal: modalIn unhides once and is idempotent', () => {
  const ANIM = extractSandbox(false);
  const el = makeEl();
  assert.equal(el.hidden, true, 'initial hidden');

  ANIM.modalIn(el);
  assert.equal(el.hidden, false, 'modalIn unhides');
  assert.equal(el.classes.has('mh-modal-in'), true, 'entrance class applied');
  ANIM.modalIn(el);
  assert.equal(el.hidden, false, 'repeated modalIn keeps visible');
  assert.equal(el.classes.has('mh-modal-in'), true, 'repeated modalIn keeps entrance class');
  assert.equal(el.classes.has('mh-modal-hold'), false, 'repeated modalIn must not add hold');
});

test('modal: modalOut defers done until mhModalBgOut ends', () => {
  const ANIM = extractSandbox(false);
  const el = makeEl();
  ANIM.modalIn(el);

  let done = 0;
  ANIM.modalOut(el, () => { done++; });
  assert.equal(done, 0, 'done not called synchronously');
  assert.equal(el.classes.has('mh-modal-out'), true, 'exit class applied');

  el.emit('animationend', { target: el, animationName: 'mhModalBgOut' });
  assert.equal(done, 1, 'done called exactly once');
  assert.equal(el.classes.has('mh-modal-out'), false, 'exit class removed');
  el.emit('animationend', { target: el, animationName: 'mhModalBgOut' });
  assert.equal(done, 1, 'done not called again on duplicate animationend');
});

test('modal: modalIn during exit cancels exit, old done never fires', async () => {
  const ANIM = extractSandbox(false);
  const el = makeEl();
  ANIM.modalIn(el);

  let done = 0;
  ANIM.modalOut(el, () => { done++; });
  assert.equal(el.classes.has('mh-modal-out'), true);

  ANIM.modalIn(el);
  assert.equal(el.classes.has('mh-modal-out'), false, 'exit class removed on reopen');
  assert.equal(el.classes.has('mh-modal-hold'), true, 'hold class applied on reopen');

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(done, 0, 'old exit callback never fires after reopen');
  assert.equal(el.classes.has('mh-modal-out'), false, 'no late exit class');
});

test('modal: reduced motion runs modalOut synchronously', () => {
  const ANIM = extractSandbox(true);
  const el = makeEl();
  ANIM.modalIn(el);

  let done = 0;
  ANIM.modalOut(el, () => { done++; });
  assert.equal(done, 1, 'done called synchronously under reduced motion');
  assert.equal(el.hidden, true, 'hidden set immediately under reduced motion');
  assert.equal(el.classes.has('mh-modal-out'), false, 'no exit class under reduced motion');
});
