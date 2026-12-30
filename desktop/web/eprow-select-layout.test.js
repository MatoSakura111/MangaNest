'use strict';
/* 详情剧集列表选择态布局回归：普通态与选择态必须保留同一个 .epchk 占位盒、
   同样的行间距，保证每列 x 坐标/行高/padding 不因进入选择模式而偏移。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const CSS_07C = read('css/07c-anime-panels.css');
const CSS_07B = read('css/07b-anime-grid.css');
const CSS_14B = read('css/14b-detail-d.css');
const WATCH = read('anime/watch.js');

function block(css, sel) {
  const i = css.indexOf(sel);
  assert.ok(i >= 0, '缺少选择器 ' + sel);
  const open = css.indexOf('{', i);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

test('普通态 .epchk 保留占位（visibility:hidden）而非 display:none', () => {
  const b = block(CSS_07C, '.eprow .epchk{');
  assert.match(b, /display\s*:\s*inline-block/);
  assert.match(b, /visibility\s*:\s*hidden/);
  assert.match(b, /width\s*:\s*15px/);
  assert.match(b, /height\s*:\s*15px/);
  assert.doesNotMatch(b, /display\s*:\s*none/);
});

test('选择态只切 visibility，不增删占位盒；两态行间距一致', () => {
  const sel = block(CSS_07C, '.eplist.selecting .eprow .epchk{');
  assert.match(sel, /visibility\s*:\s*visible/);
  assert.doesNotMatch(sel, /display\s*:\s*none/);
  const listSel = block(CSS_07C, '.eplist.selecting{');
  assert.doesNotMatch(listSel, /gap\s*:\s*[1-9]/);
  const base = block(CSS_07B, '.eprow{');
  assert.match(base, /padding\s*:\s*10px 14px/);
  assert.match(base, /gap\s*:\s*14px/);
  /* .pd-split 覆盖对两态等价，不含 .epchk/.selecting 差异规则 */
  assert.doesNotMatch(CSS_14B, /\.epchk/);
  assert.doesNotMatch(CSS_14B, /selecting/);
});

test('本地集行普通态与选择态都输出同一个 .epchk 占位节点（在 .eplab 前）', () => {
  const i = WATCH.indexOf('<span class="epchk"');
  const j = WATCH.indexOf('<span class="eplab">', i);
  assert.ok(i > 0 && j > i, '.epchk 固定位于 .eplab 之前');
  assert.equal((WATCH.match(/class="epchk"/g) || []).length, 1, '仅一个固定 .epchk 输出点');
});
