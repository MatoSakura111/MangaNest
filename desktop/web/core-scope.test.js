const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeEnv(hidden) {
  let nextId = 1;
  const timers = new Map();
  const doc = {
    hidden: !!hidden,
    _ls: {},
    addEventListener(type, fn) { (this._ls[type] = this._ls[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const a = this._ls[type] || [];
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    emit(type) { (this._ls[type] || []).slice().forEach((fn) => fn()); }
  };
  const win = {};
  const ctx = {
    window: win,
    document: doc,
    AbortController,
    setInterval(fn, ms) { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => { },
    MutationObserver: class { observe() { } disconnect() { this.disconnected = true; } }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'core/scope.js'), 'utf8'), ctx);
  return { scope: win.MHSCOPE, doc, timers };
}

test('Scope dispose 幂等且按逆序清理并终止 signal', async () => {
  const env = makeEnv(false);
  const sc = env.scope.create('t');
  const order = [];
  sc.onCleanup(() => order.push('a'));
  sc.onCleanup(() => order.push('b'));
  let fired = 0;
  sc.interval(() => { fired++; }, 100);
  sc.on(env.doc, 'custom', () => { });
  assert.equal(env.timers.size, 1);
  sc.dispose();
  sc.dispose();
  assert.deepEqual(order, ['b', 'a']);
  assert.equal(env.timers.size, 0);
  assert.equal(sc.alive, false);
  assert.equal((env.doc._ls.custom || []).length, 0);
  assert.equal(sc.signal.aborted, true);
});

test('Scope interval 默认不随隐藏暂停；显式 pauseWhenHidden 隐藏停表、恢复立即补跑', async () => {
  const env = makeEnv(false);
  const sc = env.scope.create('vis');
  let keep = 0, pause = 0;
  sc.interval(() => { keep++; }, 100);
  sc.interval(() => { pause++; }, 100, { pauseWhenHidden: true });
  assert.equal(env.timers.size, 2);
  env.doc.hidden = true;
  env.doc.emit('visibilitychange');
  assert.equal(env.timers.size, 1, '仅 pauseWhenHidden 的 interval 被停表');
  env.doc.hidden = false;
  env.doc.emit('visibilitychange');
  assert.equal(env.timers.size, 2);
  assert.equal(pause, 1, '恢复可见立即补跑一次');
  assert.equal(keep, 0);
  sc.dispose();
});

test('Scope on 解绑与 observe disconnect 生效', () => {
  const env = makeEnv(false);
  const sc = env.scope.create('misc');
  let n = 0;
  const off = sc.on(env.doc, 'x', () => { n++; });
  off();
  env.doc.emit('x');
  assert.equal(n, 0);
  const mo = sc.observe({}, () => { }, { attributes: true });
  sc.dispose();
  assert.equal(mo.disconnected, true);
});