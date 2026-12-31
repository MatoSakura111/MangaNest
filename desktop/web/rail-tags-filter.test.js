// 「未分类」哨兵 + 分类面板 pool 口径用例
// 加载真实 lib-state.js：验证 LIB.setCategory('~uncat~') / LIB.pool() / 离线筛选管道
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STATE_SRC = fs.readFileSync(path.join(__dirname, 'lib-state.js'), 'utf8');
const RAIL_SRC = fs.readFileSync(path.join(__dirname, 'rail-tags.js'), 'utf8');
const CTRL_SRC = fs.readFileSync(path.join(__dirname, 'lib-controller.js'), 'utf8');

function load(books) {
  const sandbox = {
    console,
    window: {},
    localStorage: { getItem: function () { return null; }, setItem: function () {}, removeItem: function () {} },
    PREF: { libOnly: {} },
    SETVIEW: { collapse: function (x) { return x; } },
    LIBMERGE: { group: function (x) { return x; } },
    catFilter: function (list, cur) {
      return cur ? list.filter(function (b) { return (b.category || '') === cur; }) : list;
    }
  };
  vm.createContext(sandbox);
  sandbox.window.normPath = function (p) { return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); };
  vm.runInContext(STATE_SRC, sandbox);
  sandbox.LIB.setBooks(books);
  return sandbox;
}

const BOOKS = [
  { id: 1, category: '', path: 'F:/m/Screenshots', store: 'main', diskOnly: false, localExists: true },
  { id: 2, category: '', path: 'F:/m/B', store: 'main', diskOnly: true, localExists: true },
  { id: 3, category: '纯爱', path: 'F:/m/纯爱/C', store: 'main', diskOnly: false, localExists: true }
];

function ids(list) {
  return Array.from(list, function (b) { return b.id; });
}

test('默认 category 为空串时 visible() 返回全部 3 本', function () {
  const box = load(BOOKS);
  assert.strictEqual(box.LIB.category, '');
  assert.strictEqual(box.LIB.visible().length, 3);
});

test('setCategory("~uncat~") 只筛空分类，pool() 仍是全量 3 本', function () {
  const box = load(BOOKS);
  box.LIB.setCategory('~uncat~');
  assert.deepStrictEqual(ids(box.LIB.visible()), [1, 2]);
  assert.strictEqual(box.LIB.pool().length, 3);
});

test('PREF.libOnly.offline 在 pool() 里同样生效，与未分类可叠加', function () {
  const box = load(BOOKS);
  box.PREF.libOnly.offline = true;
  assert.deepStrictEqual(ids(box.LIB.pool()), [2]);
  box.LIB.setCategory('~uncat~');
  assert.deepStrictEqual(ids(box.LIB.visible()), [2]);
  box.PREF.libOnly.offline = false;
  box.LIB.setCategory('');
  assert.strictEqual(box.LIB.visible().length, 3);
  assert.strictEqual(box.LIB.pool().length, 3);
});

test('静态接线：rail-tags 有未分类哨兵/根书目录过滤，lib-controller 写回 LIB.root', function () {
  assert.ok(RAIL_SRC.indexOf('data-uncat="1"') >= 0, 'rail-tags.js 缺 data-uncat="1"');
  assert.ok(RAIL_SRC.indexOf('isRootBookDir') >= 0, 'rail-tags.js 缺 isRootBookDir');
  assert.ok(RAIL_SRC.indexOf("b.getAttribute('data-uncat') === '1'") >= 0, 'rail-tags.js 缺 data-uncat 点击逻辑');
  assert.ok(CTRL_SRC.indexOf("LIB.root = (d && d.root) || ''") >= 0, 'lib-controller.js 缺 LIB.root 赋值');
});
