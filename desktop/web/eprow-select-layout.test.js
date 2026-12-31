'use strict';
/* 详情剧集列表选择态布局回归：
   - 普通态勾选点绝对定位在行尾播放键位，不占左侧布局位，集号左缘与「共 N 集」对齐；
   - 选择态勾选点显现并隐藏播放键，行内文字零位移；
   - 本地行与在线看行共用同一行首缩进（.dlrnav-l 与 .eprow padding-left 同值）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const CSS_07C = read('css/07c-anime-panels.css');
const CSS_07B = read('css/07b-anime-grid.css');
const CSS_14C = read('css/14-detail-c.css');
const CSS_14B = read('css/14b-detail-d.css');
const WATCH = read('anime/watch.js');

function block(css, sel) {
  const i = css.indexOf(sel);
  assert.ok(i >= 0, '缺少选择器 ' + sel);
  const open = css.indexOf('{', i);
  const close = css.indexOf('}', open);
  return css.slice(open + 1, close);
}

test('普通态 .epchk 绝对定位不占布局位（visibility:hidden），集号左缘不被顶开', () => {
  const b = block(CSS_07C, '.eprow .epchk{');
  assert.match(b, /position\s*:\s*absolute/);
  assert.match(b, /visibility\s*:\s*hidden/);
  assert.match(b, /width\s*:\s*15px/);
  assert.match(b, /height\s*:\s*15px/);
  assert.doesNotMatch(b, /display\s*:\s*none/);
  assert.doesNotMatch(b, /flex\s*:\s*none/);
});

test('选择态只切 visibility：勾选点显现、播放键隐藏，行间距不变', () => {
  const sel = block(CSS_07C, '.eplist.selecting .eprow .epchk{');
  assert.match(sel, /visibility\s*:\s*visible/);
  assert.doesNotMatch(sel, /display\s*:\s*none/);
  const play = block(CSS_07C, '.eplist.selecting .eprow .epplay{');
  assert.match(play, /visibility\s*:\s*hidden/);
  assert.match(play, /pointer-events\s*:\s*none/);
  const listSel = block(CSS_07C, '.eplist.selecting{');
  assert.doesNotMatch(listSel, /gap\s*:\s*[1-9]/);
  const base = block(CSS_07B, '.eprow{');
  assert.match(base, /padding\s*:\s*10px 14px/);
  assert.match(base, /gap\s*:\s*14px/);
  const split = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .eprow{');
  assert.match(split, /padding\s*:\s*8px 10px/);
  assert.match(split, /gap\s*:\s*10px/);
});

test('集号列与「共 N 集」左缘对齐（整页 14px / 停靠抽屉 10px）', () => {
  const navBase = block(CSS_14C, '.modal.anidetail.dl-c .dlrnav-l{');
  assert.match(navBase, /padding-left\s*:\s*14px/);
  const navSplit = block(CSS_14C, '.modal.anidetail.dl-c.pd-split .dlrnav-l{');
  assert.match(navSplit, /padding-left\s*:\s*10px/);
  const chkSplit = block(CSS_14C, '.modal.anidetail.dl-c.pd-split .eplist .eprow .epchk{');
  assert.match(chkSplit, /right\s*:\s*calc\(10px \+ 7\.5px\)/);
  assert.doesNotMatch(CSS_14B, /\.epchk/);
});

test('停靠抽屉：海报放大、本地已有与在线看|剧集同处第二行并右对齐', () => {
  const mb = block(CSS_14C, '.modal.anidetail.dl-c.pd-split .mbody{');
  assert.match(mb, /--pd-cov-w\s*:\s*clamp\(108px,\s*36%,\s*128px\)/);
  assert.match(mb, /grid-template-columns\s*:\s*var\(--pd-cov-w\)\s+minmax\(0,\s*1fr\)/);
  const keep = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .cardmain .osnamerow .oskeep{');
  assert.match(keep, /grid-column\s*:\s*1/);
  assert.match(keep, /grid-row\s*:\s*2/);
  assert.match(keep, /align-self\s*:\s*center/);
  assert.match(keep, /width\s*:\s*100%/);
  const seg = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .cardmain .osnamerow .andetseg{');
  assert.match(seg, /grid-column\s*:\s*2/);
  assert.match(seg, /grid-row\s*:\s*2/);
  assert.match(seg, /justify-self\s*:\s*end/);
  assert.match(seg, /align-self\s*:\s*center/);
});

test('停靠抽屉：信息/标签走字段下方下拉抽屉，任意内容内部滚动', () => {
  const host = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .andet-drop-host{');
  assert.match(host, /position\s*:\s*relative/);
  const drop = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .andet-drop{');
  assert.match(drop, /position\s*:\s*absolute/);
  assert.match(drop, /top\s*:\s*calc\(100% \+ 6px\)/);
  assert.match(drop, /overflow-y\s*:\s*auto/);
  const open = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .andet-drop-host.open .andet-drop{');
  assert.match(open, /transform\s*:\s*none/);
});

test('本地集行普通态与选择态都输出同一个 .epchk 占位节点（在 .eplab 前）', () => {
  const i = WATCH.indexOf('<span class="epchk"');
  const j = WATCH.indexOf('<span class="eplab">', i);
  assert.ok(i > 0 && j > i, '.epchk 固定位于 .eplab 之前');
  assert.equal((WATCH.match(/class="epchk"/g) || []).length, 1, '仅一个固定 .epchk 输出点');
});

test('选择态切换带柔和透明度/缩放过渡，epjump-pop 统一 squircle 与 scale(.97)', () => {
  const chk = block(CSS_07C, '.eprow .epchk{');
  assert.match(chk, /opacity\s*:\s*0/);
  assert.match(chk, /translateY\(-50%\)\s*scale\(\.88\)/);
  const sel = block(CSS_07C, '.eplist.selecting .eprow .epchk{');
  assert.match(sel, /opacity\s*:\s*1/);
  assert.match(sel, /translateY\(-50%\)\s*scale\(1\)/);
  const play = block(CSS_07C, '.eplist.selecting .eprow .epplay{');
  assert.match(play, /opacity\s*:\s*0/);
  const drop = block(CSS_14B, '.modal.anidetail.dl-c.pd-split .andet-drop{');
  assert.match(drop, /transform-origin\s*:\s*top center/);
  const pop = block(CSS_14B, '.epjump-pop{');
  assert.match(pop, /corner-shape\s*:\s*squircle/);
  assert.match(pop, /scale\(\.97\)/);
});
