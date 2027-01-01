'use strict';
/* 在线阅读历史关窗兜底：histSave 立即写 localStorage、POST 延迟 350ms；
   MHOnlineHist.flush 在卸载/隐藏时用 sendBeacon 发最后一次快照并清定时器。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CATALOG_SRC = fs.readFileSync(path.join(__dirname, 'online-src', 'catalog.js'), 'utf8');
const BOOT_SRC = fs.readFileSync(path.join(__dirname, 'init', 'boot.js'), 'utf8');

function loadCatalog(opts = {}) {
  const store = {};
  const lsWrites = [];
  const timers = [];
  const cleared = [];
  const beacons = [];
  const posts = [];
  let timerSeq = 0;
  class FakeBlob {
    constructor(parts, options) {
      this.parts = parts;
      this.type = options && options.type;
      this.text = parts.join('');
    }
  }
  const sandbox = {
    console,
    Date,
    JSON,
    Promise,
    Object,
    setTimeout(fn, ms) { const id = ++timerSeq; timers.push({ id, fn, ms }); return id; },
    clearTimeout(id) { cleared.push(id); },
    Blob: FakeBlob,
    navigator: {
      sendBeacon(url, body) {
        beacons.push({ url, body });
        if (opts.beaconThrows) throw new Error('beacon blocked');
        return opts.beaconResult === undefined ? true : opts.beaconResult;
      },
    },
    post(url, body) {
      posts.push({ url, body });
      return opts.postResult ? opts.postResult(url, body) : Promise.resolve({ ok: true });
    },
    api() { return Promise.resolve({ data: {} }); },
    DedupD2: {
      lsJsonSet(k, v) { lsWrites.push({ k, v }); store[k] = v; },
      lsJsonGet(k, d) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : d; },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CATALOG_SRC, sandbox);
  const mod = sandbox.MHONLINE_CATALOG({});
  return { sandbox, mod, lsWrites, timers, cleared, beacons, posts, store };
}

test('histTouch 立即写 localStorage，flush 用 sendBeacon 发最后快照并清定时器', () => {
  const t = loadCatalog();
  t.mod.histTouch({ s: 'jm', id: '101', title: '书', ep: 'e1', page: 3, total: 20 });
  assert.equal(t.lsWrites.length, 1, 'localStorage 必须立即写');
  assert.equal(t.lsWrites[0].k, 'mhOnlineHist');
  assert.equal(t.lsWrites[0].v['jm#101'].page, 3);
  assert.equal(t.timers.length, 1);
  assert.equal(t.timers[0].ms, 350);
  assert.equal(t.beacons.length, 0, '防抖未到期不发请求');

  t.mod.histMarkPage('jm', '101', 'e2', 7, 18);
  assert.equal(t.lsWrites.length, 2, '每次翻页仍立即落 localStorage');
  assert.equal(t.timers.length, 2);
  assert.equal(t.cleared.length, 1, '重排防抖清旧定时器');

  assert.equal(typeof t.sandbox.MHOnlineHist.flush, 'function');
  const ok = t.sandbox.MHOnlineHist.flush();
  assert.equal(ok, true);
  assert.equal(t.cleared.length, 2, 'flush 必须清掉未决定时器避免重复发送');
  assert.equal(t.cleared[1], t.timers[1].id);
  assert.equal(t.beacons.length, 1);
  assert.equal(t.posts.length, 0);
  assert.equal(t.beacons[0].url, '/api/online/data');
  assert.equal(t.beacons[0].body.type, 'application/json');
  const payload = JSON.parse(t.beacons[0].body.text);
  assert.equal(payload.key, '__mh_hist');
  const entry = payload.data['jm#101'];
  assert.equal(entry.ep, 'e2');
  assert.equal(entry.page, 7);
  assert.equal(entry.total, 18);
  assert.equal(entry.read.e1, 1);
  assert.equal(entry.read.e2, 1);

  assert.equal(t.sandbox.MHOnlineHist.flush(), false, '已 flush 后再次调用不重复发送');
  assert.equal(t.beacons.length, 1);
  assert.equal(t.cleared.length, 2);
  assert.equal(t.posts.length, 0);
});

test('没有未决防抖时 flush 不发送任何请求', () => {
  const t = loadCatalog();
  assert.equal(t.sandbox.MHOnlineHist.flush(), false);
  assert.equal(t.beacons.length, 0);
  assert.equal(t.posts.length, 0);
});

test('sendBeacon 返回 false 或抛错时回退 post 且静默', () => {
  for (const opts of [{ beaconResult: false }, { beaconThrows: true }]) {
    const t = loadCatalog(opts);
    t.mod.histTouch({ s: 'jm', id: '2', title: '书2', ep: 'e1', page: 1, total: 9 });
    const ok = t.sandbox.MHOnlineHist.flush();
    assert.equal(ok, false);
    assert.equal(t.beacons.length, 1, '先尝试 sendBeacon');
    assert.equal(t.cleared.length, 1, '无论回退与否都清掉定时器');
    assert.equal(t.posts.length, 1, '回退同步 post 兜底');
    assert.equal(t.posts[0].url, '/api/online/data');
    assert.equal(t.posts[0].body.key, '__mh_hist');
    assert.equal(t.posts[0].body.data['jm#2'].page, 1);
  }
});

test('init/boot.js：beforeunload 与 pagehide 都触发 MHOnlineHist.flush，既有兜底保留', async () => {
  const winHandlers = {};
  const calls = [];
  const sandbox = {
    console,
    Date,
    JSON,
    Promise,
    Object,
    Array,
    setTimeout() { return 0; },
    localStorage: { getItem() { return null; }, setItem() {} },
    toast() {},
    dropHint() {},
    mhHandleDropPaths() {},
    $() { return { textContent: '', title: '', value: '' }; },
    startTabOf() { return 'lib'; },
    gotoTab() {},
    currentTab() { return 'lib'; },
    revealBoot() {},
    loadLook() {},
    renderPresets() {},
    bindLook() {},
    syncLookControls() {},
    syncBgUI() {},
    applyLook() {},
    syncLookFromServer() { return Promise.resolve(); },
    loadConfig() { return Promise.resolve(); },
    api() { return Promise.resolve({}); },
    flushLook() { calls.push('look'); },
    syncLookOnFocus() {},
    pollQueue() { return Promise.resolve(); },
    document: {
      addEventListener() {},
      getElementById() { return null; },
    },
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (type, fn) => {
    (winHandlers[type] = winHandlers[type] || []).push(fn);
  };
  sandbox.window.MHSYNC = {
    flushSync(v) { calls.push('sync:' + v); },
    onFocus() {},
    onStartup() {},
  };
  sandbox.window.MHOnlineHist = { flush() { calls.push('hist'); return true; } };
  vm.createContext(sandbox);
  vm.runInContext(BOOT_SRC, sandbox);
  await new Promise((r) => setImmediate(r));

  assert.ok(winHandlers.beforeunload && winHandlers.beforeunload.length, '应挂 beforeunload');
  assert.ok(winHandlers.pagehide && winHandlers.pagehide.length, '应挂 pagehide');

  winHandlers.beforeunload.forEach((fn) => fn({}));
  assert.deepEqual(calls, ['look', 'sync:true', 'hist']);
  calls.length = 0;

  winHandlers.pagehide.forEach((fn) => fn({}));
  assert.deepEqual(calls, ['hist']);
});
