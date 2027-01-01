'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BASE = path.join(__dirname, 'core', 'base.js');

function makeResp(status, body, contentType) {
  let text;
  if (body === undefined || body === null) text = '';
  else if (typeof body === 'string') text = body;
  else text = JSON.stringify(body);
  let ct = contentType;
  if (ct === undefined) {
    if (typeof body === 'object' && body !== null) ct = 'application/json';
    else if (body) ct = 'text/plain';
    else ct = '';
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) { return String(name).toLowerCase() === 'content-type' ? ct : null; },
    },
    async text() { return text; },
  };
}

function loadTimeoutBase(fetchImpl) {
  const win = {};
  const doc = {
    hidden: false,
    body: { dataset: {} },
    addEventListener() { },
    removeEventListener() { },
    querySelectorAll() { return []; },
    getElementById() { return null; },
    createElement() { return { style: {}, classList: { add() { }, remove() { } } }; },
    head: { appendChild() { } },
    documentElement: { appendChild() { } },
  };
  const noopConsole = { warn() { }, log() { }, error() { } };
  const ctx = {
    window: win,
    document: doc,
    console: noopConsole,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    setInterval() { return 0; },
    clearInterval() { },
    requestAnimationFrame() { return 0; },
    cancelAnimationFrame() { },
    AbortController,
    CustomEvent: class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    },
    MutationObserver: class MutationObserver { observe() { } disconnect() { } },
  };
  win.window = win;
  win.document = doc;
  win.console = noopConsole;
  win.matchMedia = function () { return { matches: false, addEventListener() { }, removeEventListener() { } }; };
  win.addEventListener = function () { };
  win.removeEventListener = function () { };
  win.dispatchEvent = function () { };
  win.setTimeout = setTimeout;
  win.clearTimeout = clearTimeout;
  win.setInterval = ctx.setInterval;
  win.clearInterval = ctx.clearInterval;
  win.requestAnimationFrame = ctx.requestAnimationFrame;
  win.cancelAnimationFrame = ctx.cancelAnimationFrame;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(BASE, 'utf8'), ctx, { filename: BASE });
  const exposed = vm.runInContext('({ api, post, mhApiTimeoutMs, MH_API_TIMEOUT_MS, MH_API_LONG_TIMEOUT_MS })', ctx);
  return { ctx, win, doc, api: exposed.api, post: exposed.post, mhApiTimeoutMs: exposed.mhApiTimeoutMs,
    defaultMs: exposed.MH_API_TIMEOUT_MS, longMs: exposed.MH_API_LONG_TIMEOUT_MS };
}

test('api 超时: AbortController 中止请求并走 apiFail 路径（请求超时 + MHERR 留痕）', async () => {
  let seenSignal = null;
  const env = loadTimeoutBase((p, opts) => {
    seenSignal = opts.signal;
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  });
  await assert.rejects(env.api('/api/slow', { timeout: 20 }), (err) => {
    assert.equal(err.path, '/api/slow');
    assert.equal(err.timeout, true);
    assert.equal(err.timeoutMs, 20);
    assert.equal(err.status, 0);
    assert.equal(err.statusCode, 0);
    assert.match(err.message, /请求超时/);
    return true;
  });
  assert.ok(seenSignal, '超时应给 fetch 注入 AbortSignal');
  assert.equal(seenSignal.aborted, true, '超时触发 controller.abort()');
  assert.ok(env.win.__mhErrLog.some((e) => e.path === '/api/slow' && /请求超时/.test(e.msg)),
    '超时错误应写入 MHERR 留痕');
});

test('api 超时: fetch 忽略 signal 一直挂起时仍按 deadline reject', async () => {
  const env = loadTimeoutBase(() => new Promise(() => { }));
  const t0 = Date.now();
  await assert.rejects(env.api('/api/hang', { timeout: 25 }), (err) => {
    assert.equal(err.timeout, true);
    assert.match(err.error, /请求超时/);
    return true;
  });
  assert.ok(Date.now() - t0 < 2000, '超时不依赖 fetch 自身响应 abort');
});

test('api 超时: 调用方 opts.timeout 覆盖生效（短超时拒绝、放宽后正常返回）', async () => {
  const env = loadTimeoutBase(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return makeResp(200, { ok: true, value: 42 });
  });
  await assert.rejects(env.api('/api/slow-ok', { timeout: 5 }), (err) => {
    assert.equal(err.timeout, true);
    assert.equal(err.timeoutMs, 5);
    return true;
  });
  const out = await env.api('/api/slow-ok', { timeout: 500 });
  assert.deepEqual(out, { ok: true, value: 42 });
});

test('api 超时: 正常返回不受影响，timeout 不泄漏给 fetch，默认注入 AbortSignal', async () => {
  const payload = { ok: true, items: [1, 2, 3] };
  let seenOpts = null;
  const env = loadTimeoutBase(async (p, opts) => {
    seenOpts = opts;
    return makeResp(200, payload, 'application/json');
  });
  const out = await env.api('/api/fast');
  assert.deepEqual(out, payload);
  assert.equal('timeout' in seenOpts, false, 'opts.timeout 不应透传给 fetch');
  assert.ok(seenOpts.signal && typeof seenOpts.signal.aborted === 'boolean', '默认注入 AbortController signal');
  assert.equal(seenOpts.signal.aborted, false);
});

test('api 超时: post 同样继承超时能力并保留调用方 signal 原样透传', async () => {
  const env = loadTimeoutBase(() => new Promise(() => { }));
  await assert.rejects(env.post('/api/slow-post', { a: 1 }, { timeout: 15 }), (err) => {
    assert.equal(err.timeout, true);
    assert.match(err.message, /请求超时/);
    return true;
  });

  const sig = new AbortController().signal;
  let seenOpts = null;
  const env2 = loadTimeoutBase(async (p, opts) => {
    seenOpts = opts;
    return makeResp(200, { ok: true });
  });
  const res = await env2.api('/api/custom-signal', { signal: sig });
  assert.deepEqual(res, { ok: true });
  assert.equal(seenOpts.signal, sig, '调用方 opts.signal 原样传给 fetch');
});

test('api 超时口径: 默认 25s，长接口名单 120s，opts.timeout 可覆盖（0 = 不设超时）', () => {
  const env = loadTimeoutBase(async () => makeResp(200, { ok: true }));
  assert.equal(env.defaultMs, 25000);
  assert.equal(env.longMs, 120000);
  assert.equal(env.mhApiTimeoutMs('/api/status', {}), 25000);
  assert.equal(env.mhApiTimeoutMs('/api/library/relocate', {}), 120000);
  assert.equal(env.mhApiTimeoutMs('/api/data/backup', {}), 120000);
  assert.equal(env.mhApiTimeoutMs('/api/data/restore', {}), 120000);
  assert.equal(env.mhApiTimeoutMs('/api/update/check?edition=x', {}), 120000);
  assert.equal(env.mhApiTimeoutMs('/api/manga?merge=1', {}), 120000);
  assert.equal(env.mhApiTimeoutMs('/api/anime/onsrc/prepare', {}), 120000);
  assert.equal(env.mhApiTimeoutMs('/api/library/relocate', { timeout: 7000 }), 7000);
  assert.equal(env.mhApiTimeoutMs('/api/status', { timeout: 0 }), 0);
});
