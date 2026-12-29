'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const code = fs.readFileSync(path.join(__dirname, 'lib-actions', 'menu.js'), 'utf8');

function tick() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function plain(x) {
  return JSON.parse(JSON.stringify(x));
}

function boot(nextGet) {
  const state = {
    getCalls: 0,
    postCalls: [],
    nextGet: nextGet,
    nextPost: null,
    listeners: {},
    warns: [],
  };
  const mhcfg = {
    get: function () {
      state.getCalls += 1;
      return state.nextGet();
    },
  };
  const con = { warn: function () { state.warns.push('warn'); } };
  const window = {
    MHCFG: mhcfg,
    console: con,
    addEventListener: function (type, fn) {
      (state.listeners[type] = state.listeners[type] || []).push(fn);
    },
  };
  const ctx = {
    window: window,
    ACTIONS: [
      { id: 'reader', ctx: true },
      { id: 'copyPath', ctx: true },
      { id: 'reveal', ctx: true },
    ],
    document: { addEventListener: function () {} },
    console: con,
    MHCFG: mhcfg,
    post: function (url, body) {
      state.postCalls.push({ url: url, body: body });
      return state.nextPost(url, body);
    },
    api: function () { throw new Error('unexpected api fallback'); },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'menu.js' });
  return { ctx: ctx, state: state };
}

test('load failure keeps loaded=false and next load retries successfully', async function () {
  const env = boot(function () { return Promise.reject(new Error('load boom')); });
  await tick();
  assert.equal(env.state.getCalls, 1);
  assert.deepEqual(plain(env.ctx.CTXMENU.hiddenList()), []);
  assert.equal(env.state.warns.length, 1, 'load failure must warn');

  env.state.nextGet = function () {
    return Promise.resolve({ ok: true, config: { ctxHidden: ['copyPath'] } });
  };
  const list = await env.ctx.CTXMENU.load();
  assert.equal(env.state.getCalls, 2, 'failed load must not set loaded=true');
  assert.deepEqual(plain(list), ['copyPath']);
  assert.deepEqual(plain(env.ctx.CTXMENU.hiddenList()), ['copyPath']);

  await env.ctx.CTXMENU.load();
  assert.equal(env.state.getCalls, 2, 'successful load is cached');
});

test('save failure rejects without mutating hidden memory', async function () {
  const env = boot(function () {
    return Promise.resolve({ ok: true, config: { ctxHidden: ['reveal'] } });
  });
  await tick();
  assert.deepEqual(plain(env.ctx.CTXMENU.hiddenList()), ['reveal']);

  env.state.nextPost = function () { return Promise.reject(new Error('save boom')); };
  await assert.rejects(env.ctx.CTXMENU.save(['copyPath']), /save boom/);
  assert.deepEqual(plain(env.ctx.CTXMENU.hiddenList()), ['reveal'], 'failed save must not change memory');
  assert.deepEqual(plain(env.state.postCalls[0].body), { ctxHidden: ['copyPath'] });

  env.state.nextPost = function () { return Promise.resolve({ ok: false, error: 'nope' }); };
  await assert.rejects(env.ctx.CTXMENU.save(['copyPath']), /nope/);
  assert.deepEqual(plain(env.ctx.CTXMENU.hiddenList()), ['reveal'], 'ok:false save must not change memory');

  env.state.nextPost = function () { return Promise.resolve({ ok: true }); };
  const saved = await env.ctx.CTXMENU.save(['copyPath']);
  assert.deepEqual(plain(saved), ['copyPath']);
  assert.deepEqual(plain(env.ctx.CTXMENU.hiddenList()), ['copyPath']);

  assert.equal((env.state.listeners['mh:configchange'] || []).length, 1, 'configchange listener bound once');
});
