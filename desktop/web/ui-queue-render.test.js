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
  const box = { hidden: true, innerHTML: '', querySelectorAll: () => [], setAttribute() {} };
  const els = { queueBox: box };
  const ctx = {
    console,
    Set,
    encodeURIComponent,
    decodeURIComponent,
    window: { location: { origin: 'http://localhost' } },
    document: { querySelectorAll: () => [], getElementById: () => null },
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
    openExternal: () => {},
  };
  ctx.window.queueBox = box;
  ctx.document.readyState = 'complete';
  vm.runInNewContext(iconsCode, ctx);
  ctx.window.ICON = ctx.ICON;
  vm.runInNewContext(emptyCode, ctx);
  vm.runInNewContext(code, ctx);
  return { ctx, box };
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
