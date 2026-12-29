'use strict';
/* 动画小窗（独立 OS owned 子窗 /mini.html）体验修正回归：
   ① 初始 320×180 在常见主窗下保持不变且不超上限；
   ② 主窗缩小后按「面积 ≤ 主窗 1/4」实时收敛、主窗放大只放开上限不自动撑大；
   ③ 最小宽 ≥ 左上拖动把手 + 右上四按钮 + 间距（数值取自真实 CSS），最小高合理；
   ④ Esc 在小窗激活时绝不关小窗/停播放；弹层优先照常关弹层。
   纯尺寸函数 clampMiniSize/projectResize 直接 vm 加载 mini-page.js；
   Esc 走 core/base.js 的 MHESC.back（与 Esc 完全同一入口 backAction）。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const RATIO = 9 / 16;

/* ---------------------- 纯尺寸函数：加载 mini-page.js ---------------------- */
function loadMiniPage() {
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    setTimeout() { return 0; }, clearTimeout() {},
    setInterval() { return 0; }, clearInterval() {},
    document: {
      body: { classList: { contains: (c) => c !== 'miniwin' } },
      getElementById() { return null; },
      addEventListener() {},
      hidden: false,
    },
    innerWidth: 320, innerHeight: 180,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('mini-page.js'), sandbox);
  const api = sandbox.window.MHMINI_PAGE;
  assert.equal(typeof api, 'object', 'mini-page.js 必须导出 window.MHMINI_PAGE');
  assert.equal(typeof api.clampMiniSize, 'function', 'clampMiniSize 必须可测');
  assert.equal(typeof api.projectResize, 'function');
  assert.equal(typeof api.maxBounds, 'function');
  return api;
}
const MP = loadMiniPage();

/* ------------------------------ ① 初始尺寸 ------------------------------ */
test('① 初始 320×180 在 1280×800 / 1920×1080 下保持不变且不超上限', () => {
  for (const [aw, ah] of [[1280, 800], [1920, 1080]]) {
    const c = MP.clampMiniSize(320, 180, aw, ah);
    assert.equal(c.w, 320, `${aw}×${ah}：初始宽保持 320`);
    assert.equal(c.h, 180, `${aw}×${ah}：初始高保持 180`);
    assert.ok(c.maxW >= 320, `${aw}×${ah}：上限不小于初始宽`);
    assert.ok(320 * 180 <= (aw * ah) / 4 + 1e-6, `${aw}×${ah}：初始面积 ≤ 主窗 1/4`);
    assert.ok(Math.abs(c.h / c.w - RATIO) < 0.01, '初始保持 16:9');
  }
});

/* --------------------- ② 主窗 resize：收敛 / 不自动放大 --------------------- */
test('② 主窗缩小到一半→超限小窗收敛进新上限；主窗放大→只放开上限不撑大', () => {
  // 主窗 1280×800 时 600 宽是合法尺寸（面积 600×338≈20.3万 ≤ 25.6万）。
  const big = MP.clampMiniSize(600, null, 1280, 800);
  assert.equal(big.w, 600, '主窗大时 600 合法、不被缩');

  // 主窗缩到一半 640×400：实时重算上限，600 超限 → 收敛进新上限内。
  const half = MP.clampMiniSize(600, null, 640, 400);
  assert.ok(half.w < 600, '主窗减半后小窗被温和缩小');
  assert.ok(half.w <= half.maxW, '收敛后宽 ≤ 新实时上限');
  // 面积上限：maxW×maxW×aspect ≤ appW×appH/4（构造性，允许取整级误差）。
  assert.ok(half.maxW * half.maxW * RATIO <= (640 * 400) / 4 + 2, '上限面积 ≤ 主窗 1/4');
  assert.ok(half.w * half.h <= (640 * 400) / 4 + 400, '收敛后实际面积 ≈ 主窗 1/4（含取整）');
  assert.ok(Math.abs(half.h / half.w - RATIO) < 0.01, '收敛后仍保持 16:9');

  // 主窗放大：上限变大，但同样的当前尺寸不会被自动撑大。
  const limitSmall = MP.maxBounds(1280, 800).maxW;
  const limitBig = MP.maxBounds(1920, 1080).maxW;
  assert.ok(limitBig > limitSmall, '主窗放大后上限更高（允许继续往上放大）');
  assert.equal(MP.clampMiniSize(400, null, 1920, 1080).w, 400, '主窗放大不自动把当前小窗撑大');
  assert.equal(MP.clampMiniSize(400, null, 1280, 800).w, 400, '同一当前尺寸保持原值');
});

