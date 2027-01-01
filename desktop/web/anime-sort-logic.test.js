'use strict';
/* 动画库排序语义与偏好恢复行为测试：
   1) 5 个排序字段（recent/name/count/score/year）升降方向；
   2) score/year 缺失值沉底、同值按 recent 降序兜底；
   3) visibleSeries 先筛选再排序；
   4) localStorage 旧 aniSort 非法值回退 recent、方向回退字段自然默认。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '找不到函数 ' + name);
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

function loadCards() {
  const state = { sort: 'recent', dir: undefined, filter: '', series: [] };
  const AC = {
    body: { querySelector() { return null; }, querySelectorAll() { return []; }, children: [] },
    sum: null,
    SELSET: {},
    data() { return { series: state.series, seen: {} }; },
    sort() { return state.sort; },
    filter() { return state.filter; },
    isDone(s) { return !!(s && s.done); },
    completionInfo(s) { return { done: !!(s && s.done) }; },
    getOnlineWatch() { return null; },
    labelOf() { return '第 1 集'; },
    iconText(name, label) { return label; },
  };
  AC.sortDir = function () { return state.dir; };
  const sandbox = {
    window: null,
    document: { getElementById() { return null; }, querySelectorAll() { return []; } },
    console, Math, Number, String, Object, Array, JSON, Date,
    setTimeout() { return 0; }, clearTimeout() {},
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    fmtBytes: (n) => Number(n || 0) + ' B',
    mhAnimeCoverSrc: (u, w) => String(u || '') + (w ? '?w=' + w : ''),
    safeImgUrl: (u) => String(u || ''),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(path.join('anime', 'cards.js')), sandbox, { filename: 'anime/cards.js' });
  const C = sandbox.MHANIME_CARDS(AC);
  return {
    state, AC, C,
    order(sort, dir, list) {
      state.sort = sort;
      state.dir = dir;
      return C.sortSeries(list || state.series).map((s) => s.dir);
    },
  };
}

const SERIES = [
  { dir: 'a', name: 'B', latest: 100, count: 1, score: 6.5, year: 2020, done: false },
  { dir: 'b', name: 'A', latest: 300, count: 3, score: 8.0, year: 2022, done: true },
  { dir: 'c', name: 'C', latest: 200, count: 2, score: 0, year: 0, done: false },
  { dir: 'd', name: 'D', latest: 50, count: 0, done: true },
  { dir: 'e', name: 'E', latest: 0, count: 0, score: 0, year: 0, done: false },
];

test('排序 5 项比较器：recent/count/score/year 默认降序、name 默认升序，方向可反转', () => {
  const env = loadCards();
  env.state.series = SERIES;

  assert.deepEqual(env.order('recent', 'desc'), ['b', 'c', 'a', 'd', 'e'], '最近降序');
  assert.deepEqual(env.order('recent', 'asc'), ['d', 'a', 'c', 'b', 'e'], '最近升序，latest 缺失沉底');

  assert.deepEqual(env.order('count', 'desc'), ['b', 'c', 'a', 'd', 'e'], '集数降序');
  assert.deepEqual(env.order('count', 'asc'), ['a', 'c', 'b', 'd', 'e'], '集数升序，0 集沉底');

  assert.deepEqual(env.order('score', 'desc'), ['b', 'a', 'c', 'd', 'e'], '评分降序，缺失沉底（同缺失按 recent）');
  assert.deepEqual(env.order('score', 'asc'), ['a', 'b', 'c', 'd', 'e'], '评分升序，缺失仍沉底');

  assert.deepEqual(env.order('year', 'desc'), ['b', 'a', 'c', 'd', 'e'], '年份降序，缺失沉底');
  assert.deepEqual(env.order('year', 'asc'), ['a', 'b', 'c', 'd', 'e'], '年份升序，缺失仍沉底');

  assert.deepEqual(env.order('name', 'asc'), ['b', 'a', 'c', 'd', 'e'], '名称升序');
  assert.deepEqual(env.order('name', 'desc'), ['e', 'd', 'c', 'a', 'b'], '名称降序');

  /* 没有 sortDir 真源时按字段自然默认（兼容旧调用） */
  env.state.dir = undefined;
  delete env.AC.sortDir;
  assert.deepEqual(env.order('name'), ['b', 'a', 'c', 'd', 'e'], '名称无方向真源时默认升序');
  assert.deepEqual(env.order('recent'), ['b', 'c', 'a', 'd', 'e'], '最近无方向真源时默认降序');
  assert.deepEqual(env.order('bogus', 'desc'), ['b', 'c', 'a', 'd', 'e'], '非法字段回退最近');
});

