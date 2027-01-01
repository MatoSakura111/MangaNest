'use strict';
/* 独立一级下载页 #tab-dl：漫画/动画/上传三类聚合、已完成保留、状态筛选与事件行为。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const flush = () => new Promise((r) => setImmediate(r));

function mkClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cs) { cs.forEach((c) => set.add(c)); },
    remove(...cs) { cs.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function mkEl(id) {
  let html = '';
  return {
    id,
    hidden: false,
    textContent: '',
    title: '',
    htmlWrites: 0,
    attrs: {},
    style: {},
    classList: mkClassList(),
    querySelectorAll: () => [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); this.htmlWrites++; },
  };
}

function loadDownloads({ tab = 'lib', uploads = [], manga = [], bt = [], run = null, post } = {}) {
  const els = {};
  const getEl = (id) => els[id] || (els[id] = mkEl(id));
  const listeners = {};
  const root = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
  };
  let curFilter = 'all';
  let lastSummary = null;
  const posts = [];
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, Set, Date, isFinite, parseFloat, parseInt,
    setInterval: () => 1, clearInterval() {}, setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {},
    document: { hidden: false, body: { dataset: { tab } }, addEventListener() {} },
    queueItems: uploads.slice(),
    MHDL: { items: manga.slice(), running: manga.some((m) => m.status === 'running'), dest: manga.length ? 'D:/dl' : '' },
    ANIDL: { items: bt.slice(), poll() {} },
    post: post || ((url, body) => { posts.push({ url, body }); return Promise.resolve({ ok: true }); }),
    toast() {},
    retryFailedInQueue: async () => {},
    appConfirm: async () => true,
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
  };
  if (run) {
    sandbox.ONLINE = {
      downloadRun: () => run,
      cancelCalls: 0,
      resumeCalls: 0,
      cancelDownload() { this.cancelCalls++; },
      resumeDownload() { this.resumeCalls++; },
    };
  }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('ui-empty.js'), sandbox);
  vm.runInContext(read('queue-ui/downloads.js'), sandbox);
  const api = sandbox.MHQ_DOWNLOADS({
    $: getEl,
    root,
    getFilter: () => curFilter,
    onSummary: (s) => { lastSummary = s; },
  });
  const clickAct = (act, extraAttrs = {}) => {
    const el = {
      getAttribute: (k) => (k === 'data-dl-act' ? act : (extraAttrs[k] || null)),
    };
    const ev = { target: { closest: (sel) => (sel === '[data-dl-act]' ? el : null) }, preventDefault() {}, stopPropagation() {} };
    for (const fn of listeners.click || []) fn(ev);
  };
  return {
    sandbox, api, els, getEl, posts,
    setFilter: (f) => { curFilter = f; api.render(); },
    clickAct,
    summary: () => lastSummary,
  };
}

test('独立下载页同时聚合漫画（含已完成）+ 动画 BT（含已完成）+ 上传，不随标签过滤', () => {
  for (const tab of ['lib', 'anime']) {
    const h = loadDownloads({
      tab,
      uploads: [{ path: '/u1', name: '上传书', status: 'running' }, { path: '/u2', name: '已传书', status: 'done' }],
      manga: [
        { title: '漫画在跑', status: 'running', done: 5, pages: 10, format: 'zip' },
        { title: '漫画已完成', status: 'done', done: 20, pages: 20, format: 'pdf' },
      ],
      bt: [
        { hash: 'b1', name: '番剧在跑', state: 'live', progress: 0.5, speed: 2048, done: false, engine: 'librqbit' },
        { hash: 'b2', name: '番剧已完成', state: 'live', progress: 1, speed: 0, done: true, size: 1000, engine: 'librqbit' },
      ],
    });
    assert.ok(h.getEl('dlMangaList').innerHTML.includes('漫画在跑'));
    assert.ok(h.getEl('dlMangaList').innerHTML.includes('漫画已完成'), '已完成漫画保留显示');
    assert.ok(h.getEl('dlAnimeList').innerHTML.includes('番剧在跑'));
    assert.ok(h.getEl('dlAnimeList').innerHTML.includes('番剧已完成'), '已完成 BT 保留显示');
    assert.equal(h.getEl('dlMangaCount').textContent, '2');
    assert.equal(h.getEl('dlAnimeCount').textContent, '2');
    assert.equal(h.getEl('dlMangaEmpty').hidden, true);
    const src = h.api.sources();
    assert.equal(src.uploads.length, 2);
    assert.equal(src.downloads.length, 2);
    assert.equal(src.bt.length, 2);
    assert.deepEqual({ ...h.summary() }, { live: 3, done: 3, error: 0 });
  }
});

test('状态筛选真实过滤漫画与 BT 行；筛选无结果时给出筛选空态而非“暂无下载”', () => {
  const h = loadDownloads({
    manga: [
      { title: '正在下的漫画A', status: 'running', done: 1, pages: 10 },
      { title: '已下完的漫画B', status: 'done', done: 10, pages: 10 },
      { title: '失败的漫画C', status: 'error', error: '网络断开' },
    ],
    bt: [
      { hash: 'x', name: '正在下的番X', state: 'live', progress: 0.2, done: false },
      { hash: 'y', name: '已下完的番Y', state: 'live', progress: 1, done: true },
    ],
  });
  h.setFilter('live');
  assert.ok(h.getEl('dlMangaList').innerHTML.includes('正在下的漫画A'));
  assert.ok(!h.getEl('dlMangaList').innerHTML.includes('已下完的漫画B'));
  assert.ok(h.getEl('dlAnimeList').innerHTML.includes('正在下的番X'));
  assert.ok(!h.getEl('dlAnimeList').innerHTML.includes('已下完的番Y'));

  h.setFilter('done');
  assert.ok(!h.getEl('dlMangaList').innerHTML.includes('正在下的漫画A'));
  assert.ok(h.getEl('dlMangaList').innerHTML.includes('已下完的漫画B'));

  h.setFilter('error');
  assert.ok(h.getEl('dlMangaList').innerHTML.includes('失败的漫画C'));
  assert.equal(h.getEl('dlAnimeList').innerHTML, '', '无 error BT 时列表为空');
  assert.equal(h.getEl('dlAnimeEmpty').hidden, false);
  assert.ok(h.getEl('dlAnimeEmpty').innerHTML.includes('class="mh-empty"'));
  assert.ok(h.getEl('dlAnimeEmpty').innerHTML.includes('当前筛选下没有任务'));
});

test('在线漫画批次卡显示进度，取消/继续按钮走真实回调，idle 隐藏', () => {
  const run = { status: 'downloading', comicTitle: '在线漫画《潮风》', curChapter: '第3话', pageDone: 5, pageTotal: 20, chapterIndex: 3, chapterTotal: 8 };
  const h = loadDownloads({ run });
  assert.equal(h.getEl('dlOnlineBox').hidden, false);
  assert.ok(h.getEl('dlOnlineBox').innerHTML.includes('在线漫画《潮风》'));
  assert.ok(h.getEl('dlOnlineBox').innerHTML.includes('data-dl-act="online-cancel"'));
  h.clickAct('online-cancel');
  assert.equal(h.sandbox.ONLINE.cancelCalls, 1);

  run.status = 'paused';
  h.api.render();
  assert.ok(h.getEl('dlOnlineBox').innerHTML.includes('data-dl-act="online-resume"'));
  h.clickAct('online-resume');
  assert.equal(h.sandbox.ONLINE.resumeCalls, 1);

  run.status = 'idle';
  h.api.render();
  assert.equal(h.getEl('dlOnlineBox').hidden, true);
});

test('digest 未变不重写列表 innerHTML；名称做 HTML 转义', () => {
  const h = loadDownloads({ manga: [{ title: '<img src=x onerror=1>', status: 'running', done: 1, pages: 4 }] });
  assert.ok(!h.getEl('dlMangaList').innerHTML.includes('<img src=x'), '不注入原始标签');
  assert.ok(h.getEl('dlMangaList').innerHTML.includes('&lt;img'));
  const before = h.getEl('dlMangaList').htmlWrites;
  h.api.render();
  h.api.render();
  assert.equal(h.getEl('dlMangaList').htmlWrites, before, '内容未变不重复 innerHTML');
});

test('renderQueue 在动画标签 + 筛选条件下按 bucket 过滤行但保留总计数与工具条', () => {
  const box = mkEl('queueBox');
  box.setAttribute = () => {};
  const els = { queueBox: box };
  const ctx = {
    console, Set, JSON, encodeURIComponent, decodeURIComponent,
    window: { location: { origin: 'http://localhost' }, addEventListener() {}, MHDLPAGE: { filter: () => 'error' } },
    document: { body: { dataset: { tab: 'anime' } }, getElementById: () => null },
    queueItems: [],
    qSel: new Set(),
    $: (id) => els[id] || (els[id] = mkEl(id)),
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    resultSafeUrl: () => '',
    toast: () => {},
  retryFailedInQueue: async () => {},
  };
  vm.runInNewContext(read('ui-empty.js'), ctx);
  vm.runInNewContext(read('ui-queue.js'), ctx);
  ctx.renderQueue({
    running: false, paused: false, error: 1, done: 1,
    items: [
      { path: '/ok', name: '传好的书', status: 'done', uploaded: 3, count: 3, pages: [] },
      { path: '/bad', name: '传失败的书', status: 'error', uploaded: 1, count: 3, pages: [], error: '429' },
    ],
  });
  assert.equal(box.hidden, false);
  assert.ok(box.innerHTML.includes('传失败的书'));
  assert.ok(!box.innerHTML.includes('传好的书'), 'done 筛选下不渲染已完成行');
  assert.equal(els.dlUpCount.textContent, '2', '徽标显示全部上传条目数');
  assert.equal(els.dlUpEmpty.hidden, true);

  ctx.window.MHDLPAGE = { filter: () => 'live' };
  ctx.renderQueue({ running: false, error: 1, items: [{ path: '/bad', name: '传失败的书', status: 'error', pages: [] }] });
  assert.equal(els.dlUpEmpty.hidden, false, '筛选无命中时显示筛选空态');
  assert.ok(els.dlUpEmpty.innerHTML.includes('class="mh-empty"'));
  assert.ok(els.dlUpEmpty.innerHTML.includes('当前筛选下没有任务'));
});

test('静态结构契约：tab-dl 在 main 内、顶栏入口 data-tab=dl、旧弹层与孤儿模板清零', () => {
  const html = read('index.html');
  const mainOpen = html.indexOf('<main>');
  const mainClose = html.indexOf('</main>');
  const dlSec = html.indexOf('<section id="tab-dl">');
  assert.ok(mainOpen >= 0 && mainClose > dlSec && dlSec > mainOpen, '#tab-dl 位于 <main> 内部');
  assert.ok(html.includes('id="topDlBtn" data-tab="dl"'));
  for (const gone of ['id="dlpage"', 'id="qball"', 'id="qdrawer"', 'id="tplMore"', 'queue-ui/mirror.js']) {
    assert.ok(!html.includes(gone), `index.html 不再包含 ${gone}`);
  }
  assert.ok(html.includes('src="/queue-ui/downloads.js"'));
  assert.ok(!fs.existsSync(path.join(WEB, 'queue-ui', 'mirror.js')), '旧 mirror.js 已删除');
  const nav = read('core/nav.js');
  const startTabs = /const START_TABS = \[([^\]]*)\]/.exec(nav)[1];
  assert.ok(startTabs.includes("'dl'"), 'START_TABS 包含 dl');
  const ws = read('css/05-workspace.css');
  assert.ok(!ws.includes('!' + 'important'));
  assert.ok(ws.includes('#tab-dl .dlh-grid'));
});
