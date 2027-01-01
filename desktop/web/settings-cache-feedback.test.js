'use strict';
/* 设置 · 缓存/数据安全反馈：全选/行勾选可点击反馈态、全选框与行内 .check 同一套方框、
   空状态提示不占行、#cacheAll 仍是原生 checkbox。行为断言跑真实函数，样式断言核对归属 CSS 结构。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const src = fs.readFileSync(path.join(WEB, 'settings', 'cache-data.js'), 'utf8');

function harness() {
  const boxes = [
    { checked: true, getAttribute: () => 'img' },
    { checked: true, getAttribute: () => 'tmp' },
  ];
  const msgEl = { textContent: '' };
  const allEl = { checked: false, indeterminate: false, disabled: false };
  const sandbox = {
    console,
    document: {
      querySelectorAll: (sel) => (sel === '#cacheList input[data-cache]' ? boxes : []),
      getElementById: (id) => (id === 'cacheMsg' ? msgEl : id === 'cacheAll' ? allEl : null),
      querySelector: () => null,
      body: { appendChild() {}, removeChild() {} },
      createElement: () => ({ style: {}, select() {} }),
    },
    DedupD4: { mark: (el, txt) => { if (el) el.textContent = txt; }, busyBtn: () => () => {} },
    on: () => null,
    api: async () => ({ items: [], total: 0 }),
    post: async () => ({}),
    ask: async () => true,
    toast: () => {},
    esc: (s) => String(s),
    escText: (s) => String(s),
    escAttr: (s) => String(s),
    fmtBytes: (n) => String(n) + 'B',
    dotsHtml: () => '',
    copyText: async () => true,
    MARQUEE: null,
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.$ = (id) => sandbox.document.getElementById(id);
  [
    'mangaSourcesPanel', 'pickAnimeRoot', 'animeSourcesPanel', 'cacheRootNote',
    'chanAddChannel', 'chanAddPreset', 'chanSaveChannels', 'chanAddRule', 'chanLoadUsage',
    'chanAudit', 'chanTidyOpen', 'setCtxAll', 'setAniCtxAll',
    'chanListClick', 'chanProvChange', 'chanRuleClick', 'chanTouch',
  ].forEach((n) => { sandbox[n] = () => {}; });
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'cache-data.js' });
  return { sandbox, boxes, msgEl, allEl };
}

test('全选/行勾选反馈：cacheSelMsg 输出「已选 N 项」/「未选择清理项」', () => {
  const h = harness();
  h.sandbox.cacheSelMsg();
  assert.equal(h.msgEl.textContent, '已选 2 项');
  h.boxes.forEach((b) => { b.checked = false; });
  h.sandbox.cacheSelMsg();
  assert.equal(h.msgEl.textContent, '未选择清理项');
});

test('syncCacheAll 同步全选三态与禁用状态', () => {
  const h = harness();
  h.boxes.forEach((b) => { b.checked = true; });
  h.sandbox.syncCacheAll();
  assert.equal(h.allEl.checked, true);
  assert.equal(h.allEl.indeterminate, false);
  assert.equal(h.allEl.disabled, false);
  h.boxes[0].checked = false;
  h.sandbox.syncCacheAll();
  assert.equal(h.allEl.checked, false);
  assert.equal(h.allEl.indeterminate, true);
});

test('05d：全选 checkbox 与行内 .check 同一套方框，且空提示不占行（结构契约）', () => {
  const css = fs.readFileSync(path.join(WEB, 'css', '05d-chrome.css'), 'utf8');
  assert.equal(/label\.cacheall\s+input\{[^}]*pointer-events:none/.test(css), false, '不得再禁用全选 input 的指针事件');
  assert.ok(/label\.cacheall\s+input\{[^}]*width:\s*16px;height:\s*16px/.test(css), '全选 input 应为 16px 方框');
  assert.ok(/label\.cacheall\s+input\{[^}]*corner-shape:\s*squircle/.test(css), '全选 input 应为 squircle');
  assert.ok(/label\.cacheall\s+input:focus-visible\{[^}]*box-shadow:var\(--focus-ring\)/.test(css), '全选 input 应有 focus-visible 焦点环');
  assert.ok(/#cacheMsg:empty,#dataMsg:empty\{[^}]*display:none/.test(css), '空状态提示应 display:none 不占行');
});

test('index.html：全选仍是原生 input[type=checkbox]', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const m = html.match(/<input\b[^>]*\bid="cacheAll"[^>]*>/);
  assert.ok(m, '#cacheAll 应存在');
  assert.ok(/type="checkbox"/.test(m[0]), '#cacheAll 必须保留原生 input[type=checkbox]');
});
