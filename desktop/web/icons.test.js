'use strict';

/* icons.js 图标归一行为测试：新增图标名可解析、svg/btn API 保持兼容、btn 可去强制 title。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = fs.readFileSync(path.join(__dirname, 'icons.js'), 'utf8');

function loadIcon() {
  const sandbox = {
    document: {
      readyState: 'complete',
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: {},
  };
  vm.runInNewContext(code, sandbox);
  return sandbox.ICON;
}

test('icons: 第 4 批阅读器/播放器与 §1.3 缺失图标名已补齐', () => {
  const ICON = loadIcon();
  const required = [
    'maximize', 'minimize', 'pause', 'fullscreen', 'exit-fullscreen',
    'volume', 'mute', 'fast-forward', 'rewind', 'prev', 'next', 'pip',
    'restore', 'danmaku', 'chevron-right', 'chevron-down',
    'chevron-left', 'chevron-up', 'chevronDown', 'chevronRight',
    'home', 'monitor', 'menu', 'panelLeft', 'circleCheck', 'checkCircle',
    'circleX', 'xCircle', 'triangleAlert', 'alert-triangle', 'circleAlert',
    'folderOpen', 'archive', 'package', 'clipboard', 'rotateCcw', 'rotate-ccw',
    'externalLink', 'star', 'skipBack', 'skipForward', 'volume2', 'volumeX',
    'pictureInPicture', 'globe', 'ban', 'fastForward', 'messageSquare',
  ];
  for (const name of required) {
    assert.equal(ICON.has(name), true, '应存在图标 ' + name);
    const svg = ICON.svg(name, 16);
    assert.ok(svg.startsWith('<svg class="ico"'), name + ' 应输出标准 svg');
    assert.ok(svg.includes('viewBox="0 0 24 24"'), name + ' 应使用 24 格');
    assert.ok(/<path d="[^"]+"/.test(svg) || /<circle /.test(svg), name + ' 应含路径几何');
  }
  assert.equal(ICON.svg('no-such-icon'), '', '未知图标名返回空串');
  assert.equal(ICON.has('no-such-icon'), false);
});

test('icons: 别名与规范名输出一致，star 支持 fill 激活态', () => {
  const ICON = loadIcon();
  assert.equal(ICON.svg('chevron-right', 16), ICON.svg('chevronRight', 16));
  assert.equal(ICON.svg('fullscreen', 16), ICON.svg('maximize', 16));
  assert.equal(ICON.svg('exit-fullscreen', 16), ICON.svg('minimize', 16));
  assert.equal(ICON.svg('pip', 16), ICON.svg('pictureInPicture', 16));
  assert.equal(ICON.svg('danmaku', 16), ICON.svg('messageSquare', 16));
  const outline = ICON.svg('star', 15);
  const filled = ICON.svg('star', 15, { fill: true });
  assert.ok(outline.includes('fill="none"'));
  assert.ok(filled.includes('fill="currentColor"'));
  assert.ok(filled.includes('stroke="currentColor"'));
});

test('icons: text/btn API 兼容；btn 默认带 title 且可用 noTitle/data-notip 去掉', () => {
  const ICON = loadIcon();
  const t = ICON.text('check', '完成', 16);
  assert.ok(t.includes('<span>完成</span>') && t.includes('<svg class="ico"'));

  const def = ICON.btn('close', '关闭', 'data-x="1"', 16);
  assert.ok(def.includes('type="button"'));
  assert.ok(def.includes('title="关闭"'));
  assert.ok(def.includes('aria-label="关闭"'));
  assert.ok(def.includes('data-x="1"'));
  assert.ok(def.includes('<svg class="ico"'));

  const noTitle = ICON.btn('close', '关闭', '', 16, { noTitle: true });
  assert.ok(!noTitle.includes('title="关闭"'), 'noTitle 不输出原生 title');
  assert.ok(noTitle.includes('aria-label="关闭"'), '仍保留可访问名称');

  const notip = ICON.btn('close', '关闭', 'data-notip="1"', 16);
  assert.ok(!notip.includes('title="关闭"'), 'data-notip 目标不强制 title');
  assert.ok(notip.includes('aria-label="关闭"'));
});
