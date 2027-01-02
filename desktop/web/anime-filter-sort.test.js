'use strict';
/* 动画库顶栏 → 连体筛选/排序 + 顶栏「更多」路由 整改契约：
   1) 真实 anime.js 的 setFilter / syncFilterUI（从源文件按大括号配对抽取函数体，非重写）在 stub DOM 下行为；
   2) #libMoreBtn 点击路由（vm 抽取 lib-controller/bind.js 的真实处理函数）；
   3) 静态结构契约：index.html 无 aniMore / aniFilterPop，.anisortgroup 顺序正确；旧 .anifpop 已删；rrcard 100px。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* 从源码里按大括号配对抽一个具名函数（含函数体内平衡的对象字面量/子函数）。 */
function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '找不到函数 ' + name);
  return sliceBlock(src, start);
}
/* 从 marker 之后的第一个 function 起，按大括号配对切片。 */
function extractFunctionAfter(src, marker) {
  const m = src.indexOf(marker);
  assert.ok(m >= 0, '找不到标记 ' + marker);
  const start = src.indexOf('function', m);
  assert.ok(start >= 0, marker + ' 之后没有 function');
  return sliceBlock(src, start);
}
function sliceBlock(src, start) {
  let i = src.indexOf('{', start);
  assert.ok(i >= 0, '缺少 {');
  let depth = 0;
  for (; i < src.length; i += 1) {
    const c = src[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  return src.slice(start, i);
}

/* ---------------- 1) setFilter / syncFilterUI ---------------- */
function makeFilterDom() {
  const makeBtn = (afil) => {
    let on = afil === '';
    return {
      _afil: afil,
      get on() { return on; },
      classList: {
        toggle(c, force) {
          if (c !== 'on') return false;
          on = force === undefined ? !on : !!force;
          return on;
        },
        contains(c) { return c === 'on' ? on : false; },
      },
      getAttribute(n) { return n === 'data-afil' ? this._afil : null; },
    };
  };
  const btns = [makeBtn(''), makeBtn('todo'), makeBtn('done')];
  const sw = { querySelectorAll(sel) { return sel === '[data-afil]' ? btns.slice() : []; } };
  return { sw, btns };
}

test('1) 真实 setFilter/syncFilterUI：点 todo 写 localStorage、仅 todo 为 .on、调 SEG.sync；点全部复位无残留', () => {
  const animeSrc = read('anime.js');
  const setFilterSrc = extractFunction(animeSrc, 'setFilter');
  const syncSrc = extractFunction(animeSrc, 'syncFilterUI');

  const dom = makeFilterDom();
  const lsStore = {};
  let segSync = 0;
  let lastRoot = null;
  const SEG = { sync(root) { segSync += 1; lastRoot = root; } };
  const ANIM = { paneIn() {} };

  const sandbox = {
    FILTER: '',
    render() {},
    document: {
      getElementById(id) { return id === 'aniFilterSw' ? dom.sw : null; },
    },
    localStorage: {
      setItem(k, v) { lsStore[k] = String(v); },
      getItem(k) { return Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null; },
    },
    window: { SEG, ANIM },
    SEG,
    ANIM,
  };

  vm.runInNewContext(
    setFilterSrc + '\n' + syncSrc + '\n' +
    'globalThis.api = { setFilter: setFilter, syncFilterUI: syncFilterUI, getFilter: function () { return FILTER; } };',
    sandbox
  );
  const api = sandbox.api;
  const onAfil = () => dom.btns.filter((b) => b.on).map((b) => b._afil);

  // 初始同步：FILTER='' → 「全部」唯一 .on，且调用 SEG.sync
  api.syncFilterUI();
  assert.ok(segSync >= 1, 'syncFilterUI 应调用 SEG.sync');
  assert.equal(lastRoot, dom.sw, 'SEG.sync 收到 #aniFilterSw 容器');
  assert.deepEqual(onAfil(), [''], '初始只有「全部」.on');

  // 点「未看完」
  api.setFilter('todo');
  assert.equal(api.getFilter(), 'todo');
  assert.equal(lsStore.aniFilter, 'todo', 'localStorage.aniFilter 写入');
  assert.deepEqual(onAfil(), ['todo'], '只有 todo 按钮 .on');
  assert.equal(dom.btns.filter((b) => b.on).length, 1, '唯一 .on 保证 SEG.sync 可定位');

  // 点「全部」复位
  const before = segSync;
  api.setFilter('');
  assert.equal(api.getFilter(), '');
  assert.equal(lsStore.aniFilter, '');
  assert.deepEqual(onAfil(), [''], '恢复全部且 todo/done 无 .on 残留');
  assert.ok(segSync > before, 'setFilter 内部触发 SEG.sync');
});

/* ---------------- 2) #libMoreBtn 路由 ---------------- */
test('2) #libMoreBtn：动画页调 openAnimeMore（已开则 PANEL.close）；漫画页调 openLibMore', () => {
  const bindSrc = read('lib-controller/bind.js');
  const fnSrc = extractFunctionAfter(bindSrc, "on('libMoreBtn',");

  const calls = { open: 0, close: 0, libMore: 0 };
  const ctx = {
    document: { body: { dataset: { tab: 'anime' } } },
    window: { openAnimeMore() { calls.open += 1; } },
    PANEL: {
      _open: null,
      isOpen(id) { return this._open === id; },
      close() { calls.close += 1; this._open = null; },
    },
    openLibMore() { calls.libMore += 1; },
  };
  vm.runInNewContext('globalThis.handler = (' + fnSrc + ');', ctx);
  const handler = ctx.handler;

  // 动画页，抽屉未开 → 打开动画抽屉
  handler();
  assert.equal(calls.open, 1, '动画页应调 window.openAnimeMore');
  assert.equal(calls.libMore, 0, '动画页不应落到 openLibMore');

  // 动画页，animemore 已开 → 关闭
  ctx.PANEL._open = 'animemore';
  handler();
  assert.equal(calls.close, 1, 'animemore 已开应 PANEL.close');
  assert.equal(calls.open, 1, '已开时不应再次 open');

  // 漫画页 → 原 libmore 逻辑
  calls.close = 0;
  ctx.PANEL._open = null;
  ctx.document.body.dataset.tab = 'lib';
  handler();
  assert.equal(calls.libMore, 1, '漫画页应 openLibMore');
  assert.equal(calls.close, 0);
});

/* ---------------- 3) 静态结构契约 ---------------- */
test('3) 结构契约：无 aniMore/aniFilterPop；.anisortgroup 内 筛选→分隔线→排序；旧 .anifpop 已删；rrcard 100px', () => {
  const html = read('index.html');
  assert.equal(html.indexOf('id="aniMore"'), -1, 'index.html 不应再有 aniMore');
  assert.equal(html.indexOf('id="aniFilterPop"'), -1, 'index.html 不应再有 aniFilterPop');
  assert.ok(html.indexOf('class="anisortgroup"') >= 0, '应有 .anisortgroup 连体组');

  const iFilter = html.indexOf('id="aniFilterSw"');
  const iSep = html.indexOf('class="anisep"');
  const iSort = html.indexOf('id="aniSortSw"');
  assert.ok(iFilter >= 0 && iSep >= 0 && iSort >= 0, '筛选/分隔/排序节点都应存在');
  assert.ok(iFilter < iSep && iSep < iSort, 'DOM 顺序应为 筛选组 → .anisep → 排序组');
  assert.ok(/data-afil=""[^>]*class="on"/.test(html) || /class="on"[^>]*data-afil=""/.test(html),
    '「全部」应默认选中（三条显式档位之一）');

  const ev = read('anime/events.js');
  assert.equal(ev.indexOf('aniFilterPop'), -1, 'events.js 不应再有 aniFilterPop');
  assert.equal(ev.indexOf('showFilterPop'), -1, 'events.js 不应再有 showFilterPop 悬停浮层');
  assert.equal(ev.indexOf("getElementById('aniMore')"), -1, 'events.js 不应再获取 aniMore');
  assert.ok(ev.indexOf('window.openAnimeMore = openAnimeMore') >= 0, 'events.js 应导出 window.openAnimeMore');

  const flows = read('css/07-flows.css');
  assert.ok(/\.railresume \.rrcard\{[^}]*flex:0 0 100px/.test(flows), '.rrcard 应为 flex:0 0 100px');
  assert.ok(/\.railresume \.rrcard\{[^}]*width:100px/.test(flows), '.rrcard 宽度应为 100px');
  assert.equal(flows.indexOf('.anifpop'), -1, '07-flows 旧 .anifpop 规则应已删除');

  const ctrl = read('css/05c-controls.css');
  assert.equal(ctrl.indexOf('.anifpop'), -1, '05c 选择器列表不应再含 .anifpop');
});

/* ---------------- 4) SEG 点击当帧同步 + 08b 动效 token ---------------- */
test('4) SEG 点击后当帧同步 thumb；080b 滑块/闪烁动效走 token', () => {
  const core = read('core.js');
  const start = core.indexOf('var SEG = (function () {');
  const retMark = 'return { sync: sync, syncIn: syncIn, all: syncAll };';
  const ret = core.indexOf(retMark, start);
  const end = ret >= 0 ? core.indexOf('})();', ret) : -1;
  assert.ok(start >= 0 && end > start, 'core.js 应保留 SEG IIFE');
  const segSrc = core.slice(start, end + 5);

  let clickHandler = null;
  const doc = {
    querySelectorAll() { return []; },
    addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
  };
  const sandbox = {
    window: null, document: doc, Array, Object,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = function () {};
  sandbox.matchMedia = function () { return { matches: false }; };
  vm.runInNewContext(segSrc + '\nthis.__SEG = SEG;', sandbox, { filename: 'core.js#SEG' });

  const thumb = { style: { transition: '' }, offsetLeft: 0, offsetWidth: 30 };
  let currentOn = { offsetLeft: 0, offsetWidth: 40 };
  const root = {
    querySelector(sel) {
      if (sel === '.seg-thumb') return thumb;
      if (sel === 'button.on') return currentOn;
      return null;
    },
  };
  sandbox.__SEG.sync(root);
  assert.equal(thumb.__segReady, 1, '首帧同步后标记已就绪');
  assert.equal(thumb.style.width, '40px');
  assert.equal(thumb.style.transform, 'translateX(0px)');
  assert.equal(thumb.style.transition, '', '首帧落位后恢复过渡');

  /* 模拟点击：站内 click 处理器先切 .on，core.js 委托监听随后同帧同步滑块。 */
  const btnB = { offsetLeft: 6, offsetWidth: 46, closest(sel) { return sel === '.seg' ? root : null; } };
  currentOn = btnB;
  assert.equal(typeof clickHandler, 'function', 'SEG 应注册点击委托监听');
  clickHandler({ target: { closest(sel) { return sel === '.seg button' ? btnB : null; } } });
  assert.equal(thumb.style.width, '46px', '点击当帧宽度即更新');
  assert.equal(thumb.style.transform, 'translateX(6px)', '点击当帧位移即更新');
  assert.equal(thumb.style.opacity, '1');

  const css = read('css/08b-interactions2.css');
  assert.ok(/\.seg \.seg-thumb\{[^}]*transition:transform var\(--t-fast\) var\(--ease-out\),width var\(--t-fast\) var\(--ease-out\)/.test(css),
    '.seg-thumb 过渡走统一快档 token 与曲线');
  assert.ok(/@media \(prefers-reduced-motion:reduce\)\{\.seg \.seg-thumb\{transition:none\}\}/.test(css),
    'reduced-motion 关闭滑块过渡保留');
  assert.ok(/\.mh-flash\s*\{[^}]*animation:\s*mhFlashBox var\(--t-slow\) var\(--ease-out\) 3;/.test(css),
    '.mh-flash 动画走 token');
  assert.ok(/animation:\s*mhFlashRing var\(--t-slow\) var\(--ease-out\) 3;/.test(css),
    '.mh-flash::after 动画走 token');
  assert.equal(css.indexOf('1.1s'), -1, '08b 不应残留裸 1.1s 动效时长');
  assert.equal(css.indexOf('ease-in-out'), -1, '08b 不应残留裸 ease-in-out');
});

/* ---------------- 5) 回退后：排序三档 + 即时同步 + 统一 paneIn 过场 ---------------- */
test('5) 回退后 sortSeries 三档、bindSegPref 即时 .on/SEG.sync、筛选与排序共用 paneIn 过场', () => {
  const cardsSrc = read('anime/cards.js');
  const sortSrc = extractFunction(cardsSrc, 'sortSeries');
  const series = [
    { dir: 'a', name: 'B', count: 7, latest: 10 },
    { dir: 'b', name: 'A', count: 9, latest: 30 },
    { dir: 'c', name: 'C', count: 5, latest: 20 },
  ];
  const sorted = (mode) => {
    const sb = { AC: { sort() { return mode; } }, list: series };
    vm.runInNewContext(sortSrc + '\nthis.out = sortSeries(list);', sb);
    return sb.out.map((s) => s.dir);
  };
  assert.deepEqual(sorted('recent'), ['b', 'c', 'a'], '最近按 latest 降序');
  assert.deepEqual(sorted('name'), ['b', 'a', 'c'], '名称按名称升序');
  assert.deepEqual(sorted('count'), ['b', 'a', 'c'], '集数按 count 降序');
  assert.deepEqual(sorted('score'), ['b', 'c', 'a'], '非法排序字段回退 recent');

  /* bindSegPref：真实函数抽取 + stub 分段控件，点击当帧切 .on、SEG.sync，再统一 paneIn */
  const ev = read('anime/events.js');
  const bindSrc = extractFunction(ev, 'bindSegPref');
  let clickFn = null;
  const mkBtn = (v) => {
    let on = false;
    return {
      v,
      get on() { return on; },
      getAttribute(n) { return n === 'data-asort' ? v : null; },
      classList: { toggle(c, force) { if (c === 'on') on = !!force; return on; } },
    };
  };
  const btns = [mkBtn('recent'), mkBtn('name'), mkBtn('count'), mkBtn('bogus')];
  const sw = {
    addEventListener(type, fn) { if (type === 'click') clickFn = fn; },
    querySelectorAll() { return btns; },
  };
  const ls = {};
  const body = {};
  const calls = { sync: 0, lastRoot: null, render: 0, pane: [], swap: 0 };
  const SEG = { sync(root) { calls.sync += 1; calls.lastRoot = root; } };
  const ANIM = {
    paneIn(el, opts) { calls.pane.push([el, opts]); },
    viewSwap() { calls.swap += 1; },
  };
  let SORT = 'recent';
  const AC = {
    setSort(v) { SORT = (v === 'name' || v === 'count') ? v : 'recent'; },
    sort() { return SORT; },
    render() { calls.render += 1; },
  };
  const sb = {
    AC, SORT, body, SEG, ANIM,
    window: { SEG, ANIM },
    localStorage: { setItem(k, v) { ls[k] = String(v); } },
  };
  vm.runInNewContext(
    bindSrc + '\nbindSegPref(sw, "data-asort", "aniSort", function (v) { AC.setSort(v); }, AC.sort);',
    Object.assign(sb, { sw })
  );
  const click = (b) => clickFn({ target: { closest(sel) { return sel === 'button[data-asort]' ? b : null; } } });

  click(btns[1]);
  assert.equal(SORT, 'name', '点击名称切排序字段');
  assert.equal(ls.aniSort, 'name', 'localStorage.aniSort 持久化');
  assert.deepEqual(btns.map((b) => b.on), [false, true, false, false], '点击当帧更新唯一 .on');
  assert.equal(calls.sync, 1, '点击后立即 SEG.sync');
  assert.equal(calls.lastRoot, sw, 'SEG.sync 收到 #aniSortSw');
  assert.equal(calls.render, 1, '排序变化触发重画');
  assert.equal(calls.pane.length, 1, '排序切换走 paneIn 过场');
  assert.equal(calls.pane[0][0], body, 'paneIn 作用在 #aniBody');
  assert.equal(calls.pane[0][1].axis, 'y', 'paneIn 纵向过场与筛选一致');
  assert.equal(calls.pane[0][1].dir, 1, 'paneIn 方向与筛选一致');
  assert.equal(calls.swap, 0, '不再使用 viewSwap');
  click(btns[3]);
  assert.equal(SORT, 'recent', '非法排序值回退 recent');
  assert.equal(ev.indexOf('ANIM.viewSwap'), -1, 'events.js 不再调用 viewSwap');

  /* setFilter 同样走同一个 paneIn 参数 */
  const animeSrc = read('anime.js');
  const fSrc = extractFunction(animeSrc, 'setFilter') + '\n' + extractFunction(animeSrc, 'syncFilterUI');
  const aniBody = {};
  const filterSw = { querySelectorAll() { return []; } };
  const pane2 = [];
  const ANIM2 = { paneIn(el, opts) { pane2.push([el, opts]); } };
  const sb2 = {
    FILTER: '', render() {},
    document: { getElementById(id) { return id === 'aniBody' ? aniBody : id === 'aniFilterSw' ? filterSw : null; } },
    localStorage: { setItem() {} },
    ANIM: ANIM2,
    window: { ANIM: ANIM2, SEG: { sync() {} } },
  };
  vm.runInNewContext(fSrc + '\nthis.api = { setFilter: setFilter };', sb2);
  sb2.api.setFilter('todo');
  assert.equal(pane2.length, 1, '筛选切换走 paneIn 过场');
  assert.equal(pane2[0][0], aniBody);
  assert.equal(pane2[0][1].axis, 'y');
  assert.equal(pane2[0][1].dir, 1);
});
