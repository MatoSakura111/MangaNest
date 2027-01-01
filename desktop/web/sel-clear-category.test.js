'use strict';

/* 切分类 / 左栏搜索词变化时必须清空 SEL，且批量条计数与 selectedBooks 作用范围一致。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function setup(books) {
  const shown = [];
  const els = {
    libBatchActs: { id: 'libBatchActs', hidden: true },
    libSelCount: { id: 'libSelCount', textContent: '0' },
    libCount: { id: 'libCount', textContent: '' },
    libContent: {
      id: 'libContent',
      querySelectorAll: function () { return []; },
      querySelector: function () { return null; },
      addEventListener: function () {},
      removeEventListener: function () {},
    },
  };
  const sandbox = {
    console,
    window: null,
    document: {
      getElementById: (id) => els[id] || null,
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    PREF: { libOnly: {}, libView: 'grid' },
    SETVIEW: { collapse: (x) => x },
    LIBMERGE: { group: (x) => x },
    catFilter: function (list, cur) {
      return cur ? list.filter(function (b) { return (b.category || '') === cur; }) : list;
    },
    bookHit: function (b, q) {
      var w = String(q || '').toLowerCase();
      if (!w) return true;
      return String((b && b.title) || '').toLowerCase().indexOf(w) >= 0
        || String((b && b.category) || '').toLowerCase().indexOf(w) >= 0;
    },
    get: (id) => els[id] || null,
    mustGet: (id) => els[id] || null,
    dockSetShown: (el, on) => shown.push([el, !!on]),
    syncDrawerLock: () => {},
    setTimeout,
    clearTimeout,
    isFinite,
    Number,
    String,
    Object,
    Array,
    Math,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  sandbox.window.normPath = function (p) {
    return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  };
  vm.runInContext(read('lib-state.js'), sandbox, { filename: 'lib-state.js' });
  vm.runInContext(read(path.join('lib-view', 'render.js')), sandbox, { filename: 'lib-view/render.js' });
  sandbox.LIB.setBooks(books);
  return { sandbox, els, shown };
}

const BOOKS = [
  { id: 1, title: 'A1', category: 'A', path: 'F:/m/A/1', store: 'main', localExists: true },
  { id: 2, title: 'A2', category: 'A', path: 'F:/m/A/2', store: 'main', localExists: true },
  { id: 3, title: 'B1', category: 'B', path: 'F:/m/B/1', store: 'main', localExists: true },
];

test('切换分类清空 SEL，批量条计数归零且动作范围为当前可见集', function () {
  const { sandbox, els, shown } = setup(BOOKS);
  const { LIB, SEL } = sandbox;

  SEL.toggle(1);
  SEL.toggle(2);
  assert.equal(SEL.size, 2);
  assert.equal(els.libSelCount.textContent, '2');
  assert.deepEqual(shown[shown.length - 1][1], true, '选中后批量条显示');
  assert.deepEqual(Array.from(SEL.selectedBooks(), (b) => b.id), [1, 2]);

  LIB.setCategory('B');
  assert.equal(SEL.size, 0, '切分类后 SEL 必须清空');
  assert.equal(els.libSelCount.textContent, '0', '批量条计数必须与实际作用范围一致');
  assert.deepEqual(shown[shown.length - 1][1], false, '清空后批量条收起');
  assert.deepEqual(Array.from(SEL.selectedBooks(), (b) => b.id), []);

  SEL.toggle(3);
  assert.deepEqual(Array.from(LIB.visible(), (b) => b.id), [3]);
  assert.equal(SEL.size, 1);
  assert.equal(els.libSelCount.textContent, '1');
  assert.deepEqual(Array.from(SEL.selectedBooks(), (b) => b.id), [3]);

  LIB.setCategory('');
  assert.equal(SEL.size, 0, '切回「全部」同样清空 SEL');
  assert.equal(els.libSelCount.textContent, '0');
});

test('左栏搜索词变化清空 SEL，清空搜索词时也不保留旧勾选', function () {
  const { sandbox, els } = setup(BOOKS);
  const { LIB, SEL } = sandbox;

  SEL.toggle(1);
  SEL.toggle(3);
  assert.equal(SEL.size, 2);

  LIB.setQuery('A');
  assert.equal(SEL.size, 0, '搜索词变化后 SEL 必须清空');
  assert.equal(els.libSelCount.textContent, '0');
  assert.deepEqual(Array.from(LIB.visible(), (b) => b.id), [1, 2]);
  assert.deepEqual(Array.from(SEL.selectedBooks(), (b) => b.id), []);

  SEL.toggle(1);
  LIB.setQuery('');
  assert.equal(SEL.size, 0, '清空搜索词同样清空 SEL');
  assert.equal(els.libSelCount.textContent, '0');
  assert.deepEqual(Array.from(SEL.selectedBooks(), (b) => b.id), []);
});

test('筛选值未变化时不清空已有勾选（避免重复落同一状态误伤选择）', function () {
  const { sandbox } = setup(BOOKS);
  const { LIB, SEL } = sandbox;

  LIB.setCategory('A');
  LIB.setQuery('A');
  SEL.toggle(1);
  assert.equal(SEL.size, 1);

  LIB.setCategory('A');
  LIB.setQuery('A');
  assert.equal(SEL.size, 1, '相同分类/搜索词重复写入不应清空 SEL');
  assert.deepEqual(Array.from(SEL.selectedBooks(), (b) => b.id), [1]);
});
