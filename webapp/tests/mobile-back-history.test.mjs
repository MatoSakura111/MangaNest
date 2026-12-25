/*
 * 手机端返回键历史对账契约（mobile/back-history.js）：
 *  - 对账自己 history.go(-drop) 造成的 popstate（落点深度 == 期望深度）必须吞掉；
 *  - 对账 350ms 窗口内用户真的按返回键（落点深度 != 期望深度）必须正常处理；
 *  - 没有对账时 popstate 正常处理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '..', 'web-shim', 'mobile', 'back-history.js');

function makeHarness() {
  const listeners = {};
  const calls = { go: [], push: [], replace: [], pop: 0, toast: [] };
  const history = {
    state: null,
    pushState(st, _t, _u) { calls.push.push(st); history.state = st; },
    replaceState(st, _t, _u) { calls.replace.push(st); history.state = st; },
    go(n) {
      calls.go.push(n);
      // 模拟浏览器落到目标历史条目（深度随之减少）
      const cur = history.state && typeof history.state.__mhDepth === 'number' ? history.state.__mhDepth : 0;
      history.state = { __mhApp: true, __mhDepth: Math.max(0, cur + n), __mhGuard: 1 };
    },
  };
  const windowObj = {
    history,
    __mhPopStateBound: false,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
  };
  const body = {
    getAttribute() { return ''; },
    classList: { add() {}, remove() {}, contains() { return false; } },
  };
  const documentObj = {
    body,
    getElementById() { return null; },
    querySelector() { return null; },
  };
  const locationObj = { href: 'https://example.test/' };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    window: windowObj,
    document: documentObj,
    location: locationObj,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC });

  const state = {
    histDepth: 0,
    historyArmed: false,
    inPopHandling: false,
    userActivated: false,
    needsGestureRearm: false,
    suppressPopCount: 0,
    suppressPopTimer: 0,
    reconcileTimer: 0,
    exitPromptUntil: 0,
  };
  let activeLayers = 1;
  const C = {
    M: { state, isMobileNow: () => true },
    countActiveNavLayers: () => activeLayers,
    readUnifiedBackSnapshot: () => ({}),
    root: { toast: (msg) => { calls.toast.push(msg); } },
    popUnifiedBackLayer: () => { calls.pop += 1; return true; },
    getMobileLayerSnapshot: () => '',
    popMobileLayer: () => false,
    ensureGlobalScrim: () => body,
    syncBodySheetLock: () => {},
    hasAnyMobileDrawerOpen: () => false,
    closeAllMobileDrawers: () => {},
  };
  const api = sandbox.window.MHBACK_HISTORY(C);
  api.bindBackHistoryGesture();
  return {
    api,
    state,
    calls,
    history,
    setActiveLayers(n) { activeLayers = n; },
    firePopState(st) {
      history.state = st;
      (listeners.popstate || []).forEach((fn) => fn({ state: st }));
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const guarded = (depth) => ({ __mhApp: true, __mhDepth: depth, __mhGuard: 1 });

async function triggerReconcile(h) {
  h.setActiveLayers(1);            // desiredDepth = 1 + 1 = 2
  h.state.userActivated = true;
  h.state.histDepth = 3;
  h.api.syncMobileHistoryStack();
  await sleep(130);                // 越过 90ms 防抖
}

test('对账自己造成的 popstate 仍被吞掉', async () => {
  const h = makeHarness();
  await triggerReconcile(h);
  assert.deepEqual(h.calls.go, [-1], '应调用 history.go(-1)');
  assert.equal(h.state.suppressPopCount, 1, '应进入 popstate 抑制窗口');
  h.firePopState(guarded(2));
  assert.equal(h.calls.pop, 0, '落点深度等于期望深度 2，应被吞掉');
});

test('350ms 内用户真的按返回键必须生效', async () => {
  const h = makeHarness();
  await triggerReconcile(h);
  assert.deepEqual(h.calls.go, [-1], '应调用 history.go(-1)');
  assert.equal(h.state.suppressPopCount, 1, '应进入 popstate 抑制窗口');
  h.firePopState(guarded(1));
  assert.equal(h.calls.pop, 1, '落点深度 1 != 期望深度 2，必须按用户返回处理');
});

test('没有对账时 popstate 正常处理', async () => {
  const h = makeHarness();
  h.firePopState(guarded(2));
  assert.equal(h.calls.pop, 1, '无对账时 popstate 应正常处理');
});
