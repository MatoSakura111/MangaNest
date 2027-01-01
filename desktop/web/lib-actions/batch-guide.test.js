'use strict';

/* 「更多」抽屉选书模式：queue/movestore 走同一套 RECATGUIDE 引导，
   上传区不再有「重新传送失败文件」行；继续按选中书执行，取消清理状态。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeDoc() {
  const els = {};
  function node(id) {
    return {
      id: id || '',
      hidden: false,
      disabled: false,
      textContent: '',
      _html: '',
      onclick: null,
      attrs: {},
      dataset: {},
      classList: {
        add() {}, remove() {}, contains() { return false; },
        toggle() { return false; },
      },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      click() { if (typeof this.onclick === 'function') this.onclick(); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
      contains() { return false; },
    };
  }
  const guide = node('recatGuide');
  guide.hidden = true;
  Object.defineProperty(guide, 'innerHTML', {
    get() { return this._html || ''; },
    set(v) {
      this._html = String(v);
      ['recatGuideHint', 'recatGuideGo', 'recatGuideX', 'recatGuideN'].forEach((id) => {
        const c = node(id);
        if (id === 'recatGuideGo') c.disabled = true;
        els[id] = c;
      });
    },
  });
  els.recatGuide = guide;
  const body = node('body');
  const doc = {
    els,
    node,
    getElementById(id) {
      if (id === 'recatGuide') return guide;
      if (!els[id]) els[id] = node(id);
      return els[id];
    },
    createElement: () => node(''),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    body,
    documentElement: node('html'),
    hidden: false,
  };
  return doc;
}

function makeSel() {
  const state = { books: [], cleared: 0, clears: [] };
  const sel = {
    get size() { return state.books.length; },
    selectedBooks() { return state.books.slice(); },
    clear() { state.cleared++; state.clears.push(state.books.slice()); state.books = []; },
    _state: state,
  };
  return sel;
}

function loadBatch(extra) {
  const doc = makeDoc();
  const calls = { posts: [], toasts: [], gotoTab: [], callDep: [], timers: [] };
  const sel = makeSel();
  const window = {
    addEventListener: () => {},
    ensureQueuePolling: () => {},
    MHDLPAGE: { open: () => {} },
  };
  const runStore = extra.RUNSTORE || {
    defaultKey: () => 'storeA',
    key: () => 'storeA',
    load: () => Promise.resolve(),
    stores: () => [{ key: 'storeA', label: 'A' }, { key: 'storeB', label: 'B' }],
    pick: () => Promise.resolve({ key: 'storeB', label: 'B' }),
  };
  window.RUNSTORE = runStore;
  const sandbox = {
    window,
    document: doc,
    console,
    Promise,
    Math,
    JSON,
    Date,
    Array,
    Object,
    String,
    Number,
    Set,
    Map,
    Symbol,
    RUNSTORE: runStore,
    SEL: sel,
    LIB: extra.LIB || { cloudMode: false, visible: () => [{ id: 'b1' }] },
    gotoTab: (name, opts) => { calls.gotoTab.push({ name, opts }); },
    post: (url, body) => {
      calls.posts.push({ url, body });
      return Promise.resolve(url === '/api/queue/add' ? { added: 1 } : { ok: true, added: 1 });
    },
    toast: (msg) => { calls.toasts.push(String(msg)); },
    callDep: (name) => { calls.callDep.push(name); return Promise.resolve(); },
    pollQueue: () => {},
    setTimeout: (fn, ms) => { calls.timers.push(ms); return 0; },
    clearTimeout: () => {},
    ask: extra.ask || (() => Promise.resolve(true)),
    libMeta: (b) => ({ path: b && b.path, container: false }),
    libComplete: () => false,
    loadLibrary: () => {},
    mhRecategorize: () => { calls.calls = calls.calls || []; calls.calls.push('mhRecategorize'); },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('lib-actions/batch.js'), sandbox, { filename: 'batch.js' });
  return { sandbox, doc, calls, sel, runStore };
}

function loadMenu() {
  const doc = makeDoc();
  const calls = { panes: [], closes: 0, batch: [] };
  const window = { addEventListener: () => {}, ICON: { svg: () => '' } };
  window.ICON = { svg: () => '' };
  const sandbox = {
    window,
    document: doc,
    console,
    Promise,
    Math,
    JSON,
    Date,
    Array,
    Object,
    String,
    Number,
    Set,
    Map,
    ACTIONS: [],
    MHCFG: { get: () => Promise.resolve({ config: {} }) },
    ICON: window.ICON,
    api: () => Promise.resolve({}),
    post: () => Promise.resolve({}),
    toast: () => {},
    escText: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    libMeta: () => ({}),
  };
  vm.createContext(sandbox);
  vm.runInContext(read('lib-actions/menu.js'), sandbox, { filename: 'menu.js' });
  sandbox.PANEL = {
    open: (name, opts) => { calls.panes.push({ name, opts }); },
    close: () => { calls.closes++; },
  };
  sandbox.SEL = { size: 0 };
  sandbox.BATCH = {
    batchQueue: () => { calls.batch.push('queue'); },
    batchMoveStore: () => { calls.batch.push('movestore'); },
    batchRecat: () => { calls.batch.push('recat'); },
  };
  return { sandbox, doc, calls };
}

test('更多菜单：上传区不再有「重新传送失败文件」行，queue/movestore 转交 BATCH', () => {
  const { sandbox, calls } = loadMenu();
  sandbox.openLibMore();
  assert.equal(calls.panes.length, 1);
  assert.equal(calls.panes[0].name, 'libmore');
  const html = calls.panes[0].opts.html;
  assert.ok(!html.includes('data-a="retry"'), '菜单不应再有 retry 行');
  assert.ok(!html.includes('重新传送失败文件'), '菜单不应再有重传失败文件文案');
  assert.match(html, /data-a="queue"/);
  assert.match(html, /选择漫画加入队列/);
  assert.match(html, /data-a="movestore"/);
  assert.match(html, /选择漫画转移仓库/);

  const queueBtn = { dataset: { a: 'queue' } };
  const moveBtn = { dataset: { a: 'movestore' } };
  const host = { querySelectorAll: (sel) => (sel === '[data-a]' ? [queueBtn, moveBtn] : []) };
  calls.panes[0].opts.onMount(host);
  assert.equal(typeof queueBtn.onclick, 'function');
  assert.equal(typeof moveBtn.onclick, 'function');
  queueBtn.onclick();
  moveBtn.onclick();
  assert.deepEqual(calls.batch, ['queue', 'movestore']);
  assert.equal(calls.closes, 2, '每次点击都应先收起抽屉');
});

test('加入队列：空选进入选书引导（退出云端+回书库+动态标题），继续执行入队并清选', async () => {
  const { sandbox, doc, calls, sel } = loadBatch({});
  sandbox.LIB.cloudMode = true;
  doc.els.libCloudTab = doc.node('libCloudTab');
  doc.els.libCloudTab.onclick = () => { calls.cloudClick = (calls.cloudClick || 0) + 1; };

  sandbox.BATCH.batchQueue();
  const guide = doc.els.recatGuide;
  assert.equal(guide.hidden, false, '应显示选书引导条');
  assert.match(guide.innerHTML, /<b>选书加入队列<\/b>/);
  assert.match(guide.innerHTML, /点封面勾选/);
  assert.match(guide.innerHTML, /选好后点「继续」/);
  assert.equal(calls.cloudClick, 1, '云端列表应先点 #libCloudTab 退出');
  assert.equal(calls.gotoTab.length, 1);
  assert.equal(calls.gotoTab[0].name, 'lib');
  assert.equal(doc.els.recatGuideGo.disabled, true, '空选时继续按钮置灰');
  assert.equal(calls.posts.length, 0, '进入引导不应发请求');

  sel._state.books = [{ id: 'b1', path: 'D:/books/a' }];
  sandbox.RECATGUIDE.sync();
  assert.equal(doc.els.recatGuideGo.disabled, false);
  assert.equal(doc.els.recatGuideN.textContent, '1');

  await doc.els.recatGuideGo.onclick();
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.posts[0].url, '/api/queue/add');
  assert.equal(calls.posts[0].body.store, 'storeA');
  assert.deepEqual(Array.from(calls.posts[0].body.paths), ['D:/books/a']);
  assert.deepEqual(calls.callDep, ['queueStartRun']);
  assert.equal(guide.hidden, true, '继续后应收起引导条');
  assert.equal(sel._state.cleared, 1, '入队成功后清选');
});

test('加入队列：未选书点继续不执行且保留原有提示', async () => {
  const { sandbox, doc, calls, sel } = loadBatch({});
  sandbox.BATCH.batchQueue();
  assert.equal(doc.els.recatGuide.hidden, false);
  await doc.els.recatGuideGo.onclick();
  assert.equal(calls.posts.length, 0, '空选继续不得发请求');
  assert.ok(calls.toasts.some((m) => m.includes('无法加入队列')), '空选应沿原有提示');
  assert.equal(sel._state.cleared, 0, '空选继续不应清选');
  assert.equal(doc.els.recatGuide.hidden, false, '引导条保留等待选书');
});

test('加入队列：已有选中项按更改分类语义直接执行、不显示引导', async () => {
  const { sandbox, doc, calls, sel } = loadBatch({});
  sel._state.books = [{ id: 'b2', path: 'D:/books/b' }];
  await sandbox.BATCH.batchQueue();
  assert.equal(doc.els.recatGuide.hidden, true, '已有选中项不进入引导');
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.posts[0].url, '/api/queue/add');
  assert.equal(calls.gotoTab.length, 0);
});

test('转移仓库：空选进入选书引导（动态标题），继续走选库+确认+move_store', async () => {
  const picked = [];
  const runStore = {
    defaultKey: () => 'storeA',
    key: () => 'storeA',
    load: () => Promise.resolve(),
    stores: () => [{ key: 'storeA', label: 'A' }, { key: 'storeB', label: 'B' }],
    pick: (opts) => { picked.push(opts); return Promise.resolve({ key: 'storeB', label: 'B' }); },
  };
  const { sandbox, doc, calls, sel } = loadBatch({ RUNSTORE: runStore });
  await sandbox.BATCH.batchMoveStore();
  const guide = doc.els.recatGuide;
  assert.equal(guide.hidden, false);
  assert.match(guide.innerHTML, /<b>选书转移仓库<\/b>/);
  assert.match(guide.innerHTML, /点封面勾选/);
  assert.match(guide.innerHTML, /选好后点「继续」/);
  assert.equal(calls.posts.length, 0);

  sel._state.books = [{ id: 'book-9' }];
  sandbox.RECATGUIDE.sync();
  assert.equal(doc.els.recatGuideGo.disabled, false);
  await doc.els.recatGuideGo.onclick();
  assert.equal(picked.length, 1);
  assert.equal(picked[0].title, '转移到哪个仓库');
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.posts[0].url, '/api/library/move_store');
  assert.deepEqual(Array.from(calls.posts[0].body.ids), ['book-9']);
  assert.equal(calls.posts[0].body.to, 'storeB');
  assert.deepEqual(calls.callDep, ['queueStartRun']);
  assert.equal(guide.hidden, true);
  assert.equal(sel._state.cleared, 1);
});

test('选书引导：点取消隐藏引导条并清空选书状态（仍在书库页）', () => {
  const { sandbox, doc, calls, sel } = loadBatch({});
  sandbox.BATCH.batchQueue();
  const guide = doc.els.recatGuide;
  sel._state.books = [{ id: 'b3' }];
  sandbox.RECATGUIDE.sync();
  doc.els.recatGuideX.onclick();
  assert.equal(guide.hidden, true, '取消应隐藏引导条');
  assert.equal(guide.innerHTML, '', '取消应清理引导条内容');
  assert.equal(sel._state.cleared, 1, '取消应清选书状态');
  assert.equal(sel.size, 0);
  assert.ok(calls.gotoTab.some((g) => g.name === 'lib'), '应已回到书库页');
});
