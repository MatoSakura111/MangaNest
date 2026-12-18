/* 下载入口单测：PDF 必须走后端任务接口，不能再探测宿主 mh_export_pdf。
   跑法：node --test desktop/web/lib-download.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'lib-download.js'), 'utf8');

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
