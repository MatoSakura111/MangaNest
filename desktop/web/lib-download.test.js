/* 下载入口单测：PDF 必须走后端任务接口，不能再探测宿主 mh_export_pdf。
   跑法：node --test desktop/web/lib-download.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'lib-download.js'), 'utf8');
// 生产同款 mhVisibleEvery（定义在 core/base.js 末尾），测试沙箱不另写等价副本
const BASE_SRC = fs.readFileSync(path.join(__dirname, 'core', 'base.js'), 'utf8');
const MH_VISIBLE_SRC = BASE_SRC.slice(BASE_SRC.indexOf('function mhVisibleEvery('));
if (!MH_VISIBLE_SRC.includes('function mhVisibleEvery(')) throw new Error('core/base.js 缺少 mhVisibleEvery');

function makeSandbox(opts) {
  const o = opts || {};
  const posts = [];
  const toasts = [];
  const bridgeCalls = [];
  // 和桌面 Tauri 宿主桥一致：任何 mh_ 开头的名字都返回函数（Proxy）
  const apiProxy = new Proxy({}, {
    get(_t, name) {
      if (typeof name !== 'string' || name.indexOf('mh_') !== 0) return undefined;
      return function () {
        bridgeCalls.push([name, Array.prototype.slice.call(arguments)]);
        return Promise.resolve({ ok: false, error: '宿主不支持方法 ' + name });
      };
    },
  });
  const ctx = {
    console,
    Promise,
    Error,
    String,
    Math,
    Object,
    Array,
    Number,
    JSON,
    setTimeout: (fn) => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    window: { manganest: { api: apiProxy } },
    get: (id) => (o.el && o.el[id]) || null,
    toast: (msg) => { toasts.push(String(msg)); },
    ask: async () => true,
    pickFolder: async () => '',
    post: async (p, body) => {
      posts.push([p, body]);
      if (p === '/api/config') return { ok: true };
      return {
        ok: true, started: 1, skipped: 0, missing: [], dest: body.dest, format: body.format, running: true,
        download: { running: true, items: [{ id: 1, title: '书', format: body.format, status: 'pending' }], message: '' },
      };
    },
    api: async () => ({ download: { running: false, items: [], message: '下载结束：成功 1 本' } }),
    loadLibrary: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(MH_VISIBLE_SRC, ctx, { filename: 'core/base.js#mhVisibleEvery' });
  vm.runInContext(SRC, ctx, { filename: 'lib-download.js' });
  return { ctx, posts, toasts, bridgeCalls };
}

test('PDF 导出走后端 /api/library/download，不再探测宿主 mh_export_pdf', async () => {
  const sb = makeSandbox();
  await sb.ctx.libDownload(['1'], { format: 'pdf', dest: 'D:\\out', remember: false });
  const dl = sb.posts.find((p) => p[0] === '/api/library/download');
  assert.ok(dl, '应向后端发起下载任务');
  assert.equal(dl[1].format, 'pdf');
  assert.equal(dl[1].perBook, true);
  assert.deepEqual(Array.from(dl[1].ids), ['1']);
  assert.equal(dl[1].dest, 'D:\\out');
  assert.equal(sb.bridgeCalls.filter((c) => c[0] === 'mh_export_pdf').length, 0, '不应再调用不存在的宿主方法');
  assert.ok(sb.toasts.some((t) => t.indexOf('开始下载') === 0), '应有开始下载提示');
});

test('zip / folder 仍走同一个后端任务接口', async () => {
  for (const fmt of ['zip', 'folder']) {
    const sb = makeSandbox();
    await sb.ctx.libDownload(['7'], { format: fmt, dest: 'D:\\out', remember: false });
    const dl = sb.posts.find((p) => p[0] === '/api/library/download');
    assert.ok(dl, fmt + ' 应发起下载任务');
    assert.equal(dl[1].format, fmt);
    assert.equal(sb.bridgeCalls.length, 0);
  }
});

test('合并下载：多本 zip/PDF/folder 都传 perBook:false + merge:true + 合并名；单本不合并', async () => {
  const sb = makeSandbox();
  await sb.ctx.libDownload(['11', '12'], {
    format: 'pdf', dest: 'D:////out', remember: false, merge: true, name: '合订本',
  });
  const dl = sb.posts.find((p) => p[0] === '/api/library/download');
  assert.ok(dl, '应发起合并下载任务');
  assert.equal(dl[1].format, 'pdf');
  assert.equal(dl[1].perBook, false);
  assert.equal(dl[1].merge, true);
  assert.equal(dl[1].name, '合订本');
  assert.deepEqual(Array.from(dl[1].ids), ['11', '12']);

  for (const fmt of ['zip', 'folder']) {
    const sb2 = makeSandbox();
    await sb2.ctx.libDownload(['11', '12'], {
      format: fmt, dest: 'D:////out', remember: false, merge: true, name: '合订本',
    });
    const dl2 = sb2.posts.find((p) => p[0] === '/api/library/download');
    assert.equal(dl2[1].format, fmt);
    assert.equal(dl2[1].merge, true, fmt + ' 应支持合并');
    assert.equal(dl2[1].perBook, false);
    assert.equal(dl2[1].name, '合订本');
  }

  const sb3 = makeSandbox();
  await sb3.ctx.libDownload(['11'], {
    format: 'folder', dest: 'D:////out', remember: false, merge: true, name: '合订本',
  });
  const dl3 = sb3.posts.find((p) => p[0] === '/api/library/download');
  assert.equal(dl3[1].merge, false, '单本不合并');
});

test('没有落点且目录选择被取消时给出明确提示，不发请求', async () => {
  const sb = makeSandbox();
  await sb.ctx.libDownload(['1'], { format: 'pdf', dest: '', remember: false });
  assert.equal(sb.posts.length, 0);
  assert.ok(sb.toasts.some((t) => t.indexOf('已取消') >= 0));
});

test('watchDownload 页面隐藏时跳过 /api/status 轮询且不偷加超时计数，恢复可见后正常跟踪与停表', async () => {
  const intervals = new Map();
  let nextId = 1;
  const cleared = [];
  let apiCalls = 0;
  let loadCalls = 0;
  let running = true;
  const toasts = [];
  const ctx = {
    console, Promise, Error, String, Math, Object, Array, Number, JSON,
    setTimeout: () => 1, clearTimeout: () => {},
    setInterval(fn, ms) { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { cleared.push(id); intervals.delete(id); },
    document: { hidden: true },
    window: { manganest: { api: {} } },
    get: () => null,
    toast: (msg) => { toasts.push(String(msg)); },
    ask: async () => true,
    pickFolder: async () => '',
    post: async () => ({ ok: true }),
    api: async () => {
      apiCalls++;
      return { download: { running, items: [], message: '下载结束：成功 1 本' } };
    },
    loadLibrary: () => { loadCalls++; },
    MHDL: {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(MH_VISIBLE_SRC, ctx, { filename: 'core/base.js#mhVisibleEvery' });
  vm.runInContext(SRC, ctx, { filename: 'lib-download.js' });

  ctx.watchDownload();
  assert.equal(intervals.size, 1, '应创建 1 个轮询定时器');
  const [id, rec] = [...intervals.entries()][0];
  assert.equal(rec.ms, 700, '轮询间隔保持 700ms');

  // 隐藏期间跑 200 次 tick（超过原 n>170 上限）：不得请求、不得停表、不得把任务判超时
  for (let i = 0; i < 200; i++) rec.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls, 0, '隐藏时不得请求 /api/status');
  assert.equal(intervals.has(id), true, '隐藏时不得清掉定时器');
  assert.equal(cleared.length, 0, '隐藏时不得触发 clearInterval');
  assert.equal(loadCalls, 0, '隐藏时不得误判结束去刷新书架');

  // 恢复可见：第 1 次 tick 仍正常执行（计数未被隐藏 tick 偷加），任务未结束时定时器继续存活
  ctx.document.hidden = false;
  rec.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls, 1, '恢复可见后应正常拉取一次状态');
  assert.equal(intervals.has(id), true, '任务仍在跑，定时器保持存活');

  // 任务结束：原 clearInterval(_dlTimer) 逻辑照常停表并刷新
  running = false;
  rec.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls, 2);
  assert.deepEqual(cleared, [id], '应通过原生 interval ID 清掉原定时器');
  assert.equal(intervals.size, 0);
  assert.equal(loadCalls, 1, '结束后刷新书架');
  assert.ok(toasts.some((t) => t.includes('下载结束')), '结束后 toast 结果');
  assert.equal(ctx._dlTimer, null, '句柄归零');
});
