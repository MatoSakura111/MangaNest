'use strict';
/* 「从云端删除」第三项：只删云端、不动本地文件、不删进隐藏名单、确认取消不发请求。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const cloudListMod = require(path.join(WEB, 'lib-view', 'cloud-list.js'));

function runFlow(book, opts) {
  opts = opts || {};
  const posted = [];
  const apiGets = [];
  const hiddenAdded = [];
  const recycled = [];
  const toasts = [];
  let confirmMsg = '';
  let loadCalls = 0;
  let capturedOpts = null;
  let statusCalls = 0;
  const btnDefs = {};

  const sandbox = {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp,
    encodeURIComponent, decodeURIComponent,
    setInterval: (fn) => setInterval(fn, 5), clearInterval,
    setTimeout: (fn) => setTimeout(fn, 2), clearTimeout,
    document: { getElementById: () => null, querySelector: () => null },
    libMeta: (b) => b,
    SEL: { clear() {} },
    loadLibrary: () => { loadCalls++; },
    toast: (m) => { toasts.push(String(m)); },
    MHIDDEN: { has: () => false, async add() {} },
    MHUNDO: { push() {} },
    LIB: { byPath: () => null },
    MHCLOUDLIST: { delVerdict: cloudListMod.cloudDeleteVerdict },
    appConfirm: async (msg) => { confirmMsg = msg; return opts.confirm !== false; },
    post: async (url, body) => {
      posted.push({ url, body });
      if (url === '/api/cloud/delete') {
        if (opts.failStart) return { ok: false, error: '模拟启动失败' };
        return { ok: true, taskId: 'cd-test-1' };
      }
      return { ok: true };
    },
    api: async (url) => {
      apiGets.push(url);
      if (url.indexOf('/api/cloud/delete/status') === 0) {
        statusCalls++;
        if (opts.progressFirst && statusCalls === 1) {
          return { finished: false, done: 50, total: 251, deleted: 50, failed: 0 };
        }
        return opts.partialFail
          ? { finished: true, success: false, failed: 2, done: 228, total: 230, deleted: 226, errors: ['部分频道消息删除失败'] }
          : { finished: true, success: true, failed: 0, deleted: 228, ledger: 1, done: 228, total: 228, messages: true };
      }
      return {};
    },
    PANEL: {
      close() {},
      open(name, o) {
        capturedOpts = o;
        const defs = [{ d: 'out' }, { d: 'both' }, { d: 'cloud' }];
        const btns = defs.map((x) => {
          const m = new RegExp('data-d="' + x.d + '"[^>]*').exec(o.html);
          const tag = m ? m[0] : '';
          const b = { dataset: { d: x.d }, disabled: !m || tag.indexOf('disabled') >= 0 };
          btnDefs[x.d] = { exists: !!m, tag, disabled: b.disabled, btn: b };
          return b;
        });
        const host = { querySelectorAll: (s) => (s === '[data-d]' ? btns : []) };
        o.onMount(host);
        if (opts.click) btnDefs[opts.click].btn.onclick();
      },
    },
  };
  sandbox.window = sandbox;
  if (opts.bridge) sandbox.window.manganest = { api: opts.bridge };
  vm.createContext(sandbox);
  // 生产同款 mhVisibleEvery（core/base.js 末尾）
  const baseSrc = fs.readFileSync(path.join(WEB, 'core', 'base.js'), 'utf8');
  vm.runInContext(baseSrc.slice(baseSrc.indexOf('function mhVisibleEvery(')), sandbox, { filename: 'core/base.js#mhVisibleEvery' });
  const src = fs.readFileSync(path.join(WEB, 'lib-actions', 'manage.js'), 'utf8');
  const start = src.indexOf('var _libDelBusy');
  const end = src.indexOf('/* ============================ 回收站');
  assert.ok(start >= 0 && end > start);
  vm.runInContext(src.slice(start, end), sandbox);
  vm.runInContext(`libDeleteFlow([${JSON.stringify(book)}])`, sandbox);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); };
  return { flush, posted, apiGets, hiddenAdded, recycled, toasts, confirmMsg: () => confirmMsg, btnDefs, loadCalls: () => loadCalls, capturedOpts: () => capturedOpts };
}

const uploadedBook = { id: 12345, path: 'F:/manga/Screenshots', folder: 'F:/manga', title: 'Screenshots', store: 'main', storeLabel: 'Telegram', diskOnly: false, uploaded: 228, localExists: true };

test('面板保留原两项并补上「从云端删除」第三项；纯离线书该项禁用', () => {
  const r1 = runFlow(uploadedBook, {});
  assert.equal(r1.btnDefs.out.exists && !r1.btnDefs.out.disabled, true, '移出书架保留且可用');
  assert.equal(r1.btnDefs.cloud.exists, true, '缺少 data-d="cloud" 按钮');
  assert.equal(r1.btnDefs.cloud.disabled, false);
  assert.ok(r1.capturedOpts().html.includes('从云端删除'), '面板文案含「从云端删除」');

  const r2 = runFlow({ id: 77, path: 'F:/manga/本地新书', title: '本地新书', diskOnly: true, uploaded: 0, localExists: true }, {});
  assert.equal(r2.btnDefs.cloud.disabled, true, '未上传的书「从云端删除」应禁用');
});

test('点「从云端删除」：只调 /api/cloud/delete 并轮询，绝不删本地文件、不调 library/delete、不写隐藏名单', async () => {
  const r = runFlow(uploadedBook, { click: 'cloud', bridge: { mh_recycle_path: async () => ({ ok: true }) } });
  await r.flush();
  const cloudPosts = r.posted.filter((x) => x.url === '/api/cloud/delete');
  assert.equal(cloudPosts.length, 1, '应调用一次 /api/cloud/delete，实际：' + JSON.stringify(r.posted));
  assert.deepEqual(JSON.parse(JSON.stringify(cloudPosts[0].body)), { store: 'main', ids: ['12345'], keys: [], background: true });
  assert.ok(r.apiGets.some((u) => u.indexOf('/api/cloud/delete/status') === 0), '应轮询删除任务状态');
  assert.equal(r.posted.some((x) => x.url === '/api/library/delete'), false, '不许调 /api/library/delete');
  assert.equal(r.toasts.join('|').includes('云端删除结束：成功'), true, '完成提示应如实反映成功：' + r.toasts.join('|'));
  assert.ok(r.loadCalls() >= 1, '结束后刷新书架');
});

test('确认框取消时不发任何删除请求', async () => {
  const r = runFlow(uploadedBook, { click: 'cloud', confirm: false });
  await r.flush();
  assert.equal(r.posted.length, 0, '取消时 posted 应为空：' + JSON.stringify(r.posted));
});

test('部分删除失败时提示如实带失败数，不宣称全部成功', async () => {
  const r = runFlow(uploadedBook, { click: 'cloud', partialFail: true });
  await r.flush();
  const last = r.toasts[r.toasts.length - 1] || '';
  assert.ok(last.includes('失败'), '失败提示应包含失败数：' + last);
});

test('轮询进行中时每秒刷新实时进度提示，完成后给出结果', async () => {
  const r = runFlow(uploadedBook, { click: 'cloud', progressFirst: true });
  await r.flush();
  const progress = r.toasts.find((m) => m.includes('正在从云端删除') && m.includes('50/251') && m.includes('Screenshots'));
  assert.ok(progress, '应有实时进度提示含 50/251 与书名：' + r.toasts.join('|'));
  const last = r.toasts[r.toasts.length - 1] || '';
  assert.ok(last.includes('云端删除结束：成功'), '最后一条应为完成结果：' + last);
});

test('pollCloudDelStatus 页面隐藏时跳过轮询，不偷加 600 次超时计数，恢复可见后按原逻辑完成并清表', async () => {
  const intervals = new Map();
  let nextId = 1;
  const cleared = [];
  const toasts = [];
  let apiCalls = 0;
  let finished = false;
  const sandbox = {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp,
    encodeURIComponent, decodeURIComponent,
    setInterval(fn, ms) { const id = nextId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { cleared.push(id); intervals.delete(id); },
    document: { hidden: true },
    toast: (m) => { toasts.push(String(m)); },
    api: async () => {
      apiCalls++;
      return finished
        ? { finished: true, success: true, done: 1, total: 1 }
        : { finished: false, done: 1, total: 2 };
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const baseSrc = fs.readFileSync(path.join(WEB, 'core', 'base.js'), 'utf8');
  vm.runInContext(baseSrc.slice(baseSrc.indexOf('function mhVisibleEvery(')), sandbox, { filename: 'core/base.js#mhVisibleEvery' });
  const src = fs.readFileSync(path.join(WEB, 'lib-actions', 'manage.js'), 'utf8');
  const s1 = src.indexOf('function pollCloudDelStatus(');
  const s2 = src.indexOf('async function runCloud(', s1);
  assert.ok(s1 > 0 && s2 > s1, 'pollCloudDelStatus 应可定位');
  vm.runInContext(src.slice(s1, s2), sandbox);

  const pending = sandbox.pollCloudDelStatus('task-1', '书');
  assert.equal(intervals.size, 1, '应创建 1 个轮询定时器');
  const [id, rec] = [...intervals.entries()][0];
  assert.equal(rec.ms, 1000, '轮询间隔保持 1000ms');

  // 隐藏期间跑 700 次 tick（超过原 n>600 超时上限）：不得请求、不得超时结算、不得清表
  for (let i = 0; i < 700; i++) rec.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls, 0, '隐藏时不得请求删除进度');
  assert.equal(cleared.length, 0, '隐藏时不得触发 clearInterval');
  assert.equal(intervals.has(id), true, '隐藏时不得清掉定时器');

  // 隐藏 -> 可见的一次 tick 应正常刷新进度，计数只加 1（未因隐藏 tick 被判超时）
  sandbox.document.hidden = false;
  rec.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls, 1, '恢复可见后应正常拉取一次状态');
  assert.ok(toasts.some((m) => m.includes('正在从云端删除') && m.includes('1/2')), '应发进度提示');
  assert.equal(cleared.length, 0, '仅执行 1 次可见 tick 不应结算超时');

  // 完成后走原 clearInterval(t) + resolve 逻辑
  finished = true;
  rec.fn();
  const res = await pending;
  assert.equal(res.finished, true);
  assert.equal(apiCalls, 2);
  assert.deepEqual(cleared, [id], '应通过原生 interval ID 清掉原定时器');
  assert.equal(intervals.size, 0);
});
