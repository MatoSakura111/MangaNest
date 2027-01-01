'use strict';
/* 动画扫描失败解锁行为回归（真实 anime.js 的 startScan，按大括号配对抽取）：
   1) post reject → DATA.scanning 复位、重画、失败 toast（bad），再次 startScan 能重新发起；
   2) post resolve({ok:false}) → 同样解锁，且不调 load；
   3) 成功路径不变：post 后 load，返回 true，不弹失败 toast，扫描中防重入；
   4) 列表 load 返回 false → 解除扫描锁并提示失败，后续仍可重试。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function sliceBlock(src, start) {
  let i = src.indexOf('{', start);
  assert.ok(i >= 0, '缺少 {');
  let depth = 0;
  for (; i < src.length; i += 1) {
    const c = src[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  return src.slice(start, i);
}

function extractStartScan(src) {
  const start = src.indexOf('function startScan(');
  assert.ok(start >= 0, '找不到 startScan');
  return sliceBlock(src, start);
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function makeHarness(opts) {
  opts = opts || {};
  const src = read('anime.js');
  const fnSrc = extractStartScan(src);
  const seq = [];
  const calls = { post: [], load: 0, render: 0, toast: [] };
  const DATA = Object.prototype.hasOwnProperty.call(opts, 'data')
    ? opts.data
    : { scanning: false, series: [] };
  const postHandlers = (opts.posts || []).slice();
  const loadHandlers = (opts.loads || []).slice();
  const sandbox = {
    DATA,
    Promise, Error, String, Number, Object, console,
    post(p, b) {
      seq.push('post');
      calls.post.push({ p, b });
      const h = postHandlers.length ? postHandlers.shift() : () => Promise.resolve({ ok: true });
      return h(p, b);
    },
    load() {
      seq.push('load');
      calls.load += 1;
      const h = loadHandlers.length ? loadHandlers.shift() : () => Promise.resolve(true);
      return h();
    },
    render() {
      seq.push('render');
      calls.render += 1;
    },
    toast(msg, ms, bad) {
      seq.push('toast');
      calls.toast.push({ msg, ms, bad: !!bad });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nglobalThis.startScan = startScan;', sandbox);
  return { startScan: sandbox.startScan, DATA, calls, seq };
}

test('1) post reject：复位 scanning、重画、失败 toast，再次调用能重新发起扫描', async () => {
  const h = makeHarness({
    posts: [
      () => Promise.reject(new Error('后端没响应')),
      () => Promise.resolve({ ok: true }),
    ],
  });
  const p1 = h.startScan();
  assert.equal(h.DATA.scanning, true, '发起后进入扫描中');
  const r1 = await p1;
  assert.equal(r1, false, '失败返回 false');
  assert.equal(h.DATA.scanning, false, '失败后扫描锁必须复位');
  assert.equal(h.calls.render, 2, '置真渲染一次 + 失败复位重画一次');
  assert.equal(h.calls.toast.length, 1, '弹一次失败提示');
  assert.match(h.calls.toast[0].msg, /扫描没起来/);
  assert.match(h.calls.toast[0].msg, /后端没响应/);
  assert.equal(h.calls.toast[0].bad, true, '失败 toast 带 bad 语义');
  assert.equal(h.calls.load, 0, 'post 失败不调 load');
  assert.deepEqual(Array.from(h.seq), ['render', 'post', 'render', 'toast'],
    '先复位重画再弹失败提示');

  const r2 = await h.startScan();
  assert.equal(r2, true, '解锁后再次扫描成功');
  assert.equal(h.calls.post.length, 2, '第二次 startScan 真的再发请求');
  assert.equal(h.calls.load, 1, '成功后走 load');
  assert.equal(h.calls.toast.length, 1, '成功不再弹失败 toast');
});

test('2) post 返回 {ok:false}：同样解锁并提示错误，不调 load', async () => {
  const h = makeHarness({
    posts: [
      () => Promise.resolve({ ok: false, error: '扫描线程起不来' }),
      () => Promise.resolve({ ok: true }),
    ],
  });
  const r1 = await h.startScan('手动重扫');
  assert.equal(r1, false);
  assert.equal(h.DATA.scanning, false, '业务失败也要复位扫描锁');
  assert.equal(h.calls.render, 2);
  assert.equal(h.calls.load, 0, '业务失败不调 load');
  assert.equal(h.calls.toast.length, 1);
  assert.match(h.calls.toast[0].msg, /扫描线程起不来/);
  assert.equal(h.calls.toast[0].bad, true);
  const r2 = await h.startScan();
  assert.equal(r2, true, '业务失败后能重试发起');
  assert.equal(h.calls.post.length, 2);
});

test('3) 成功路径不变：post → load → true，扫描中防重入，默认 why', async () => {
  let release = null;
  const h = makeHarness({
    posts: [() => new Promise((res) => { release = res; })],
  });
  const p1 = h.startScan();
  assert.equal(h.DATA.scanning, true, '发起后 scanning=true');
  assert.equal(h.calls.render, 1, '成功路径只在发起时渲染一次');
  const pDup = h.startScan();
  const rDup = await pDup;
  assert.equal(rDup, false, '扫描中重入直接返回 false');
  assert.equal(h.calls.post.length, 1, '扫描中不重复发 post');
  assert.equal(h.calls.post[0].p, '/api/anime/scan');
  assert.equal(h.calls.post[0].b.why, '用户点刷新', '默认 why 文案不变');
  release({ ok: true });
  const r1 = await p1;
  assert.equal(r1, true);
  assert.equal(h.calls.load, 1, '成功后调 load');
  assert.equal(h.calls.toast.length, 0, '成功不弹失败 toast');
});

test('4) 列表 load 返回 false：解除扫描锁、提示失败，之后可重试', async () => {
  const h = makeHarness({
    loads: [() => Promise.resolve(false), () => Promise.resolve(true)],
  });
  const r1 = await h.startScan();
  assert.equal(r1, false, '列表刷新失败返回 false');
  assert.equal(h.DATA.scanning, false, 'load 失败也必须解除扫描锁');
  assert.equal(h.calls.toast.length, 1);
  assert.equal(h.calls.toast[0].bad, true, '失败 toast 带 bad 语义');
  assert.match(h.calls.toast[0].msg, /扫描没起来/);
  const r2 = await h.startScan();
  assert.equal(r2, true, '解锁后再次发起成功');
  assert.equal(h.calls.post.length, 2, '重试再次发 post');
});
