'use strict';

/* 「每行列数」删除 + 封面清晰度分级 的契约守护测试。
 *  1) 设置面板已无「每行列数」控件 / 事件绑定 / 存取函数；
 *  2) 旧 config 里残留的非 auto 列数被忽略，网格永远走自动响应式；
 *  3) 书库封面请求宽度高于原 280（大屏 / 高 DPI 自动升到 480 / 560）；
 *  4) 动画搜索页封面保持中等宽度（240），明显低于书库。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function loadCover(env) {
  const sandbox = {
    window: {},
    encodeURIComponent,
    Number, String, Boolean, Math, Object,
    escAttr: (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    LIBPURE: { isContainerBook() { return false; } },
    LIB: { books: [], isQueued() { return false; } },
    LIBMERGE: { others() { return []; } },
  };
  if (env && env.mhThumbW !== undefined) sandbox.window.MH_THUMB_W = env.mhThumbW;
  vm.createContext(sandbox);
  vm.runInContext(read('lib-cover.js'), sandbox);
  return sandbox;
}

function loadPrefs() {
  const sandbox = {
    post: () => {},
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    applyThumbSize: () => {},
    Number, String, Boolean, Math, Object, Array, JSON, isFinite,
  };
  vm.createContext(sandbox);
  vm.runInContext(read('lib-prefs.js'), sandbox);
  return sandbox;
}

function loadCols() {
  const src = read('core/layout.js');
  const start = src.indexOf('var THUMB_COL_IDEAL_W');
  const end = src.indexOf('(function initThumbCols()');
  assert.ok(start >= 0 && end > start, 'column controller block not found');
  return src.slice(start, end);
}

test('设置面板已彻底移除「每行列数」控件与事件绑定', () => {
  const menuSrc = read(path.join('lib-actions', 'menu.js'));
  assert.ok(!/libPickThumbCols/.test(menuSrc), 'menu.js 不应残留 libPickThumbCols');
  assert.ok(!/每行列数/.test(menuSrc), 'menu.js 不应残留「每行列数」文案');
  assert.ok(!/data-a="thumbcols"/.test(menuSrc), 'menu.js 不应残留 thumbcols 按钮');

  const animeSrc = read(path.join('anime', 'events.js'));
  assert.ok(!/每行列数/.test(animeSrc), 'anime/events.js 不应残留「每行列数」文案');
  assert.ok(!/data-am="thumbcols"/.test(animeSrc), 'anime/events.js 不应残留 thumbcols 按钮');
  assert.ok(!/libPickThumbCols/.test(animeSrc), 'anime/events.js 不应再调用已删除的函数');
});

test('PREF 不再暴露 thumbCols / setThumbCols', () => {
  const prefs = loadPrefs();
  const PREF = prefs.PREF;
  assert.ok(PREF && typeof PREF === 'object', 'PREF 应已加载');
  assert.equal('thumbCols' in PREF, false, 'PREF 不应再有 thumbCols getter');
  assert.equal(typeof PREF.setThumbCols, 'undefined', 'PREF 不应再有 setThumbCols');
});

test('旧 config 非 auto 列数被忽略：applyThumbSize 始终走自动响应式', () => {
  const block = loadCols();
  const vars = {};
  const grid = { clientWidth: 925, style: { setProperty() {}, removeProperty() {} } };
  const ctx = vm.createContext({
    PREF: { thumbCols: 7 }, // 旧配置残留的固定 7 列
    document: {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, removeProperty: (k) => { delete vars[k]; } } },
      querySelectorAll: () => [grid],
      querySelector: () => null,
    },
    window: { innerWidth: 1163, devicePixelRatio: 1 },
  });
  vm.runInContext(block, ctx);
  ctx.applyThumbSize();
  // 925 / 198 = 4.67 -> 自动 5 列（绝不是旧配置锁死的 7）
  assert.equal(vars['--thumb-cols'], '5');
});

test('书库里置封面请求宽度高于原 280（按 dpr 升档到 480 / 560 / 640 / 720）', () => {
  const high = loadCover({ mhThumbW: 900 });
  const w = high.libCoverThumbWidth();
  assert.ok(w > 280, '书库封面宽度应高于原 280，实际 ' + w);
  assert.equal(w, 720);
  // 书卡实际拼出的 URL：宽档生效
  const url = high.libCoverUrl({ thumbSource: 'local', id: 42 }, false, w);
  assert.equal(url, '/api/thumb/42?w=720&fit=cover');
  // coverThumbSrc 传来的宽档保持不被降回 280
  const passed = high.coverThumbSrc('/api/thumb/42?w=720');
  const sw = Number((/w=(\d+)/.exec(passed) || [])[1]);
  assert.ok(sw > 280, 'coverThumbSrc 传递的宽度应 > 280，实际 ' + sw);
});

test('动画搜索页封面保持中等宽度且低于书库', () => {
  const cardsSrc = read(path.join('anime', 'cards.js'));
  assert.ok(/mhAnimeCoverSrc\(\s*s\.cover\s*,\s*gW\s*\)/.test(cardsSrc),
    '动画卡片封面应按位置档位 gW 请求（1x 下为中等宽度 240）');
  assert.ok(/var gW = animeGridCoverWidth\(_gridCardW, dpr\)/.test(cardsSrc),
    '动画卡片封面宽度须按卡片 CSS 宽×DPR 取档，不再写死 240');
  assert.ok(!/mhAnimeCoverSrc\(\s*s\.cover\s*,\s*240\s*\)/.test(cardsSrc),
    '动画卡片封面不应再写死 240');

  const c = loadCover();
  const searchUrl = c.mhAnimeCoverSrc('https://example.com/a.jpg', 240);
  const searchW = Number((/w=(\d+)/.exec(searchUrl) || [])[1]);
  assert.equal(searchW, 240);

  const libW = loadCover({ mhThumbW: 900 }).libCoverThumbWidth();
  assert.ok(searchW < libW, '搜索页封面宽度（' + searchW + '）应低于书库（' + libW + '）');
});
