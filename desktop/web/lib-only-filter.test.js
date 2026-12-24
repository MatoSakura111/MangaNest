// 「离线」筛选用例：与卡片「离线」小标同一判据（diskOnly === true 且本地文件还在）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'lib-state.js'), 'utf8');

function extract(src) {
  const m = src.match(/function libOnly\([\s\S]*?\n\}/);
  assert.ok(m, 'libOnly 函数片段未找到');
  return m[0];
}

function load(fnSrc) {
  const sandbox = { PREF: { libOnly: {} } };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);
  return sandbox;
}

const books = [
  { id: 'unuploaded', diskOnly: true, localExists: true },
  { id: 'uploaded', diskOnly: false, localExists: true, url: 'https://telegra.ph/x' },
  { id: 'gone', diskOnly: true, localExists: false },
  { id: 'legacy' }
];

function ids(list) {
  return list.map(function (b) { return b.id; });
}

test('offline=true 只留「还没上传云端」的书', function () {
  const box = load(extract(SRC));
  box.PREF.libOnly = { set: false, offline: true };
  const out = box.libOnly(books);
  assert.deepStrictEqual(ids(out), ['unuploaded']);
});

test('offline=false 全部保留', function () {
  const box = load(extract(SRC));
  box.PREF.libOnly = { set: false, offline: false };
  const out = box.libOnly(books);
  assert.deepStrictEqual(ids(out), ['unuploaded', 'uploaded', 'gone', 'legacy']);
});
