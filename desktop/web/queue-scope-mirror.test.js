'use strict';
/* 下载整页：聚合漫画下载 + 动画 BT + 上传队列（不再按主标签滤没），走 PAGES/MHESC 子页契约；
   通用抽屉 PANEL 独立使用 .spdrawer/.spdrawer-in，下载球与旧 #qdrawer 已删除。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

const btLive = (h, name) => ({ hash: h, name, state: 'live', progress: 0.4, speed: 1024, done: false, size: 1000, left: 600, engine: 'librqbit' });
const btDone = (h, name) => ({ hash: h, name, state: 'live', progress: 1, speed: 0, done: true, size: 1000, left: 0, engine: 'librqbit' });

function loadMirror(tab) {
  const els = {
    dlBox: { hidden: true, innerHTML: '', addEventListener() {} },
    qdCount: { textContent: '' },
    qdEmpty: { style: { display: '' } },
  };
  const winHandlers = {};
  const sandbox = {
    console, Math, JSON, Number, String, Array, Object, Boolean, isFinite, parseFloat,
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
    setInterval: () => 1, clearInterval() {}, setTimeout: (fn) => { fn(); return 1; },
    document: {
      hidden: true,
      body: { dataset: { tab: tab || 'lib' } },
      addEventListener() {},
    },
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (ev, fn) => { winHandlers[ev] = fn; };
  vm.createContext(sandbox);
  vm.runInContext(read('queue-ui/mirror.js'), sandbox);
  const page = { hidden: false };
  const C = { $: (id) => els[id] || null, page, qdCount: els.qdCount, qdEmpty: els.qdEmpty };
  const api = sandbox.MHQ_MIRROR(C);
  return { sandbox, els, api, page, winHandlers };
}

test('下载整页 sources/tick 聚合漫画下载 + BT + 上传队列，切任何标签都不滤掉 BT 或上传', () => {
  for (const tab of ['lib', 'anime']) {
    const m = loadMirror(tab);
    m.sandbox.queueItems = [{ path: '/up.zip', name: '上传书', status: 'running' }];
    m.sandbox.MHDL = { items: [{ title: '漫画下载A', status: 'running', done: 2, pages: 10, format: 'zip' }], running: true };
    m.sandbox.ANIDL = { items: [btLive('a', '番剧BT下载中'), btDone('b', '已完成番剧')], poll() {} };
    m.api.tick();
    const src = m.api.sources();
    assert.equal(src.scope, 'all-downloads');
    assert.equal(src.uploads.length, 1, '上传条目在整页数据源');
    assert.ok(src.bt.some((t) => t.name === '番剧BT下载中'), 'BT 条目在整页数据源');
    assert.ok(src.downloads.some((d) => d.title === '漫画下载A'), '漫画下载在整页数据源');
    assert.ok(m.els.dlBox.innerHTML.includes('漫画下载A'), '页面渲染漫画下载行');
    assert.ok(m.els.dlBox.innerHTML.includes('番剧BT下载中'), '页面渲染 BT 行');
    assert.ok(m.els.dlBox.innerHTML.includes('动画下载'), '有 BT 时显示动画下载段标题');
    assert.ok(m.els.qdCount.textContent.includes('BT 1'), '摘要统计 BT 数');
  }
});

test('已完成 BT 转为完成时行与段标题同步消失，不留空壳标题', () => {
  const m = loadMirror('anime');
  const tasks = [btLive('x', '单任务番')];
  m.sandbox.queueItems = [];
  m.sandbox.MHDL = { items: [], running: false };
  m.sandbox.ANIDL = { items: tasks, poll() {} };
  m.api.tick();
  assert.ok(m.els.dlBox.innerHTML.includes('动画下载'));
  m.sandbox.ANIDL.items = [btDone('x', '单任务番')];
  m.api.tick();
  assert.equal(m.els.dlBox.innerHTML.includes('动画下载'), false);
  assert.equal(m.els.dlBox.hidden, true);
  assert.ok(!m.els.qdCount.textContent.includes('BT '));
});

test('renderQueue 在动画主标签也渲染上传队列（#dlpage 全局汇总）', () => {
  const box = { hidden: true, innerHTML: '', querySelectorAll: () => [], setAttribute() {} };
  const els = { queueBox: box };
  const ctx = {
    console, Set, encodeURIComponent, decodeURIComponent,
    window: { location: { origin: 'http://localhost' }, addEventListener() {} },
    document: { body: { dataset: { tab: 'anime' } }, querySelectorAll: () => [], getElementById: () => null },
    queueItems: [],
    qSel: new Set(),
    $: (id) => els[id] || { hidden: false, textContent: '', onclick: null },
    esc: (s) => String(s == null ? '' : s),
    resultSafeUrl: () => '',
    toast: () => {},
  };
  vm.runInNewContext(read('ui-queue.js'), ctx);
  const q = { running: true, pending: 1, items: [{ path: '/a', name: '上传漫画A', status: 'running', uploaded: 1, count: 5, pages: [] }] };
  ctx.renderQueue(q);
  assert.equal(box.hidden, false, '动画主标签下上传队列仍在整页显示');
  assert.ok(box.innerHTML.includes('上传漫画A'));
});

test('MHDLPAGE：以 MHESC page 条目打开/关闭，Esc 意图函数关页并回同步 PAGES/router', () => {
  const listeners = [];
  const classes = new Set();
  const mkClassList = () => ({
    add(c) { classes.add(c); }, remove(c) { classes.delete(c); },
    contains(c) { return classes.has(c); },
    toggle(c, f) { const on = f === undefined ? !classes.has(c) : f; if (on) classes.add(c); else classes.delete(c); return on; },
  });
  const boxNode = { classList: mkClassList() };
  const page = {
    id: 'dlpage', hidden: true, attrs: {},
    classList: mkClassList(),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] || null; },
    querySelector(sel) { return sel === '.modalbox' ? boxNode : null; },
  };
  const topBtn = {
    handlers: {}, attrs: {}, classList: mkClassList(),
    addEventListener(t, fn) { this.handlers[t] = fn; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
  };
  const stack = [];
  const motionCalls = [];
  const body = { dataset: { tab: 'anime' }, classList: mkClassList() };
  const document = {
    body,
    getElementById(id) { return id === 'dlpage' ? page : (id === 'topDlBtn' ? topBtn : null); },
    addEventListener() {},
    createElement() { return { className: '', querySelector() { return null; } }; },
  };
  let rescan = 0, routerSync = 0, polls = 0;
  const sandbox = {
    console, Object, Array, String, Number, JSON, Promise, setTimeout, clearTimeout,
    document, PANEL: { isOpen: () => false, close() {} },
    MHESC: {
      push(fn, opts) { const e = { fn, opts, off: false }; stack.push(e); return () => { if (!e.off) { e.off = true; const i = stack.indexOf(e); if (i >= 0) stack.splice(i, 1); } }; },
      back() { const e = stack[stack.length - 1]; if (!e) return false; e.fn(); return true; },
    },
    PAGES: { rescan() { rescan++; } },
    MHROUTER: { sync() { routerSync++; } },
    MHMOTION: {
      enter(el) { motionCalls.push('enter'); el.hidden = false; },
      hide(el, done) { motionCalls.push('hide'); el.hidden = true; if (done) done(); },
    },
    ANIM: { floatIn() { throw new Error('下载整页不得私调 floatIn，必须走 MHMOTION 统一 .page 动效'); } },
    MHQ_MIRROR() { return { ensureTick() {} }; },
    pollQueue() { polls++; },
    addEventListener() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('queue-ui.js'), sandbox);

  assert.equal(typeof sandbox.MHDLPAGE.open, 'function');
  sandbox.MHDLPAGE.open();
  assert.equal(page.hidden, false);
  assert.equal(page.getAttribute('data-mh-tab'), 'anime');
  assert.equal(stack.length, 1);
  assert.equal(stack[0].opts.page, true);
  assert.equal(stack[0].opts.el, page);
  assert.equal(polls, 1);
  assert.ok(rescan >= 1 && routerSync >= 1);
  assert.equal(sandbox.MHDLPAGE.isOpen(), true);

  /* 模拟 Esc：只调栈顶 entry.fn（由 MHESC.back 分发） */
  assert.equal(sandbox.MHESC.back(), true);
  assert.equal(page.hidden, true);
  assert.equal(stack.length, 0, '关闭时同步弹出 MHESC 条目');
  assert.equal(topBtn.attrs['aria-expanded'], 'false');

  topBtn.handlers.click();
  assert.equal(page.hidden, false, '顶栏 #topDlBtn 打开整页');
  topBtn.handlers.click();
  assert.equal(page.hidden, true, '再次点击顶栏按钮关闭整页');
  assert.deepEqual(motionCalls, ['enter', 'hide', 'enter', 'hide'], '开关整页每次都走 MHMOTION 统一动效');
});

