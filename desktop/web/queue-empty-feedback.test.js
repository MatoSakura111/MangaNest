'use strict';
/* 下载队列空态统一走 MHUI.empty/loading（主操作保留 data-dl-act 回调），
   上传/同步/导出成功改走 inline 注记/按钮 done 态，失败 toast 带 bad 标记。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

function mkEl(id) {
  let html = '';
  return {
    id, hidden: false, textContent: '', disabled: false, value: '', attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); },
  };
}

function loadDownloads(opts) {
  const o = opts || {};
  const els = {};
  const getEl = (id) => els[id] || (els[id] = mkEl(id));
  const listeners = {};
  const root = { addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); } };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date,
    isFinite, parseFloat, parseInt,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    document: { hidden: false, body: { dataset: { tab: 'dl' } }, addEventListener() {}, getElementById: () => null },
    queueItems: [],
    ANIDL: { items: [], poll() {} },
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
    appConfirm: async () => true,
    toast() {},
  };
  if (!o.noMhdl) sandbox.MHDL = o.mhdl || { items: [], running: false, dest: '' };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('ui-empty.js'), sandbox);
  vm.runInContext(read('queue-ui/downloads.js'), sandbox);
  const api = sandbox.MHQ_DOWNLOADS({
    $: getEl, root,
    getFilter: () => o.filter || 'all',
    onSummary() {}, ensureTick() {},
  });
  return { sandbox, api, els, getEl, listeners };
}

function clickAct(h, act) {
  const el = { getAttribute: (k) => (k === 'data-dl-act' ? act : null) };
  const ev = {
    target: { closest: (sel) => (sel === '[data-dl-act]' ? el : null) },
    preventDefault() {}, stopPropagation() {},
  };
  for (const fn of h.listeners.click || []) fn(ev);
}

test('下载队列空态：未拿到状态时显示 MHUI.loading，不再直接显示“暂无”', () => {
  const h = loadDownloads({ noMhdl: true });
  const box = h.getEl('dlMangaEmpty');
  assert.equal(box.hidden, false);
  assert.ok(box.innerHTML.includes('class="mh-empty"'));
  assert.ok(box.innerHTML.includes('data-state="loading"'));
  assert.ok(box.innerHTML.includes('正在读取下载任务'));
  assert.ok(!box.innerHTML.includes('暂无漫画下载'));
});

test('下载队列错误态：状态读取失败显示 MHUI.empty(error) + 重试回调', () => {
  const h = loadDownloads({ mhdl: { items: [], running: false, __failed: true, __error: '连接超时' } });
  const box = h.getEl('dlMangaEmpty');
  assert.ok(box.innerHTML.includes('data-state="error"'));
  assert.ok(box.innerHTML.includes('下载状态读取失败'));
  assert.ok(box.innerHTML.includes('连接超时'));
  assert.ok(box.innerHTML.includes('data-dl-act="retry-status"'));
  let refreshed = 0;
  h.sandbox.MHDLPAGE = { refresh() { refreshed++; } };
  clickAct(h, 'retry-status');
  assert.equal(refreshed, 1, '重试主操作应触发队列刷新');
});

test('下载队列筛选空态：MHUI.empty + 查看全部回调；动画空态保留去动画库主操作', () => {
  const h = loadDownloads({
    filter: 'error',
    mhdl: { items: [{ id: 1, title: '甲', status: 'done', done: 1, pages: 1 }], running: false },
  });
  const mbox = h.getEl('dlMangaEmpty');
  assert.ok(mbox.innerHTML.includes('class="mh-empty"'));
  assert.ok(mbox.innerHTML.includes('当前筛选下没有任务'));
  let cleared = null;
  h.sandbox.MHDLPAGE = { setFilter(f) { cleared = f; } };
  clickAct(h, 'clear-filter');
  assert.equal(cleared, 'all', '查看全部任务应清掉筛选');

  const abox = h.getEl('dlAnimeEmpty');
  assert.ok(abox.innerHTML.includes('暂无动画下载'));
  assert.ok(abox.innerHTML.includes('data-dl-act="go-anime"'));
  let tab = null;
  h.sandbox.gotoTab = (name) => { tab = name; };
  clickAct(h, 'go-anime');
  assert.equal(tab, 'anime');
});

test('上传队列空态与筛选无命中统一走 MHUI.empty', () => {
  const box = mkEl('queueBox');
  const els = { queueBox: box };
  let filter = 'all';
  const ctx = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date,
    encodeURIComponent, decodeURIComponent,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    document: { body: { dataset: { tab: 'dl' } }, addEventListener() {}, getElementById: () => null },
    queueItems: [], qSel: new Set(),
    $: (id) => els[id] || (els[id] = mkEl(id)),
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c])),
    resultSafeUrl: () => '',
    retryFailedInQueue: async () => {},
    toast() {},
  };
  ctx.window = ctx;
  ctx.window.location = { origin: 'http://localhost' };
  ctx.window.MHDLPAGE = { filter: () => filter };
  vm.createContext(ctx);
  vm.runInContext(read('ui-empty.js'), ctx);
  vm.runInContext(read('ui-queue.js'), ctx);

  ctx.renderQueue({ running: false, items: [] });
  const upEmpty = els.dlUpEmpty;
  assert.equal(upEmpty.hidden, false);
  assert.ok(upEmpty.innerHTML.includes('class="mh-empty"'));
  assert.ok(upEmpty.innerHTML.includes('上传队列为空'));
  assert.ok(upEmpty.innerHTML.includes('data-dl-act="go-lib"'));

  filter = 'live';
  ctx.renderQueue({
    running: false, error: 1, done: 0,
    items: [{ path: '/bad', name: '失败项', status: 'error', uploaded: 1, count: 3, pages: [], error: '429' }],
  });
  assert.equal(upEmpty.hidden, false);
  assert.ok(upEmpty.innerHTML.includes('当前筛选下没有任务'));
  assert.ok(upEmpty.innerHTML.includes('data-dl-act="clear-filter"'));
});

test('设置远程库：同步/导出成功不弹 toast（inline 注记/按钮 done），失败保留 bad toast', async () => {
  const els = {};
  const getEl = (id) => els[id] || (els[id] = mkEl(id));
  const toasts = [];
  const doneStates = [];
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Date,
    setTimeout: () => 1, clearTimeout() {},
    document: { getElementById: getEl },
    api: async (url) => (url === '/api/config' ? { config: { cloudSyncEnabled: true } } : {}),
    post: async (url) => {
      if (url === '/api/snapshot/export_to') return { saved: true };
      if (url === '/api/sync/cloud') return { ok: true, backend: 'r2', mangaCount: 2, animeCount: 3 };
      return { ok: true };
    },
    toast: (msg, ms, bad) => toasts.push({ msg: String(msg), bad: !!bad }),
    esc: (s) => String(s == null ? '' : s),
    on: (id, fn) => { getEl(id).__on = fn; },
    ANIM: { buttonLoading(btn, st) { doneStates.push(st); } },
    DedupD4: {
      busyBtn(btn, text) { btn.disabled = true; btn.textContent = text; return () => { btn.disabled = false; }; },
      undoDefer() { return false; },
    },
    loadLibrary() {}, MHANIME: {}, MHRESUME: {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('settings/remote.js'), sandbox);
  await flush();

  els.dtCloudSyncBtn.onclick();
  await flush();
  assert.ok(els.dtCloudSyncNote.textContent.includes('已与 r2 双向同步'));
  assert.equal(toasts.length, 0, '同步成功只走 inline 注记，不再弹成功 toast');

  els.snapExportBtn.__on.call(els.snapExportBtn);
  await flush();
  assert.deepEqual(doneStates, ['done']);
  assert.equal(toasts.length, 0, '导出成功只亮按钮 done 态');

  sandbox.post = async () => { throw new Error('boom'); };
  els.dtCloudSyncBtn.onclick();
  await flush();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].bad, true, '同步失败保留 bad toast');
  assert.ok(toasts[0].msg.includes('同步失败'));
});
