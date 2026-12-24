'use strict';
/* 队列抽屉/悬浮球按页签分域 + 列表/标题/计数一致（已完成项不再产生鬼影标题或消失计数）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadMirror(tab) {
  const els = {
    dlBox: { hidden: true, innerHTML: '', addEventListener() {} },
    qballNum: { textContent: '' },
    qdCount: { textContent: '' },
    qdEmpty: { style: { display: '' } },
    qrArc: { style: {} },
    barFill: { style: { width: '0%' } },
  };
  const winHandlers = {};
  const docHandlers = {};
  const sandbox = {
    console, Math, JSON, Number, String, Array, Object, Boolean, isFinite, parseFloat,
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
    setInterval: () => 1, clearInterval() {}, setTimeout: (fn) => { fn(); return 1; },
    document: {
      hidden: true,
      body: { dataset: { tab: tab || 'lib' } },
      addEventListener(ev, fn) { docHandlers[ev] = fn; },
    },
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (ev, fn) => { winHandlers[ev] = fn; };
  sandbox.window.addEventListener = sandbox.addEventListener;
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(WEB_DIR(), 'queue-ui', 'mirror.js'), 'utf8');
  vm.runInContext(code, sandbox);
  const C = {
    $: (id) => els[id] || null,
    drawer: { classList: { contains: () => false } },
    qballNum: els.qballNum, qdCount: els.qdCount, qdEmpty: els.qdEmpty, qrArc: els.qrArc,
  };
  const api = sandbox.MHQ_MIRROR(C);
  return { sandbox, els, api, winHandlers };
}

function WEB_DIR() { return __dirname; }

const btLive = (h, name) => ({ hash: h, name, state: 'live', progress: 0.4, speed: 1024, done: false, size: 1000, left: 600, engine: 'librqbit' });
const btDone = (h, name) => ({ hash: h, name, state: 'live', progress: 1, speed: 0, done: true, size: 1000, left: 0, engine: 'librqbit' });

test('漫画库页签不混入动画 BT 下载（列表、标题、球计数、空态都只算漫画侧）', () => {
  const m = loadMirror('lib');
  m.sandbox.queueItems = [];
  m.sandbox.MHDL = { items: [], running: false };
  m.sandbox.ANIDL = { items: [btLive('a', '番剧下载中'), btDone('b', '番剧已完成')], poll() {} };
  m.api.tick();
  assert.ok(!m.els.dlBox.innerHTML.includes('动画下载'), '漫画页抽屉不应出现「动画下载」段：' + m.els.dlBox.innerHTML);
  assert.equal(m.els.dlBox.innerHTML.includes('番剧下载中'), false, '漫画页不应出现动画 BT 行');
  assert.equal(m.els.qballNum.textContent, '0', '漫画页球计数不应把动画任务算进去');
  assert.notEqual(m.els.qdEmpty.style.display, 'none', '漫画侧无任务时应显示空态');
});

test('动画页签只显示动画 BT 且只列未完成项，切页时通过 mh:tabchange 立即同步', () => {
  const m = loadMirror('lib');
  m.sandbox.queueItems = [{ path: '/a.zip', status: 'pending' }];
  m.sandbox.MHDL = { items: [], running: false };
  m.sandbox.ANIDL = { items: [btLive('a', '番剧A'), btLive('b', '番剧B'), btDone('c', '已完成番剧')], poll() {} };
  m.sandbox.document.body.dataset.tab = 'anime';
  assert.ok(typeof m.winHandlers['mh:tabchange'] === 'function', 'mirror.js 应监听 mh:tabchange');
  m.winHandlers['mh:tabchange']({ detail: 'anime' });
  assert.ok(m.els.dlBox.innerHTML.includes('动画下载'), '动画页应显示「动画下载」段');
  const rowCount = (m.els.dlBox.innerHTML.match(/class="dlrow dl-bt/g) || []).length;
  assert.equal(rowCount, 2, '已完成任务不应渲染出可见行（含被 CSS 隐藏的），实际行数=' + rowCount);
  assert.ok(!m.els.dlBox.innerHTML.includes('已完成番剧'), '已完成任务行不应出现在列表里');
  assert.ok(m.els.qdCount.textContent.includes('BT 2'), '标题计数应与可见行一致为 BT 2，实际=' + m.els.qdCount.textContent);
});

test('任务由未完成变为已完成时：行、分段标题、计数、空态同步消失，不留空壳标题', () => {
  const m = loadMirror('anime');
  const tasks = [btLive('x', '单任务番')];
  m.sandbox.queueItems = [];
  m.sandbox.MHDL = { items: [], running: false };
  m.sandbox.ANIDL = { items: tasks, poll() {} };
  m.api.tick();
  assert.ok(m.els.dlBox.innerHTML.includes('动画下载'), '下载中应有动画下载标题');
  tasks[0] = btDone('x', '单任务番');
  m.sandbox.ANIDL.items = tasks;
  m.api.renderDl();
  m.api.tick();
  assert.equal(m.els.dlBox.innerHTML.includes('动画下载'), false, '全部完成后仍残留「动画下载」标题：' + m.els.dlBox.innerHTML);
  assert.equal(m.els.dlBox.hidden, true, '无可见行时 dlBox 应隐藏');
  assert.ok(!m.els.qdCount.textContent.includes('BT '), '完成后标题不应再写 BT 计数：' + m.els.qdCount.textContent);
});

test('漫画上传队列 queueBox 在动画页签保持隐藏，回到漫画库恢复显示', () => {
  const box = { hidden: true, innerHTML: '', querySelectorAll: () => [] };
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
  vm.runInNewContext(fs.readFileSync(path.join(WEB_DIR(), 'ui-queue.js'), 'utf8'), ctx);
  const q = { running: true, pending: 1, items: [{ path: '/a', name: '漫画书A', status: 'running', uploaded: 1, count: 5, pages: [] }] };
  ctx.renderQueue(q);
  assert.equal(box.hidden, true, '动画页签下不应显示漫画上传队列');
  ctx.document.body.dataset.tab = 'lib';
  ctx.renderQueue(q);
  assert.equal(box.hidden, false, '回到漫画库应显示漫画上传队列');
});
