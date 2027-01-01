'use strict';

/* 各页面空态/加载/错误态接入统一 MHUI.empty / MHUI.loading 的行为断言。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function sliceBlock(src, start) {
  let i = src.indexOf('{', start);
  assert.ok(i >= 0, '缺少 {');
  let depth = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  return src.slice(start, i);
}

function escStub(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function makeBase(extra) {
  const sandbox = Object.assign({
    console,
    document: {
      readyState: 'complete',
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    dotsHtml() { return '<span class="afdots mhspin" role="status" aria-label="加载中"></span>'; },
  }, extra || {});
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('icons.js'), sandbox, { filename: 'icons.js' });
  vm.runInContext(read('ui-empty.js'), sandbox, { filename: 'ui-empty.js' });
  return sandbox;
}

/* ---------------- 漫画库空态（lib-view.emptyHint） ---------------- */
function loadEmptyHint() {
  const src = read('lib-view.js');
  const a = src.indexOf('function emptyHint() {');
  const b = src.indexOf('/* ---------------- 归档书', a);
  assert.ok(a >= 0 && b > a, '找不到 emptyHint');
  const sandbox = makeBase({
    LIB: { books: [] },
    esc: escStub,
    __mhRootNeed: false,
    __mhRootPath: '',
    CLOUDRESTORE: { found: () => 0 },
  });
  vm.runInContext(src.slice(a, b) + '\nglobalThis.__emptyHint = emptyHint;', sandbox,
    { filename: 'lib-view.js#emptyHint' });
  return {
    sandbox,
    html() { return sandbox.__emptyHint(); },
  };
}

test('漫画库空态：分类空/未设主目录/默认拖放/云端引导均由 MHUI.empty 产出', () => {
  const h = loadEmptyHint();
  h.sandbox.LIB.books = [{ id: 'b1' }];
  let html = h.html();
  assert.ok(html.includes('class="mh-empty compact"'));
  assert.ok(html.includes('这个分类下没有书。'));

  h.sandbox.LIB.books = [];
  h.sandbox.__mhRootNeed = true;
  h.sandbox.__mhRootPath = 'D:/';
  html = h.html();
  assert.ok(html.includes('class="mh-empty librootwait"'));
  assert.ok(html.includes('data-state="empty"'));
  assert.ok(html.includes('还没有确定漫画主目录'));
  assert.ok(html.includes('<code>D:/</code>'));
  assert.ok(html.includes('data-lib-ask="1"'));

  h.sandbox.__mhRootNeed = false;
  html = h.html();
  assert.ok(html.includes('class="libdrop"'));
  assert.ok(html.includes('class="mh-empty re-drop"'));
  assert.ok(html.includes('拖动漫画至此'));
  assert.ok(html.includes('data-lib-drop="1"'));
  assert.ok(!html.includes('libcloudonboard'));

  h.sandbox.CLOUDRESTORE.found = () => 3;
  html = h.html();
  assert.ok(html.includes('libcloudonboard'));
  assert.ok(html.includes('云端有 3 本'));
  assert.ok(html.includes('class="mh-empty re-drop"'));
});

/* ---------------- 漫画库加载/超时错误（lib-controller.libWatchArm） ---------------- */
test('漫画库加载态与超时错误态接入统一组件并保留重试行为', () => {
  const src = read('lib-controller.js');
  const a = src.indexOf('function libWatchArm() {');
  assert.ok(a >= 0, '找不到 libWatchArm');
  const fnSrc = sliceBlock(src, a);
  const timers = {};
  const retryBtn = { onclick: null };
  const c = { children: [], innerHTML: '', querySelector() { return null; } };
  const loaded = [];
  const sandbox = makeBase({
    _libWatch: null, _libWatchSlow: null, _libDone: false,
    setTimeout(fn, ms) { timers[ms] = fn; return 1; },
    clearTimeout() {},
    get(id) { return id === 'libContent' ? c : (id === 'libWatchRetry' ? retryBtn : null); },
    LIB: { books: [] },
    BOOT: { libReady() {} },
    loadLibrary(force) { loaded.push(force); },
  });
  vm.runInContext('var _libWatch = null, _libWatchSlow = null, _libDone = false;\n'
    + fnSrc + '\nglobalThis.__libWatchArm = libWatchArm;', sandbox, { filename: 'lib-controller.js#libWatchArm' });

  sandbox.__libWatchArm();
  assert.equal(typeof timers[3000], 'function');
  assert.equal(typeof timers[25000], 'function');
  timers[3000]();
  assert.ok(c.innerHTML.includes('data-state="loading"'));
  assert.ok(c.innerHTML.includes('正在读漫画…'));

  c.innerHTML = '';
  timers[25000]();
  assert.ok(c.innerHTML.includes('data-state="error"'));
  assert.ok(c.innerHTML.includes('role="alert"'));
  assert.ok(c.innerHTML.includes('书架还没有回应'));
  assert.ok(c.innerHTML.includes('id="libWatchRetry"'));
  assert.equal(typeof retryBtn.onclick, 'function');
  retryBtn.onclick();
  assert.deepEqual(loaded, [true], '重试按钮仍走 loadLibrary(true)');
});

