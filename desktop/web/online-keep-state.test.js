'use strict';
/* 详情卡「已存进动画库」真值刷新回归：打开在线番时 refreshKeep 向 /api/anime/online/state
   取 kept，成功即同步 s._unkept 与按钮文案；失败/stale/本地番保留旧逻辑。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, 'detail', 'card.js'), 'utf8');
const D3_SRC = fs.readFileSync(path.join(__dirname, 'dedup-d3.js'), 'utf8');
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function mkBtn() {
  const cl = new Set();
  return {
    textContent: '', title: '', hidden: false,
    classList: {
      add(c) { cl.add(c); }, remove(c) { cl.delete(c); }, contains(c) { return cl.has(c); },
      toggle(c, f) { if (f) cl.add(c); else cl.delete(c); return !!f; },
    },
  };
}

function loadCard(postImpl) {
  const win = {};
  const ctx = { window: win, setTimeout, clearTimeout, encodeURIComponent };
  vm.runInNewContext(D3_SRC, ctx);
  vm.runInNewContext(src, ctx);
  const calls = [];
  const D = {
    ctx: {}, esc: (x) => String(x), post: (url, body) => { calls.push({ url, body }); return postImpl(url, body); },
    toast: () => {}, scoreBadge: () => '', dayStr: () => '', SITES: [], openSite: () => {},
    pendLine: () => '', load: () => {}, removeLocalAnime: () => Promise.resolve(null),
  };
  return { CARD: win.MHANIME_DETAIL_CARD(D), calls };
}

function mkK(s, btn, extra) {
  const flags = { inLib: null, fin: null, dir: null, stale: false };
  return {
    flags, s,
    wrap: { querySelector: (sel) => (sel === '[data-card-keep]' ? btn : null) },
    isStale: () => flags.stale,
    setInLib: (v) => { flags.inLib = v; },
    setFinBtnHidden: (v) => { flags.fin = v; },
    setDirBtnHidden: (v) => { flags.dir = v; },
    ...extra,
  };
}

test('refreshKeep：服务端 kept=false 覆盖旧值，按钮切回「存进动画库」', async () => {
  const { CARD, calls } = loadCard(() => Promise.resolve({ ok: true, kept: false }));
  const s = { name: '番A', online: true, _unkept: false };
  const btn = mkBtn();
  const K = mkK(s, btn);
  CARD.refreshKeep(K);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/anime/online/state');
  assert.equal(calls[0].body.name, '番A');
  assert.equal(s._unkept, true);
  assert.equal(btn.textContent, '存进动画库');
  assert.equal(btn.classList.contains('on'), false);
  assert.equal(K.flags.inLib, false);
  assert.equal(K.flags.fin, true);
});

test('refreshKeep：服务端 kept=true（回收站恢复）切回「已存进动画库」', async () => {
  const { CARD } = loadCard(() => Promise.resolve({ ok: true, kept: true }));
  const s = { name: '番B', online: true, _unkept: true };
  const btn = mkBtn();
  const K = mkK(s, btn);
  CARD.refreshKeep(K);
  await flush();
  assert.equal(s._unkept, false);
  assert.equal(btn.textContent, '已存进动画库');
  assert.equal(btn.classList.contains('on'), true);
  assert.equal(K.flags.inLib, true);
  assert.equal(K.flags.fin, false);
});

test('refreshKeep：请求失败保留旧逻辑，不改 s._unkept / 按钮', async () => {
  const { CARD } = loadCard(() => Promise.reject(new Error('boom')));
  const s = { name: '番C', online: true, _unkept: false };
  const btn = mkBtn();
  const K = mkK(s, btn);
  CARD.refreshKeep(K);
  await flush();
  assert.equal(s._unkept, false);
  assert.equal(btn.textContent, '');
  assert.equal(K.flags.inLib, null);
});

test('refreshKeep：stale（已关/已换番）晚到响应不写 DOM/状态', async () => {
  const { CARD } = loadCard(() => Promise.resolve({ ok: true, kept: false }));
  const s = { name: '番D', online: true, _unkept: false };
  const btn = mkBtn();
  const K = mkK(s, btn);
  CARD.refreshKeep(K);
  K.flags.stale = true;
  await flush();
  assert.equal(s._unkept, false);
  assert.equal(btn.textContent, '');
  assert.equal(K.flags.inLib, null);
});

test('refreshKeep：本地番 / 空对象不发请求', async () => {
  const { CARD, calls } = loadCard(() => Promise.resolve({ ok: true, kept: true }));
  CARD.refreshKeep(mkK({ name: '本地', online: false }, mkBtn()));
  CARD.refreshKeep(mkK(null, mkBtn()));
  await flush();
  assert.equal(calls.length, 0);
});
