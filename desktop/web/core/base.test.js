'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BASE = path.join(__dirname, 'base.js');

function makeResponse(status, body, contentType) {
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
      get(name) {
        return String(name).toLowerCase() === 'content-type' ? ct : null;
      },
    },
    async text() { return text; },
  };
}

function loadBase(fetchImpl) {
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
    MutationObserver: class MutationObserver {
      observe() { }
      disconnect() { }
    },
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
  const exposed = vm.runInContext('({ api, post, openExternal })', ctx);
  return { ctx, win, doc, api: exposed.api, post: exposed.post, openExternal: exposed.openExternal };
}

test('api: 200 {ok:false,error} 拒绝并携带 status/body/error/path', async () => {
  const payload = { ok: false, error: 'busy' };
  const env = loadBase(async () => makeResponse(200, payload, 'application/json'));
  await assert.rejects(env.api('/api/claim', {}), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.statusCode, 200);
    assert.equal(err.path, '/api/claim');
    assert.equal(err.error, 'busy');
    assert.match(err.message, /busy/);
    assert.deepEqual(err.body, payload);
    assert.equal(err.ok, false);
    return true;
  });
});

test('api: 200 {ok:false,message} 回退 message 文案', async () => {
  const payload = { ok: false, message: '没有权限' };
  const env = loadBase(async () => makeResponse(200, payload, 'application/json'));
  await assert.rejects(env.api('/api/x'), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.error, '没有权限');
    assert.match(err.message, /没有权限/);
    assert.deepEqual(err.body, payload);
    return true;
  });
});

test('api: 200 HTML 错误页/登录页拒绝（含错误 Content-Type 与裸 HTML）', async () => {
  const html = '<!doctype html><html><body>请登录</body></html>';
  const env1 = loadBase(async () => makeResponse(200, html, 'text/html; charset=utf-8'));
  await assert.rejects(env1.api('/api/library'), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.html, true);
    assert.match(err.error, /HTML/);
    assert.equal(err.body, html);
    assert.equal(err.path, '/api/library');
    return true;
  });
  const env2 = loadBase(async () => makeResponse(200, '<html>oops</html>', 'application/json'));
  await assert.rejects(env2.api('/api/library'), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.html, true);
    assert.equal(err.body, '<html>oops</html>');
    return true;
  });
});

test('api: 200 非 JSON 文本响应拒绝而非 resolve {error:text}', async () => {
  const env = loadBase(async () => makeResponse(200, 'Internal Server Error', 'text/plain'));
  await assert.rejects(env.api('/api/x'), (err) => {
    assert.equal(err.status, 200);
    assert.match(err.error, /非 JSON/);
    assert.equal(err.body, 'Internal Server Error');
    return true;
  });
});

test('api: 404/500 非 2xx 拒绝并携带上下文', async () => {
  const env404 = loadBase(async () => makeResponse(404, { error: 'not found' }, 'application/json'));
  await assert.rejects(env404.api('/api/missing'), (err) => {
    assert.equal(err.status, 404);
    assert.equal(err.error, 'not found');
    assert.match(err.message, /not found/);
    assert.deepEqual(err.body, { error: 'not found' });
    return true;
  });
  const env500 = loadBase(async () => makeResponse(500, 'boom', 'text/plain'));
  await assert.rejects(env500.api('/api/boom'), (err) => {
    assert.equal(err.status, 500);
    assert.equal(err.body, 'boom');
    assert.match(err.error, /500/);
    return true;
  });
});

test('api: 204 默认拒绝，仅声明 void/allowNull/allowEmpty 时放行 null', async () => {
  const env = loadBase(async () => makeResponse(204, null, ''));
  await assert.rejects(env.api('/api/queue/'), (err) => {
    assert.equal(err.status, 204);
    assert.equal(err.body, null);
    assert.equal(err.empty, true);
    assert.match(err.error, /204|空响应/);
    return true;
  });
  assert.equal(await env.api('/api/queue/', { void: true }), null);
  assert.equal(await env.api('/api/queue/', { allowNull: true }), null);
  assert.equal(await env.api('/api/queue/', { allowEmpty: true }), null);
});

