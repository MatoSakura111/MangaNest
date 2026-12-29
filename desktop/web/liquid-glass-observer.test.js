'use strict';

/* liquid-glass.js 的 MutationObserver：窄配置（只 childList+subtree）、文本/无关变更不调度、
   隐藏窗口不调度、可见时新增 range 仍调度且同帧只排一次。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'liquid-glass.js'), 'utf8');

function load() {
  const raf = [];
  const listeners = {};
  const env = { obs: null, opts: null, raf, listeners };
  const box = {
    Math, Number, String, Object, Array, Map, Set, JSON, Date, WeakMap, isFinite,
    requestAnimationFrame(fn) { raf.push(fn); return raf.length; },
    cancelAnimationFrame() {},
    setTimeout() { return 0; },
    clearTimeout() {},
    MutationObserver: function (cb) {
      this.cb = cb;
      env.obs = this;
      this.observe = (target, opts) => { env.target = target; env.opts = opts; };
    },
    document: {
      readyState: 'complete',
      hidden: false,
      addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getElementById() { return null; },
      body: {},
    },
  };
  box.window = box;
  box.addEventListener = (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); };
  box.window.matchMedia = () => ({ matches: false });
  box.window.innerWidth = 1280;
  box.window.innerHeight = 800;
  vm.createContext(box);
  vm.runInContext(SRC, box);
  env.box = box;
  return env;
}

function el(extra) {
  return Object.assign({
    nodeType: 1,
    matches: () => false,
    querySelectorAll: () => [],
    classList: { contains: () => false },
  }, extra || {});
}

test('观察器只订阅 childList+subtree，不再监听属性/文本', () => {
  const env = load();
  assert.ok(env.obs && env.opts, '没挂上 MutationObserver');
  assert.equal(env.opts.childList, true);
  assert.equal(env.opts.subtree, true);
  assert.equal(env.opts.attributes, undefined);
  assert.equal(env.opts.characterData, undefined);
});

test('characterData 与文本节点变更不触发 rAF', () => {
  const env = load();
  env.obs.cb([{ type: 'characterData', target: el() }]);
  assert.equal(env.raf.length, 0);
  env.obs.cb([{ type: 'childList', target: el({ closest: () => null }), addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
  assert.equal(env.raf.length, 0);
});

test('新增 input[type=range] 仍会调度，同一帧只排一次', () => {
  const env = load();
  const range = el({ matches: (s) => s === 'input[type=range]' });
  const mut = { type: 'childList', target: el({ closest: () => null }), addedNodes: [range], removedNodes: [] };
  env.obs.cb([mut]);
  assert.equal(env.raf.length, 1);
  env.obs.cb([mut]);
  assert.equal(env.raf.length, 1, 'rAF 已在调度中不该重复排队');
});

test('窗口隐藏时跳过处理，可见后 visibilitychange 补刷', () => {
  const env = load();
  env.box.document.hidden = true;
  const range = el({ matches: (s) => s === 'input[type=range]' });
  env.obs.cb([{ type: 'childList', target: el({ closest: () => null }), addedNodes: [range], removedNodes: [] }]);
  assert.equal(env.raf.length, 0);
  const vc = env.listeners.visibilitychange || [];
  assert.ok(vc.length > 0, '隐藏窗口跳过处理，必须挂 visibilitychange 补刷');
  env.box.document.hidden = false;
  let painted = 0;
  env.box.document.querySelectorAll = () => { painted++; return []; };
  vc.forEach((fn) => fn());
  assert.equal(painted, 1);
});
