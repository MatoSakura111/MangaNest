'use strict';
/* 页面模块顺序契约：工具头 → 继续观看/继续阅读 → 卡片列表（三个独立模块）。
   漫画库与动画页都在 index.html 中按此顺序排列；工具头置顶是正常文档流顺序，不做吸顶。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

function sectionOf(id) {
  const marker = '<section id="' + id + '">';
  const start = html.indexOf(marker);
  assert.ok(start >= 0, 'index.html 缺少 ' + id);
  const next = html.indexOf('<section', start + marker.length);
  return html.slice(start, next < 0 ? html.length : next);
}

test('漫画库模块顺序：libhead → railResume → libContent', () => {
  const sec = sectionOf('tab-lib');
  const a = sec.indexOf('class="libhead"');
  const b = sec.indexOf('id="railResume"');
  const c = sec.indexOf('id="libContent"');
  assert.ok(a >= 0 && b >= 0 && c >= 0, '漫画库缺少关键节点');
  assert.ok(a < b && b < c, '漫画库顺序应为 工具头 → 继续阅读 → 卡片列表');
  assert.equal(sec.split('id="railResume"').length - 1, 1, 'railResume 只能出现一次');
});

test('动画页模块顺序：anihead → aniResume → aniBody', () => {
  const sec = sectionOf('tab-anime');
  const a = sec.indexOf('class="anihead"');
  const b = sec.indexOf('id="aniResume"');
  const c = sec.indexOf('id="aniBody"');
  assert.ok(a >= 0 && b >= 0 && c >= 0, '动画页缺少关键节点');
  assert.ok(a < b && b < c, '动画页顺序应为 工具头 → 继续观看 → 卡片列表');
  assert.equal(sec.split('id="aniResume"').length - 1, 1, 'aniResume 只能出现一次');
});

test('继续观看/继续阅读是独立模块，不嵌在工具头内部', () => {
  const lib = sectionOf('tab-lib');
  const libRail = lib.indexOf('<div class="railresume" id="railResume"');
  assert.ok(libRail > 0, '漫画库缺少独立的 railResume');
  const libHead = lib.slice(lib.indexOf('<div class="libhead">'), libRail);
  assert.ok((libHead.match(/<div\b/g) || []).length === (libHead.match(/<\/div>/g) || []).length,
    'libhead 必须在 railResume 之前闭合');
  const ani = sectionOf('tab-anime');
  const aniRail = ani.indexOf('<div class="railresume aniresume" id="aniResume"');
  assert.ok(aniRail > 0, '动画页缺少独立的 aniResume');
  const aniHead = ani.slice(ani.indexOf('<div class="anihead">'), aniRail);
  assert.ok((aniHead.match(/<div\b/g) || []).length === (aniHead.match(/<\/div>/g) || []).length,
    'anihead 必须在 aniResume 之前闭合');
});
