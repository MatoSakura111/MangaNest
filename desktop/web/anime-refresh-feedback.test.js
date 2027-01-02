'use strict';
/* 动画区刷新反馈行为回归：
   1) 动画页点 #reloadLib 走 MHANIME.reload（不碰漫画 loadLibrary），按钮 loading→done，
      #aniBody 获得 libflash，toast 报动画部数；
   2) 漫画页保持原路径 loadLibrary(true) + toast 漫画部数；
   3) 动画刷新失败/抛错时按钮回 idle 且提示失败。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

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

function extractRefresh(src) {
  const start = src.indexOf('async function refreshLibrary(');
  assert.ok(start >= 0, '找不到 refreshLibrary');
  return sliceBlock(src, start);
}

function makeClassList(rec) {
  const set = new Set();
  return {
    add(c) { set.add(c); if (rec) rec.push(c); },
    remove(c) { set.delete(c); },
    contains(c) { return set.has(c); },
  };
}

function makeHarness(opts) {
  opts = opts || {};
  const src = read('lib-controller.js');
  const fnSrc = extractRefresh(src);
  const timers = [];
  const phases = [];
  const toasts = [];
  const calls = { loadLibrary: [], cloud: [] };
  const btn = { classList: makeClassList(), offsetWidth: 10 };
  const box = { classList: makeClassList(), offsetWidth: 10 };
  const aniBody = { classList: makeClassList(), offsetWidth: 10 };
  const document = {
    body: { dataset: { tab: opts.tab || 'anime' }, getAttribute(n) { return n === 'data-tab' ? this.dataset.tab : null; } },
    getElementById(id) {
      if (id === 'reloadLib') return btn;
      if (id === 'libContent') return box;
      if (id === 'aniBody') return aniBody;
      return null;
    },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document,
    ANIM: { buttonLoading(b, st) { phases.push(st); } },
    toast(msg, ms, bad) { toasts.push({ msg, ms, bad: !!bad }); },
    LIB: { cloudMode: !!opts.cloudMode, books: new Array(opts.books == null ? 12 : opts.books).fill({}) },
    loadLibrary: async (force) => { calls.loadLibrary.push(force); },
    renderCloudList: async (el, force) => { calls.cloud.push(force); },
    mustGet: (id) => (id === 'libContent' ? box : null),
    MHANIME: opts.MHANIME || {},
    AC: opts.AC || { data() { return { series: new Array(opts.series == null ? 3 : opts.series).fill({}) }; } },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fnSrc, sandbox);
  return { fn: sandbox.refreshLibrary, btn, box, aniBody, phases, toasts, calls, timers, sandbox };
}

async function flush() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

test('1) 动画页刷新：调 MHANIME.reload，不调 loadLibrary，loading→done，aniBody flash，toast 动画部数', async () => {
  let resolveReload = null;
  let reloadArgs = null;
  const h = makeHarness({
    tab: 'anime',
    books: 12,
    series: 3,
    MHANIME: {
      reload: (...args) => {
        reloadArgs = args;
        return new Promise((res) => { resolveReload = res; });
      },
    },
  });
  const p = h.fn();
  await flush();
  assert.ok(reloadArgs, '应调用 MHANIME.reload');
  assert.equal(reloadArgs[0], true, '应带 force=true 以绕过 BUSY');
  assert.deepEqual(Array.from(h.phases), ['loading'], '等待期间按钮处于 loading');
  assert.equal(h.calls.loadLibrary.length, 0, '动画页不应调用漫画 loadLibrary');
  assert.equal(h.toasts.length, 0, '未完成前不弹 toast');
  resolveReload(true);
  await p;
  assert.equal(h.calls.loadLibrary.length, 0);
  assert.deepEqual(Array.from(h.phases), ['loading', 'done'], '完成后按钮 done');
  assert.equal(h.aniBody.classList.contains('libflash'), true, 'aniBody 应获得 libflash');
  assert.equal(h.box.classList.contains('libflash'), false, '漫画容器不应被加 libflash');
  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0].msg, /已刷新/);
  assert.match(h.toasts[0].msg, /3 部/);
  assert.doesNotMatch(h.toasts[0].msg, /12 部/);
  assert.equal(h.toasts[0].bad, false);
});

test('2) 漫画页刷新：保持原路径调 loadLibrary(true)，不调 MHANIME.reload，toast 漫画部数', async () => {
  let animeReloaded = 0;
  const h = makeHarness({
    tab: 'lib',
    books: 12,
    series: 3,
    MHANIME: { reload() { animeReloaded += 1; return Promise.resolve(true); } },
  });
  await h.fn();
  assert.equal(animeReloaded, 0, '漫画页不应调用 MHANIME.reload');
  assert.deepEqual(Array.from(h.calls.loadLibrary), [true], '应调 loadLibrary(true)');
  assert.equal(h.box.classList.contains('libflash'), true, 'libContent 应获得 libflash');
  assert.equal(h.aniBody.classList.contains('libflash'), false);
  assert.deepEqual(Array.from(h.phases), ['loading', 'done']);
  assert.equal(h.toasts.length, 1);
  assert.match(h.toasts[0].msg, /已刷新 · 12 部/);
});

test('3) 动画刷新失败：reload resolve(false) 或抛错 → 按钮回 idle，提示失败文案', async () => {
  const h1 = makeHarness({
    tab: 'anime',
    MHANIME: { reload: async () => false },
  });
  await h1.fn();
  assert.deepEqual(Array.from(h1.phases), ['loading', 'idle'], 'resolve(false) 后按钮回 idle');
  assert.equal(h1.aniBody.classList.contains('libflash'), true, 'finally 仍做 flash');
  assert.equal(h1.toasts.length, 1);
  assert.equal(h1.toasts[0].msg, '刷新失败，请重试');
  assert.equal(h1.toasts[0].bad, true, '失败 toast 带 bad 样式');
  assert.equal(h1.calls.loadLibrary.length, 0);
  assert.equal(h1.box.classList.contains('libflash'), false);

  const h2 = makeHarness({
    tab: 'anime',
    MHANIME: { reload: async () => { throw new Error('boom'); } },
  });
  await h2.fn();
  assert.deepEqual(Array.from(h2.phases), ['loading', 'idle'], '抛错后按钮不卡死转圈');
  assert.equal(h2.toasts.length, 1);
  assert.equal(h2.toasts[0].msg, '刷新失败，请重试');
  assert.equal(h2.toasts[0].bad, true);
  assert.equal(h2.calls.loadLibrary.length, 0);
});

test('4) 动画成功但取不到 series 时回退文案；CSS 选择器组已纳入 #aniBody', async () => {
  const h = makeHarness({
    tab: 'anime',
    MHANIME: { reload: async () => true },
    AC: { data() { return null; } },
  });
  await h.fn();
  assert.deepEqual(Array.from(h.phases), ['loading', 'done']);
  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].msg, '动画库已刷新');
  assert.equal(h.toasts[0].bad, false);

  const css = read('css/02-library.css');
  assert.ok(css.includes('#libContent.libflash,#aniBody.libflash{animation:mhFlash var(--t-slow) var(--ease-out) both}'),
    'libflash 规则应原地扩选择器组纳入 #aniBody');
});
