'use strict';
/* 恢复可见时先恢复轮询定时器再补拉：首次拉取失败也不会永久停摆。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function fakeClock() {
  let nextId = 1;
  let now = 0;
  const intervals = new Map();
  const timeouts = new Map();
  async function advance(ms) {
    const target = now + ms;
    while (true) {
      let nextDue = Infinity;
      let kind = null;
      let id = 0;
      for (const [k, r] of timeouts) if (r.at < nextDue) { nextDue = r.at; kind = 'to'; id = k; }
      for (const [k, r] of intervals) if (r.at < nextDue) { nextDue = r.at; kind = 'iv'; id = k; }
      if (nextDue > target) break;
      now = nextDue;
      if (kind === 'to') {
        const rec = timeouts.get(id);
        timeouts.delete(id);
        rec.fn();
      } else {
        const rec = intervals.get(id);
        if (rec) { rec.at = now + rec.ms; rec.fn(); }
      }
      await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    }
    now = target;
  }
  return {
    intervals,
    setInterval(fn, ms) { const id = nextId++; intervals.set(id, { fn, ms, at: now + ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) { const id = nextId++; timeouts.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    advance,
  };
}

test('queue polling survives failed first fetch after visibility restore', async () => {
  const clock = fakeClock();
  const visHandlers = [];
  let failNext = false;
  let apiCalls = 0;
  const ctx = {
    console,
    document: {
      hidden: false,
      addEventListener(type, fn) { if (type === 'visibilitychange') visHandlers.push(fn); },
      getElementById() { return null; },
    },
    queueTimer: null,
    queueItems: [],
    qSel: new Set(),
    $: () => null,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    api: async (url) => {
      if (url === '/api/queue') {
        apiCalls++;
        if (failNext) { failNext = false; throw new Error('transient network drop'); }
      }
      return { running: true, pending: 2, items: [], done: 0, error: 0 };
    },
    toast() {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('ui-queue.js'), ctx);

  ctx.ensureQueuePolling();
  assert.equal(clock.intervals.size, 1, '初始有 1 个轮询定时器');

  ctx.document.hidden = true;
  visHandlers.forEach((f) => f());
  assert.equal(clock.intervals.size, 0, '隐藏后定时器为 0');

  ctx.document.hidden = false;
  failNext = true;
  visHandlers.forEach((f) => f());
  await clock.advance(0);
  assert.equal(clock.intervals.size, 1, '恢复可见且首次拉取失败后定时器仍在跑');
  assert.equal(apiCalls, 1, '恢复可见立即补拉一次（ensureQueuePolling 只建表不拉取，故累计 1 次）');

  await clock.advance(60000);
  assert.equal(clock.intervals.size, 1, '60 秒虚拟时间后定时器仍存活');
  assert.ok(apiCalls > 2 + 10, `60 秒内持续发起轮询请求（实际 apiCalls=${apiCalls}）`);

  ctx.stopQueuePolling();
  assert.equal(clock.intervals.size, 0, '测试结束清理定时器');
});
