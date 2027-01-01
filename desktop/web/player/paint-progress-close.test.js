'use strict';
/* 行为测试：close 收尾快照必须校验 mediaGen 代次；旧代次/空快照不得触发 sendFinalSnapshot。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'paint-progress.js'), 'utf8');

function makeHarness(hostState, opts) {
  opts = opts || {};
  const posts = [];
  const S = {
    open: true,
    mediaGen: opts.mediaGen !== undefined ? opts.mediaGen : 3,
    sessionSeq: 1,
    optPos: -1,
    optUntil: 0,
    st: opts.st !== undefined ? opts.st : null,
    onsrc: null,
    queue: { index: 0, items: [] },
  };
  if (opts.genSeq) {
    let reads = 0;
    Object.defineProperty(S, 'mediaGen', {
      configurable: true,
      get() {
        return opts.genSeq[Math.min(reads++, opts.genSeq.length - 1)];
      },
    });
  }
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    setTimeout() { return 0; },
    clearTimeout() {},
    document: { addEventListener() {}, visibilityState: 'visible', hidden: false },
    CustomEvent: function CustomEvent(name) { this.type = name; },
    post(url, payload) { posts.push({ url, payload }); return Promise.resolve({ ok: true }); },
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.manganest = { api: { mh_player_state: () => Promise.resolve(hostState) } };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox);
  const P = sandbox.MHPD_PAINT_PROGRESS({ S });
  return { P, S, posts };
}

const STATE = { media: '/lib/a.mkv', pos: 10, duration: 100 };

test('close 快照 gen 落后于当前 mediaGen：拒绝发送并返回 false', async () => {
  /* 读取顺序：collectHostState 捕获 gen=1 → 完成校验 gen=1 → then 比对当前 gen=2。 */
  const h = makeHarness(STATE, { genSeq: [1, 1, 2] });
  const r = await h.P.flushProgress('close');
  assert.equal(r, false);
  assert.equal(h.posts.length, 0, '旧代次迟到 close 快照不得调用 sendFinalSnapshot');
});

test('close 快照 gen 超前于当前 mediaGen：拒绝发送并返回 false', async () => {
  const h = makeHarness(STATE, { genSeq: [2, 2, 1] });
  const r = await h.P.flushProgress('close');
  assert.equal(r, false);
  assert.equal(h.posts.length, 0, '代次不一致（超前）也不得发送');
});

test('close 快照 gen 相等：正常调用 sendFinalSnapshot 发送一次', async () => {
  const h = makeHarness(STATE, { mediaGen: 3 });
  const r = await h.P.flushProgress('close');
  assert.equal(r, true);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, '/api/anime/progress');
  assert.equal(h.posts[0].payload.path, '/lib/a.mkv');
  assert.equal(h.posts[0].payload.pos, 10);
});

test('close 快照为空：返回 false 且不发送', async () => {
  const h = makeHarness(null, { mediaGen: 3, st: null });
  const r = await h.P.flushProgress('close');
  assert.equal(r, false);
  assert.equal(h.posts.length, 0);
});

test('close 采集期间 mediaGen 变化：旧会话迟到结果不写进度', async () => {
  let resolveHost;
  const pending = new Promise((resolve) => { resolveHost = resolve; });
  const h = makeHarness(pending, { mediaGen: 4 });
  const p = h.P.flushProgress('close');
  h.S.mediaGen = 5;
  resolveHost({ media: '/lib/a.mkv', pos: 20, duration: 100 });
  const r = await p;
  assert.equal(r, false);
  assert.equal(h.posts.length, 0);
});
