'use strict';

/* 动画库选择作用域契约（与漫画库 LIB.visible()/SEL 同口径）：
   1) 筛选后「全选」只选当前可见项，隐藏项不进入 SELSET；再点一次只取消可见全选；
   2) 排序后 Shift 连选按可见有序列表（filter + sortSeries）的区间走，不按原始 series 下标；
   3) 切换筛选后隐藏项从选择集剔除，底部批量动作只覆盖可见项。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    add(c) { set.add(c); },
    remove(c) { set.delete(c); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function makeEl(tag) {
  const el = {
    tagName: tag,
    children: [],
    parentNode: null,
    attributes: {},
    innerHTML: '',
    hidden: false,
    classList: makeClassList(),
    listeners: {},
    _className: '',
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    fire(type, ev) {
      (this.listeners[type] || []).slice().forEach((fn) => fn(ev));
    },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    insertBefore(c, ref) {
      const i = this.children.indexOf(ref);
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      c.parentNode = this;
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      return c;
    },
    replaceChild(nc, oc) {
      const i = this.children.indexOf(oc);
      if (i >= 0) this.children[i] = nc; else this.children.push(nc);
      nc.parentNode = this;
      return oc;
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) {
      if (Object.prototype.hasOwnProperty.call(this.attributes, k)) return this.attributes[k];
      return null;
    },
    removeAttribute(k) { delete this.attributes[k]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains() { return false; },
    get firstChild() { return this.children[0] || null; },
    get firstElementChild() { return this.children[0] || null; },
    get className() { return this._className; },
    set className(v) {
      this._className = String(v || '');
      this.classList = makeClassList();
      this._className.split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
    },
  };
  return el;
}

function loadEnv(series, opts) {
  opts = opts || {};
  const state = { series, seen: {} };
  let FILTER = opts.filter || '';
  let SORT = opts.sort || 'recent';
  const calls = { finished: [] };

  const body = makeEl('div');
  body.getAttribute = () => '';
  body.querySelector = function (sel) {
    if (sel === '.thumbgrid' || sel === '.librows') {
      const cls = sel.slice(1);
      return body.children.find((c) => c.classList && c.classList.contains(cls)) || null;
    }
    return null;
  };
  const bar = makeEl('div');
  bar.id = 'aniBatchActs';
  const countEl = makeEl('b');
  countEl.id = 'aniSelCount';
  countEl.textContent = '0';
  const finishBtn = makeEl('button');
  finishBtn.id = 'aniFinishToggle';
  finishBtn.setAttribute('aria-pressed', 'false');
  const finishSpan = makeEl('span');
  finishSpan.textContent = '';
  finishBtn.querySelector = (sel) => (sel === 'span' ? finishSpan : null);

  const document = {
    readyState: 'complete',
    body,
    getElementById(id) {
      if (id === 'aniBatchActs') return bar;
      if (id === 'aniSelCount') return countEl;
      if (id === 'aniFinishToggle') return finishBtn;
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) { return makeEl(tag); },
    createDocumentFragment() { return makeEl('#frag'); },
  };

  const AC = {
    body,
    sum: null,
    SELSET: {},
    data() { return state; },
    filter() { return FILTER; },
    sort() { return SORT; },
    view() { return 'card'; },
    isDone(s) { return !!(s && s.done); },
    getOnlineWatch() { return null; },
    completionInfo(s) { return { done: !!(s && s.done) }; },
    labelOf() { return '第 1 集'; },
    iconText(name, label) { return label; },
    cssEsc(s) { return String(s || '').replace(/["\\]/g, '\\$&'); },
    byDir(dir) { return series.find((s) => s.dir === dir) || null; },
    syncSwitches() {},
    syncFilterUI() {},
    setSeriesFinishedBatch(dirs, on) { calls.finished.push({ dirs: dirs.slice(), on }); },
    toast() {},
    prewarm: null,
  };

  const sandbox = {
    window: null,
    document,
    console,
    Math, Number, String, Object, Array, JSON, Date,
    setTimeout(fn) { if (typeof fn === 'function') fn(); return 0; },
    clearTimeout() {},
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    fmtBytes: (n) => Number(n || 0) + ' B',
    mhAnimeCoverSrc: (u, w) => String(u || '') + (w ? '?w=' + w : ''),
    toast() {},
    api() { return Promise.resolve({ ok: true }); },
    post() { return Promise.resolve({ ok: true }); },
    localStorage: { getItem() { return null; }, setItem() {} },
    dockSetShown() {},
    MARQUEE: null,
    ANIDL: null,
  };
  sandbox.window = sandbox;
  sandbox.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    const s = read('core.js'); vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  sandbox.addEventListener = function () {};

  vm.createContext(sandbox);
  vm.runInContext(read(path.join('anime', 'cards.js')), sandbox, { filename: 'anime/cards.js' });
  const C = sandbox.MHANIME_CARDS(AC);
  Object.assign(AC, {
    visibleSeries: C.visibleSeries,
    selDirs: C.selDirs,
    selCount: C.selCount,
    hasSel: C.hasSel,
    pruneSel: C.pruneSel,
    setSel: C.setSel,
    setMany: C.setMany,
    clearSel: C.clearSel,
    syncSelUI: C.syncSelUI,
    render: C.render,
  });
  AC.setFilter = function (f) { FILTER = f; C.render(); };
  AC.setSort = function (v) { SORT = v; C.render(); };

  vm.runInContext(read(path.join('anime', 'events.js')), sandbox, { filename: 'anime/events.js' });
  const EV = sandbox.MHANIME_EVENTS(AC);

  const cellTarget = (dir) => ({
    closest(sel) {
      if (sel === '[data-dir]') return this;
      return null;
    },
    getAttribute(n) { return n === 'data-dir' ? dir : null; },
  });
  const clickCell = (dir, shiftKey) => {
    body.fire('click', {
      target: cellTarget(dir),
      shiftKey: !!shiftKey,
      stopPropagation() {},
      preventDefault() {},
    });
  };
  const clickBatch = (op) => {
    const btn = {
      closest(sel) { return sel === '[data-aniop]' ? this : null; },
      getAttribute(n) { return n === 'data-aniop' ? op : null; },
    };
    bar.fire('click', {
      target: btn,
      stopPropagation() {},
      preventDefault() {},
    });
  };
  const selKeys = () => Object.keys(AC.SELSET).sort();

  return { AC, C, EV, state, calls, clickCell, clickBatch, selKeys, countEl, finishBtn, finishSpan };
}

test('1) 筛选「未看完」后全选只选可见项，隐藏的已看完项不进 SELSET；再点全选取消可见', () => {
  const env = loadEnv([
    { dir: 'd1', name: 'A', latest: 400, count: 1, done: true },
    { dir: 'd2', name: 'B', latest: 300, count: 2, done: false },
    { dir: 'd3', name: 'C', latest: 200, count: 3, done: false },
  ]);
  env.AC.setFilter('todo');
  assert.deepEqual(env.C.visibleSeries().map((s) => s.dir), ['d2', 'd3'], 'todo 可见列表不含已看完项');

  env.clickBatch('all');
  assert.deepEqual(env.selKeys(), ['d2', 'd3'], '全选只写入当前可见项');
  assert.equal(env.AC.selCount(), 2, '批量条计数等于可见选中数');
  assert.equal(env.countEl.textContent, '2', '动画批量条 DOM 计数同步渲染');

  env.clickBatch('all');
  assert.deepEqual(env.selKeys(), [], '再点全选取消当前可见选择');
  assert.equal(env.AC.selCount(), 0);
  assert.equal(env.countEl.textContent, '0', '取消选择后计数归零');
});

test('2) 排序「名称」后 Shift 连选按可见有序列表区间，而非原始 series 下标', () => {
  const env = loadEnv([
    { dir: 'd1', name: 'D', latest: 400, count: 1, done: false },
    { dir: 'd2', name: 'A', latest: 300, count: 2, done: false },
    { dir: 'd3', name: 'C', latest: 200, count: 3, done: false },
    { dir: 'd4', name: 'B', latest: 100, count: 4, done: false },
  ]);
  env.AC.setSort('name');
  assert.deepEqual(env.C.visibleSeries().map((s) => s.dir), ['d2', 'd4', 'd3', 'd1'], '名称排序顺序');

  env.clickCell('d2', false);
  env.clickCell('d4', true);
  assert.deepEqual(env.selKeys(), ['d2', 'd4'], 'Shift 区间只覆盖名称顺序中 d2..d4，不含中间原始项 d3');
});

test('3) 切换筛选后隐藏项从选择集剔除，批量「标为已看完」只作用可见项', () => {
  const env = loadEnv([
    { dir: 'd1', name: 'A', latest: 400, count: 1, done: true },
    { dir: 'd2', name: 'B', latest: 300, count: 2, done: false },
    { dir: 'd3', name: 'C', latest: 200, count: 3, done: false },
  ]);
  env.clickBatch('all');
  assert.deepEqual(env.selKeys(), ['d1', 'd2', 'd3'], '全部视图全选选中三部');

  env.AC.setFilter('todo');
  assert.deepEqual(env.selKeys(), ['d2', 'd3'], '切换筛选后隐藏的 d1 已从 SELSET 剔除');
  assert.equal(env.AC.selCount(), 2);
  assert.deepEqual(env.AC.selDirs().sort(), ['d2', 'd3'], 'selDirs 只返回可见选中项');

  env.clickBatch('finishToggle');
  assert.equal(env.calls.finished.length, 1);
  assert.equal(env.calls.finished[0].on, true, '有未看完项时批量标为已看完');
  assert.deepEqual(env.calls.finished[0].dirs.slice().sort(), ['d2', 'd3'], '批量动作不含被筛选隐藏的番');
  assert.deepEqual(env.selKeys(), [], '批量动作后清空选择');
});

test('4) 动画批量栏单控件按选中项状态切换标为已看完/未看完，并禁用防重入', async () => {
  const env = loadEnv([
    { dir: 'd1', name: 'A', done: true },
    { dir: 'd2', name: 'B', done: true },
    { dir: 'd3', name: 'C', done: false },
  ]);
  env.clickCell('d1', false);
  env.clickCell('d2', true);
  env.C.syncSelUI();
  assert.equal(env.finishSpan.textContent, '标为未看完', '全部已看完时显示标为未看完');
  assert.equal(env.finishBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(env.finishBtn.classList.contains('on'), true);
  env.clickBatch('finishToggle');
  assert.equal(env.calls.finished.length, 1);
  assert.equal(env.calls.finished[0].on, false, '已看完批量动作应标为未看完');
  assert.equal(env.finishBtn.disabled, true, '批量请求进行中禁用控件');
  await Promise.resolve();
  assert.equal(env.finishBtn.disabled, false, '批量保存完成后解除禁用');

  env.AC.setSel('d3', true);
  env.AC.setSel('d1', true);
  env.C.syncSelUI();
  assert.equal(env.finishSpan.textContent, '标为已看完', '有未看完项时显示标为已看完');
  assert.equal(env.finishBtn.getAttribute('aria-pressed'), 'false');
  env.clickBatch('finishToggle');
  assert.equal(env.calls.finished[1].on, true, '混合选择时全部标为已看完');
  await Promise.resolve();
});
