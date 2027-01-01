'use strict';
/* FX10 · 搜索状态保持回归（R2-4 + R2-6），全部用真实模块 vm 加载 + 行为断言：
   ① 结果页把搜索框删空不触发 showHome、保留结果页外壳（TOPIC 仍 result）；
   ② 返回/重绘 paintResults() 保留用户已选筛选值；
   ③ 旧筛选在新结果里不存在时回退 'all'；
   ④ 真正拿到新搜索结果 render() 仍重置筛选为默认。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* ---------------- finder/search.js：删空输入不清页 ---------------- */
function makeEl(tag) {
  const listeners = {};
  return {
    tagName: tag || 'DIV', className: '', innerHTML: '', hidden: false, value: '',
    disabled: false,
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, ev) { (listeners[t] || []).forEach((fn) => fn(ev || { type: t, target: this })); },
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {}, blur() {},
  };
}

function makeSearch() {
  const counters = { showHome: 0 };
  const input = makeEl('INPUT');
  const S = {
    TOPIC: 'result', AFMODE: 'dl', SEARCH_Q: '水星', RES_Q: '水星',
    rows: [{ title: '水星领航员 1080p' }], HAS_RESULT: true,
    VIEW: { mode: 'search', mod: '' }, OS_GEN: 0, BACKFROM: null, OS_QUIET: 0,
    PREV_TOPIC: null, TOPIC_STASH: null,
  };
  const C = {
    S, esc: (s) => String(s), escAttr: (s) => String(s),
    post: () => Promise.resolve({}), api: undefined, toast: { clear() {} },
    input, goBtn: { disabled: false },
    listEl: makeEl(), filtersEl: makeEl(), cntEl: makeEl(),
    errBox: { hidden: false, innerHTML: '' }, afsubEl: makeEl(), worksEl: makeEl(),
    pageBar: makeEl(), modesEl: null, osBtn: makeEl(), sels: {},
    wrap: { querySelector() { return null; }, classList: { add() {}, remove() {} }, addEventListener() {} },
    siteBox: null, backHomeBtn: null, onsrcByName() {},
    results: { render() {}, showResultShell() {}, paintResults() {}, gotoPage() {}, setWork() {}, setFilter() {} },
    topic: { say() {}, stashTopicView() {}, afPageIn() {}, restoreTopicView() { return true; } },
    home: { showHome() { counters.showHome++; }, dispose() {}, repaint() {}, restoreTopicView() { return true; } },
    setLast() {}, afHeadForResult() {},
    suggest: { hide() {}, suppress() {} },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    setTimeout() { return 0; }, clearTimeout() {}, dotsHtml() { return ''; },
    document: { body: { classList: { contains() { return false; } } } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('finder/search.js'), sandbox, { filename: 'search.js' });
  const mod = sandbox.window.MHFINDER_SEARCH(C);
  mod.bindEvents();
  return { counters, input, S, C };
}

test('① 结果页删空搜索框不触发 showHome，保留结果页外壳并保持输入/状态一致', () => {
  const fx = makeSearch();
  assert.equal(fx.S.TOPIC, 'result', '前置：结果页');
  fx.input.value = '';
  fx.input.dispatch('input', { type: 'input', target: fx.input });
  assert.equal(fx.counters.showHome, 0, '删空不得调用 home.showHome');
  assert.equal(fx.S.TOPIC, 'result', '删空后仍停留在结果页外壳');
  assert.equal(fx.S.rows.length, 0, '旧结果缓存已清，避免残留误导');
  assert.equal(fx.S.HAS_RESULT, false, 'HAS_RESULT 同步清掉');
  assert.equal(fx.S.SEARCH_Q, '', 'SEARCH_Q 与空输入一致');
  assert.equal(fx.S.RES_Q, '', 'RES_Q 与空输入一致');
  assert.equal(fx.C.filtersEl.hidden, true, '筛选条收起');
});

test('①-b 非空输入不改动结果，也不触发 showHome', () => {
  const fx = makeSearch();
  const before = fx.S.rows.length;
  fx.input.value = '水星';
  fx.input.dispatch('input', { type: 'input', target: fx.input });
  assert.equal(fx.counters.showHome, 0, '输入中不得弹回发现页');
  assert.equal(fx.S.rows.length, before, '输入中不清结果');
  assert.equal(fx.S.TOPIC, 'result', '输入中仍在结果页');
});

/* ---------------- finder/results.js：筛选保留 / 回退 / 重搜重置 ---------------- */
function makeSel() { return { innerHTML: '', value: 'all' }; }

function makeResults() {
  const S = {
    TOPIC: 'result', AFMODE: 'dl', SEARCH_Q: '水星', RES_Q: '水星', rows: [], HAS_RESULT: false,
  };
  const sels = { type: makeSel(), res: makeSel(), src: makeSel(), group: makeSel() };
  const C = {
    S, esc: (s) => String(s), escAttr: (s) => String(s),
    post: () => Promise.resolve({}), toast() {},
    listEl: { hidden: false, innerHTML: '' }, filtersEl: { hidden: true },
    cntEl: { textContent: '' }, errBox: { hidden: true, innerHTML: '', querySelector() { return null; } },
    afsubEl: { hidden: true }, worksEl: { hidden: true, innerHTML: '' },
    pageBar: { hidden: true, innerHTML: '' }, sels,
    topic: { say() {}, afPageIn() {} },
    search: { doSearch() {} },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    setTimeout() { return 0; }, clearTimeout() {},
    fmtBytes(n) { return String(n); },
    ICON: { svg() { return ''; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('finder/results.js'), sandbox, { filename: 'results.js' });
  const mod = sandbox.window.MHFINDER_RESULTS(C);
  return { S, sels, C, mod };
}

const ROWS_A = [
  { title: '水星领航员 1080p ACG', src: 'acgnx', group: '字幕组A', size: 100, seeders: 10, pub: '2021' },
  { title: '水星领航员 2160p', src: 'dmhy', group: '字幕组B', size: 200, seeders: 5, pub: '2022' },
];

test('② 返回/重绘 paintResults() 保留用户已选筛选', () => {
  const fx = makeResults();
  fx.mod.render({ items: ROWS_A });
  assert.equal(fx.sels.type.value, 'main', '新搜索默认本作');
  assert.equal(fx.sels.res.value, 'all', '新搜索其余默认 all');

  fx.mod.setFilter('res', '1080p');
  fx.mod.setFilter('group', '字幕组A');
  fx.mod.setFilter('src', 'acgnx');

  /* 模拟从「在线看」退出返回结果页：paintResults 重绘，不得重置筛选。 */
  fx.mod.paintResults();
  assert.equal(fx.sels.res.value, '1080p', '重绘保留分辨率筛选');
  assert.equal(fx.sels.group.value, '字幕组A', '重绘保留字幕组筛选');
  assert.equal(fx.sels.src.value, 'acgnx', '重绘保留来源筛选');
  assert.equal(fx.sels.type.value, 'main', '重绘保留类型筛选');
});

test('③ 旧筛选在新结果里不存在时回退 all', () => {
  const fx = makeResults();
  fx.mod.render({ items: ROWS_A });
  fx.mod.setFilter('res', '1080p');
  fx.mod.setFilter('group', '字幕组A');
  fx.mod.setFilter('src', 'acgnx');

  /* 结果集换成完全不含旧值的另一批，再重绘：失效值必须回退 all。 */
  fx.S.rows = [
    { title: '水星领航员 720p', src: 'comicat', group: '字幕组C', size: 50, seeders: 1, pub: '2023' },
  ];
  fx.S.HAS_RESULT = true;
  fx.mod.paintResults();
  assert.equal(fx.sels.res.value, 'all', '不存在的分辨率回退 all');
  assert.equal(fx.sels.group.value, 'all', '不存在的字幕组回退 all');
  assert.equal(fx.sels.src.value, 'all', '不存在的来源回退 all');
});

test('④ 真正拿到新搜索结果 render() 仍重置筛选为默认', () => {
  const fx = makeResults();
  fx.mod.render({ items: ROWS_A });
  fx.mod.setFilter('res', '2160p');
  fx.mod.setFilter('group', '字幕组B');

  /* 新一次搜索：render() 拿到新结果，四个筛选回到默认。 */
  fx.mod.render({ items: [
    { title: '水星领航员 720p', src: 'dmhy', group: '字幕组D', size: 50, seeders: 1, pub: '2023' },
  ] });
  assert.equal(fx.sels.res.value, 'all', '重搜后分辨率回到 all');
  assert.equal(fx.sels.group.value, 'all', '重搜后字幕组回到 all');
  assert.equal(fx.sels.src.value, 'all', '重搜后来源回到 all');
  assert.equal(fx.sels.type.value, 'main', '重搜后类型回到默认本作');
});
