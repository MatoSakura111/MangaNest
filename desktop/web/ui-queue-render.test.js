'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const code = fs.readFileSync(path.join(__dirname, 'ui-queue.js'), 'utf8');
const emptyCode = fs.readFileSync(path.join(__dirname, 'ui-empty.js'), 'utf8');
const iconsCode = fs.readFileSync(path.join(__dirname, 'icons.js'), 'utf8');

function loadQueue() {
  const calls = { post: [], openExternal: [] };
  const buttons = {};
  const getBtn = (sel, dataset) => {
    if (!buttons[sel]) buttons[sel] = { dataset, onclick: null };
    return buttons[sel];
  };
  const box = {
    hidden: true, innerHTML: '', setAttribute() {},
    querySelectorAll(sel) {
      if (sel === '.rmOne') return [getBtn(sel, { p: encodeURIComponent('D:/lib/c') })];
      if (sel === '.retryOne') return [getBtn(sel, { p: encodeURIComponent('D:/lib/c') })];
      if (sel === '.openLink') return [getBtn(sel, { u: 'https://telegra.ph/Book-01' })];
      if (sel === '.openPath') return [getBtn(sel, { p: encodeURIComponent('D:/lib/b') })];
      return [];
    },
  };
  const els = { queueBox: box };
  const ctx = {
    console,
    Set,
    encodeURIComponent,
    decodeURIComponent,
    setInterval: () => 1,
    clearInterval() {},
    queueTimer: null,
    window: { location: { origin: 'http://localhost' }, ICON: null, MHUNDO: null },
    document: { hidden: false, querySelectorAll: () => [], getElementById: () => null },
    queueItems: [],
    qSel: new Set(),
    $: (id) => els[id] || (els[id] = { hidden: false, textContent: '', onclick: null }),
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    resultSafeUrl: (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : ''),
    toast: () => {},
    retryFailedInQueue: async () => {},
    pollQueue: () => {},
    openExternal: (u) => { calls.openExternal.push(u); },
    post: async (url, body) => {
      calls.post.push([url, body]);
      if (/\/api\/queue\/remove$/.test(url)) return { removed: true };
      if (/\/api\/queue\/start$/.test(url)) return { retried: true };
      if (url === '/api/reveal') return { ok: true };
      return { ok: true };
    },
  };
  ctx.window.queueBox = box;
  ctx.document.readyState = 'complete';
  vm.runInNewContext(iconsCode, ctx);
  ctx.window.ICON = ctx.ICON;
  vm.runInNewContext(emptyCode, ctx);
  vm.runInNewContext(code, ctx);
  return { ctx, box, buttons, calls };
}

test('renderQueue renders two-line compact items without table or legacy pill classes', () => {
  const { ctx, box } = loadQueue();
  ctx.renderQueue({
    running: true, paused: false, error: 0, done: 0,
    items: [{
      path: 'D:/lib/a', name: '书A', status: 'running', uploaded: 3, count: 10,
      pages: ['https://telegra.ph/Book-01'],
    }],
  });
  const html = box.innerHTML;
  assert.equal(box.hidden, false);
  assert.ok(html.includes('class="qitem qrow-running"'));
  assert.ok(html.includes('进行中 · 已传 3/10 张'));
  assert.ok(html.includes('width:30%'));
  assert.ok(html.includes('停止全部'));
  assert.ok(!html.includes('<table'));
  assert.ok(!html.includes('qhead-btn'));
  assert.ok(!html.includes('qstatus'));
  assert.ok(!html.includes('qcur'));
  assert.ok(html.includes('id="qDelSel" type="button" hidden'));
});

test('renderQueue done line has no blue progress bar and shows note', () => {
  const { ctx, box } = loadQueue();
  ctx.renderQueue({
    running: false, paused: false, error: 0, done: 1,
    items: [{
      path: 'D:/lib/b', name: '书B', status: 'done', uploaded: 5, count: 5,
      pages: [], note: '未配置公开阅读页地址', error: '',
    }],
  });
  const html = box.innerHTML;
  assert.ok(html.includes('已完成'));
  assert.ok(/class="qstate st-done"><svg class="ico"/.test(html), 'done 行使用线性 check 图标');
  assert.ok(html.includes('未配置公开阅读页地址'));
  assert.ok(!html.includes('class="qbar'));
  assert.ok(html.includes('id="qClear"'));
});

test('renderQueue escapes names and shows error action + selected count', () => {
  const { ctx, box } = loadQueue();
  ctx.qSel.add('D:/lib/c');
  ctx.renderQueue({
    running: false, paused: true, error: 1, done: 0,
    items: [{
      path: 'D:/lib/c', name: '<img src=x onerror=1>', status: 'error',
      uploaded: 1, count: 4, pages: [], error: '第 2 张上传失败 <boom>',
    }],
  });
  const html = box.innerHTML;
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(html.includes('class="qnote qerr"'));
  assert.ok(html.includes('retryOne'));
  assert.ok(html.includes('删除选中(1)'));
  assert.ok(!html.includes('id="qDelSel" type="button" hidden'));
  assert.ok(html.includes('重试失败（1）'));
});

test('renderQueue 按钮内 SVG 子节点点击仍通过 closest 触发打开位置/删除/重试/打开链接', async () => {
  const { ctx, buttons, calls } = loadQueue();
  ctx.renderQueue({
    running: false, paused: false, error: 1, done: 0,
    items: [
      { path: 'D:/lib/b', name: '书B', status: 'error', uploaded: 1, count: 4, pages: [], error: 'x' },
      { path: 'D:/lib/c', name: '书C', status: 'error', uploaded: 1, count: 4, pages: [], error: 'x' },
    ],
  });
  const clickIcon = async (sel, tag) => {
    const btn = buttons[sel];
    assert.ok(btn && typeof btn.onclick === 'function', sel + ' 应已绑定 onclick');
    const icon = { tagName: tag, closest: (s) => (s === sel ? btn : null) };
    btn.onclick({ target: icon });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  };
  await clickIcon('.openPath', 'path');
  const reveal = calls.post.find((p) => p[0] === '/api/reveal');
  assert.ok(reveal && reveal[1] && reveal[1].path === 'D:/lib/b');
  await clickIcon('.rmOne', 'svg');
  assert.ok(calls.post.some((p) => p[0] === '/api/queue/remove' && p[1] && p[1].path === 'D:/lib/c'));
  await clickIcon('.retryOne', 'path');
  assert.ok(calls.post.some((p) => p[0] === '/api/queue/start' && p[1] && p[1].paths && p[1].paths[0] === 'D:/lib/c'));
  await clickIcon('.openLink', 'svg');
  assert.equal(calls.openExternal.length, 1);
  assert.equal(calls.openExternal[0], 'https://telegra.ph/Book-01');
});
