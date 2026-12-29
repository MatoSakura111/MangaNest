'use strict';
/* init.js / lib-controller/library.js 可见轮询行为测试：
   在 vm 沙箱跑真实生产函数，验证 document.hidden 时跳过回调、不偷加任务超时计数，
   恢复可见后正常执行且原 clearInterval 句柄语义不变。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const BASE_SRC = read('core/base.js');
const MH_VISIBLE_SRC = BASE_SRC.slice(BASE_SRC.indexOf('function mhVisibleEvery('));
if (!MH_VISIBLE_SRC.includes('function mhVisibleEvery(')) throw new Error('core/base.js 缺少 mhVisibleEvery');

function fakeIntervals() {
  let nextId = 1;
  const intervals = new Map();
  const cleared = [];
  return {
    intervals,
    cleared,
    setInterval(fn, ms) { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { cleared.push(id); intervals.delete(id); },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('core/base.js mhVisibleEvery：隐藏时零调用业务回调，恢复可见即执行，返回值可原样 clearInterval', () => {
  const timers = fakeIntervals();
  const sandbox = {
    console, String, Number, Object, Array, Error,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    document: { hidden: true },
  };
  vm.createContext(sandbox);
  vm.runInContext(MH_VISIBLE_SRC, sandbox, { filename: 'core/base.js#mhVisibleEvery' });

  let calls = 0;
  let argsSeen = null;
  const handle = sandbox.mhVisibleEvery(function (a, b) { calls++; argsSeen = [a, b]; return calls; }, 700);
  assert.equal(timers.intervals.size, 1, '应注册恰好一个原生 interval');
  const rec = timers.intervals.get(handle);
  assert.equal(rec.ms, 700, 'ms 原样透传给原生 setInterval');
  assert.equal(typeof rec.fn, 'function', '传给原生 setInterval 的是 wrapper 而非业务函数');

  for (let i = 0; i < 12; i++) rec.fn();
  assert.equal(calls, 0, 'document.hidden 时连调 12 次业务回调必须零执行');

  sandbox.document.hidden = false;
  const ret = rec.fn();
  assert.equal(calls, 1, '恢复可见后立即执行一次');
  assert.equal(ret, 1, 'wrapper 原样返回业务回调返回值');

  calls = 0;
  const handle2 = sandbox.mhVisibleEvery(function () { calls++; }, 10);
  const rec2 = timers.intervals.get(handle2);
  rec2.fn();
  assert.equal(calls, 1, '第二个 wrapper 独立计数');
  sandbox.clearInterval(handle2);
  assert.deepEqual(timers.cleared, [handle2], '返回值可直接传给原生 clearInterval');
  assert.equal(timers.intervals.has(handle2), false, '清表后无残留定时器');

  sandbox.clearInterval(handle);
  assert.equal(timers.intervals.size, 0);
  assert.deepEqual(timers.cleared, [handle2, handle]);
});

test('init.js watchCancelStop：隐藏时跳过 /api/status 且不偷加 10 秒停止看门狗计数，恢复可见后原超时逻辑照常', async () => {
  const timers = fakeIntervals();
  let apiCalls = 0;
  let status = { running: true };
  let forceStops = 0;
  const sandbox = {
    console, Promise, String, Number, Object, Array, Error,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    document: { hidden: true },
    api: async () => { apiCalls++; return status; },
    forceStopUI: () => { forceStops++; },
  };
  vm.createContext(sandbox);
  vm.runInContext(MH_VISIBLE_SRC, sandbox, { filename: 'core/base.js#mhVisibleEvery' });
  const src = read('init.js');
  const s1 = src.indexOf('function watchCancelStop(');
  const s2 = src.indexOf('/** 后端不肯停', s1);
  assert.ok(s1 > 0 && s2 > s1, 'watchCancelStop 应可定位');
  vm.runInContext(src.slice(s1, s2), sandbox);

  const btn = { disabled: true, textContent: '停止中' };
  sandbox.watchCancelStop(btn);
  assert.equal(timers.intervals.size, 1);
  const [id, rec] = [...timers.intervals.entries()][0];
  assert.equal(rec.ms, 1000, '间隔保持 1000ms');

  // 隐藏期间 15 次 tick（超过 n>=10 阈值）：不得请求、不得 forceStopUI、不得清表
  for (let i = 0; i < 15; i++) rec.fn();
  await tick();
  assert.equal(apiCalls, 0, '隐藏时不得请求 /api/status');
  assert.equal(forceStops, 0, '隐藏时不得误触发 forceStopUI');
  assert.equal(timers.cleared.length, 0);

  // 恢复可见：第 1 次 tick 正常请求，n 仍为 1，不立刻判停止超时
  sandbox.document.hidden = false;
  rec.fn();
  await tick();
  await tick();
  assert.equal(apiCalls, 1);
  assert.equal(forceStops, 0, '隐藏 tick 不得偷加计数；可见第 1 次不应触发超时');
  assert.equal(timers.cleared.length, 0);

  // 再跑 8 次可见 tick（n=9）不触发；第 9 次到 n=10 走原 clearInterval(t)+forceStopUI
  for (let i = 0; i < 8; i++) rec.fn();
  await tick();
  await tick();
  assert.equal(apiCalls, 9);
  assert.equal(forceStops, 0, 'n=9 尚未到 10 秒阈值');
  rec.fn();
  await tick();
  await tick();
  assert.equal(apiCalls, 10);
  assert.equal(forceStops, 1, 'n>=10 应触发 forceStopUI');
  assert.deepEqual(timers.cleared, [id], '应按原生 interval ID 清掉看门狗');
  assert.equal(timers.intervals.size, 0);

  // 后端真停下：原 clearInterval(t) + 按钮恢复逻辑照常
  const btn2 = { disabled: true, textContent: '停止中' };
  sandbox.watchCancelStop(btn2);
  const id2 = [...timers.intervals.keys()][0];
  assert.ok(id2, '第二个看门狗已创建');
  sandbox.document.hidden = true;
  timers.intervals.get(id2).fn();
  await tick();
  assert.equal(btn2.disabled, true, '隐藏时不得执行停止处理');
  sandbox.document.hidden = false;
  status = { running: false };
  timers.intervals.get(id2).fn();
  await tick();
  await tick();
  assert.equal(btn2.disabled, false, '后端停止后恢复按钮');
  assert.equal(btn2.textContent, '取消');
  assert.ok(timers.cleared.includes(id2));
});

test('init.js forceStopUI 的 5 秒静默检测：隐藏跳过、恢复可见后按原 t2 逻辑收尾', async () => {
  const timers = fakeIntervals();
  let apiCalls = 0;
  let loadCalls = 0;
  let ringCalls = 0;
  const toasts = [];
  const el = () => ({ disabled: true, textContent: '', hidden: false, style: {}, width: '' });
  const sandbox = {
    console, Promise, String, Number, Object, Array, Error, Date,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    document: { hidden: true },
    pollTimer: null,
    $: () => el(),
    stopClock: () => {},
    toast: (m) => { toasts.push(String(m)); },
    api: async () => { apiCalls++; return { running: false }; },
    loadLibrary: () => { loadCalls++; },
    refreshRings: () => { ringCalls++; },
  };
  vm.createContext(sandbox);
  vm.runInContext(MH_VISIBLE_SRC, sandbox, { filename: 'core/base.js#mhVisibleEvery' });
  const src = read('init.js');
  const s1 = src.indexOf('function forceStopUI(');
  const s2 = src.indexOf('initLibrary();', s1);
  assert.ok(s1 > 0 && s2 > s1, 'forceStopUI 应可定位');
  vm.runInContext(src.slice(s1, s2), sandbox);

  sandbox.forceStopUI();
  assert.equal(timers.intervals.size, 1);
  const [id, rec] = [...timers.intervals.entries()][0];
  assert.equal(rec.ms, 5000, '静默检测间隔保持 5000ms');

  // 隐藏 70 次 tick（超过原 k>60 上限）：不得请求、不得清表
  for (let i = 0; i < 70; i++) rec.fn();
  await tick();
  assert.equal(apiCalls, 0, '隐藏时不得请求 /api/status');
  assert.equal(timers.cleared.length, 0, '隐藏时不得误判 5 分钟超时');
  assert.equal(timers.intervals.has(id), true);

  // 恢复可见一次 tick：后台已停，清表并刷新书架/进度环
  sandbox.document.hidden = false;
  rec.fn();
  await tick();
  await tick();
  assert.equal(apiCalls, 1);
  assert.deepEqual(timers.cleared, [id], '应按原生 interval ID 清掉 t2');
  assert.equal(timers.intervals.size, 0);
  assert.equal(loadCalls, 1, '后台停止后刷新书架');
  assert.equal(ringCalls, 1, '后台停止后刷新进度环');
  assert.ok(toasts.some((t) => t.includes('后台任务已经结束')));
});

test('library.js startImportPoll：隐藏时跳过搬迁进度轮询，恢复可见后正常完成并原样 clearInterval', async () => {
  const timers = fakeIntervals();
  let apiCalls = 0;
  let loadCalls = 0;
  let state = 'run';
  const toasts = [];
  const tip = { innerHTML: '' };
  const sum = { textContent: '' };
  const sandbox = {
    console, Promise, String, Number, Object, Array, Error,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    document: { hidden: true },
    encodeURIComponent,
    get: (id) => (id === 'importTip' ? tip : (id === 'importSum' ? sum : null)),
    escText: (s) => String(s),
    api: async () => { apiCalls++; return { job: { state, done: 1, total: 1, title: 'T' } }; },
    loadLibrary: () => { loadCalls++; },
    toast: (m) => { toasts.push(String(m)); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MH_VISIBLE_SRC, sandbox, { filename: 'core/base.js#mhVisibleEvery' });
  const src = read('lib-controller/library.js');
  const s1 = src.indexOf('var _importTimer = null;');
  const s2 = src.indexOf('async function applyImport(', s1);
  assert.ok(s1 >= 0 && s2 > s1, 'startImportPoll 应可定位');
  vm.runInContext(src.slice(s1, s2), sandbox);

  sandbox.startImportPoll([{ job: 'j1', title: 'T', pages: 1 }]);
  assert.equal(timers.intervals.size, 1);
  const [id, rec] = [...timers.intervals.entries()][0];
  assert.equal(rec.ms, 1200, '间隔保持 1200ms');

  // 隐藏期间 10 次 tick：不得请求、不得清表
  for (let i = 0; i < 10; i++) rec.fn();
  await tick();
  assert.equal(apiCalls, 0, '隐藏时不得请求导入进度');
  assert.equal(timers.cleared.length, 0);
  assert.equal(timers.intervals.has(id), true);

  // 恢复可见：仍进行中则刷新进度且定时器保持存活
  sandbox.document.hidden = false;
  rec.fn();
  await tick();
  await tick();
  assert.equal(apiCalls, 1);
  assert.equal(timers.intervals.has(id), true);
  assert.ok(tip.innerHTML.includes('1/1'), '应刷新进度文案');
  assert.equal(sum.textContent, '还剩 1 本在搬…');

  // 完成：原 clearInterval(_importTimer); _importTimer = null; 逻辑照常
  state = 'ok';
  rec.fn();
  await tick();
  await tick();
  assert.equal(apiCalls, 2);
  assert.deepEqual(timers.cleared, [id], '应按原生 interval ID 清掉导入轮询');
  assert.equal(timers.intervals.size, 0);
  assert.equal(sandbox._importTimer, null, '句柄归零');
  assert.equal(loadCalls, 1, '完成后刷新书架');
  assert.ok(toasts.some((t) => t.includes('搬运完成')));
});

test('library.js startImportPoll 重新启动时按原逻辑先 clearInterval 旧句柄再建新表', () => {
  const timers = fakeIntervals();
  const sandbox = {
    console, Promise, String, Number, Object, Array, Error,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    document: { hidden: false },
    encodeURIComponent,
    get: () => null,
    escText: (s) => String(s),
    api: async () => ({ job: { state: 'run' } }),
    loadLibrary: () => {},
    toast: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(MH_VISIBLE_SRC, sandbox, { filename: 'core/base.js#mhVisibleEvery' });
  const src = read('lib-controller/library.js');
  const s1 = src.indexOf('var _importTimer = null;');
  const s2 = src.indexOf('async function applyImport(', s1);
  vm.runInContext(src.slice(s1, s2), sandbox);

  sandbox.startImportPoll([{ job: 'a' }]);
  const first = sandbox._importTimer;
  sandbox.startImportPoll([{ job: 'b' }]);
  const second = sandbox._importTimer;
  assert.notEqual(first, second);
  assert.deepEqual(timers.cleared, [first], '旧定时器应通过原 clearInterval 被清掉');
  assert.equal(timers.intervals.size, 1, '仅保留新定时器');
  assert.equal(timers.intervals.has(second), true);
});
