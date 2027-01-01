'use strict';
/* 工具头常驻第二行契约：
   1) 漫画库 .libhead / 动画页 .anihead 位于 .stage 的独立 .toolrow 行（section 之外），
      不随滚动移动、不受页签切换 section transform 动画影响、不隐藏/重现；
   2) 当前页 main 顶部固定 8px 内边距贴紧工具头；滚动态毛玻璃由 body.tool-head-scrolled 与顶栏同步切换；
   3) tool-head-sticky.js 只做一次性量测（左右内边距含滚动条槽宽）；
   4) 右侧滚动条命中区 16px、视觉滑块仍 3px；右侧窗口缩放不再盖住滚动条。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const SRC = read('tool-head-sticky.js');

function boot(opts) {
  opts = opts || {};
  const rootProps = {};
  const root = { style: { setProperty(k, v) { rootProps[k] = v; } } };
  const main = {
    scrollTop: 0,
    offsetWidth: opts.offsetWidth == null ? 1000 : opts.offsetWidth,
    clientWidth: opts.clientWidth == null ? 984 : opts.clientWidth,
    addEventListener() {},
  };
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
    querySelector(sel) { return sel === 'main' ? main : null; },
    addEventListener() {},
  };
  const ctx = { window: win, document: doc, console, parseFloat, isFinite, Math };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return {
    win, main, rootProps, api: win.MHToolHead,
    fire(type) { (winListeners[type] || []).slice().forEach((fn) => fn({})); },
  };
}

test('量测：写入左右内边距（含 16px 滚动条槽宽）并随 resize 更新', () => {
  const t = boot();
  assert.equal(t.rootProps['--tool-head-pl'], '24px');
  assert.equal(t.rootProps['--tool-head-pr'], '40px', '右侧应加上滚动条槽宽 16px，工具头内容与下方内容对齐');
  t.main.offsetWidth = 900; t.main.clientWidth = 884;
  t.fire('resize');
  assert.equal(t.rootProps['--tool-head-pr'], '40px');
  const t2 = boot({ pl: '20px', pr: '20px', offsetWidth: 800, clientWidth: 784 });
  assert.equal(t2.rootProps['--tool-head-pl'], '20px');
  assert.equal(t2.rootProps['--tool-head-pr'], '36px');
});

test('HTML 结构：工具头移到 .toolrow（section 之外），位于 main 之前', () => {
  const html = read('index.html');
  const tool = html.indexOf('<div class="toolrow" id="toolRow">');
  const main = html.indexOf('<main>');
  assert.ok(tool >= 0 && main > tool, 'toolrow 应在 main 之前');
  const libHead = html.indexOf('<div class="libhead">');
  const aniHead = html.indexOf('<div class="anihead">');
  assert.ok(libHead > tool && libHead < main, 'libhead 应在 toolrow 内');
  assert.ok(aniHead > tool && aniHead < main, 'anihead 应在 toolrow 内');
  const libSec = html.slice(html.indexOf('<section id="tab-lib">'), html.indexOf('<section id="tab-anime">'));
  const aniSec = html.slice(html.indexOf('<section id="tab-anime">'), html.indexOf('<section id="tab-dl">'));
  assert.ok(!/class="libhead"/.test(libSec), 'libhead 不应再在 tab-lib 内');
  assert.ok(!/class="anihead"/.test(aniSec), 'anihead 不应再在 tab-anime 内');
});

test('CSS：工具头为独立 grid 行、按页签显示、与上栏同材质淡入淡出，无 fixed/sticky/位移动画', () => {
  const shell = read('css/10-shell.css');
  const chrome = read('css/05d-chrome.css');
  const workspace = read('css/05-workspace.css');
  assert.ok(/\.toolrow\{grid-column:1;grid-row:2;/.test(shell), '.toolrow 应为 stage 第 2 行');
  assert.ok(/\.toolrow \.libhead,\s*\.toolrow \.anihead\{[^}]*display:none;[^}]*width:100%;[^}]*padding-left:var\(--tool-head-pl/.test(shell),
    '工具头默认隐藏并铺满行宽、内边距对齐内容');
  assert.ok(shell.includes('body[data-tab="lib"]:not(.online-mode-on) .toolrow .libhead'), '漫画页显示 libhead（在线源隐藏）');
  assert.ok(shell.includes('body[data-tab="anime"] .toolrow .anihead{display:flex;}'), '动画页显示 anihead');
  const glassStart = shell.indexOf('body.tool-head-scrolled .toolrow .libhead');
  assert.ok(glassStart >= 0, '缺少滚动态毛玻璃规则');
  const glass = shell.slice(glassStart, shell.indexOf('}', glassStart));
  assert.ok(/background:var\(--chrome-bg\)/.test(glass), '背景同 .rail.scrolled');
  assert.ok(/backdrop-filter:blur\(var\(--glass-blur,0px\)\) saturate\(1\.4\)/.test(glass), '模糊同上栏');
  assert.ok(/box-shadow:inset 0 -1px 0 var\(--hair\)/.test(glass), '底部单条 hairline');
  assert.ok(!/position:\s*fixed|position:\s*sticky/.test(shell.slice(shell.indexOf('.toolrow{'), shell.indexOf('/* 漫画库/动画页内容区顶部贴紧'))),
    '工具头不应再用 fixed/sticky');
  assert.ok(!/is-pinned|toolHeadPin/.test(shell + chrome), '不应有吸附位移动画');
  assert.ok(shell.includes('body[data-tab="lib"]:not(.online-mode-on) main') && shell.includes('padding-top:8px'), '工具头与下方内容贴紧');
  assert.ok(/grid-template-rows:\s*auto auto minmax\(0,\s*1fr\) auto;/.test(chrome), 'stage 应为 4 行（rail/toolrow/main/statusbar）');
  assert.ok(/main \{\s*grid-column: 1;\s*grid-row: 3;/.test(chrome), 'main 应在第 3 行');
  assert.ok(/\.statusbar \{\s*grid-column: 1 \/ -1;\s*grid-row: 4;/.test(chrome), 'statusbar 应在第 4 行');
  assert.ok(workspace.includes('grid-template-rows:auto auto minmax(0,1fr) auto;'), '窄屏 stage 也应 4 行');
  assert.ok(read('css/05c-controls.css').includes('body.has-page .stage > .toolrow'), '详情子页隐藏工具头行');
  assert.ok(read('css/12-player-dock.css').includes('body.pd-vid .stage > .toolrow'), '播放器模式隐藏工具头行');
  assert.ok(/#tab-lib > \.railresume,\s*#tab-anime > \.railresume\{margin-top:0;\}/.test(read('css/07-flows.css')), '继续观看栏紧跟工具头');
  const animeCss = read('css/07c-anime-panels.css');
  assert.ok(/\.toolrow \.anisortgroup \.seg\{[^}]*background:transparent;padding:0;border:0;box-shadow:none/.test(animeCss),
    '筛选/排序内层 seg 去掉外壳（工具头移到 toolrow 后选择器仍要命中）');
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
