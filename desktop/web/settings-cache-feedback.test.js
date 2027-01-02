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

test('05c/05d：#cacheAll 与行内 .cacherow 多选均走全局滑动开关（非方框例外），空提示不占行', () => {
  const controls = fs.readFileSync(path.join(WEB, 'css', '05c-controls.css'), 'utf8');
  const chrome = fs.readFileSync(path.join(WEB, 'css', '05d-chrome.css'), 'utf8');
  /* 方框例外列表不再包含缓存全选与缓存行：让全局 input[type=checkbox] 滑动开关生效。 */
  assert.equal(/#cacheAll/.test(controls), false, '05c 方框例外列表不应再含 #cacheAll');
  assert.equal(/\.cacherow/.test(controls), false, '05c 方框例外列表不应再含 .cacherow 多选');
  /* 全局滑动开关规格：34×20 胶囊轨道、选中 accent、焦点环。 */
  assert.ok(/input\[type=checkbox\]\{[^}]*width:34px;height:20px;border:0;border-radius:999px/.test(controls),
    '全局滑动开关应为 34×20 胶囊轨道');
  assert.ok(/input\[type=checkbox\]:checked\{[^}]*background:var\(--accent\)/.test(controls),
    '全局开关选中应为 accent');
  assert.ok(/input\[type=checkbox\]:focus-visible\{[^}]*box-shadow:var\(--focus-ring\)/.test(controls),
    '全局开关应有焦点环');
  /* 05d 不再把全选 input 覆写成方框，仍保留可点 label，并加宽行首列容纳开关。 */
  assert.equal(/label\.cacheall\s+input\{[^}]*width:\s*16px/.test(chrome), false, '05d 不得再把全选 input 覆写成 16px 方框');
  assert.equal(/label\.cacheall\s+input\{[^}]*pointer-events:none/.test(chrome), false, '不得禁用全选 input 指针事件');
  assert.ok(/label\.cacheall\{cursor:pointer\}/.test(chrome), '全选 label 仍可点击');
  assert.ok(/\.cacherow\s*\{[^}]*grid-template-columns:\s*40px/.test(chrome), '缓存行首列应加宽以容纳滑动开关');
  assert.ok(/#cacheMsg:empty,#dataMsg:empty\{[^}]*display:none/.test(chrome), '空状态提示应 display:none 不占行');
});

test('index.html：全选仍是原生 input[type=checkbox]', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const m = html.match(/<input\b[^>]*\bid="cacheAll"[^>]*>/);
  assert.ok(m, '#cacheAll 应存在');
  assert.ok(/type="checkbox"/.test(m[0]), '#cacheAll 必须保留原生 input[type=checkbox]');
});

test('index.html：缓存清理页脚行——#cachePurge 在 #cacheMsg 行右，折叠头只剩全选+重新统计', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const at = html.indexOf('id="cacheAll"');
  assert.ok(at > 0, '应有 #cacheAll');
  const foldOpen = html.lastIndexOf('<details', at);
  const foldClose = html.indexOf('</details>', at);
  const fold = html.slice(foldOpen, foldClose);
  const summaryEnd = fold.indexOf('</summary>');
  const summary = fold.slice(0, summaryEnd);
  const body = fold.slice(summaryEnd);
  assert.ok(/id="cacheAll"/.test(summary), '折叠头应含全选开关');
  assert.ok(/id="cacheRefresh"/.test(summary), '折叠头应含重新统计');
  assert.equal(/id="cachePurge"/.test(summary), false, '折叠头不应再有清理按钮 #cachePurge');
  assert.ok(/class="cachefoot"/.test(body), '折叠体应有页脚行 .cachefoot');
  const footAt = body.indexOf('class="cachefoot"');
  const foot = body.slice(footAt, body.indexOf('</div>', footAt));
  assert.ok(/id="cacheMsg"/.test(foot), '页脚行应含状态提示 #cacheMsg');
  assert.ok(/class="danger small" id="cachePurge"/.test(foot), '页脚行应含 danger small 的 #cachePurge');
  assert.ok(body.indexOf('id="cacheList"') < body.indexOf('id="cachePurge"'), '#cachePurge 应在 #cacheList 之后');
});

test('cache-data.js：#cachePurge 仍绑定 purgeCaches 清理逻辑', () => {
  assert.ok(/on\('cachePurge',\s*purgeCaches\)/.test(src), '#cachePurge 仍应绑定 purgeCaches');
});
