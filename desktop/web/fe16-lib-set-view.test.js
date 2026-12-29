'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeClassList() {
  const set = new Set();
  return {
    add(name) { set.add(name); },
    remove(name) { set.delete(name); },
    contains(name) { return set.has(name); },
  };
}

function makeEl(tag) {
  const listeners = Object.create(null);
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    className: '',
    parentNode: null,
    children: [],
    dataset: {},
    style: {},
    innerHTML: '',
    classList: makeClassList(),
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    removeEventListener() {},
    appendChild(child) {
      if (child.parentNode && child.parentNode.removeChild) child.parentNode.removeChild(child);
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const i = el.children.indexOf(child);
      if (i >= 0) el.children.splice(i, 1);
      if (child.parentNode === el) child.parentNode = null;
      return child;
    },
    contains(target) {
      if (target === el) return true;
      return el.children.some(function (child) { return child.contains(target); });
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
  };
  return el;
}

function setup() {
  const windowListeners = [];
  const body = makeEl('body');
  const document = {
    body,
    createElement(tag) { return makeEl(tag); },
  };
  const motion = {
    hideCalls: 0,
    showMenu(el) { el.classList.add('show'); },
    hideMenu(el) { motion.hideCalls++; el.classList.remove('show'); },
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, fn, opts) { windowListeners.push({ type, fn, opts }); },
    removeEventListener(type, fn) {
      const i = windowListeners.findIndex(function (x) { return x.type === type && x.fn === fn; });
      if (i >= 0) windowListeners.splice(i, 1);
    },
    MHSETVIEW_DRAWER() {
      return {
        renderDrawerBody() {},
        refreshAll() {},
        bindDragSort() {},
        textDialog() { return Promise.resolve(null); },
        composeDialog() {},
        addToExisting() {},
      };
    },
  };
  const sandbox = {
    window: win,
    document,
    MHMOTION: motion,
    escText(s) { return String(s); },
    escAttr(s) { return String(s); },
    ARCH_RE: /\.(?:zip|cbz|rar|cbr|7z)$/i,
    LIBPURE: { normPath(s) { return String(s).replace(/\\/g, '/').toLowerCase(); } },
    LIBSET: { all() { return []; } },
    console,
  };
  const src = fs.readFileSync(path.join(__dirname, 'lib-set-view.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'lib-set-view.js' });
  return { sandbox, body, document, motion, windowListeners };
}

test('FE-16: rebuild after menu removal keeps one window mousedown listener', function () {
  const { sandbox, body, document, motion, windowListeners } = setup();
  const card = sandbox.SETVIEW.setCard({
    __set: { id: 's1', name: '合集A', keys: ['f:/a', 'f:/b'] },
    members: [
      { path: '/a', key: 'f:/a' },
      { path: '/b', key: 'f:/b' },
    ],
  }, {});
  const ev = {
    clientX: 10,
    clientY: 20,
    preventDefault() {},
    stopPropagation() {},
  };

  card.oncontextmenu(ev);
  const firstMenu = body.children[0];
  assert.ok(firstMenu && firstMenu.id === 'setMenu');
  assert.equal(windowListeners.filter(function (x) { return x.type === 'mousedown'; }).length, 1);

  document.body.removeChild(firstMenu);
  assert.equal(firstMenu.parentNode, null);

  card.oncontextmenu(ev);
  const secondMenu = body.children[0];
  assert.ok(secondMenu);
  assert.notEqual(secondMenu, firstMenu);
  assert.equal(secondMenu.id, 'setMenu');
  assert.equal(secondMenu.parentNode, body);

  const down = windowListeners.filter(function (x) { return x.type === 'mousedown'; });
  assert.equal(down.length, 1, 'window mousedown must not be re-bound when menu is rebuilt');
  assert.equal(secondMenu.classList.contains('show'), true);

  motion.hideCalls = 0;
  down[0].fn({ target: secondMenu });
  assert.equal(motion.hideCalls, 0, 'click inside current menu must not close it');

  down[0].fn({ target: {} });
  assert.equal(motion.hideCalls, 1, 'outside mousedown closes current menu exactly once');
  assert.equal(secondMenu.classList.contains('show'), false);
});