test('api: 200 空 body 与 JSON null 同样按 void 口径处理', async () => {
  const env = loadBase(async () => makeResponse(200, null, ''));
  await assert.rejects(env.api('/api/empty'), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.empty, true);
    return true;
  });
  assert.equal(await env.api('/api/empty', { allowNull: true }), null);

  const envNull = loadBase(async () => makeResponse(200, 'null', 'application/json'));
  await assert.rejects(envNull.api('/api/null'), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.body, null);
    assert.equal(err.empty, true);
    return true;
  });
  assert.equal(await envNull.api('/api/null', { void: true }), null);
});

test('api: 正常 200 JSON 原样 resolve 且不注入包装字段', async () => {
  const payload = { ok: true, items: [{ id: 1 }, { id: 2 }], total: 2 };
  let seenOpts = null;
  const sig = { aborted: false };
  const env = loadBase(async (p, opts) => {
    assert.equal(p, '/api/library');
    seenOpts = opts;
    return makeResponse(200, payload, 'application/json; charset=utf-8');
  });
  const out = await env.api('/api/library', { allowNull: true, signal: sig });
  assert.deepEqual(out, payload);
  assert.equal(out.ok, true);
  assert.equal(out.total, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'body'), false);
  assert.equal(seenOpts.signal, sig);
  assert.equal('allowNull' in seenOpts, false);
  assert.equal('void' in seenOpts, false);
});

test('api: 网络异常与 AbortError 保留原 reject 语义', async () => {
  const netErr = new TypeError('network down');
  const envNet = loadBase(async () => { throw netErr; });
  await assert.rejects(envNet.api('/api/x'), (err) => err === netErr);
  assert.ok(envNet.win.__mhErrLog.some((e) => e.path === '/api/x'));

  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  const envAbort = loadBase(async () => { throw abortErr; });
  const sig = { aborted: false };
  await assert.rejects(envAbort.api('/api/x', { signal: sig }), (err) => err === abortErr);
});

test('post: 同样拒绝 200 {ok:false}/HTML/204，并正确发送 POST JSON', async () => {
  let calls = [];
  const env = loadBase(async (p, opts) => {
    calls.push({ p, opts });
    if (p === '/api/ok') return makeResponse(200, { saved: true }, 'application/json');
    if (p === '/api/config') return makeResponse(200, { theme: 'dark' }, 'application/json');
    if (p === '/api/fail') return makeResponse(200, { ok: false, error: 'denied' }, 'application/json');
    if (p === '/api/html') return makeResponse(200, '<html>bad</html>', 'text/html');
    if (p === '/api/empty') return makeResponse(204, null, '');
    return makeResponse(404, { error: 'nope' }, 'application/json');
  });

  const ok = await env.post('/api/ok', { a: 1 });
  assert.deepEqual(ok, { saved: true });
  assert.equal(calls[0].p, '/api/ok');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].opts.body, '{"a":1}');

  await assert.rejects(env.post('/api/fail', {}), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.error, 'denied');
    assert.deepEqual(err.body, { ok: false, error: 'denied' });
    return true;
  });
  await assert.rejects(env.post('/api/html', {}), (err) => {
    assert.equal(err.status, 200);
    assert.equal(err.html, true);
    return true;
  });
  await assert.rejects(env.post('/api/empty', {}), (err) => {
    assert.equal(err.status, 204);
    assert.equal(err.empty, true);
    return true;
  });
  assert.equal(await env.post('/api/empty', {}, { allowNull: true }), null);
  await assert.rejects(env.post('/api/missing', {}), (err) => err.status === 404);

  const cfg = await env.post('/api/config', { theme: 'dark' });
  assert.deepEqual(cfg, { theme: 'dark' });
});

test('openExternal: 仅放行 http/https，网页版 window.open(noopener)，桌面分支非法 scheme 不发 POST', async () => {
  let opened = [];
  let fetched = 0;
  const env = loadBase(async () => {
    fetched++;
    return makeResponse(200, { ok: true }, 'application/json');
  });
  env.win.open = function (u, t, f) { opened.push([u, t, f]); };
  env.win.MH_WEB = true;
  env.openExternal('javascript:alert(1)');
  env.openExternal('data:text/html,<script>alert(1)</script>');
  env.openExternal('file:///C:/Windows/System32/calc.exe');
  env.openExternal('  ');
  assert.equal(opened.length, 0);
  env.openExternal('https://example.com/path?a=1');
  assert.deepEqual(opened[0], ['https://example.com/path?a=1', '_blank', 'noopener']);

  env.win.MH_WEB = false;
  env.openExternal('javascript:alert(1)');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetched, 0);
  assert.equal(opened.length, 1);
});