test('同值按 recent 降序兜底稳定排序', () => {
  const env = loadCards();
  const list = [
    { dir: 'x', name: 'X', latest: 10, count: 1, score: 7, year: 2020 },
    { dir: 'y', name: 'Y', latest: 30, count: 1, score: 7, year: 2020 },
    { dir: 'z', name: 'Z', latest: 20, count: 1, score: 7, year: 2020 },
  ];
  env.state.series = list;
  assert.deepEqual(env.order('score', 'asc'), ['y', 'z', 'x'], '评分相同：按 recent 降序');
  assert.deepEqual(env.order('year', 'desc'), ['y', 'z', 'x'], '年份相同：按 recent 降序');
});

test('visibleSeries 先筛选 todo/done 再按当前排序输出', () => {
  const env = loadCards();
  env.state.series = SERIES;
  env.AC.filter = () => 'todo';
  env.state.sort = 'score';
  env.state.dir = 'desc';
  const todo = env.C.visibleSeries ? env.C.visibleSeries().map((s) => s.dir) : null;
  /* cards.js 通过 AC.filter 取筛选态（上方 AC.filter 覆盖） */
  assert.deepEqual(todo, ['a', 'c', 'e'], '未看完：有评分在前、缺失沉底，已看完的 b/d 被过滤');
});

test('旧 aniSort 非法值回退 recent，aniSortDir 非法回退字段自然默认', () => {
  const src = read('anime.js');
  const fns = ['naturalSortDir', 'normSort', 'normSortDir', 'initPrefs'].map((n) => extractFunction(src, n)).join('\n');

  function bootPrefs(store) {
    const ls = Object.assign({}, store);
    const sandbox = {
      localStorage: {
        getItem(k) { return Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null; },
        setItem(k, v) { ls[k] = String(v); },
      },
    };
    vm.runInNewContext(
      'var VIEW = "thumb", SORT = "recent", SORTDIR = "desc", FILTER = "";\n'
      + fns + '\ninitPrefs();\n'
      + 'globalThis.out = { VIEW: VIEW, SORT: SORT, SORTDIR: SORTDIR, FILTER: FILTER };',
      sandbox
    );
    return {
      VIEW: sandbox.out.VIEW, SORT: sandbox.out.SORT,
      SORTDIR: sandbox.out.SORTDIR, FILTER: sandbox.out.FILTER,
    };
  }

  assert.deepEqual(bootPrefs({ aniSort: 'bogus', aniSortDir: 'oops', aniFilter: 'wat', aniView: 'x' }),
    { VIEW: 'thumb', SORT: 'recent', SORTDIR: 'desc', FILTER: '' }, '非法旧值全部回退默认');
  assert.deepEqual(bootPrefs({ aniSort: 'name', aniSortDir: '', aniFilter: 'todo', aniView: 'card' }),
    { VIEW: 'card', SORT: 'name', SORTDIR: 'asc', FILTER: 'todo' }, '名称缺方向时自然升序 + 过滤/视图恢复');
  assert.deepEqual(bootPrefs({ aniSort: 'score', aniSortDir: 'asc' }),
    { VIEW: 'thumb', SORT: 'score', SORTDIR: 'asc', FILTER: '' }, '持久化的方向恢复');
  assert.deepEqual(bootPrefs({ aniSort: 'year', aniSortDir: 'bogus' }),
    { VIEW: 'thumb', SORT: 'year', SORTDIR: 'desc', FILTER: '' }, '年份缺方向回退降序');
});