/* ---------------- 云端清单加载/错误/空态 ---------------- */
test('云端清单加载/错误/空态接入统一组件并保留重试属性', async () => {
  const sandbox = makeBase({
    PREF: { libView: 'thumb' },
    LIB: { cloudMode: true },
    _cloudData: null, _cloudBusy: false, _cloudLib: '',
    escText: escStub,
    escAttr: escStub,
    bindCloudOps() {},
    mustGet() { return null; },
    get() { return null; },
    SEG: { all() {} },
    ANIM: { listIn() {} },
    api: async () => { throw new Error('offline'); },
  });
  vm.runInContext(read('lib-view/cloud-list.js'), sandbox, { filename: 'cloud-list.js' });
  assert.ok(sandbox.cloudLoadingHtml().includes('data-state="loading"'));
  assert.ok(sandbox.cloudLoadingHtml().includes('正在读取云端清单…'));

  const box = { innerHTML: '' };
  await sandbox.renderCloudList(box, false);
  assert.ok(box.innerHTML.includes('data-state="error"'));
  assert.ok(box.innerHTML.includes('读取云端清单失败'));
  assert.ok(box.innerHTML.includes('offline'));
  assert.ok(box.innerHTML.includes('data-cloudop="retry"'));

  sandbox._cloudData = { stores: [], legacy: [] };
  sandbox.drawCloud(box);
  assert.ok(box.innerHTML.includes('class="mh-empty compact"'));
  assert.ok(box.innerHTML.includes('还没有配置云端库'));
  assert.ok(box.innerHTML.includes('请先到设置里添加。'));

  sandbox._cloudData = { stores: [{ key: 'r2', label: 'R2', state: 'ok', books: [] }], legacy: [] };
  sandbox.drawCloud(box);
  assert.ok(box.innerHTML.includes('云端库里还没有书。'));

  const err = sandbox.cloudStoreBlock({ key: 'r2', label: 'R2', state: 'error', error: 'boom' });
  assert.ok(err.includes('data-state="error"'));
  assert.ok(err.includes('data-cloudop="retry"'));
  assert.ok(err.includes('boom'));
  const emptyStore = sandbox.cloudStoreBlock({ key: 'r2', label: 'R2', state: 'ok', books: [] });
  assert.ok(emptyStore.includes('这个库里还没有书。'));
});

/* ---------------- 动画库扫描失败 / 空 / 筛选无结果 ---------------- */
test('动画库扫描失败接入统一错误态并保留重试按钮', () => {
  const src = read('anime.js');
  const a = src.indexOf('function fail(e) {');
  assert.ok(a >= 0, '找不到 fail');
  const sandbox = makeBase({ body: { innerHTML: '' }, sums: [] });
  sandbox.setSum = function (t, bad) { sandbox.sums.push([t, bad]); };
  sandbox.esc = escStub;
  vm.runInContext(sliceBlock(src, a) + '\nglobalThis.__fail = fail;', sandbox, { filename: 'anime.js#fail' });
  sandbox.__fail(new Error('网络 <坏>'));
  const html = sandbox.body.innerHTML;
  assert.ok(html.includes('data-state="error"'));
  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes('列不出动画'));
  assert.ok(html.includes('网络 &lt;坏&gt;'));
  assert.ok(html.includes('data-ani="scan"'));
  assert.deepEqual(sandbox.sums[0], ['读取失败', true]);
});

test('动画库空态与筛选无结果走 MHUI.empty，保留 pick/find/clearfilter 动作', () => {
  const src = read('anime/cards.js');
  const a = src.indexOf('function render() {');
  assert.ok(a >= 0, '找不到 cards.render');
  const state = { data: { series: [], scanning: false, indexed: 0 }, filter: '', visible: [] };
  const body = { innerHTML: '' };
  const calls = { sum: [], scan: 0, sync: 0 };
  const sandbox = makeBase({
    body,
    visibleSeries: () => state.visible,
    pruneSel() {},
    AC: {
      data: () => state.data,
      filter: () => state.filter,
      visibleSeries: () => state.visible,
      pruneSel() {},
      syncSwitches() {},
    },
    setSum(t, bad) { calls.sum.push([t, bad]); },
    paintScan() { calls.scan += 1; },
    syncSelUI() { calls.sync += 1; },
  });
  vm.runInContext(sliceBlock(src, a) + '\nglobalThis.__render = render;', sandbox, { filename: 'anime/cards.js#render' });

  sandbox.__render();
  assert.ok(body.innerHTML.includes('class="mh-empty"'));
  assert.ok(body.innerHTML.includes('还没有索引'));
  assert.ok(body.innerHTML.includes('data-ani="pick"'));
  assert.ok(body.innerHTML.includes('data-ani="find"'));
  assert.equal(calls.sync, 1);

  state.data = { series: [{}], scanning: false, indexed: 0 };
  state.filter = 'todo';
  state.visible = [];
  sandbox.__render();
  assert.ok(body.innerHTML.includes('class="mh-empty compact"'));
  assert.ok(body.innerHTML.includes('没有符合条件的番'));
  assert.ok(body.innerHTML.includes('没有未看完的番。'));
  assert.ok(body.innerHTML.includes('data-ani="clearfilter"'));
});

