'use strict';
/* 动画库筛选/排序/方向三控件一体化（A2+）行为与结构契约：
   1) 真实 anime.js 的筛选/排序同步函数：计数、弱强调、持久化、方向切换与字段默认重置；
   2) events.js 下拉 change 与方向按钮 click 的真实接线、syncSwitches 同步分发；
   3) index.html 三控件同组结构 + 07c 成组样式（同高/胶囊/分隔线/焦点环/固定触发器宽度）。 */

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

test('1) 真实筛选/排序状态函数：计数、弱强调、持久化、方向按钮与切换字段重置默认', () => {
  const src = read('anime.js');
  const names = ['naturalSortDir', 'normSort', 'normSortDir', 'filterCounts', 'setOptionHint',
    'animateBody', 'setFilter', 'syncFilterUI', 'syncSortUI', 'setSort', 'setSortDir', 'toggleSortDir'];
  const fns = names.map((n) => extractFunction(src, n)).join('\n');

  const filterOpts = ['', 'todo', 'done'].map((v) => ({
    value: v, attrs: {},
    setAttribute(k, val) { this.attrs[k] = String(val); },
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
  }));
  const filterSel = { options: filterOpts, value: '', classList: makeClassList() };
  const sortSel = { options: ['recent', 'name', 'count', 'score', 'year'].map((v) => ({ value: v })), value: 'recent' };
  const dirBtn = {
    attrs: { title: '' },
    get title() { return this.attrs.title; },
    set title(v) { this.attrs.title = String(v); },
    setAttribute(k, val) { this.attrs[k] = String(val); },
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
  };
  const ls = {};
  const calls = { render: 0, sync: [] };
  const sandbox = {
    AC: {
      data() {
        return { series: [{ done: true }, { done: true }, { done: false }, { done: false }] };
      },
      isDone(s) { return !!(s && s.done); },
    },
    document: {
      getElementById(id) {
        if (id === 'aniFilterSel') return filterSel;
        if (id === 'aniSortSel') return sortSel;
        if (id === 'aniSortDir') return dirBtn;
        return null;
      },
    },
    localStorage: {
      getItem(k) { return Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null; },
      setItem(k, v) { ls[k] = String(v); },
    },
    render() { calls.render += 1; },
    window: { CSELECT: { sync(id) { calls.sync.push(id); } } },
  };
  vm.runInNewContext(
    'var VIEW = "thumb", SORT = "recent", SORTDIR = "desc", FILTER = "";\n'
    + fns + '\n'
    + 'globalThis.api = { setFilter: setFilter, syncFilterUI: syncFilterUI, setSort: setSort,'
    + ' syncSortUI: syncSortUI, toggleSortDir: toggleSortDir,'
    + ' state: function () { return { SORT: SORT, SORTDIR: SORTDIR, FILTER: FILTER }; } };',
    sandbox
  );
  const api = sandbox.api;

  /* 筛选：初始同步 + 计数 + 非默认弱强调 */
  api.syncFilterUI();
  assert.equal(filterSel.value, '', '默认筛选为全部');
  assert.deepEqual(filterOpts.map((o) => o.attrs['data-hint']), ['4', '2', '2'], '全部/未看完/已看完实时数量');
  assert.equal(filterSel.classList.contains('is-active'), false, '默认筛选无弱强调');
  assert.ok(calls.sync.includes('aniFilterSel'));

  api.setFilter('todo');
  assert.equal(api.state().FILTER, 'todo');
  assert.equal(ls.aniFilter, 'todo', 'aniFilter 持久化');
  assert.equal(filterSel.value, 'todo', '下拉触发器跟随');
  assert.equal(filterSel.classList.contains('is-active'), true, '非默认筛选触发弱强调');
  assert.equal(calls.render, 1, '筛选变化重画');

  api.setFilter('');
  assert.equal(ls.aniFilter, '');
  assert.equal(filterSel.classList.contains('is-active'), false);
  assert.equal(calls.render, 2);

  /* 排序：自然默认方向 + 持久化 + 方向按钮 aria/图标状态 */
  api.setSort('score');
  assert.equal(api.state().SORT, 'score');
  assert.equal(api.state().SORTDIR, 'desc', '评分自然降序');
  assert.equal(ls.aniSort, 'score');
  assert.equal(ls.aniSortDir, 'desc');
  assert.equal(sortSel.value, 'score');
  assert.equal(dirBtn.getAttribute('data-dir'), 'desc');
  assert.equal(dirBtn.getAttribute('aria-pressed'), 'true', '降序态 aria-pressed=true');
  assert.ok(dirBtn.getAttribute('aria-label').includes('降序'));
  assert.ok(dirBtn.attrs.title.includes('降序'));

  api.toggleSortDir();
  assert.equal(api.state().SORTDIR, 'asc', '方向按钮一键切换升序');
  assert.equal(ls.aniSortDir, 'asc', '方向切换持久化');
  assert.equal(dirBtn.getAttribute('data-dir'), 'asc');
  assert.equal(dirBtn.getAttribute('aria-pressed'), 'false');
  assert.ok(dirBtn.getAttribute('aria-label').includes('升序'));

  api.setSort('name');
  assert.equal(api.state().SORT, 'name');
  assert.equal(api.state().SORTDIR, 'asc', '名称自然默认升序');
  assert.equal(ls.aniSort, 'name');
  assert.equal(ls.aniSortDir, 'asc', '切换字段重置方向并持久化');
  assert.equal(dirBtn.getAttribute('data-dir'), 'asc');

  api.setSort('recent');
  assert.equal(api.state().SORTDIR, 'desc', '切回最近重置降序');
  assert.equal(ls.aniSortDir, 'desc');

  api.setSort('year');
  api.toggleSortDir(); /* year asc */
  api.setSort('count');
  assert.equal(api.state().SORTDIR, 'desc', '切到集数重置降序');

  api.setSort('bogus');
  assert.equal(api.state().SORT, 'recent', '非法排序字段回退最近');
  assert.equal(api.state().SORTDIR, 'desc');
});

