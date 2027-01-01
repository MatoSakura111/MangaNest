'use strict';
/* 便携版「检查更新」：查到新版后点击按钮应打开发布页（openExternal），不重复检查；
   无更新/失败时点击仍走检查；安装版「下载→安装」行为不变（点击不打开外链）。
   通过 vm 载入 update.js，注入 host/api/post/toast/appConfirm/openExternal 夹具跑真事件。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'update.js'), 'utf8');

/* 让被 onClick 触发、未返回 promise 的异步 run() 有机会跑完。 */
function flush() {
  return new Promise(function (r) { setImmediate(r); });
}

function makeEnv(opts) {
  opts = opts || {};
  const opened = [];
  const clickHandlers = [];
  let apiCalls = 0;
  const btn = {
    hidden: true,
    textContent: '',
    title: '',
    disabled: false,
    removeAttribute: function () {},
    setAttribute: function () {},
    addEventListener: function (type, fn) { if (type === 'click') clickHandlers.push(fn); },
  };
  const sandbox = {
    console: console,
    document: { readyState: 'complete', addEventListener: function () {} },
    setTimeout: function () { return 0; },
    clearTimeout: function () {},
    /* 下载进度轮询桩：立即触发一次回调后不再重复，避免真实定时器把 node --test 挂住。 */
    setInterval: (fn) => { setImmediate(fn); return 1; },
    clearInterval: () => {},
    openExternal: function (url) { opened.push(url); },
    toast: function () {},
    appConfirm: async function () { return false; },
    post: async function () { return { ok: true }; },
    api: async function (url) {
      apiCalls += 1;
      if (opts.api) return opts.api(url);
      return opts.checkResult;
    },
  };
  if (opts.appConfirm) sandbox.appConfirm = opts.appConfirm;
  sandbox.window = sandbox;
  sandbox.window.get = function (id) { return id === 'updBtn' ? btn : null; };
  sandbox.window.DedupD1 = {
    hostCall: async function (apiObj, name) {
      if (name === 'mh_install_info') return opts.installInfo || { kind: 'portable' };
      if (name === 'mh_update_install') return { ok: true };
      return {};
    },
  };
  sandbox.window.manganest = {
    api: { mh_install_info: function () {}, mh_update_install: function () {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'update.js' });
  return {
    sandbox: sandbox,
    btn: btn,
    opened: opened,
    apiCalls: function () { return apiCalls; },
    click: function () { clickHandlers.forEach(function (fn) { fn(); }); },
  };
}

test('便携版有新版：点击打开发布页且不重复检查', async () => {
  const pageUrl = 'https://github.com/MatoSakura111/MangaNest/releases/tag/v1.2.3';
  const env = makeEnv({
    installInfo: { kind: 'portable', edition: '自用' },
    checkResult: { ok: true, hasUpdate: true, latest: '1.2.3', current: '1.0.0', pageUrl: pageUrl },
  });
  await env.sandbox.UPD.run();
  const afterRun = env.apiCalls();
  assert.equal(afterRun, 1, '首次检查应只调用一次检查接口');
  assert.equal(env.btn.textContent, '有新版本 v1.2.3（需手动替换）', '便携版应提示需手动替换');

  env.click();
  assert.deepEqual(env.opened, [pageUrl], '点击应通过 openExternal 打开发布页');
  assert.equal(env.apiCalls(), afterRun, '打开发布页时不应重复检查');
});

test('无更新：点击仍然重新检查，不打开外链', async () => {
  const env = makeEnv({
    installInfo: { kind: 'portable' },
    checkResult: { ok: true, hasUpdate: false, current: '1.0.0' },
  });
  await env.sandbox.UPD.run();
  assert.equal(env.apiCalls(), 1);

  env.click();
  await flush();
  await flush();
  await flush();
  assert.deepEqual(env.opened, [], '无更新不应打开外链');
  assert.ok(env.apiCalls() >= 2, '无更新时点击应重新走检查');
});

test('检查失败：点击仍然重新检查，不打开外链', async () => {
  const env = makeEnv({
    installInfo: { kind: 'portable' },
    checkResult: { ok: false, error: '断网' },
  });
  await env.sandbox.UPD.run();
  assert.equal(env.apiCalls(), 1);

  env.click();
  await flush();
  await flush();
  await flush();
  assert.deepEqual(env.opened, [], '失败态不应打开外链');
  assert.ok(env.apiCalls() >= 2, '失败后点击应重新走检查');
});

test('安装版有新版但缺安装包：点击不打开外链，仍走检查（安装版行为不变）', async () => {
  const pageUrl = 'https://github.com/MatoSakura111/MangaNest/releases/tag/v9.9.9';
  const env = makeEnv({
    installInfo: { kind: 'installer' },
    checkResult: { ok: true, hasUpdate: true, latest: '9.9.9', current: '1.0.0', pageUrl: pageUrl, asset: null },
  });
  await env.sandbox.UPD.run();
  assert.equal(env.apiCalls(), 1);

  env.click();
  await flush();
  await flush();
  await flush();
  assert.deepEqual(env.opened, [], '安装版不应打开 release 页');
  assert.ok(env.apiCalls() >= 2, '安装版点击应继续走检查/下载流程');
});

test('安装版已下载：点击直接确认安装，不打开外链（下载→安装不变）', async () => {
  let confirms = 0;
  const env = makeEnv({
    installInfo: { kind: 'installer' },
    appConfirm: async function () { confirms += 1; return false; },
    api: function (url) {
      if (url.indexOf('/api/update/progress') === 0) {
        return { job: { phase: 'done', path: 'C:/tmp/setup.exe' } };
      }
      return {
        ok: true, hasUpdate: true, latest: '1.2.3', current: '1.0.0',
        asset: { url: 'https://x/setup.exe', sha256: 'abc', size: 1024 },
      };
    },
  });
  await env.sandbox.UPD.run();
  await flush();
  await flush();
  /* 下载完成、用户在确认框选了「否」→ 记为已下载，last.path 就位。 */
  assert.equal(env.btn.textContent, '已下载 v1.2.3', '下载完成后应显示已下载');
  assert.equal(confirms, 1, '下载完成应弹一次安装确认');
  const apiAfterDownload = env.apiCalls();

  env.click();
  await flush();
  await flush();
  assert.deepEqual(env.opened, [], '安装版已下载点击不应打开外链');
  assert.equal(confirms, 2, '再次点击应进入 installReady 的安装确认');
  assert.equal(env.apiCalls(), apiAfterDownload, '已下载时点击不应重新检查');
});
