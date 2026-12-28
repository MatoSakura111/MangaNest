'use strict';
/* 下载与队列是独立一级主标签 tab-dl：走真实 gotoTab 切换，不叠 PAGES/MHESC 子页栈。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DIR = __dirname;
const read = (rel) => fs.readFileSync(path.join(DIR, rel), 'utf8');

function mkClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cs) { cs.forEach((c) => set.add(c)); },
    remove(...cs) { cs.forEach((c) => set.delete(c)); },
    contains: (c) => set.has(c),
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function createHarness() {
  const mkBtn = (tab) => ({ tagName: 'BUTTON', dataset: { tab }, classList: mkClassList(), onclick: null });
  const navBtns = [mkBtn('lib'), mkBtn('anime'), mkBtn('look'), mkBtn('dl'), mkBtn('recycle'), mkBtn('set')];
  const sections = ['tab-lib', 'tab-anime', 'tab-dl', 'tab-look', 'tab-set', 'tab-recycle'].map((id) => ({
    id, classList: mkClassList(id === 'tab-lib' ? ['active'] : []), style: {}, dataset: {},
  }));
  const bodyClasses = mkClassList();
  const body = {
    dataset: { tab: 'lib' },
    classList: bodyClasses,
    setAttribute(k, v) { if (k === 'data-tab') this.dataset.tab = v; },
    getAttribute(k) { return k === 'data-tab' ? this.dataset.tab : null; },
  };
  const winListeners = {};
  const docListeners = {};
  const document = {
    readyState: 'complete',
    hidden: false,
    body,
    getElementById: (id) => sections.find((s) => s.id === id) || null,
    querySelector(sel) {
      if (sel === 'main > section.active') return sections.find((s) => s.classList.contains('active')) || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'nav button') return navBtns;
      if (sel === 'main > section') return sections;
      return [];
    },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
  };
  const sandbox = {
    console, Promise, Date, JSON, Math, Object, Array, String, Number, Boolean, RegExp, Set, Map,
    setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; },
    document,
    location: { pathname: '/' },
    history: { state: null, pushState() {}, back() {} },
    matchMedia: () => ({ matches: true }),
    $: (id) => document.getElementById(id),
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent(ev) { (winListeners[ev.type] || []).forEach((fn) => fn(ev)); return true; },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('overlay.js'), sandbox, { filename: 'overlay.js' });
  vm.runInContext(read('core/nav.js'), sandbox, { filename: 'nav.js' });
  return { sandbox, body, bodyClasses, sections, navBtns, document };
}

test('顶栏 #topDlBtn 点击走 nav.js gotoTab 切到独立 tab-dl，不触发 has-page/page-sub 子页投影', () => {
  const h = createHarness();
  const topDl = h.navBtns.find((b) => b.dataset.tab === 'dl');
  assert.equal(typeof topDl.onclick, 'function', 'nav.js 为 nav button[data-tab] 绑定 gotoTab');

  topDl.onclick();
  assert.equal(h.body.dataset.tab, 'dl');
  assert.equal(h.sandbox.document.getElementById('tab-dl').classList.contains('active'), true);
  assert.equal(h.sandbox.document.getElementById('tab-lib').classList.contains('active'), false);
  assert.equal(topDl.classList.contains('active'), true);
  assert.equal(h.bodyClasses.contains('has-page'), false, '一级页不投影 body.has-page');
  assert.equal(h.bodyClasses.contains('page-sub'), false, '一级页不投影 body.page-sub');

  h.sandbox.PAGES.rescan();
  assert.equal(h.bodyClasses.contains('has-page'), false, 'PAGES 扫描也不把 <section id="tab-dl"> 当 modal.page');

  h.navBtns.find((b) => b.dataset.tab === 'lib').onclick();
  assert.equal(h.body.dataset.tab, 'lib');
  assert.equal(h.sandbox.document.getElementById('tab-lib').classList.contains('active'), true);
  assert.equal(h.sandbox.document.getElementById('tab-dl').classList.contains('active'), false);
});

test('startTabOf 支持 dl 启动页并对未知值回落 lib', () => {
  const h = createHarness();
  assert.equal(vm.runInContext('startTabOf("dl")', h.sandbox), 'dl');
  assert.equal(vm.runInContext('startTabOf("bogus")', h.sandbox), 'lib');
  assert.equal(vm.runInContext('startTabOf("")', h.sandbox), 'lib');
});