test('1b) 筛选/排序/方向统一同一 paneIn 过场，不调用 viewSwap，且 UI 先更新再重绘', () => {
  const src = read('anime.js');
  const names = ['naturalSortDir', 'normSort', 'normSortDir', 'filterCounts', 'setOptionHint',
    'animateBody', 'setFilter', 'syncFilterUI', 'syncSortUI', 'setSort', 'setSortDir', 'toggleSortDir'];
  const fns = names.map((n) => extractFunction(src, n)).join('\n');

  const filterOpts = ['', 'todo', 'done'].map((v) => ({
    value: v, attrs: {},
    setAttribute(k, val) { this.attrs[k] = String(val); },
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
  }));
  const filterSel = { options: filterOpts, value: '', classList: makeClassList() };
  const sortSel = { options: [], value: 'recent', attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); } };
  const dirBtn = {
    attrs: { 'data-dir': 'desc' },
    set title(v) { this.attrs.title = String(v); },
    get title() { return this.attrs.title; },
    setAttribute(k, val) { this.attrs[k] = String(val); },
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
  };
  const bodyBox = { id: 'aniBody' };
  const events = [];
  const paneCalls = [];
  let viewSwapCalls = 0;
  const seenAtRender = [];
  const ANIM = {
    paneIn(el, opts) {
      events.push('pane');
      paneCalls.push({ el, opts });
    },
    viewSwap() { viewSwapCalls += 1; },
  };
  const sandbox = {
    ANIM,
    AC: {
      data() { return { series: [{ done: true }, { done: false }] }; },
    },
    document: {
      getElementById(id) {
        if (id === 'aniBody') return bodyBox;
        if (id === 'aniFilterSel') return filterSel;
        if (id === 'aniSortSel') return sortSel;
        if (id === 'aniSortDir') return dirBtn;
        return null;
      },
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    render() {
      events.push('render');
      seenAtRender.push({
        filter: filterSel.value,
        sort: sortSel.value,
        dir: dirBtn.getAttribute('data-dir'),
      });
    },
    window: {
      CSELECT: { sync(id) { events.push('sync:' + id); } },
      ANIM,
    },
  };
  vm.runInNewContext(
    'var VIEW = "thumb", SORT = "recent", SORTDIR = "desc", FILTER = "";\n'
    + fns + '\n'
    + 'globalThis.api = { setFilter: setFilter, setSort: setSort, toggleSortDir: toggleSortDir };',
    sandbox
  );
  const api = sandbox.api;

  api.setFilter('todo');
  api.setSort('score');
  api.toggleSortDir();

  assert.equal(paneCalls.length, 3, '筛选/排序/方向三条路径都触发过场');
  for (const c of paneCalls) {
    assert.equal(c.el, bodyBox, '过场作用于 #aniBody');
    assert.equal(c.opts.axis, 'y', '三条路径统一 axis:y');
    assert.equal(c.opts.dir, 1, '三条路径统一 dir:1');
    assert.deepEqual(Object.keys(c.opts).sort(), ['axis', 'dir'], '过场参数集合一致');
  }
  assert.equal(viewSwapCalls, 0, '动画页筛选/排序/方向不再调用 viewSwap');
  assert.equal(seenAtRender.length, 3);
  assert.deepEqual(seenAtRender[0], { filter: 'todo', sort: 'recent', dir: 'desc' }, '筛选先更新 UI 再重绘');
  assert.deepEqual(seenAtRender[1], { filter: 'todo', sort: 'score', dir: 'desc' }, '排序字段先更新 UI 再重绘');
  assert.deepEqual(seenAtRender[2], { filter: 'todo', sort: 'score', dir: 'asc' }, '方向先更新 aria/图标再重绘');
  const r1 = events.indexOf('render');
  const r2 = events.indexOf('render', r1 + 1);
  assert.ok(events.indexOf('sync:aniFilterSel') >= 0 && events.indexOf('sync:aniFilterSel') < r1,
    '筛选下拉同步先于重绘');
  assert.ok(events.indexOf('sync:aniSortSel') > r1 && events.indexOf('sync:aniSortSel') < r2,
    '排序下拉同步先于重绘');
});

