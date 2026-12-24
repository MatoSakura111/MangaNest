'use strict';
/* 启动配置读取 / 移出书架 / 补齐阅读页弹窗 的真函数回归测试（不是只做语法检查）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function fakeEl(id) {
  return {
    id: id, value: '', textContent: '', placeholder: '', checked: false,
    hidden: false, disabled: false, style: {},
    closest() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; },
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}

test('loadConfig 跑完全程不抛 saved is not defined（含无 State 节点的密钥字段）', async () => {
  const els = {};
  const chanCalls = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, String, Number, Array, Object,
    window: {},
    document: { getElementById(id) { return els[id] || null; }, addEventListener() {} },
    FIELDS: ['mangaRoot', 'archiveMode', 'readingPref', 'startTab'],
    SECRETS: ['telegraphToken', 'tgBotToken'],
    $: (id) => els[id] || null,
    renderCtxPick() {}, renderAniCtxPick() {}, syncMangaSrcNote() {}, syncAnimeSrcNote() {},
    cacheRootNote() {}, PREF: { load() {} }, syncLibViewUI() {},
    mangaSrcList() { return []; }, animeSrcList() { return []; },
    chanDirty: false, chanLoad: async () => { chanCalls.push(1); },
    RUNSTORE: { load() {} },
    api: async (p) => {
      if (p === '/api/paths/defaults') return {};
      throw new Error('unexpected api ' + p);
    },
  };
  // telegraphToken 有 State 节点且有值；tgBotToken 故意没有 tgBotTokenState 节点（原 bug 触发点）
  ['telegraphToken', 'tgBotToken', 'mangaRoot', 'archiveMode', 'readingPref', 'startTab', 'verifyUploads'].forEach((id) => { els[id] = fakeEl(id); });
  els.telegraphTokenState = fakeEl('telegraphTokenState');
  sandbox.window = sandbox;
  sandbox.MHCFG = {
    get: async () => ({ config: { telegraphToken: 'tok123', tgBotToken: 'bot456', mangaRoot: 'F:/manga' } }),
  };
  vm.createContext(sandbox);
  vm.runInContext(read('ui-settings.js'), sandbox);
  await vm.runInContext('loadConfig()', sandbox);
  assert.equal(els.telegraphTokenState.textContent.includes('tok123'), true);
  assert.equal(els.tgBotToken.placeholder, '留空 = 不改动', '无 State 节点时 placeholder 也要读到 saved');
  assert.equal(els.mangaRoot.value, 'F:/manga');
  assert.equal(chanCalls.length, 1, 'loadConfig 后半段 chanLoad 必须执行到');
});

test('「移出书架」对已上传的书只写隐藏名单、绝不调 /api/library/delete', async () => {
  const posted = [];
  const hiddenAdded = [];
  const undoItems = [];
  const libRef = { books: [] };
  const sandbox = {
    console, Promise, Array, Object, String, Number, JSON, setTimeout, clearTimeout,
    window: {}, document: {},
    libMeta: (b) => b,
    SEL: { clear() {} },
    loadLibrary: () => {},
    toast: () => {},
    post: async (url, body) => { posted.push({ url, body }); return { ok: true }; },
    PANEL: {
      close() {},
      open(name, opts) {
        const btns = ['out', 'both'].map((d) => ({ dataset: { d }, disabled: d === 'both' }));
        const host = { querySelectorAll(sel) { return sel === '[data-d]' ? btns : []; } };
        opts.onMount(host);
        btns[0].onclick();
        sandbox.__btnDone = true;
      },
    },
    MHIDDEN: {
      _keys: [],
      has(p) { return this._keys.includes(String(p).toLowerCase()); },
      async add(ps) {
        ps.forEach((p) => { hiddenAdded.push(p); const k = String(p).toLowerCase(); if (!this._keys.includes(k)) this._keys.push(k); });
      },
      async forget(ps) { this._keys = this._keys.filter((k) => !ps.some((p) => String(p).toLowerCase() === k)); },
    },
    MHUNDO: { push(item) { undoItems.push(item); } },
    LIB: { byPath: () => null },
    bridge: null,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const src = read('lib-actions/manage.js');
  const start = src.indexOf('var _libDelBusy');
  const end = src.indexOf('/* ============================ 回收站');
  assert.ok(start > 0 && end > start, 'libDeleteFlow 代码块定位');
  vm.runInContext(src.slice(start, end), sandbox);
  const book = { id: 9988, path: 'F:/2077/manga/Screenshots', folder: 'F:/2077/manga', diskOnly: false, title: 'Screenshots' };
  libRef.books.push(book);
  vm.runInContext(`libDeleteFlow([${JSON.stringify(book)}])`, sandbox);
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(posted.filter((x) => x.url === '/api/library/delete'), [], '不许再删上传账本');
  assert.deepEqual(hiddenAdded, ['F:/2077/manga/Screenshots'], '必须写进 hiddenBooks 忽略名单');
  assert.equal(undoItems.length, 1, '移出书架应提供撤销');
  await undoItems[0].undo();
  assert.equal(sandbox.MHIDDEN._keys.length, 0, '撤销后忽略名单恢复');
});

test('补齐阅读页弹窗能看清是哪本书（书名 + 张数 + 库 + 位置，不是裸 cloud:/ 数字串）', async () => {
  let asked = '';
  const posted = [];
  const books = [
    {
      path: 'F:/2077/manga/Screenshots', title: 'Screenshots', totalImages: 228, storeLabel: 'Telegram',
      full: true, url: '', pages: [],
    },
    {
      path: 'cloud:/main/99999999999999', title: '', totalImages: 30, storeLabel: 'R2',
      cloudOnly: true, full: true, url: '', pages: [],
    },
  ];
  const sandbox = {
    console, Promise, Array, Object, String, Number, JSON, setTimeout, clearTimeout, setInterval, clearInterval,
    window: {}, missingBooks: () => books,
    ask: async (msg) => { asked = msg; return false; },
    toast: () => {},
    post: async (u, b) => { posted.push({ u, b }); return {}; },
  };
  vm.createContext(sandbox);
  const src = read('lib-controller/library.js');
  const s1 = src.indexOf('function genMissingBookInfo');
  const s2 = src.indexOf('/** 有界轮询', s1);
  assert.ok(s1 > 0 && s2 > s1, 'genMissing 代码块定位');
  vm.runInContext(src.slice(s1, s2), sandbox);
  await vm.runInContext('genMissing()', sandbox);
  assert.ok(asked.includes('Screenshots'), asked);
  assert.ok(asked.includes('228 张'), asked);
  assert.ok(asked.includes('F:/2077/manga/Screenshots'), asked);
  assert.ok(asked.includes('云端记录（本地已不在盘上）'), asked);
  assert.ok(!/^\d+\. cloud:/m.test(asked), '标题位不能是裸 cloud:/ 路径：\n' + asked);
  assert.equal(posted.length, 0, '取消时不发请求');
});
