'use strict';

/* liquid-glass.js 的 MutationObserver：窄范围观察（#libContent 只做 FLIP 计数；
   range 只盯实际挂载容器与 body 直系子面板）、只 childList、文本/无关变更不调度、
   隐藏窗口不调度、可见时 visibilitychange 补刷、同帧只排一次、无关区域不跑 querySelectorAll/rAF。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'liquid-glass.js'), 'utf8');

function el(extra) {
  const node = Object.assign({
    nodeType: 1,
    id: '',
    matches: () => false,
    querySelectorAll: () => [],
    querySelector: () => null,
    classList: { contains: () => false },
    style: {
      props: {},
      setProperty(k, v) { this.props[k] = v; },
      getPropertyValue(k) { return this.props[k] || ''; },
    },
  }, extra || {});
  if (!node.contains) node.contains = (other) => other === node;
  return node;
}

function load() {
  const raf = [];
  const listeners = {};
  const observations = [];
  const qsa = { doc: 0, nodes: 0 };
  const ids = {};
  const body = el({ id: 'body' });

  function addId(id, extra) {
    const node = el(Object.assign({ id }, extra || {}));
    const orig = node.querySelectorAll;
    node.querySelectorAll = function (sel) { qsa.nodes++; return orig.call(node, sel); };
    ids[id] = node;
    return node;
  }
  addId('libContent');
  addId('tab-look');
  addId('tab-set');
  addId('colorBox');

  const document = {
    readyState: 'complete',
    hidden: false,
    body,
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    getElementById(id) { return ids[id] || null; },
    querySelector() { return null; },
    querySelectorAll() { qsa.doc++; return []; },
  };
  const env = { obs: null, opts: null, raf, listeners, observations, qsa, body, ids, document };
  const box = {
    Math, Number, String, Object, Array, Map, Set, JSON, Date, WeakMap, isFinite,
    requestAnimationFrame(fn) { raf.push(fn); return raf.length; },
    cancelAnimationFrame() {},
    setTimeout() { return 0; },
    clearTimeout() {},
    MutationObserver: function (cb) {
      this.cb = cb;
      env.obs = this;
      this.observe = (target, opts) => {
        observations.push({ cb, target, opts, observer: this });
      };
    },
    document,
  };
  box.window = box;
  box.addEventListener = (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); };
  box.window.matchMedia = () => ({ matches: false });
  box.window.innerWidth = 1280;
  box.window.innerHeight = 800;
  vm.createContext(box);
  vm.runInContext(SRC, box);
  env.box = box;
  env.cbFor = function (target) {
    const rec = observations.find((o) => o.target === target);
    assert.ok(rec, '目标未注册 MutationObserver');
    return rec;
  };
  return env;
}

test('观察器只订阅 childList，范围收敛到 #libContent 与 range 挂载容器/body 直系子节点', () => {
  const env = load();
  assert.ok(env.observations.length >= 4, '没挂上 MutationObserver');
  for (const rec of env.observations) {
    assert.equal(rec.opts.childList, true);
    assert.equal(rec.opts.attributes, undefined);
    assert.equal(rec.opts.characterData, undefined);
  }
  const libObs = env.cbFor(env.ids.libContent);
  assert.equal(libObs.opts.subtree, true);
  const bodyObs = env.cbFor(env.body);
  assert.equal(bodyObs.opts.subtree, false, 'body 只盯直系子节点，不得全文档 subtree');
  const lookObs = env.cbFor(env.ids['tab-look']);
  assert.equal(lookObs.opts.subtree, true);
  assert.ok(env.observations.some((o) => o.target === env.ids.colorBox));
});

test('characterData 与文本节点变更不触发 rAF 或 querySelectorAll', () => {
  const env = load();
  env.qsa.doc = 0;
  env.qsa.nodes = 0;
  const lookObs = env.cbFor(env.ids['tab-look']);
  const libObs = env.cbFor(env.ids.libContent);
  lookObs.cb([{ type: 'characterData', target: env.ids['tab-look'] }]);
  libObs.cb([{ type: 'characterData', target: env.ids.libContent }]);
  assert.equal(env.raf.length, 0);
  lookObs.cb([{ type: 'childList', target: env.ids['tab-look'], addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
  libObs.cb([{ type: 'childList', target: env.ids.libContent, addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
  assert.equal(env.raf.length, 0);
  assert.equal(env.qsa.doc + env.qsa.nodes, 0);
});

test('无关区域 DOM 变化不触发 querySelectorAll 与 rAF', () => {
  const env = load();
  env.qsa.doc = 0;
  env.qsa.nodes = 0;
  let addedQsa = 0;
  const unrelated = el({ id: 'aniBody' });
  const addedForRange = el({ querySelectorAll: () => { addedQsa++; return []; } });
  const addedForLib = el({ querySelectorAll: () => { addedQsa++; return []; } });
  const bodyObs = env.cbFor(env.body);
  const libObs = env.cbFor(env.ids.libContent);
  bodyObs.cb([{ type: 'childList', target: unrelated, addedNodes: [addedForRange], removedNodes: [] }]);
  libObs.cb([{ type: 'childList', target: unrelated, addedNodes: [addedForLib], removedNodes: [] }]);
  assert.equal(addedQsa, 0, '无关区域变化不得跑 querySelectorAll');
  assert.equal(env.qsa.doc, 0);
  assert.equal(env.raf.length, 0);
});

test('挂载容器新增 input[type=range] 仍会调度，同一帧只排一次并完成 paint', () => {
  const env = load();
  env.qsa.doc = 0;
  const lookObs = env.cbFor(env.ids['tab-look']);
  const range = el({
    id: 'dynRange',
    matches: (s) => s === 'input[type=range]',
    min: '0', max: '100', value: '25',
  });
  const mut = { type: 'childList', target: env.ids['tab-look'], addedNodes: [range], removedNodes: [] };
  lookObs.cb([mut]);
  assert.equal(env.raf.length, 1);
  lookObs.cb([mut]);
  assert.equal(env.raf.length, 1, 'rAF 已在调度中不该重复排队');
  env.raf.shift()();
  assert.equal(range.style.props['--p'], '25.00%');
  assert.equal(range.style.props['--p-num'], '0.2500');
});

test('动态面板挂到 body：只扫描新面板，后续内部插入 range 仍被窄观察', () => {
  const env = load();
  env.qsa.doc = 0;
  const bodyObs = env.cbFor(env.body);
  const firstRange = el({ id: 'panelRange', matches: (s) => s === 'input[type=range]' });
  const panel = el({
    id: 'dynModal',
    querySelectorAll: (sel) => (sel === 'input[type=range]' ? [firstRange] : []),
  });
  bodyObs.cb([{ type: 'childList', target: env.body, addedNodes: [panel], removedNodes: [] }]);
  assert.equal(env.raf.length, 1);
  const panelObs = env.cbFor(panel);
  assert.equal(panelObs.opts.subtree, true);
  assert.equal(panelObs.opts.childList, true);
  env.raf.shift()();
  assert.equal(firstRange.style.props['--p'], '0.00%');

  const later = el({
    id: 'laterRange',
    matches: (s) => s === 'input[type=range]',
    min: '0', max: '10', value: '5',
  });
  panelObs.cb([{ type: 'childList', target: panel, addedNodes: [later], removedNodes: [] }]);
  assert.equal(env.raf.length, 1);
  env.raf.shift()();
  assert.equal(later.style.props['--p'], '50.00%');
});

test('#libContent 内批量增删 thumbcell 不触碰 range 查询', () => {
  const env = load();
  env.qsa.doc = 0;
  env.qsa.nodes = 0;
  const libObs = env.cbFor(env.ids.libContent);
  const cells = [];
  for (let i = 0; i < 4; i++) {
    cells.push(el({ classList: { contains: (c) => c === 'thumbcell' } }));
  }
  let rangeQueries = 0;
  for (const cell of cells) {
    cell.querySelectorAll = (sel) => {
      if (sel === 'input[type=range]') rangeQueries++;
      return [];
    };
  }
  libObs.cb([{ type: 'childList', target: env.ids.libContent, addedNodes: cells, removedNodes: [] }]);
  assert.equal(rangeQueries, 0, '书架 FLIP 观察不得执行 range querySelectorAll');
  assert.equal(env.qsa.doc, 0);
  assert.equal(env.raf.length, 0, '无待播放的点击快照时不排 rAF');
});

test('窗口隐藏时跳过处理，可见后 visibilitychange 补刷', () => {
  const env = load();
  env.qsa.doc = 0;
  env.qsa.nodes = 0;
  env.document.hidden = true;
  const lookObs = env.cbFor(env.ids['tab-look']);
  const libObs = env.cbFor(env.ids.libContent);
  const range = el({ matches: (s) => s === 'input[type=range]' });
  lookObs.cb([{ type: 'childList', target: env.ids['tab-look'], addedNodes: [range], removedNodes: [] }]);
  libObs.cb([{
    type: 'childList', target: env.ids.libContent,
    addedNodes: [el({ classList: { contains: (c) => c === 'thumbcell' } })], removedNodes: [],
  }]);
  assert.equal(env.raf.length, 0);
  assert.equal(env.qsa.nodes, 0, '隐藏时不得跑 querySelectorAll');
  const vc = env.listeners.visibilitychange || [];
  assert.ok(vc.length > 0, '隐藏窗口跳过处理，必须挂 visibilitychange 补刷');
  env.document.hidden = false;
  let painted = 0;
  env.document.querySelectorAll = () => { painted++; return []; };
  vc.forEach((fn) => fn());
  assert.equal(painted, 1);
});