test('2) events.js 接线：下拉 change 调 setFilter/setSort，方向按钮 click 切方向，syncSwitches 分发同步', () => {
  const listeners = {};
  const makeSel = (id) => ({
    id,
    value: '',
    addEventListener(t, fn) { (listeners[id + ':' + t] = listeners[id + ':' + t] || []).push(fn); },
  });
  const filterSel = makeSel('aniFilterSel');
  const sortSel = makeSel('aniSortSel');
  const dirBtn = makeSel('aniSortDir');
  const viewBox = { addEventListener() {}, querySelectorAll() { return []; } };
  const map = {
    aniFilterSel: filterSel, aniSortSel: sortSel, aniSortDir: dirBtn, aniViewSw: viewBox,
  };
  const calls = { filter: [], sort: [], toggle: 0, sf: 0, ss: 0 };
  const AC = {
    body: { addEventListener() {} },
    prewarm: null,
    SELSET: {},
    view() { return 'thumb'; },
    sort() { return 'recent'; },
    data() { return null; },
    setView() {},
    setFilter(v) { calls.filter.push(v); },
    setSort(v) { calls.sort.push(v); },
    toggleSortDir() { calls.toggle += 1; },
    syncFilterUI() { calls.sf += 1; },
    syncSortUI() { calls.ss += 1; },
  };
  const doc = {
    readyState: 'complete',
    hidden: true,
    body: { dataset: { tab: 'lib' }, getAttribute() { return 'lib'; } },
    getElementById(id) { return map[id] || null; },
    addEventListener() {},
  };
  const sandbox = {
    document: doc,
    window: null,
    localStorage: { getItem() { return null; }, setItem() {} },
    setTimeout() { return 0; },
    clearTimeout() {},
    console,
    esc: (s) => String(s == null ? '' : s),
    api: () => Promise.resolve({ ok: true }),
    post: () => Promise.resolve({ ok: true }),
    toast() {},
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = function () {};
  sandbox.MARQUEE = null;
  vm.createContext(sandbox);
  vm.runInContext(read(path.join('anime', 'events.js')), sandbox, { filename: 'anime/events.js' });
  const EV = sandbox.MHANIME_EVENTS(AC);

  filterSel.value = 'todo';
  listeners['aniFilterSel:change'].forEach((fn) => fn());
  assert.deepEqual(calls.filter, ['todo'], '筛选下拉 change 调 AC.setFilter');

  sortSel.value = 'score';
  listeners['aniSortSel:change'].forEach((fn) => fn());
  assert.deepEqual(calls.sort, ['score'], '排序下拉 change 调 AC.setSort');

  listeners['aniSortDir:click'].forEach((fn) => fn());
  assert.equal(calls.toggle, 1, '方向按钮 click 调 AC.toggleSortDir');

  EV.syncSwitches();
  assert.ok(calls.sf >= 2 && calls.ss >= 1, 'syncSwitches 同时同步筛选/排序控件');
  assert.ok(calls.sf >= 1 && calls.ss >= 1);
});

test('2b) bindSegPref 点击当帧切 .on + SEG.sync，再走统一 paneIn，不调用 viewSwap', () => {
  const mkBtn = (v) => {
    const cls = makeClassList();
    return {
      attrs: { 'data-aview': v },
      classList: cls,
      getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
    };
  };
  const bThumb = mkBtn('thumb');
  const bCard = mkBtn('card');
  bThumb.classList.add('on');
  const sw = {
    listeners: {},
    addEventListener(t, fn) { (this.listeners['click:' + t] = this.listeners['click:' + t] || []).push(fn); },
    querySelectorAll() { return [bThumb, bCard]; },
  };
  const listeners = {};
  const makeSel = (id) => ({
    id, value: '',
    addEventListener(t, fn) { (listeners[id + ':' + t] = listeners[id + ':' + t] || []).push(fn); },
  });
  const filterSel = makeSel('aniFilterSel');
  const sortSel = makeSel('aniSortSel');
  const dirBtn = makeSel('aniSortDir');
  const map = { aniFilterSel: filterSel, aniSortSel: sortSel, aniSortDir: dirBtn, aniViewSw: sw };
  let view = 'thumb';
  const order = [];
  const paneCalls = [];
  let viewSwapCalls = 0;
  const body = { id: 'aniBody', addEventListener() {} };
  const AC = {
    body,
    prewarm: null,
    SELSET: {},
    view() { return view; },
    sort() { return 'recent'; },
    data() { return null; },
    setView(v) { view = v === 'card' ? 'card' : 'thumb'; order.push('setView'); },
    setFilter() {}, setSort() {}, toggleSortDir() {},
    syncFilterUI() {}, syncSortUI() {},
    render() { order.push('render'); },
  };
  const sandbox = {
    document: {
      readyState: 'complete',
      hidden: true,
      body: { dataset: { tab: 'lib' }, getAttribute() { return 'lib'; } },
      getElementById(id) { return map[id] || null; },
      addEventListener() {},
    },
    window: null,
    localStorage: { getItem() { return null; }, setItem() {} },
    setTimeout() { return 0; },
    clearTimeout() {},
    console,
    esc: (s) => String(s == null ? '' : s),
    api: () => Promise.resolve({ ok: true }),
    post: () => Promise.resolve({ ok: true }),
    toast() {},
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = function () {};
  sandbox.MARQUEE = null;
  sandbox.SEG = { sync(el) { order.push('seg'); assert.equal(el, sw); } };
  sandbox.ANIM = {
    paneIn(el, opts) { order.push('pane'); paneCalls.push({ el, opts }); },
    viewSwap() { viewSwapCalls += 1; },
  };
  vm.createContext(sandbox);
  vm.runInContext(read(path.join('anime', 'events.js')), sandbox, { filename: 'anime/events.js' });
  sandbox.MHANIME_EVENTS(AC);

  sw.listeners['click:click'].forEach((fn) => fn({
    target: { closest(sel) { return sel === 'button[data-aview]' ? bCard : null; } },
  }));
  assert.equal(bCard.classList.contains('on'), true, '点击当帧选中态切到新按钮');
  assert.equal(bThumb.classList.contains('on'), false, '旧按钮选中态当帧移除');
  assert.ok(order.indexOf('seg') >= 0 && order.indexOf('seg') < order.indexOf('render'), 'SEG.sync 先于重绘立即执行');
  assert.equal(paneCalls.length, 1, '视图切换触发 paneIn 过场');
  assert.equal(paneCalls[0].el, body);
  assert.equal(paneCalls[0].opts.axis, 'y', '与筛选/排序同一 axis');
  assert.equal(paneCalls[0].opts.dir, 1, '与筛选/排序同一 dir');
  assert.equal(viewSwapCalls, 0, '不再调用 viewSwap');
});

test('3) 三控件结构与成组样式：同容器/同高/同圆角/分隔线/弱强调/焦点环', () => {
  const html = read('index.html');
  const tools = html.slice(html.indexOf('id="aniTools"'), html.indexOf('id="railTagsHost"'));
  const iGroup = tools.indexOf('class="anisortgroup"');
  const iInner = tools.indexOf('<div class="seg">', iGroup);
  const iFilter = tools.indexOf('id="aniFilterSel"');
  const iSort = tools.indexOf('id="aniSortSel"');
  const iDir = tools.indexOf('id="aniSortDir"');
  assert.ok(iGroup >= 0 && iInner > iGroup, '三控件共用 .anisortgroup > .seg 容器');
  assert.ok(iInner < iFilter && iFilter < iSort && iSort < iDir, '顺序：筛选下拉 → 排序下拉 → 方向按钮');

  const oldIds = ['id="aniFilterSw"', 'id="aniSortSw"', 'class="anisep"'];
  oldIds.forEach((s) => assert.equal(html.indexOf(s), -1, '旧分段控件已删除：' + s));

  const groupHtml = tools.slice(iGroup);
  assert.ok(/<select id="aniFilterSel" aria-label="筛选">/.test(groupHtml), '筛选下拉带 aria-label');
  assert.ok(/<option value="">全部<\/option>\s*<option value="todo">未看完<\/option>\s*<option value="done">已看完<\/option>/.test(groupHtml),
    '筛选 3 个选项');
  assert.ok(/<option value="recent" data-hint="高→低" selected>最近<\/option>/.test(groupHtml), '排序默认最近 + 默认方向提示');
  ['name', 'count', 'score', 'year'].forEach((v) => {
    assert.ok(groupHtml.indexOf('value="' + v + '"') >= 0, '排序选项 ' + v);
  });
  assert.ok(/id="aniSortDir" data-dir="desc"/.test(groupHtml), '方向按钮默认降序');
  assert.ok(groupHtml.includes('class="ad-up"') && groupHtml.includes('class="ad-down"'), '方向按钮含上下箭头线性图标');
  assert.ok(/aria-label="排序方向：降序/.test(groupHtml) && /aria-pressed="true"/.test(groupHtml),
    '方向按钮 aria-label/aria-pressed 说明升降序');

  const css = read('css/07c-anime-panels.css');
  const group = css.slice(css.indexOf('.anisortgroup{'), css.indexOf('.csel-opt .csel-hint{'));
  assert.ok(/\.anisortgroup\{[^}]*height:32px[^}]*border-radius:var\(--seg-r\)[^}]*background:var\(--seg-track\)/.test(css),
    '组合胶囊：同高/共享圆角/共享玻璃轨道');
  assert.ok(/\.toolrow \.anisortgroup \.csel\{[^}]*min-width:64px/.test(css), '触发器内容自适应最小宽度防头部抖动');
  assert.ok(/\.toolrow \.anisortgroup \.csel>\.csel-face\{[^}]*height:24px/.test(css), '两个下拉触发器同高 24px');
  assert.ok(/\.toolrow \.anisortgroup \.csel>\.csel-face\{[^}]*background:var\(--surface-3\)/.test(css),
    '两个下拉触发器用 .seg-thumb 同源浅色面（明确可点击面）');
  assert.ok(/\.toolrow \.anisortgroup \.anisortdir\{[^}]*height:24px[^}]*border-radius:max\(0px,calc\(var\(--seg-r\) - var\(--seg-pad\)\)\)/.test(css),
    '方向按钮与触发器同高同圆角');
  assert.ok(/\.toolrow \.anisortgroup \.anisortdir\{[^}]*background:var\(--surface-3\)/.test(css),
    '方向按钮与触发器同浅色面');
  assert.equal(/\.csel\+\.csel::before|\.toolrow \.anisortgroup \.anisortdir::before/.test(css), false,
    '不再用生硬的绝对定位竖线分隔');
  assert.ok(/\.csel:has\(> select\.is-active\)>\.csel-face \.lab\{[^}]*color:var\(--accent\)/.test(css),
    '非默认筛选弱强调（accent 文字）');
  assert.ok(/\.anisortdir:focus-visible\{[^}]*box-shadow:var\(--focus-ring\)/.test(css), '方向按钮有焦点环');
  assert.ok(/\.anisortdir:active\{[^}]*background:var\(--press-bg\)[^}]*transition-duration:0s/.test(css),
    '按压用 --press-bg 且瞬时');
  assert.equal(group.indexOf('!' + 'important'), -1, '新增组合控件样式无强制覆盖');
  assert.ok(css.includes('.csel-opt .csel-hint{') && css.includes('font-variant-numeric:tabular-nums'),
    '下拉菜单右侧提示/数字淡字样式');
});
