'use strict';

/* 回归：引擎未启动时 /api/anime/dl/list 返回占位空列表（engineStarted:false），
   不得把 window.ANIDL._taskSeeded 置真；否则首次真实列表（恢复的旧任务）会被当成
   新完成任务，弹「下好了」toast 并触发 /api/anime/scan。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'anime', 'dl-updates.js'), 'utf8');

function bootDl(responses) {
  const calls = { api: [], posts: [], toasts: [], loads: 0 };
  const sandbox = {
    window: {},
    Date,
    Promise,
    setTimeout: (fn) => { fn(); return 0; },
    clearInterval: () => {},
    setInterval: () => 0,
    api: (p) => {
      calls.api.push(p);
      const r = responses.length > 1 ? responses.shift() : responses[0];
      return Promise.resolve(r);
    },
    post: (p, b) => { calls.posts.push({ p, b }); return Promise.resolve({ ok: true }); },
    toast: (msg, ms) => { calls.toasts.push({ msg, ms }); },
    load: () => { calls.loads += 1; },
    body: { querySelector: () => null },
  };
  sandbox.window = {};
  sandbox.window.normPath = function (p) { return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const C = {
    load() {},
    syncPending() {},
    DSTATE: { dir: '' },
    insidePath: () => false,
    refreshDetail() {},
  };
  sandbox.window.MHANIME_DL(C);
  return { sandbox, calls };
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test('engineStarted:false placeholder does not seed tasks; first real list boots silently', async () => {
  const { sandbox, calls } = bootDl([
    { ok: true, engineStarted: false, items: [] },
    { ok: true, engineStarted: true, items: [{ hash: 'abc', done: true, name: 'old', path: '/x', progress: 1, state: 'completed' }] },
  ]);
  const win = sandbox.window;

  // 场景 1：引擎未启动占位空列表
  win.ANIDL._at = 0;
  win.ANIDL.poll();
  await flush();
  assert.ok(!win.ANIDL._taskSeeded, '_taskSeeded must stay falsy on engineStarted:false');

  // 场景 2：随后真实列表含旧已完成任务 → 被首拍 boot 静默收编
  win.ANIDL._at = 0;
  win.ANIDL.poll();
  await flush();
  assert.equal(win.ANIDL._taskSeeded, true, '_taskSeeded flips true on first real list');
  assert.equal(win.ANIDL._taskState && win.ANIDL._taskState.abc, 'done');
  const scans = calls.posts.filter((x) => x.p === '/api/anime/scan');
  assert.equal(scans.length, 0, 'no /api/anime/scan for restored tasks');
  const dones = calls.toasts.filter((x) => String(x.msg).includes('下好了'));
  assert.equal(dones.length, 0, 'no 下好了 toast for restored tasks');
});
