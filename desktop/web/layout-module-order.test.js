'use strict';
/* 页面模块顺序契约：工具头 → 继续观看/继续阅读 → 卡片列表（三个独立模块）。
   工具头常驻在 .stage 的独立 .toolrow 行（位于 main/section 之外），继续观看栏与卡片在各自 section 内。 */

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

test('漫画库模块顺序：libhead（toolrow）→ railResume → libContent', () => {
  const sec = sectionOf('tab-lib');
  const head = html.indexOf('<div class="libhead">');
  const b = sec.indexOf('id="railResume"');
  const c = sec.indexOf('id="libContent"');
  assert.ok(head >= 0 && b >= 0 && c >= 0, '漫画库缺少关键节点');
  assert.ok(b < c, '漫画库顺序应为 继续阅读 → 卡片列表');
  assert.equal(sec.split('id="railResume"').length - 1, 1, 'railResume 只能出现一次');
  assert.ok(html.indexOf('id="railResume"') > head, '工具头应在继续阅读之前');
  assert.ok(html.indexOf('id="railResume"') < html.indexOf('id="libContent"'));
});

test('动画页模块顺序：anihead（toolrow）→ aniResume → aniBody', () => {
  const sec = sectionOf('tab-anime');
  const head = html.indexOf('<div class="anihead">');
  const b = sec.indexOf('id="aniResume"');
  const c = sec.indexOf('id="aniBody"');
  assert.ok(head >= 0 && b >= 0 && c >= 0, '动画页缺少关键节点');
  assert.ok(b < c, '动画页顺序应为 继续观看 → 卡片列表');
  assert.equal(sec.split('id="aniResume"').length - 1, 1, 'aniResume 只能出现一次');
  assert.ok(html.indexOf('id="aniResume"') > head, '工具头应在继续观看之前');
  assert.ok(html.indexOf('id="aniResume"') < html.indexOf('id="aniBody"'));
});

test('工具头是 main/section 之外的独立常驻行，继续观看栏是 section 首个子节点', () => {
  const tool = html.indexOf('<div class="toolrow" id="toolRow">');
  const main = html.indexOf('<main>');
  assert.ok(tool >= 0 && main > tool, 'toolrow 必须在 main 之前');
  const toolRow = html.slice(tool, main);
  assert.ok((toolRow.match(/<div\b/g) || []).length === (toolRow.match(/<\/div>/g) || []).length,
    'toolrow 必须在 main 之前闭合');
  assert.ok(toolRow.includes('<div class="libhead">') && toolRow.includes('<div class="anihead">'));
  const lib = sectionOf('tab-lib');
  const libRail = lib.indexOf('<div class="railresume" id="railResume"');
  assert.ok(libRail > 0 && lib.slice(lib.indexOf('>') + 1, libRail).trim() === '', 'railResume 应是 tab-lib 首个子节点');
  const ani = sectionOf('tab-anime');
  const aniRail = ani.indexOf('<div class="railresume aniresume" id="aniResume"');
  assert.ok(aniRail > 0 && ani.slice(ani.indexOf('>') + 1, aniRail).trim() === '', 'aniResume 应是 tab-anime 首个子节点');
});
