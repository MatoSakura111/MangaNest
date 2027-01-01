'use strict';

/* 启动顺序回归：初始 lib 渲染挂上 MARQUEE 后，其它面板（动画/回收站/缓存）的启动初始化
   或异步重挂不能抢占单实例句柄；漫画库启动后第一次拖选即可连续勾选，切页回来仍有效。 */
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
    classList: {
      add(c) { cls.add(c); },
      remove(c) { cls.delete(c); },
      toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
      contains(c) { return cls.has(c); },
    },
    _rect: { left, top, right: left + 50, bottom: top + 50, width: 50, height: 50 },
    getBoundingClientRect() { return this._rect; },
    closest(sel) { return sel === '.thumbcell' ? item : null; },
    querySelector() { return null; },
  };
  return item;
}

function makeBox(items, sectionId) {
  const t = makeTarget();
  const section = { id: sectionId };
  return {
    dataset: {},
    addEventListener: t.addEventListener,
    removeEventListener: t.removeEventListener,
    fire: t.fire,
    closest(sel) { return (sel && sel.indexOf('section') === 0) ? section : null; },
    querySelectorAll(sel) { return (sel === '.thumbcell' || sel === '.thin') ? items : (sel === '.cacherow' ? items : []); },
    contains(el) { return items.indexOf(el) >= 0; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 300, bottom: 300, width: 300, height: 300 }; },
    parentElement: null,
  };
}

test('启动顺序：lib 初始挂载后其它面板初始化不得抢占，启动后首次拖选生效', () => {
  const libItems = [makeItem('lib1', 0, 0), makeItem('lib2', 50, 0)];
  const aniItems = [makeItem('ani1', 0, 0), makeItem('ani2', 50, 0)];
  const cacheItems = [makeItem('cache1', 0, 0), makeItem('cache2', 50, 0)];
  const rcItems = [makeItem('rc1', 0, 0), makeItem('rc2', 50, 0)];
  const libBox = makeBox(libItems, 'tab-lib');
  const aniBox = makeBox(aniItems, 'tab-anime');
  const cacheBox = makeBox(cacheItems, 'tab-set');
  const rcBox = makeBox(rcItems, 'tab-recycle');

  const docTarget = makeTarget();
  const body = { dataset: { tab: 'lib' }, classList: { add() { }, remove() { }, contains() { return false; } } };
  const document = {
    body,
    hidden: false,
    visibilityState: 'visible',
    scrollingElement: null,
    documentElement: {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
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

  let libHandle = null;
  const hooksFor = (pred) => ({
    isOn: (el) => !!el._on,
    set: (el, on) => { el._on = on; },
    commit() { },
  });
  sandbox.wireLibMarquee = function () {
    if (libHandle) { try { libHandle.detach(); } catch (e) { } libHandle = null; }
    libHandle = sandbox.MARQUEE.attach(libBox, '.thumbcell', hooksFor());
    return libHandle;
  };
  sandbox.AC = {
    wireAniMarquee() {
      return sandbox.MARQUEE.attach(aniBox, '.thumbcell', hooksFor());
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

  /* 1) 初始 lib 渲染：挂上漫画库句柄 */
  sandbox.wireLibMarquee();
  assert.equal(libBox.dataset.mq, '1', '初始 lib 渲染挂载 MARQUEE');

  /* 2) 启动时其它面板初始化/重挂（漫画库仍是当前页）不得抢走句柄 */
  assert.equal(sandbox.AC.wireAniMarquee(), null, '非活动动画库挂载被单实例门禁拒绝');
  assert.equal(sandbox.MARQUEE.attach(cacheBox, '.cacherow', hooksFor()), null, '非活动缓存表挂载被拒绝');
  assert.equal(sandbox.MARQUEE.attach(rcBox, '.librow', hooksFor()), null, '非活动回收站挂载被拒绝');
  assert.equal(libBox.dataset.mq, '1', '漫画库句柄未被其它面板顶掉');
  assert.equal(aniBox.dataset.mq, undefined, '动画库未抢占句柄');
  assert.equal(cacheBox.dataset.mq, undefined, '缓存表未抢占句柄');
  assert.equal(rcBox.dataset.mq, undefined, '回收站未抢占句柄');

  /* 3) 启动后第一次在 lib 网格拖选即生效 */
  dragLib();
  assert.equal(libItems[0]._on && libItems[1]._on, true, '启动后首次 lib 拖动连续勾选生效');

  /* 4) 切到动画库：动画库接管；停留在动画库时迟到的 lib 重挂不得反向抢占 */
  sandbox.gotoTab('anime', {});
  assert.equal(aniBox.dataset.mq, '1', '切到动画库后由动画库接管');
  assert.equal(libBox.dataset.mq, undefined, '切页时旧 lib 句柄被摘掉');
  sandbox.wireLibMarquee();
  assert.equal(aniBox.dataset.mq, '1', '动画页活跃期间 lib 重挂不抢占');
  assert.equal(libBox.dataset.mq, undefined, '非活动 lib 不挂载');

  /* 5) 切回漫画库：幂等重挂并恢复拖选 */
  libItems[0]._on = false;
  libItems[1]._on = false;
  sandbox.gotoTab('lib', {});
  assert.equal(libBox.dataset.mq, '1', '切回漫画库后重新挂载');
  dragLib();
  assert.equal(libItems[0]._on && libItems[1]._on, true, '切回后拖动连续勾选恢复');
});