/* ---------------- 在线源首页 / 收藏 / 选择器 ---------------- */
test('在线源首页与收藏空态/加载态接入统一组件', () => {
  const sandbox = makeBase({
    ONLINE_UTILS: { esc0: escStub, flatChapters: () => [] },
    safeImgUrl: () => '',
    api() { return Promise.resolve({}); },
    post() { return Promise.resolve({}); },
    toast() {},
  });
  vm.runInContext(read('online-src/home.js'), sandbox, { filename: 'online-src/home.js' });
  const home = sandbox.MHONLINE_HOME({
    S: { loading: true, favOpen: false, histOpen: false },
    histList: () => [],
    curSourceOf: () => ({ name: '源' }),
    favHas: () => false,
    iconSvg: () => '',
    onlineImgThumbUrl: () => '',
  });
  assert.ok(home.histHtml().includes('class="mh-empty compact"'));
  assert.ok(home.histHtml().includes('还没有阅读记录'));
  assert.ok(home.mainHtml().includes('data-state="loading"'));
  assert.ok(home.mainHtml().includes('正在加载内容…'));
  home.O = null;
  // 关闭加载后走未选源空态
  const home2 = sandbox.MHONLINE_HOME({
    S: { loading: false, favOpen: false, histOpen: false, inst: null },
    histList: () => [],
    curSourceOf: () => ({ name: '源' }),
    favHas: () => false,
    iconSvg: () => '',
    onlineImgThumbUrl: () => '',
  });
  assert.ok(home2.mainHtml().includes('还没有选择在线源'));
  assert.ok(home2.gridHtml([]).includes('这里没有内容。'));

  sandbox.ONLINE_FAV = () => ({
    all: () => ({}), pull() {}, save() {}, key: (s, id) => s + ':' + id,
    has: () => false, count: () => 0, list: () => [], saveCover() {},
    inst: () => null, refreshCover() {}, fixAll() {}, toggle() {}, check() {},
  });
  vm.runInContext(read('online-src/fav.js'), sandbox, { filename: 'online-src/fav.js' });
  const fav = sandbox.MHONLINE_FAV({
    S: { favSel: {}, favAllSources: false },
    onlineImgThumbUrl: () => '',
    curSourceOf: () => ({ name: '源' }),
  });
  const favHtml = fav.favHtml();
  assert.ok(favHtml.includes('class="mh-empty compact"'));
  assert.ok(favHtml.includes('这个源还没有收藏'));
});

test('在线源选择器空态/加载/失败接入统一组件并保留去源库动作', () => {
  const sandbox = makeBase({
    MHONLINE_PICKER_TABS: null,
  });
  const O = {
    uiOrdered: (x) => x,
    esc0: escStub,
    uiRow: { def: '' },
    iconSvg: () => '',
    catLabel: (c) => c,
    metaForSource: () => ({ cat: 'main', catLabel: '主流', desc: '', rec: false }),
    S: { sources: [], repos: [] },
    PRESET_REPOS: [],
    RECOMMENDED_KEYS: [],
  };
  vm.runInContext(read('online-src/picker-tabs.js'), sandbox, { filename: 'online-src/picker-tabs.js' });
  const tabs = sandbox.MHONLINE_PICKER_TABS(O);
  const inst = tabs.installedHtml({ del: {}, q: '', cat: 'all', manage: false });
  assert.ok(inst.includes('class="mh-empty compact"'));
  assert.ok(inst.includes('还没有已装源'));
  assert.ok(inst.includes('data-go-tab="store"'));

  const baseSt = {
    repo: null, repoQ: '', seedItems: [], seedQ: '', seedCat: 'rec',
    seedBusy: true, seedErr: '', installing: {}, repos: [], q: '', del: {},
  };
  const loading = tabs.storeHtml(Object.assign({}, baseSt));
  assert.ok(loading.includes('data-state="loading"'));
  assert.ok(loading.includes('正在读取内置源库…'));

  const failed = tabs.storeHtml(Object.assign({}, baseSt, { seedBusy: false, seedErr: 'boom' }));
  assert.ok(failed.includes('data-state="error"'));
  assert.ok(failed.includes('读取失败'));
  assert.ok(failed.includes('boom'));

  const none = tabs.storeHtml(Object.assign({}, baseSt, {
    seedBusy: false, seedItems: [{ key: 'x', installed: false }],
  }));
  assert.ok(none.includes('这个分类下没有匹配的源。'));
});
