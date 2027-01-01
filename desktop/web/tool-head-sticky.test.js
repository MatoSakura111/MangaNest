'use strict';
/* 工具头常驻第二行契约：
   1) 漫画库 .libhead / 动画页 .anihead 常驻固定在顶栏正下方（position:fixed），不随滚动移动/隐藏/重现；
   2) 当前页 main 顶部固定让出工具头高度，内容在工具头下方滚动，工具头后面只有页面背景；
   3) 滚动态毛玻璃由 body.tool-head-scrolled 与 .rail.scrolled 同步切换（只做背景/底线淡入淡出，无位移动画）；
   4) tool-head-sticky.js 只做一次性量测（顶栏底边、工具头高度、左右内边距含滚动条槽宽）；
   5) 右侧窗口缩放命中条不再覆盖 main 的滚动条（窗口化时滚动条可点可拖）。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const SRC = read('tool-head-sticky.js');

function makeEl(opts) {
  opts = opts || {};
  return {
    hidden: !!opts.hidden,
    _h: opts.height == null ? 32 : opts.height,
    _rects: opts.rects == null ? 1 : opts.rects,
    offsetHeight: opts.height == null ? 32 : opts.height,
    getBoundingClientRect() { return { height: this._h, bottom: 50 }; },
    getClientRects() { return new Array(this._rects).fill({}); },
  };
}

function boot(opts) {
  opts = opts || {};
  const rootProps = {};
  const root = { style: { setProperty(k, v) { rootProps[k] = v; } } };
  const main = {
    scrollTop: 0,
    offsetWidth: opts.offsetWidth == null ? 1000 : opts.offsetWidth,
    clientWidth: opts.clientWidth == null ? 994 : opts.clientWidth,
    addEventListener() {},
  };
  const rail = { getBoundingClientRect() { return { bottom: 50 }; } };
  const libHead = makeEl({ height: opts.libH == null ? 32 : opts.libH, rects: opts.libRects == null ? 1 : opts.libRects });
  const aniHead = makeEl({ height: opts.aniH == null ? 34 : opts.aniH, rects: opts.aniRects == null ? 0 : opts.aniRects });
  const winListeners = {};
  const win = {
    addEventListener(t, fn) { (winListeners[t] = winListeners[t] || []).push(fn); },
    getComputedStyle() {
      return { paddingLeft: opts.pl || '24px', paddingRight: opts.pr || '24px' };
    },
  };
  const doc = {
    readyState: 'complete',
    documentElement: root,
    body: {},
    querySelector(sel) {
      if (sel === 'main') return main;
      if (sel === '.rail') return rail;
      if (sel === '#tab-lib .libhead') return libHead;
      if (sel === '#tab-anime .anihead') return aniHead;
      return null;
    },
    addEventListener() {},
  };
  const ctx = { window: win, document: doc, console, parseFloat, isFinite, Math };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return {
    win, main, libHead, aniHead, rootProps,
    api: win.MHToolHead,
    fire(type) { (winListeners[type] || []).slice().forEach((fn) => fn({})); },
  };
}

test('量测：写入顶栏底边、工具头高度、左右内边距（含滚动条槽宽）', () => {
  const t = boot();
  assert.equal(t.rootProps['--tool-head-top'], '50px');
  assert.equal(t.rootProps['--tool-head-h'], '32px');
  assert.equal(t.rootProps['--tool-head-pl'], '24px');
  assert.equal(t.rootProps['--tool-head-pr'], '30px', '右侧应加上滚动条槽宽 6px，工具头内容与下方内容对齐');
  t.aniHead._rects = 1; t.aniHead._h = 34; t.libHead._rects = 0;
  t.fire('mh:tabchange');
  assert.equal(t.rootProps['--tool-head-h'], '34px', '切到动画页后量到动画工具头高度');
});

test('量测：窄屏/无滚动条槽时跟随 main 内边距更新', () => {
  const t = boot({ pl: '20px', pr: '20px', offsetWidth: 800, clientWidth: 800 });
  assert.equal(t.rootProps['--tool-head-pl'], '20px');
  assert.equal(t.rootProps['--tool-head-pr'], '20px');
  t.main.offsetWidth = 900; t.main.clientWidth = 894;
  t.fire('resize');
  assert.equal(t.rootProps['--tool-head-pr'], '26px');
});

test('CSS：工具头常驻固定、与上栏同材质，只有背景/底线淡入淡出，无位移动画', () => {
  const controls = read('css/05c-controls.css');
  const anime = read('css/07c-anime-panels.css');
  const shell = read('css/10-shell.css');
  for (const [name, css, sel] of [['libhead', controls, '#tab-lib .libhead'], ['anihead', anime, '#tab-anime .anihead']]) {
    const baseStart = css.indexOf(sel + '{');
    assert.ok(baseStart >= 0, name + ' 缺少常驻规则');
    const base = css.slice(baseStart, css.indexOf('}', baseStart));
    assert.ok(/position:fixed/.test(base), name + ' 应常驻固定（非 sticky）');
    assert.ok(/top:var\(--tool-head-top, var\(--rail-h, 50px\)\)/.test(base), name + ' 固定在顶栏正下方');
    assert.ok(/left:0;right:0/.test(base), name + ' 通栏贴边');
    assert.ok(/padding-left:var\(--tool-head-pl/.test(base) && /padding-right:var\(--tool-head-pr/.test(base), name + ' 内容对齐');
    assert.ok(/transition:background-color var\(--t-mid\)/.test(base), name + ' 背景淡入淡出');
    const glassSel = 'body.tool-head-scrolled ' + sel;
    const glassStart = css.indexOf(glassSel + '{');
    assert.ok(glassStart >= 0, name + ' 缺少滚动态毛玻璃规则');
    const glass = css.slice(glassStart, css.indexOf('}', glassStart));
    assert.ok(/background:var\(--chrome-bg\)/.test(glass), name + ' 背景同 .rail.scrolled');
    assert.ok(/backdrop-filter:blur\(var\(--glass-blur,0px\)\) saturate\(1\.4\)/.test(glass), name + ' 模糊同上栏');
    assert.ok(/box-shadow:inset 0 -1px 0 var\(--hair\)/.test(glass), name + ' 底部单条 hairline');
  }
  assert.ok(!/position:\s*sticky/.test(controls.slice(controls.indexOf('#tab-lib .libhead{'), controls.indexOf('}', controls.indexOf('#tab-lib .libhead{')))), 'libhead 不应再用 sticky');
  assert.ok(!/position:\s*sticky/.test(anime.slice(anime.indexOf('#tab-anime .anihead{'), anime.indexOf('}', anime.indexOf('#tab-anime .anihead{')))), 'anihead 不应再用 sticky');
  assert.ok(!/is-pinned|toolHeadPin/.test(controls + anime + shell), '不应有吸附位移/重现动画');
  assert.ok(shell.includes('body[data-tab="lib"] main') && shell.includes('body[data-tab="anime"] main')
    && shell.includes('margin-top:var(--tool-head-h, 32px)'), '漫画库/动画页 main 顶部固定让出工具头高度');
  assert.ok(shell.includes('body[data-tab="lib"]:not(.online-mode-on) main') && shell.includes('padding-top:8px'), '工具头与下方内容贴紧');
  assert.ok(shell.includes('body[data-tab="lib"].online-mode-on main{margin-top:0;}'), '在线源模式无工具头时还原');
  assert.ok(/\.libhead \+ \.railresume,\s*\.anihead \+ \.railresume\{margin-top:0;\}/.test(read('css/07-flows.css')), '继续观看栏紧跟工具头时不再额外加间距');
  assert.ok(shell.includes('body[data-tab="lib"]:not(.online-mode-on).tool-head-scrolled .rail.scrolled'), '拼接时隐藏上栏底线');
});

test('接线：topbar 同步切换 tool-head-scrolled；脚本在 topbar 之前注册', () => {
  const topbar = read('topbar.js');
  assert.ok(topbar.includes("classList.toggle('tool-head-scrolled'"), 'topbar 应同步工具头滚动态');
  assert.ok(!topbar.includes('railPending'), '不再需要延迟上栏玻璃的门控');
  const html = read('index.html');
  const a = html.indexOf('<script src="/tool-head-sticky.js"></script>');
  const b = html.indexOf('<script src="/topbar.js"></script>');
  assert.ok(a >= 0 && b >= 0 && a < b, 'tool-head-sticky.js 应在 topbar.js 之前加载');
  assert.equal(html.split('src="/tool-head-sticky.js"').length - 1, 1, '脚本只注册一次');
});

test('主内容区滚动条命中区扩大但视觉滑块不变宽', () => {
  const css = read('css/05d-chrome.css');
  assert.ok(/main::-webkit-scrollbar\{width:16px;\}/.test(css), 'main 滚动条命中区应扩到 16px');
  const m = css.match(/main::-webkit-scrollbar-thumb\{([^}]*)\}/);
  assert.ok(m && /border-left:11\.5px solid transparent/.test(m[1])
    && /border-right:1\.5px solid transparent/.test(m[1]),
    '滑块用透明左边框扩大命中盒，content-box 视觉宽度保持 3px');
});

test('右侧滚动条修复：不再有覆盖滚动条的 shEdgeR 命中条，edgeAt 跳过滚动条区', () => {
  const shell = read('shell.js');
  assert.ok(!shell.includes("['shEdgeR'"), '不应再创建覆盖滚动条的 shEdgeR');
  assert.ok(shell.includes('inScrollbarZone'), 'edgeAt 应跳过 main 滚动条区域');
  assert.ok(/if \(r && inScrollbarZone\(x, y\)\) r = false;/.test(shell), '滚动条区不抢右边缘缩放');
});
