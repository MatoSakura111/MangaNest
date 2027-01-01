'use strict';

/* 切回漫画库必须重挂 MARQUEE：动画库/回收站等挂载会顶掉全局单实例句柄。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeTarget() {
  const m = new Map();
  return {
    addEventListener(type, fn) { if (!m.has(type)) m.set(type, new Set()); m.get(type).add(fn); },
    removeEventListener(type, fn) { if (m.has(type)) m.get(type).delete(fn); },
    fire(type, ev) { const s = m.get(type); if (s) Array.from(s).forEach((fn) => fn(ev || {})); },
    count(type) { return m.has(type) ? m.get(type).size : 0; },
  };
}

function makeItem(id, left, top) {
  const cls = new Set();
  const item = {
    id, _on: false,
    dataset: { id },
    classList: { add(c) { cls.add(c); }, remove(c) { cls.delete(c); }, toggle(c, on) { if (on) cls.add(c); else cls.delete(c); }, contains(c) { return cls.has(c); } },
    _rect: { left, top, right: left + 50, bottom: top + 50, width: 50, height: 50 },
    getBoundingClientRect() { return this._rect; },
    closest(sel) { return sel === '.thumbcell' ? item : null; },
    querySelector() { return null; },
  };
  return item;
}

function makeBox(items) {
  const t = makeTarget();
  const box = {
    dataset: {},
    addEventListener: t.addEventListener,
    removeEventListener: t.removeEventListener,
    fire: t.fire,
    querySelectorAll(sel) { return sel === '.thumbcell' ? items : []; },
    contains(el) { return items.indexOf(el) >= 0; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 300, bottom: 300, width: 300, height: 300 }; },
    parentElement: null,
  };
  return box;
}

test('gotoTab(lib) 在动画库顶掉 MARQUEE 句柄后重新挂载，漫画库可连续拖选', () => {
  const libItems = [makeItem('lib1', 0, 0), makeItem('lib2', 50, 0)];
  const aniItems = [makeItem('ani1', 0, 0), makeItem('ani2', 50, 0)];
  const libBox = makeBox(libItems);
  const aniBox = makeBox(aniItems);

  const docTarget = makeTarget();
  const body = { classList: { add() { }, remove() { }, contains() { return false; } } };
  const document = {
    body,
    hidden: false,
    visibilityState: 'visible',
    scrollingElement: null,
    documentElement: {},
    querySelectorAll() { return []; },
    querySelector(sel) {
      if (sel === 'main') return null;
      if (sel && sel.indexOf('.rtfly.open') >= 0) return null;
      return null;
    },
    getElementById() { return null; },
    elementFromPoint(x, y) {
      const all = libItems.concat(aniItems);
      for (let i = 0; i < all.length; i++) {
        const b = all[i]._rect;
        if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return all[i];
      }
      return null;
    },
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
    fire: docTarget.fire,
    count: docTarget.count,
  };

  const sections = {
    'tab-lib': { id: 'tab-lib', classList: { contains() { return true; }, toggle() { } } },
    'tab-anime': { id: 'tab-anime', classList: { contains() { return false; }, toggle() { } } },
  };
  const sandbox = {
    console,
    document,
    innerWidth: 1000,
    innerHeight: 800,
    getComputedStyle: () => ({ overflowY: 'visible' }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() { },
    setTimeout,
    clearTimeout,
    CustomEvent: function CustomEvent(type, opts) { this.type = type; this.detail = opts && opts.detail; },
    $: (id) => sections[id] || null,
    LIB: { isLoaded: () => true },
    loadLibrary() { },
    MHMOTION: { hideMenu() { } },
    ANIM: { switchTab() { return true; }, tabPageIn() { } },
    syncDrawerLock() { },
  };
  sandbox.window = sandbox;
  const winTarget = makeTarget();
  sandbox.addEventListener = winTarget.addEventListener;
  sandbox.removeEventListener = winTarget.removeEventListener;
  sandbox.fire = winTarget.fire;
  sandbox.count = winTarget.count;
  sandbox.dispatchEvent = function () { };
  sandbox.RECYCLE = { render() { }, leave() { } };

  const attached = { lib: 0, ani: 0 };
  sandbox.wireLibMarquee = function () {
    attached.lib++;
    sandbox.MARQUEE.attach(libBox, '.thumbcell', {
      isOn: (el) => !!el._on,
      set: (el, on) => { el._on = on; },
      commit() { },
    });
  };
  sandbox.AC = {
    wireAniMarquee() {
      attached.ani++;
      sandbox.MARQUEE.attach(aniBox, '.thumbcell', {
        isOn: (el) => !!el._on,
        set: (el, on) => { el._on = on; },
        commit() { },
      });
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(read('marquee.js'), sandbox, { filename: 'marquee.js' });
  vm.runInContext(read(path.join('core', 'nav.js')), sandbox, { filename: 'core/nav.js' });

  const dragLib = () => {
    libBox.fire('mousedown', { button: 0, clientX: 10, clientY: 10, target: libItems[0], preventDefault() { } });
    sandbox.fire('mousemove', { clientX: 60, clientY: 25, preventDefault() { }, stopPropagation() { } });
    sandbox.fire('mouseup', {});
  };

  sandbox.gotoTab('lib', {});
  assert.equal(libBox.dataset.mq, '1', '首次进入漫画库挂载 MARQUEE');
  dragLib();
  assert.equal(libItems[0]._on && libItems[1]._on, true, '漫画库拖动连续勾选生效');

  sandbox.gotoTab('anime', {});
  assert.equal(aniBox.dataset.mq, '1', '动画库挂载 MARQUEE');
  assert.equal(libBox.dataset.mq, undefined, '单实例切换时漫画库旧句柄被摘掉');

  libItems[0]._on = false;
  libItems[1]._on = false;
  sandbox.gotoTab('lib', {});
  assert.equal(attached.lib >= 2, true, '切回漫画库必须调用 wireLibMarquee 重挂');
  assert.equal(libBox.dataset.mq, '1', '切回漫画库后 MARQUEE 已重新挂载');
  dragLib();
  assert.equal(libItems[0]._on && libItems[1]._on, true, '切回后拖动连续勾选恢复');
});
