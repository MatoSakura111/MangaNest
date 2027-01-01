'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function load() {
  const sandbox = {
    console,
    document: {
      readyState: 'complete',
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    dotsHtml() {
      return '<span class="afdots mhspin" role="status" aria-label="加载中"></span>';
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('icons.js'), sandbox, { filename: 'icons.js' });
  vm.runInContext(read('ui-empty.js'), sandbox, { filename: 'ui-empty.js' });
  return sandbox;
}

test('MHUI.empty 输出统一空态 DOM/ARIA/线性图标/主操作并转义文本', () => {
  const s = load();
  const html = s.MHUI.empty({
    icon: 'folder',
    title: '标题 <b>',
    desc: '说明 & 文字',
    action: { label: '去设置', cls: 'primary small', id: 'goSet', attrs: 'data-go="set"' },
  });
  assert.ok(html.includes('class="mh-empty"'));
  assert.ok(html.includes('data-state="empty"'));
  assert.ok(html.includes('role="status"'));
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('class="mh-empty-ico"'));
  assert.ok(html.includes('<svg class="ico"') && html.includes('<path'), '线性图标走 ICON.svg');
  assert.ok(html.includes('class="mh-empty-b">标题 &lt;b&gt;</div>'));
  assert.ok(html.includes('class="mh-empty-p">说明 &amp; 文字</p>'));
  assert.ok(html.includes('<button class="primary small" type="button" id="goSet" data-go="set">去设置</button>'));
});

test('MHUI.empty 错误态 role=alert、多操作/修饰类与 descHtml', () => {
  const s = load();
  const html = s.MHUI.empty({
    state: 'error',
    icon: 'refresh',
    compact: true,
    card: true,
    className: 'librootwait',
    title: '读取失败',
    descHtml: '当前指向 <code>D:/</code>',
    action: [
      { label: '重试', cls: 'ghost small', act: 'retry', icon: 'refresh' },
      { label: '去设置', cls: 'primary small', attrs: 'data-go="set"' },
    ],
  });
  assert.ok(html.includes('class="mh-empty compact is-card librootwait"'));
  assert.ok(html.includes('data-state="error"'));
  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes('aria-live="assertive"'));
  assert.ok(html.includes('class="mh-empty-p">当前指向 <code>D:/</code></p>'));
  assert.equal((html.match(/<button /g) || []).length, 2, '支持多主/次操作');
  assert.ok(html.includes('data-act="retry"'));
  assert.ok(html.includes('<span>重试</span>'), '带 icon 的动作走 ICON.text');
});

test('MHUI.loading 输出细骨架 + dotted 三点 + aria-busy 并可关闭/转义文本', () => {
  const s = load();
  const html = s.MHUI.loading('正在读漫画 <1>…');
  assert.ok(html.includes('class="mh-empty"'));
  assert.ok(html.includes('data-state="loading"'));
  assert.ok(html.includes('role="status"'));
  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('aria-busy="true"'));
  assert.ok(html.includes('class="mh-empty-skel"'));
  assert.ok(html.includes('class="afdots mhspin"'), '加载内芯复用全站 dotsHtml');
  assert.ok(html.includes('正在读漫画 &lt;1&gt;…'));
});

test('脚本登记：index.html 在 icons.js 后加载 ui-empty.js 一次', () => {
  const html = read('index.html');
  assert.equal((html.match(/<script src="\/ui-empty\.js"><\/script>/g) || []).length, 1);
  assert.ok(html.indexOf('/icons.js') < html.indexOf('/ui-empty.js'));
});
