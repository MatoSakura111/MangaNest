'use strict';
/* 插帧/增强包任务下载失败后：重试按钮仍可发起新一轮 /install，关闭订阅才彻底停表清理。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const flush = () => new Promise((r) => setImmediate(r));

function fakeTimers() {
  let nextId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  return {
    intervals,
    timeouts,
    setInterval(fn, ms) { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) { const id = nextId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    runIntervals() { for (const rec of [...intervals.values()]) rec.fn(); },
  };
}

test('enhance job error keeps retry button alive; retry posts install again and stop() cleans up', async () => {
  const timers = fakeTimers();
  const posts = [];
  let getCalls = 0;
  let jobState = { job: {} };
  const ctx = {
    console,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    requestAnimationFrame: (fn) => fn(),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('player/enhance-prompt.js'), ctx);

  const btn = { disabled: false, textContent: '下载插帧包', onclick: null };
  const C = {
    S: {},
    getJSON: async () => { getCalls++; return jobState; },
    postJSON: async (url, body) => {
      posts.push({ url, body });
      jobState = { job: { running: true, done: 1, total: 10 } };
      return { ok: true };
    },
  };
  ctx.MHPD_ENH_PROMPT(C);
  let errShown = '';
  const handle = ctx.__mhBindEnhJob({
    btn,
    onStart() { btn.disabled = true; btn.textContent = '正在开始…'; },
    onError(j) { btn.disabled = false; btn.textContent = '重试下载'; errShown = j.error; },
  });
  await flush();
  assert.equal(posts.length, 0);

  btn.onclick();
  await flush();
  await flush();
  assert.equal(posts.length, 1, '首次点击发出 1 次 install');
  assert.equal(timers.intervals.size, 1, '下载中启动轮询定时器');

  jobState = { job: { error: '网络中断' } };
  timers.runIntervals();
  await flush();
  assert.equal(errShown, '网络中断');
  assert.equal(btn.disabled, false, '失败后按钮重新启用');
  assert.equal(btn.textContent, '重试下载');
  assert.equal(timers.intervals.size, 0, '失败后本轮轮询定时器已停');

  posts.length = 0;
  btn.onclick();
  await flush();
  await flush();
  assert.equal(posts.length, 1, '点击重试确实再次发出 install 请求');
  assert.equal(btn.disabled, true, '重试启动后按钮进入下载中状态');
  assert.equal(timers.intervals.size, 1, '重试后轮询定时器恢复');

  handle.stop();
  assert.equal(timers.intervals.size, 0, 'stop() 彻底停掉定时器');
  const getsAfterStop = getCalls;
  btn.onclick();
  timers.runIntervals();
  await flush();
  assert.equal(posts.length, 1, 'stop() 后按钮不再发请求');
  assert.equal(getCalls, getsAfterStop, 'stop() 后不再拉取任务状态');
});
