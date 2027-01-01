'use strict';

/* import-focus.test.js — 导入弹层（#importBox，静态 DOM，逻辑在 lib-controller/library.js）
   的焦点契约：打开时 MHFOCUS.enter 落到真实控件、关闭（×/遮罩）时 MHFOCUS.leave 回焦触发按钮。
   只抽取 openImportBox / closeImportBox / setupImportBox 一段真跑，不打桩函数体。 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function read(rel) { return fs.readFileSync(path.join(__dirname, rel), 'utf8'); }

function fakeImportEl() {
  return {
    hidden: true,
    textContent: '',
    innerHTML: '',
    value: '',
    onclick: null,
    classList: { contains() { return false; } },
    _attrs: {},
    focus() { },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
  };
}

function loadImport() {
  const src = read('lib-controller/library.js');
  const start = src.indexOf('function openImportBox()');
  const end = src.indexOf('/* ---------------- 右键菜单', start);
  assert.ok(start >= 0 && end > start, '应能定位导入弹层相关函数段');
  const code = src.slice(start, end);

  const els = {};
  const get = (id) => els[id] || (els[id] = fakeImportEl());
  const handlers = {};
  const hideCalls = [];
  const focusCalls = [];

  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Error, RegExp, Date,
    setTimeout() { return 0; }, clearTimeout() { }, clearInterval() { }, setInterval() { return 0; },
    document: { body: { classList: { contains() { return false; } } }, getElementById: get },
    get,
    on(id, fn) { handlers[id] = fn; },
    MHMOTION: { hide(el) { hideCalls.push(el); } },
    MHFOCUS: {
      enter(c) { focusCalls.push(['enter', c]); },
      leave(c) { focusCalls.push(['leave', c]); },
    },
    toast() { }, DIAG: { add() { } },
    api: async () => ({}), post: async () => ({}), ask: async () => true,
    escAttr: (s) => String(s == null ? '' : s),
    escText: (s) => String(s == null ? '' : s),
    loadLibrary() { }, mhVisibleEvery: () => ({ }) , PREF: { }, SEL: { },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'library-import' });
  return { sandbox, get, handlers, hideCalls, focusCalls };
}

test('importBox：打开时焦点进入、× 关闭释放焦点回触发按钮', () => {
  const h = loadImport();
  h.sandbox.setupImportBox();
  h.sandbox.openImportBox();
  const enters = h.focusCalls.filter((x) => x[0] === 'enter');
  assert.equal(enters.length, 1, '打开导入框调用一次 MHFOCUS.enter');
  assert.equal(enters[0][1], h.get('importBox'), 'enter 传入 #importBox');

  h.handlers.importClose();
  assert.ok(h.hideCalls.indexOf(h.get('importBox')) >= 0, '× 关闭隐藏导入框');
  assert.equal(h.focusCalls.filter((x) => x[0] === 'leave').length, 1, '× 关闭释放焦点');
});

test('importBox：点遮罩关闭同样释放焦点', () => {
  const h = loadImport();
  h.sandbox.setupImportBox();
  h.sandbox.openImportBox();
  const box = h.get('importBox');
  assert.equal(typeof box.onclick, 'function', '遮罩点击已接线');
  box.onclick({ target: box });
  assert.ok(h.hideCalls.indexOf(box) >= 0, '点遮罩隐藏导入框');
  assert.equal(h.focusCalls.filter((x) => x[0] === 'leave').length, 1, '点遮罩释放焦点');
});
