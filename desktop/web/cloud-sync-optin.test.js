'use strict';
/* 桌面端云同步显式同意开关（opt-in）行为契约：
   - 默认关闭时 MHSYNC 全部入口拦截，不发 /api/sync/cloud
   - 设置页开关读取/回显、首次开启 appConfirm 确认、取消不保存
   - 开启/关闭保存 /api/config 并同步 MHSYNC 状态与 dtCloudSyncBtn 禁用态
   - 后端返回 {disabled:true} 静默不报错 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

function loadSync() {
  const calls = [];
  const toasts = [];
  const timers = [];
  const beacons = [];
  const listeners = {};
  const sandbox = {
    console, Promise, JSON, Date, Number, String, Array, Object, Boolean, Math,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout() {},
    document: {
      visibilityState: 'visible', hidden: false,
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      getElementById() { return null; },
    },
    navigator: { sendBeacon: (url, body) => { beacons.push({ url, body }); return true; } },
    Blob: class { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    api: async (p) => { calls.push({ api: p }); return {}; },
    post: async (p, b) => { calls.push({ post: p, body: b }); return { ok: true }; },
    toast: (m, ms, bad) => toasts.push({ m: String(m), bad: !!bad }),
  };
  sandbox.addEventListener = () => {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('cloud-restore.js'), sandbox);
  return { sandbox, calls, toasts, timers, beacons };
}

function mkEl(id) {
  return {
    id, checked: false, disabled: false, title: '', textContent: '', value: '',
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}

function loadSettings(initialConfig, opts) {
  const o = opts || {};
  const els = {};
  const getEl = (id) => {
    if (['cloudSyncToggle', 'dtCloudSyncBtn', 'dtCloudSyncNote', 'snapExportBtn', 'snapImportBtn'].includes(id)) {
      return els[id] || (els[id] = mkEl(id));
    }
    return null;
  };
  const configState = { config: Object.assign({}, initialConfig || {}) };
  const posts = [];
  const confirms = [];
  const toasts = [];
  let confirmAnswer = o.confirm !== undefined ? o.confirm : true;
  const status = o.status || {
    ok: true,
    targets: [{ id: 'webdav:w1', kind: 'webdav', label: 'WebDAV · NAS' }],
    activeTarget: 'webdav:w1',
    lastSyncAt: new Date(2027, 0, 2, 3, 4).getTime(),
    status: 'ok',
  };
  const sandbox = {
    console, Promise, JSON, Date, Number, String, Array, Object, Boolean, Math, isNaN,
    setTimeout: () => 1, clearTimeout() {},
    document: { getElementById: getEl, addEventListener() {} },
    api: async (p) => {
      if (p === '/api/config') return { config: Object.assign({}, configState.config) };
      if (p === '/api/sync/status') return status;
      return {};
    },
    post: async (p, b) => {
      posts.push({ p, b });
      if (p === '/api/config') {
        Object.assign(configState.config, b);
        return { ok: true, config: Object.assign({}, configState.config) };
      }
      if (p === '/api/sync/cloud') return { ok: true, backend: 'WebDAV', mangaCount: 1, animeCount: 2 };
      return { ok: true };
    },
    toast: (m, ms, bad) => toasts.push({ m: String(m), bad: !!bad }),
    esc: (s) => String(s == null ? '' : s),
    on: (id, fn) => { getEl(id).__on = fn; },
    appConfirm: async (msg) => {
      confirms.push(String(msg));
      return typeof confirmAnswer === 'function' ? confirmAnswer() : confirmAnswer;
    },
    MHCFG: {
      get: async () => ({ config: Object.assign({}, configState.config) }),
      notify() {},
    },
    DedupD4: {
      busyBtn(btn, text) { btn.disabled = true; btn.textContent = text; return () => { btn.disabled = false; }; },
      undoDefer() { return false; },
    },
    loadLibrary() {}, MHANIME: {}, MHRESUME: {},
  };
  sandbox.addEventListener = () => {};
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('cloud-restore.js'), sandbox);
  vm.runInContext(read('settings/remote.js'), sandbox);
  return {
    sandbox, els, posts, confirms, toasts, configState,
    setConfirm(v) { confirmAnswer = v; },
  };
}

test('未开启时 MHSYNC 全入口返回 disabled 且不发 /api/sync/cloud', async () => {
  const h = loadSync();
  const S = h.sandbox.MHSYNC;
  assert.equal(S.isEnabled(), false);
  const r1 = await S.connectSync({ mode: 'auto' });
  assert.deepEqual({ ...r1 }, { ok: true, skipped: true, disabled: true });
  const r2 = S.onStartup();
  assert.equal(r2.disabled, true);
  assert.equal(r2.skipped, true);
  const r3 = S.onFocus();
  assert.equal(r3.disabled, true);
  const r4 = await S.flushSync();
  assert.equal(r4.disabled, true);
  const r5 = await S.flushSync(true);
  assert.equal(r5.disabled, true);
  assert.equal(h.calls.filter((c) => c.post === '/api/sync/cloud').length, 0);
  assert.equal(h.timers.length, 0, '未开启不应排自动检查定时器');
  assert.equal(h.beacons.length, 0, '未开启不应 sendBeacon');
});

test('开启后允许调用；后端返回 disabled 静默不 toast', async () => {
  const h = loadSync();
  const S = h.sandbox.MHSYNC;
  assert.equal(S.setEnabled(true), true);
  assert.equal(S.isEnabled(), true);
  h.sandbox.post = async (p, b) => {
    h.calls.push({ post: p, body: b });
    return { ok: false, disabled: true, error: '云同步未开启' };
  };
  const r = await S.connectSync({ mode: 'auto', toast: true });
  assert.equal(r.disabled, true);
  assert.equal(h.toasts.length, 0, '后端 disabled 不应 toast 报错');
  const posts = h.calls.filter((c) => c.post === '/api/sync/cloud');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.mode, 'auto');

  S.onFocus();
  await flush();
  assert.equal(h.calls.filter((c) => c.post === '/api/sync/cloud').length, 2, '开启后焦点检查应调用云端');
  assert.equal(h.calls.filter((c) => c.post === '/api/sync/cloud')[1].body.mode, 'check');

  h.timers.length = 0;
  S.setEnabled(false);
  S.setEnabled(true);
  S.onStartup();
  assert.equal(h.timers.length, 1, '开启后启动检查应排定时器');
  h.timers[0].fn();
  await flush();
  assert.equal(h.calls.filter((c) => c.post === '/api/sync/cloud').length, 3);

  const rb = await S.flushSync(true);
  assert.equal(rb.beacon, true);
  assert.equal(h.beacons.length, 1);
  assert.equal(h.beacons[0].url, '/api/sync/cloud');
});

test('默认关闭：开关回显 false、按钮禁用并带提示 title', async () => {
  const h = loadSettings({ cloudSyncEnabled: false });
  await flush();
  assert.equal(h.els.cloudSyncToggle.checked, false);
  assert.equal(h.els.dtCloudSyncBtn.disabled, true);
  assert.equal(h.els.dtCloudSyncBtn.title, '先在设置中开启云端同步备份');
  assert.equal(h.sandbox.MHSYNC.isEnabled(), false);
  assert.equal(h.posts.filter((p) => p.p === '/api/config').length, 0);
});

test('开启配置回显 true：勾选、按钮恢复并显示目标与上次同步时间', async () => {
  const h = loadSettings({ cloudSyncEnabled: true });
  await flush();
  assert.equal(h.els.cloudSyncToggle.checked, true);
  assert.equal(h.els.dtCloudSyncBtn.disabled, false);
  assert.equal(h.els.dtCloudSyncBtn.title, '');
  assert.equal(h.sandbox.MHSYNC.isEnabled(), true);
  assert.ok(h.els.dtCloudSyncNote.textContent.includes('WebDAV · NAS'));
  assert.ok(h.els.dtCloudSyncNote.textContent.includes('2027-01-02 03:04'));
});

test('首次开启取消确认：不保存、保持关闭', async () => {
  const h = loadSettings({ cloudSyncEnabled: false }, { confirm: false });
  await flush();
  h.els.cloudSyncToggle.checked = true;
  h.els.cloudSyncToggle.onchange();
  await flush();
  assert.equal(h.confirms.length, 1);
  const msg = h.confirms[0];
  assert.ok(msg.includes('云端唯一一个文件'));
  assert.ok(msg.includes('MangaNest-云同步备份'));
  assert.ok(msg.includes('删除上一份'));
  assert.ok(msg.includes('不保留历史'));
  assert.ok(msg.includes('随时可以关闭'));
  assert.equal(h.posts.filter((p) => p.p === '/api/config').length, 0);
  assert.equal(h.els.cloudSyncToggle.checked, false);
  assert.equal(h.els.dtCloudSyncBtn.disabled, true);
  assert.equal(h.sandbox.MHSYNC.isEnabled(), false);
});

test('首次开启确认后保存 true、恢复按钮并允许手动同步', async () => {
  const h = loadSettings({ cloudSyncEnabled: false }, { confirm: true });
  await flush();
  h.els.cloudSyncToggle.checked = true;
  h.els.cloudSyncToggle.onchange();
  await flush();
  const cfgPosts = h.posts.filter((p) => p.p === '/api/config');
  assert.equal(cfgPosts.length, 1);
  assert.deepEqual({ ...cfgPosts[0].b }, { cloudSyncEnabled: true });
  assert.equal(h.els.cloudSyncToggle.checked, true);
  assert.equal(h.els.dtCloudSyncBtn.disabled, false);
  assert.equal(h.els.dtCloudSyncBtn.title, '');
  assert.equal(h.sandbox.MHSYNC.isEnabled(), true);

  h.els.dtCloudSyncBtn.onclick();
  await flush();
  const syncPosts = h.posts.filter((p) => p.p === '/api/sync/cloud');
  assert.equal(syncPosts.length, 1);
  assert.equal(syncPosts[0].b.mode, 'auto');
  assert.ok(h.els.dtCloudSyncNote.textContent.includes('已与 WebDAV 双向同步'));
});

test('关闭时保存 false、清自动入口并禁用按钮', async () => {
  const h = loadSettings({ cloudSyncEnabled: true });
  await flush();
  assert.equal(h.sandbox.MHSYNC.isEnabled(), true);
  h.els.cloudSyncToggle.checked = false;
  h.els.cloudSyncToggle.onchange();
  await flush();
  const cfgPosts = h.posts.filter((p) => p.p === '/api/config');
  assert.equal(cfgPosts.length, 1);
  assert.deepEqual({ ...cfgPosts[0].b }, { cloudSyncEnabled: false });
  assert.equal(h.sandbox.MHSYNC.isEnabled(), false);
  assert.equal(h.els.dtCloudSyncBtn.disabled, true);
  assert.equal(h.els.dtCloudSyncBtn.title, '先在设置中开启云端同步备份');

  const before = h.posts.filter((p) => p.p === '/api/sync/cloud').length;
  const r = await h.sandbox.MHSYNC.connectSync({ mode: 'auto' });
  assert.equal(r.disabled, true);
  await h.sandbox.MHSYNC.onFocus();
  await h.sandbox.MHSYNC.flushSync();
  assert.equal(h.posts.filter((p) => p.p === '/api/sync/cloud').length, before);
});

test('手动同步收到 disabled 静默不报错', async () => {
  const h = loadSettings({ cloudSyncEnabled: true });
  await flush();
  h.sandbox.post = async (p, b) => {
    h.posts.push({ p, b });
    if (p === '/api/sync/cloud') return { ok: false, disabled: true, error: '云同步未开启' };
    return { ok: true };
  };
  h.els.dtCloudSyncBtn.onclick();
  await flush();
  assert.equal(h.toasts.length, 0);
  assert.ok(h.els.dtCloudSyncNote.textContent.includes('请先在设置中开启云端同步备份'));
});
