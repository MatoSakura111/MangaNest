'use strict';
/* MHQ_MIRROR 活跃口径：skipped/cancelled 不算 live，不让 700ms 定时器常驻空转。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function makeMirror(queueItems) {
  let nextId = 1;
  const intervals = new Map();
  let anidlPolls = 0;
  const ctx = {
    console,
    addEventListener() {},
    document: { hidden: false, addEventListener() {} },
    queueItems,
    MHDL: { items: [], running: false },
    ANIDL: { items: [], poll() { anidlPolls++; } },
    setInterval(fn) { const id = nextId++; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn) { fn(); return 1; },
    clearTimeout() {},
    post: async () => ({}), toast() {}, appConfirm: async () => true, esc: (s) => String(s),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('queue-ui/mirror.js'), ctx);
  const m = ctx.MHQ_MIRROR({ $: () => null, page: { hidden: true } });
  return { m, intervals, polls: () => anidlPolls };
}

test('skipped/cancelled queue items do not keep mirror interval alive', () => {
  for (const status of ['skipped', 'cancelled', 'done', 'error']) {
    const h = makeMirror([{ path: 'D:/a.cbz', status }]);
    h.m.ensureTick();
    assert.equal(h.m.tick(), false, `${status} 时 tick() 返回 false`);
    assert.equal(h.intervals.size, 0, `${status} 时不常驻 700ms 定时器`);
    const pollsAfterTick = h.polls();
    for (let i = 0; i < 5; i++) for (const fn of [...h.intervals.values()]) fn();
    assert.equal(h.polls(), pollsAfterTick, `${status} 时无 700ms 定时器空转，ANIDL.poll 不持续增长`);
  }
});

test('running or pending queue items still start mirror interval and stop when finished', () => {
  const h = makeMirror([{ path: 'D:/b.cbz', status: 'running' }]);
  h.m.ensureTick();
  assert.equal(h.intervals.size, 1, 'running 项正常启动 700ms 定时器');
  for (const fn of [...h.intervals.values()]) fn();
  assert.equal(h.intervals.size, 1, 'running 未完成时定时器继续存活');
  h.m.stopTick();
  assert.equal(h.intervals.size, 0, '清理定时器');
});