/* ------------------------------ ③ 最小尺寸不重叠 ------------------------------ */
test('③ 最小宽 ≥ 左上拖动把手 + 右上四按钮(含gap) + 右内距 + 间距；最小高合理', () => {
  const css = read('css/05g-mini.css');
  const rule = (sel) => {
    const m = new RegExp('\\' + '.' + sel.replace(/\./g, '\\.') + '\\{([^}]*)\\}').exec(css);
    assert.ok(m, `应找到 ${sel} 规则`);
    return m[1];
  };
  const gripRule = rule('pdmini-grip');
  const ctlRule = rule('pdmini-ctl');
  const btnRule = rule('pdmini-btn');
  const gripLeft = Number(/left:\s*(\d+)px/.exec(gripRule)[1]);
  const gripWidth = Number(/width:\s*(\d+)px/.exec(gripRule)[1]);
  const gap = Number(/gap:\s*(\d+)px/.exec(ctlRule)[1]);
  const rightInset = Number(/right:\s*(\d+)px/.exec(ctlRule)[1]);
  const btnWidth = Number(/width:\s*(\d+)px/.exec(btnRule)[1]);
  const btnCount = (read('mini.html').match(/class="pdmini-btn/g) || []).length;
  assert.equal(btnCount, 4, '小窗右上四按钮');

  const buttonsTotal = btnCount * btnWidth + (btnCount - 1) * gap;
  const dragZone = gripLeft + gripWidth;
  const safeGap = 16;
  const minNeeded = dragZone + rightInset + buttonsTotal + safeGap;

  const minW = MP.clampMiniSize(320, 180, 1280, 800).minW;
  assert.ok(minW >= minNeeded,
    `最小宽 ${minW} 必须 ≥ 把手 ${dragZone}+按钮 ${buttonsTotal}+右内距 ${rightInset}+间距 ${safeGap} = ${minNeeded}`);
  const minH = MP.clampMiniSize(320, 180, 1280, 800).minH;
  assert.equal(minH, Math.round(minW * RATIO), '最小高与最小宽同守 16:9');
  assert.ok(minH >= 120, '最小高足以放下顶栏/手柄而不挤压');
  // 布局约束：把手右缘 + 间距 不越界到按钮左缘。
  assert.ok(minW - rightInset - buttonsTotal >= dragZone + safeGap, '把手与按钮在最小宽下不重叠');
});

/* ------------------------------- ④ Esc 层级 ------------------------------- */
function loadEsc() {
  const base = read('core/base.js');
  const start = base.indexOf('window.MHESC = (function () {');
  const end = base.indexOf('var _shortcutEscPop', start);
  assert.ok(start >= 0 && end > start, '定位 core/base.js 的 MHESC IIFE');
  const code = base.slice(start, end);
  const body = { dataset: { tab: 'anime' }, classList: { contains: () => false, toggle() {}, add() {}, remove() {} } };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document: { body, getElementById() { return null; }, addEventListener() {} },
    MHMOTION: { hide() {}, hideMenu() {} },
    addEventListener() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox;
}

test('④ Esc：小窗激活时绝不关小窗/停播放；有弹层先关弹层', () => {
  const escLog = [];
  let open = true;
  // 小窗激活、无弹层、无子页：Esc 不调用 player.escape（不关小窗/不停播放）。
  const s1 = loadEsc();
  s1.window.MHPLAYER = { isOpen: () => open, isMini: () => true, escape: () => { escLog.push('player'); open = false; }, hasLayer: () => false };
  assert.equal(s1.window.MHESC.back(), false, '仅小窗开着时返回不处理');
  assert.deepEqual(escLog, [], '不调用 player.escape');
  assert.equal(open, true, '小窗/播放保持');

  // 小窗 + 顶层模态框：Esc 关弹层（弹层优先），不动小窗。
  const s2 = loadEsc();
  const log2 = [];
  s2.window.MHPLAYER = { isOpen: () => true, isMini: () => true, escape: () => log2.push('player'), hasLayer: () => false };
  let popModal = null;
  popModal = s2.window.MHESC.push(() => { log2.push('modal'); popModal(); }, { modal: true });
  assert.equal(s2.window.MHESC.back(), true, '有模态框时 Esc 被处理');
  assert.deepEqual(log2, ['modal'], '先关弹层，不碰小窗播放器');

  // 小窗 + 当前标签子页：Esc 退子页，不关小窗。
  const s3 = loadEsc();
  const log3 = [];
  s3.window.MHPLAYER = { isOpen: () => true, isMini: () => true, escape: () => log3.push('player'), hasLayer: () => false };
  let popPage = null;
  popPage = s3.window.MHESC.push(() => { log3.push('page'); popPage(); }, { page: true });
  assert.equal(s3.window.MHESC.back(), true);
  assert.deepEqual(log3, ['page'], '小窗时 Esc 只退子页，不关小窗');
  assert.equal(s3.window.MHESC.back(), false, '子页退完再按 Esc 对小窗无副作用');
  assert.deepEqual(log3, ['page'], '仍然不调用 player.escape');

  // 小窗 + 播放器自身弹层（右键菜单/连播卡等 hasLayer）：Esc 让播放器收那一层，仍不关小窗。
  const s4 = loadEsc();
  const log4 = [];
  s4.window.MHPLAYER = { isOpen: () => true, isMini: () => true, escape: () => log4.push('layer'), hasLayer: () => true };
  assert.equal(s4.window.MHESC.back(), true, '播放器压着更上层时 Esc 交给它收层');
  assert.deepEqual(log4, ['layer'], '收的是播放器自己的弹层，不是关小窗');
});
