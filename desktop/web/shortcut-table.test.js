'use strict';
/* 快捷键速查表单一真源（core/base.js）：表驱动渲染 #shortcutGrid，
   覆盖阅读器自动阅读(F2)与播放器空格播放/暂停、音量、上下集等键位；
   index.html 静态结构保留作兜底（不改）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    attrs: {},
    children: [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); child.parentNode = null; return child; }
  };
  Object.defineProperty(el, 'firstChild', { get() { return this.children[0] || null; } });
  return el;
}

function loadRender() {
  const src = read('core/base.js');
  const a = src.indexOf('/* == 快捷键速查单一真源（MHSHORTCUTS）== */');
  const b = src.indexOf('/* == 快捷键速查单一真源 END == */');
  assert.ok(a >= 0 && b > a, '应能定位快捷键速查单一真源区间');
  const grid = makeEl('div');
  const modal = { querySelector(sel) { return sel === '.sc-grid' || sel === '#shortcutGrid' ? grid : null; } };
  const sandbox = { console, document: { createElement: (t) => makeEl(t) } };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(a, b), sandbox, { filename: 'base.js#shortcuts' });
  assert.equal(typeof sandbox._mhRenderShortcuts, 'function', '应导出 _mhRenderShortcuts');
  sandbox._mhRenderShortcuts(modal);
  return { grid };
}

function colByScope(grid, scope) {
  return grid.children.find((c) => c.getAttribute('data-sc-scope') === scope) || null;
}
function rowTexts(col) {
  if (!col) return [];
  return col.children
    .filter((c) => String(c.className).split(/\s+/).indexOf('sc-row') >= 0)
    .map((r) => ({ label: r.children[0].textContent, key: r.children[1].textContent }));
}

test('速查表渲染出书架/阅读器/播放器三列（表驱动，sc-col/sc-title/sc-row/kbd）', () => {
  const { grid } = loadRender();
  assert.equal(grid.children.length, 3, '三列');
  ['lib', 'reader', 'player'].forEach((s) => {
    const c = colByScope(grid, s);
    assert.ok(c, '有列 ' + s);
    assert.equal(c.children[0].className, 'sc-title');
    assert.ok(c.children.length >= 2, s + ' 列至少 1 行');
  });
});

test('阅读器列包含自动阅读(F2)与翻页/菜单/全屏/缩放/退出', () => {
  const { grid } = loadRender();
  const byKey = Object.fromEntries(rowTexts(colByScope(grid, 'reader')).map((r) => [r.key, r.label]));
  assert.equal(byKey['F2'], '自动阅读 开 / 关', 'F2 自动阅读键位在表内');
  assert.ok(byKey['← / → / Space'] && byKey['M'] && byKey['F'] && byKey['+ / - / 0'] && byKey['Esc']);
});

test('播放器列包含空格播放/暂停、方向键、音量、上下集、跳过、弹幕、全屏、退出', () => {
  const { grid } = loadRender();
  const byKey = Object.fromEntries(rowTexts(colByScope(grid, 'player')).map((r) => [r.key, r.label]));
  assert.equal(byKey['Space'], '播放 / 暂停', '空格播放/暂停在表内');
  assert.ok(byKey['← / →'], '方向键快退/快进在表内');
  assert.equal(byKey['↑ / ↓ / M'], '音量 / 静音');
  assert.equal(byKey['PageUp / PageDown'], '上一集 / 下一集');
  assert.ok(byKey['S'] && byKey['D'] && byKey['F'] && byKey['Esc']);
});

test('index.html 静态结构保留作兜底（未删原始三列）', () => {
  const html = read('index.html');
  const s = html.indexOf('id="shortcutModal"');
  const e = html.indexOf('id="confirmBox"');
  const modal = html.slice(s, e);
  assert.ok(modal.includes('id="shortcutGrid"'), '兜底网格容器仍在');
  assert.ok(modal.includes('data-sc-scope="lib"') && modal.includes('data-sc-scope="reader"') && modal.includes('data-sc-scope="player"'));
});
