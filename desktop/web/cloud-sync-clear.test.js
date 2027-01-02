'use strict';
/* 桌面端「清除云端同步数据」行为契约：
   - 设置 → 云端与上传 → 跨设备同步分组内有 danger small 清除按钮
   - 点击弹 appConfirm danger 确认，文案覆盖各后端删除范围与 Telegram 手动清理提示
   - 取消不发请求；确认后按钮禁用显示「正在清除…」，POST /api/sync/clear {}
   - 成功 toast、warnings 长时展示与状态行提示、失败错误 toast、finally 恢复按钮并刷新状态 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const flush = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };

function mkEl(id) {
  return {
    id, checked: false, disabled: false, title: '',
    textContent: id === 'dtCloudSyncClearBtn' ? '清除云端同步数据' : '',
    value: '',
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}

function loadSettings(initialConfig, opts) {
  const o = opts || {};
  const els = {};
  const ALWAYS = ['cloudSyncToggle', 'dtCloudSyncBtn', 'dtCloudSyncNote', 'dtCloudSyncClearBtn', 'snapExportBtn', 'snapImportBtn'];
  const getEl = (id) => {
    if (ALWAYS.includes(id)) return els[id] || (els[id] = mkEl(id));
    return null;
  };
  const configState = { config: Object.assign({}, initialConfig || {}) };
  const posts = [];
  const confirms = [];
  const toasts = [];
  const statusCalls = [];
  let confirmAnswer = o.confirm !== undefined ? o.confirm : true;
  let clearResult = o.clearResult !== undefined ? o.clearResult : { ok: true, backend: 'webdav', target: 'w1', removed: ['MangaNest-云同步备份.json'], warnings: [] };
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
      if (p === '/api/sync/status') { statusCalls.push(p); return status; }
      return {};
    },
    post: async (p, b) => {
      posts.push({ p, b });
      if (p === '/api/config') {
        Object.assign(configState.config, b);
        return { ok: true, config: Object.assign({}, configState.config) };
      }
      if (p === '/api/sync/clear') {
        if (clearResult instanceof Error) throw clearResult;
        return clearResult;
      }
      return { ok: true };
    },
    toast: (m, ms, bad) => toasts.push({ m: String(m), ms, bad: !!bad }),
    esc: (s) => String(s == null ? '' : s),
    on: (id, fn) => { getEl(id).__on = fn; },
    appConfirm: async (msg, confOpts) => {
      confirms.push({ msg: String(msg), opts: confOpts || null });
      return typeof confirmAnswer === 'function' ? confirmAnswer() : confirmAnswer;
    },
    MHCFG: {
      get: async () => ({ config: Object.assign({}, configState.config) }),
      notify() {},
    },
    DedupD4: {
      busyBtn(btn, text) {
        var old = btn.textContent;
        btn.disabled = true;
        btn.textContent = text;
        return () => { btn.disabled = false; btn.textContent = old; };
      },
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
    sandbox, els, posts, confirms, toasts, statusCalls, configState,
    setConfirm(v) { confirmAnswer = v; },
    setClearResult(v) { clearResult = v; },
  };
}

test('index.html：清除按钮在「云端与上传」pane 的跨设备同步分组内且非 label', () => {
  const html = read('index.html');
  const paneStart = html.indexOf('data-ws-pane="cloud"');
  assert.ok(paneStart >= 0, '应存在 data-ws-pane="cloud" pane');
  const nextPane = html.indexOf('data-ws-pane="', paneStart + 10);
  const pane = html.slice(paneStart, nextPane > 0 ? nextPane : html.length);
  const syncStart = pane.indexOf('跨设备同步');
  const tgStart = pane.indexOf('Telegram · 代理 · Telegraph');
  assert.ok(syncStart >= 0 && tgStart > syncStart, '跨设备同步分组应位于 Telegram 分组之前');
  const sec = pane.slice(syncStart, tgStart);
  const btnRe = /<button[^>]*id="dtCloudSyncClearBtn"[^>]*>([^<]*)<\/button>/;
  const m = btnRe.exec(sec);
  assert.ok(m, '跨设备同步分组内应有 #dtCloudSyncClearBtn');
  assert.match(m[0], /class="danger small"/, '按钮应为 danger small');
  assert.ok(m[1].includes('清除云端同步数据'), '按钮文案应为「清除云端同步数据」');
  assert.ok(sec.includes('删除云端同步备份'), '应有一行说明清除行为');
  const before = sec.slice(0, m.index);
  assert.ok(before.lastIndexOf('<label') < before.lastIndexOf('</label>'), '按钮不得放进 <label>');
});

test('取消确认：不发送 /api/sync/clear，按钮保持可用', async () => {
  const h = loadSettings({ cloudSyncEnabled: true }, { confirm: false });
  await flush();
  h.els.dtCloudSyncClearBtn.onclick();
  await flush();
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].opts && h.confirms[0].opts.danger, true, '确认框应传 danger:true');
  const msg = h.confirms[0].msg;
  assert.ok(msg.includes('MangaNest-云同步备份.json'));
  assert.ok(msg.includes('manganest-sync/snapshot.json'));
  assert.ok(msg.includes('history/*'));
  assert.ok(msg.includes('MangaNest-云同步备份.zip'));
  assert.ok(msg.includes('未置顶'));
  assert.ok(msg.includes('手动删'));
  assert.ok(msg.includes('保留'));
  assert.ok(msg.includes('重新生成'));
  assert.equal(h.posts.filter((p) => p.p === '/api/sync/clear').length, 0, '取消不应发清除请求');
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, false);
  assert.equal(h.els.dtCloudSyncClearBtn.textContent, '清除云端同步数据');
  assert.equal(h.toasts.filter((t) => t.m.includes('已清除')).length, 0);
});

test('确认清除成功：POST 空对象、成功 toast、恢复按钮并刷新状态', async () => {
  const h = loadSettings({ cloudSyncEnabled: true }, { clearResult: { ok: true, backend: 'webdav', target: 'w1', removed: ['MangaNest-云同步备份.json'], warnings: [] } });
  await flush();
  const statusBefore = h.statusCalls.length;
  h.els.dtCloudSyncClearBtn.onclick();
  await flush();
  const clears = h.posts.filter((p) => p.p === '/api/sync/clear');
  assert.equal(clears.length, 1);
  assert.deepEqual({ ...clears[0].b }, {});
  const okToast = h.toasts.find((t) => t.m === '已清除云端同步数据');
  assert.ok(okToast, '应弹成功 toast');
  assert.equal(okToast.bad, false);
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, false, '完成后按钮应恢复');
  assert.equal(h.els.dtCloudSyncClearBtn.textContent, '清除云端同步数据');
  assert.ok(h.statusCalls.length > statusBefore, '完成后应刷新 /api/sync/status');
});

test('成功带 warnings：较长时长提示并写入状态行', async () => {
  const warn = 'Telegram 旧版未置顶封面包消息无法自动删除，请在频道手动删除一次';
  const h = loadSettings({ cloudSyncEnabled: true }, { clearResult: { ok: true, backend: 'telegram', target: 'tg', removed: ['MangaNest-云同步备份.zip'], warnings: [warn] } });
  await flush();
  h.els.dtCloudSyncClearBtn.onclick();
  await flush();
  const t = h.toasts.find((x) => x.m.includes('已清除云端同步数据'));
  assert.ok(t);
  assert.ok(t.m.includes(warn), 'toast 应包含 warning 内容');
  assert.ok(t.ms >= 6000, '带 warning 的 toast 时长应更长');
  assert.equal(t.bad, false);
  assert.ok(h.els.dtCloudSyncNote.textContent.includes(warn), '状态行也应展示 warning');
  assert.equal(h.els.dtCloudSyncClearBtn.textContent, '清除云端同步数据');
});

test('关闭云同步开关时也能清除（按钮不禁用），警告写入状态行', async () => {
  const h = loadSettings({ cloudSyncEnabled: false }, { clearResult: { ok: true, warnings: ['需在 Telegram 手动删旧消息'] } });
  await flush();
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, false);
  h.els.dtCloudSyncClearBtn.onclick();
  await flush();
  assert.equal(h.posts.filter((p) => p.p === '/api/sync/clear').length, 1);
  assert.ok(h.els.dtCloudSyncNote.textContent.includes('需在 Telegram 手动删旧消息'));
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, false);
});

test('清除失败：错误 toast 5000ms danger、按钮恢复', async () => {
  const h = loadSettings({ cloudSyncEnabled: true }, { clearResult: { ok: false, error: '未配置云端目标' } });
  await flush();
  h.els.dtCloudSyncClearBtn.onclick();
  await flush();
  const t = h.toasts.find((x) => x.m.includes('清除失败'));
  assert.ok(t);
  assert.equal(t.m, '清除失败：未配置云端目标');
  assert.equal(t.ms, 5000);
  assert.equal(t.bad, true);
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, false);
  assert.equal(h.els.dtCloudSyncClearBtn.textContent, '清除云端同步数据');
});

test('确认后请求进行中：按钮禁用并显示「正在清除…」，结束恢复', async () => {
  const h = loadSettings({ cloudSyncEnabled: true });
  await flush();
  let release;
  h.sandbox.post = (p, b) => {
    h.posts.push({ p, b });
    return new Promise((resolve) => { release = () => resolve({ ok: true, warnings: [] }); });
  };
  h.els.dtCloudSyncClearBtn.onclick();
  await flush();
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, true);
  assert.equal(h.els.dtCloudSyncClearBtn.textContent, '正在清除…');
  assert.ok(release, '应已发出 /api/sync/clear');
  release();
  await flush();
  assert.equal(h.els.dtCloudSyncClearBtn.disabled, false);
  assert.equal(h.els.dtCloudSyncClearBtn.textContent, '清除云端同步数据');
});
