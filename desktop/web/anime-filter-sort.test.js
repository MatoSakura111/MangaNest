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

test('1) 真实 setFilter/syncFilterUI：下拉写 localStorage、非默认弱强调、菜单显示实时计数', () => {
  const animeSrc = read('anime.js');
  const fnNames = ['naturalSortDir', 'normSort', 'normSortDir', 'initPrefs',
    'filterCounts', 'setOptionHint', 'animateBody', 'setFilter', 'syncFilterUI'];
  const fns = fnNames.map((n) => extractFunction(animeSrc, n)).join('\n');

  const opts = ['', 'todo', 'done'].map((v) => {
    const o = {
      value: v,
      attrs: {},
      setAttribute(k, val) { this.attrs[k] = String(val); },
      getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
    };
    return o;
  });
  let active = false;
  const sel = {
    options: opts,
    value: '',
    classList: {
      toggle(c, force) { if (c === 'is-active') active = !!force; return active; },
      contains(c) { return c === 'is-active' ? active : false; },
    },
  };
  const lsStore = {};
  let cselSync = 0; let lastSyncId = null;
  let renderN = 0;
  const CSELECT = { sync(id) { cselSync += 1; lastSyncId = id; } };
  const ANIM = { paneIn() {} };
  const AC = {
    data() { return { series: [{ done: true }, { done: false }, { done: false }] }; },
    isDone(s) { return !!(s && s.done); },
  };

  const sandbox = {
    AC,
    FILTER: '',
    render() { renderN += 1; },
    document: {
      getElementById(id) { return id === 'aniFilterSel' ? sel : null; },
    },
    localStorage: {
      setItem(k, v) { lsStore[k] = String(v); },
      getItem(k) { return Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null; },
    },
    window: { CSELECT, ANIM },
    CSELECT,
    ANIM,
  };

  vm.runInNewContext(
    'var VIEW = "thumb", SORT = "recent", SORTDIR = "desc", FILTER = "";\n'
    + fns + '\n'
    + 'globalThis.api = { setFilter: setFilter, syncFilterUI: syncFilterUI, getFilter: function () { return FILTER; } };',
    sandbox
  );
  const api = sandbox.api;
  const hints = () => opts.map((o) => o.attrs['data-hint']);

  api.syncFilterUI();
  assert.equal(sel.value, '', '默认触发面显示全部');
  assert.deepEqual(hints(), ['3', '2', '1'], '菜单项右侧显示全部/未看完/已看完实时数量');
  assert.equal(active, false, '默认筛选无弱强调');
  assert.ok(cselSync >= 1 && lastSyncId === 'aniFilterSel', '同步 ui-select 触发面');

  api.setFilter('todo');
  assert.equal(api.getFilter(), 'todo');
  assert.equal(lsStore.aniFilter, 'todo', 'localStorage.aniFilter 写入');
  assert.equal(sel.value, 'todo', '触发面切到未看完');
  assert.equal(active, true, '非默认筛选带弱强调');
  assert.deepEqual(hints(), ['3', '2', '1'], '切换筛选后计数仍按整库统计');
  assert.equal(renderN, 1, '筛选变化触发重画');

  api.setFilter('');
  assert.equal(api.getFilter(), '');
  assert.equal(lsStore.aniFilter, '');
  assert.equal(sel.value, '', '复位到全部');
  assert.equal(active, false, '复位后弱强调消除');
  assert.equal(renderN, 2);

  api.setFilter('bogus');
  assert.equal(api.getFilter(), '', '非法筛选值回退全部');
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
test('3) 结构契约：无 aniMore/aniFilterPop；筛选/排序/方向三控件成组；旧分段按钮与 .anisep 已删', () => {
  const html = read('index.html');
  assert.equal(html.indexOf('id="aniMore"'), -1, 'index.html 不应再有 aniMore');
  assert.equal(html.indexOf('id="aniFilterPop"'), -1, 'index.html 不应再有 aniFilterPop');
  assert.ok(html.indexOf('class="anisortgroup"') >= 0, '应有 .anisortgroup 胶囊容器');
  assert.equal(html.indexOf('id="aniFilterSw"'), -1, '旧筛选分段按钮应已移除');
  assert.equal(html.indexOf('id="aniSortSw"'), -1, '旧排序分段按钮应已移除');
  assert.equal(html.indexOf('class="anisep"'), -1, '旧 .anisep 分隔线应已移除');

  const iFilter = html.indexOf('id="aniFilterSel"');
  const iSort = html.indexOf('id="aniSortSel"');
  const iDir = html.indexOf('id="aniSortDir"');
  assert.ok(iFilter >= 0 && iSort >= 0 && iDir >= 0, '筛选/排序/方向三控件节点都应存在');
  assert.ok(iFilter < iSort && iSort < iDir, 'DOM 顺序应为 筛选下拉 → 排序下拉 → 方向按钮');
  assert.ok(/<option value=""[^>]*>全部<\/option>/.test(html), '筛选默认「全部」');
  ['recent', 'name', 'count', 'score', 'year'].forEach((v) => {
    assert.ok(html.indexOf('value="' + v + '"') >= 0, '排序应包含 ' + v);
  });

  const ev = read('anime/events.js');
  assert.equal(ev.indexOf('aniFilterPop'), -1, 'events.js 不应再有 aniFilterPop');
  assert.equal(ev.indexOf('showFilterPop'), -1, 'events.js 不应再有 showFilterPop 悬停浮层');
  assert.equal(ev.indexOf("getElementById('aniMore')"), -1, 'events.js 不应再获取 aniMore');
  assert.ok(ev.indexOf('window.openAnimeMore = openAnimeMore') >= 0, 'events.js 应导出 window.openAnimeMore');
  assert.ok(ev.indexOf("bindSelectPref('aniFilterSel'") >= 0, '筛选下拉 change 接线');
  assert.ok(ev.indexOf("bindSelectPref('aniSortSel'") >= 0, '排序下拉 change 接线');
  assert.ok(ev.indexOf("getElementById('aniSortDir')") >= 0, '方向按钮点击接线');

  const flows = read('css/07-flows.css');
  assert.ok(/\.railresume \.rrcard\{[^}]*flex:0 0 100px/.test(flows), '.rrcard 应为 flex:0 0 100px');
  assert.ok(/\.railresume \.rrcard\{[^}]*width:100px/.test(flows), '.rrcard 宽度应为 100px');
  assert.equal(flows.indexOf('.anifpop'), -1, '07-flows 旧 .anifpop 规则应已删除');

  const ctrl = read('css/05c-controls.css');
  assert.equal(ctrl.indexOf('.anifpop'), -1, '05c 选择器列表不应再含 .anifpop');
  const animeCss = read('css/07c-anime-panels.css');
  assert.equal(animeCss.indexOf('.anisep'), -1, '07c 旧 .anisep 特例样式应已删除');
  assert.ok(/\.toolrow \.anisortgroup \.csel\{[^}]*min-width:64px/.test(animeCss), '下拉触发器内容自适应最小宽度防抖');
  assert.ok(/\.toolrow \.anisortgroup \.anisortdir:focus-visible\{[^}]*box-shadow:var\(--focus-ring\)/.test(animeCss),
    '方向按钮有焦点环');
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
