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