test('下载整页与通用抽屉、批量栏静态契约：无悬浮球/旧抽屉，抽屉类名独立，状态栏高度单一真源', () => {
  const html = read('index.html');
  const nav = read('core/nav.js');
  const panel = read('ui-panel.js');
  const chrome = read('css/05d-chrome.css');
  const workspace = read('css/05-workspace.css');
  const inter = read('css/08-interactions.css');

  assert.ok(!html.includes('id="qball"') && !html.includes('id="qdrawer"'), '悬浮下载球与 #qdrawer 已移除');
  assert.ok(html.includes('id="dlpage"') && html.includes('id="topDlBtn"'));
  assert.ok(html.indexOf('id="dlpage"') > html.indexOf('id="onBatchActs"'), '#dlpage 在 .wrap 外作为 body 子节点');
  const startTabs = /const START_TABS = \[([^\]]*)\]/.exec(nav)[1];
  assert.ok(!startTabs.includes('dl') && !startTabs.includes('dlpage'), 'START_TABS 未加入下载页');
  assert.ok(!panel.includes('qdrawer') && panel.includes("wrap.className = 'spdrawer'"), 'ui-panel.js 不再用 qdrawer 类名');
  const bangImportant = '!' + 'important';
  assert.ok(!inter.includes('.qdrawer') && !chrome.includes(bangImportant));
  assert.ok(/--sb-h:36px/.test(workspace) && /height:\s*var\(--sb-h\)/.test(chrome), '--sb-h 与 .statusbar 高度同源 36px');
  const dockRule = /\.dock\{([^}]*)\}/.exec(chrome)[1];
  assert.ok(dockRule.includes('bottom: var(--sb-h)') && dockRule.includes('flex-wrap: nowrap'), '批量栏贴合状态栏且单行不换行');
});
