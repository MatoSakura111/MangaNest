'use strict';

/* 补集 → 下载 watch → 刷新对账 的行为回归（真加载模块，非源码字符串断言）。
   覆盖：fillMissing 落 watch / 本地已有即扫一次且不挂永久 watch /
   boot 首拍恢复未完成任务 done 也要 scan+清 watch / 任务消失或 error 清 watch /
   card.haveEps 去重 / done:true 但 progress 0.99 也视为完成。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DL_SRC = fs.readFileSync(path.join(__dirname, 'anime', 'dl-updates.js'), 'utf8');
const CARD_SRC = fs.readFileSync(path.join(__dirname, 'detail', 'card.js'), 'utf8');
const D3_SRC = fs.readFileSync(path.join(__dirname, 'dedup-d3.js'), 'utf8');
const WATCH_KEY = 'anidl_watch_v1';

function makeLs(seed) {
  const m = new Map(Object.entries(seed || {}));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

/* 加载 dl-updates 模块。dlList 可为数组（按调用次序取，末项复用）。 */
function loadDl(opts) {
  opts = opts || {};
  const calls = { api: [], posts: [], toasts: [], loads: 0, refresh: 0 };
  const list = Array.isArray(opts.dlList) ? opts.dlList.slice() : [{ ok: true, engineStarted: true, items: [] }];
  const sandbox = {
    window: {},
    Date,
    Promise,
    JSON,
    Number,
    Math,
    String,
    Object,
    Array,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    localStorage: opts.localStorage || makeLs(opts.seedLs),
    document: { hidden: false, querySelector: () => null, createElement: () => ({ classList: { add() {}, remove() {}, toggle() {} } }) },
    api: (p) => {
      calls.api.push(p);
      const r = list.length > 1 ? list.shift() : list[0];
      return Promise.resolve(r);
    },
    post: (p, b) => {
      calls.posts.push({ p, b });
      if (p === '/api/anime/fill') return Promise.resolve(opts.fillResp || { ok: true });
      return Promise.resolve({ ok: true });
    },
    toast: (msg, ms) => { calls.toasts.push({ msg, ms }); },
    load: () => { calls.loads += 1; },
    body: { querySelector: () => null },
  };
  vm.createContext(sandbox);
  sandbox.window.normPath = function (p) { return String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); };
  vm.runInContext(DL_SRC, sandbox, { filename: 'anime/dl-updates.js' });
  const C = {
    load() { calls.loads += 1; },
    syncPending() {},
    DSTATE: { dir: '' },
    insidePath: () => false,
    refreshDetail() { calls.refresh += 1; },
  };
  const mod = sandbox.window.MHANIME_DL(C);
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  return { sandbox, win: sandbox.window, mod, calls, ls: sandbox.localStorage, flush };
}

function parseWatch(ls) {
  const raw = ls.getItem(WATCH_KEY);
  return raw ? JSON.parse(raw) : null;
}

test('fillMissing 多 hash 全部进 _watched 并落盘 localStorage', async () => {
  const h = loadDl({ fillResp: { ok: true, hashes: ['a', 'b'], added: 2, existing: [], no: [] } });
  h.mod.fillMissing('番', 'D:\\Anime\\A', [3, 4], () => {});
  await h.flush();
  const w = h.win.ANIDL._watched;
  assert.deepEqual(Object.keys(w).sort(), ['a', 'b']);
  assert.equal(h.mod._watch.active(), true);
  const saved = parseWatch(h.ls);
  assert.ok(saved && saved.a && saved.b, 'watch persisted');
});

test('fillMissing 回退单 hash（只有 r.hash）也登记', async () => {
  const h = loadDl({ fillResp: { ok: true, hash: 'solo', added: 1, existing: [], no: [] } });
  h.mod.fillMissing('番', 'D:\\Anime\\S', [5], () => {});
  await h.flush();
  assert.ok(h.win.ANIDL._watched.solo, 'hash fallback registered');
});

test('existing 非空且无新增：发一次含 dir 的 scan，且不挂永久 watch', async () => {
  const h = loadDl({ fillResp: { ok: true, added: 0, hashes: [], existing: [11, 12], no: [] } });
  let cbRes = null;
  h.mod.fillMissing('番', 'D:\\Anime\\E', [11, 12], (r) => { cbRes = r; });
  await h.flush();
  assert.ok(cbRes && cbRes.existing.length === 2 && cbRes.got === 0);
  const scans = h.calls.posts.filter((x) => x.p === '/api/anime/scan');
  assert.ok(scans.length >= 1, 'scan sent');
  assert.equal(scans[0].b.roots[0], 'D:\\Anime\\E', 'scan targets dir');
  assert.equal(h.mod._watch.active(), false, 'no permanent watch');
});

test('boot 首拍：localStorage 恢复的未完成任务 done:true 也触发 scan 并清 watch', async () => {
  const dir = 'D:\\Anime\\Boot';
  const ls = makeLs({ [WATCH_KEY]: JSON.stringify({ hz: { kind: 'fill', done: false, dir, ts: Date.now() } }) });
  const h = loadDl({
    localStorage: ls,
    dlList: [{ ok: true, engineStarted: true, items: [{ hash: 'hz', done: true, progress: 1, path: dir, name: 'x' }] }],
  });
  assert.equal(h.win.ANIDL._watched.hz.dir, dir, 'restored watch has dir');
  h.win.ANIDL._at = 0;
  h.mod.pollDl();
  await h.flush();
  const scans = h.calls.posts.filter((x) => x.p === '/api/anime/scan' && x.b && x.b.roots && x.b.roots[0] === dir);
  assert.ok(scans.length >= 1, 'scan fired for restored done watch');
  assert.equal(h.mod._watch.active(), false, 'watch cleared');
  assert.deepEqual(parseWatch(ls), {}, 'localStorage watch emptied');
});

test('普通任务 boot 首拍 done 不弹 toast、不扫全库（无 watch）', async () => {
  const h = loadDl({ dlList: [{ ok: true, engineStarted: true, items: [{ hash: 'plain', done: true, progress: 1, path: 'D:\\Anime\\P', name: 'p' }] }] });
  h.win.ANIDL._at = 0;
  h.mod.pollDl();
  await h.flush();
  assert.equal(h.calls.toasts.filter((x) => String(x.msg).includes('下好了')).length, 0);
  assert.equal(h.calls.posts.filter((x) => x.p === '/api/anime/scan').length, 0);
});

test('任务从列表消失超过宽限期：清对应 watch', async () => {
  const dir = 'D:\\Anime\\Gone';
  const ls = makeLs({ [WATCH_KEY]: JSON.stringify({ g1: { kind: 'fill', done: false, dir, ts: Date.now() - 5000 } }) });
  const h = loadDl({ localStorage: ls, dlList: [{ ok: true, engineStarted: true, items: [] }] });
  h.win.ANIDL._at = 0;
  h.mod.pollDl();
  await h.flush();
  assert.equal(h.mod._watch.active(), false, 'watch removed after disappear');
  assert.deepEqual(parseWatch(ls), {});
});

test('任务 state:error：清 watch 并提示一次', async () => {
  const dir = 'D:\\Anime\\Err';
  const ls = makeLs({ [WATCH_KEY]: JSON.stringify({ e1: { kind: 'fill', done: false, dir, ts: Date.now() } }) });
  const h = loadDl({ localStorage: ls, dlList: [{ ok: true, engineStarted: true, items: [{ hash: 'e1', state: 'error', path: dir, name: 'x' }] }] });
  h.win.ANIDL._at = 0;
  h.mod.pollDl();
  await h.flush();
  assert.equal(h.mod._watch.active(), false, 'watch cleared on error');
  assert.ok(h.calls.toasts.some((x) => String(x.msg).includes('出错')), 'error toast shown');
});

test('done:true 但 progress 0.99 视为已完成（收尾清 watch）', async () => {
  const dir = 'D:\\Anime\\N89';
  const ls = makeLs({ [WATCH_KEY]: JSON.stringify({ n1: { kind: 'fill', done: false, dir, ts: Date.now() } }) });
  const h = loadDl({ localStorage: ls, dlList: [{ ok: true, engineStarted: true, items: [{ hash: 'n1', done: true, progress: 0.99, path: dir, name: 'x' }] }] });
  h.win.ANIDL._at = 0;
  h.mod.pollDl();
  await h.flush();
  assert.equal(h.mod._watch.active(), false, 'done:true progress .99 finishes watch');
});

const ICON_FOR_TEST = (function () {
  const box = { window: {}, document: { readyState: 'loading', addEventListener() {} } };
  vm.createContext(box);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'icons.js'), 'utf8'), box);
  return vm.runInContext('ICON', box);
})();

test('card.haveEps 对重复集号去重并过滤非正整数', () => {
  const sandbox = {
    window: { ICON: ICON_FOR_TEST },
    ICON: ICON_FOR_TEST,
    document: { createElement: () => ({}) },
    fmtBytes: () => '0 B',
    Number, Math, String, Object, Array, JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(D3_SRC, sandbox);
  vm.runInContext(CARD_SRC, sandbox, { filename: 'detail/card.js' });
  const D = {
    ctx: { seriesWatchInfo: () => null },
    esc: (x) => String(x == null ? '' : x),
    post: () => Promise.resolve({ ok: true }),
    toast: () => {},
    scoreBadge: () => '',
    dayStr: () => '',
    SITES: [],
    openSite: () => {},
    pendLine: () => '',
    load: () => {},
    removeLocalAnime: () => {},
  };
  const CARD = sandbox.window.MHANIME_DETAIL_CARD(D);
  const s = {
    name: 't', dir: 'd', count: 4, online: false, bytes: 0,
    eps: [{ e: 8 }, { e: 8 }, { e: 10 }, { e: 12 }, { e: 0 }, { e: -2 }, { e: 'x' }],
  };
  const out = CARD.build({ s, stacked: false, inLib: true });
  const have = Array.from(out.haveEps);
  assert.deepEqual(have, [8, 10, 12], 'dedup + positive-int filter + sort');
  assert.equal(have.length, 3);
  assert.ok(have.includes(12) && !have.includes(0));
});

/* 用真实 CARD.build 输出（非源码字符串断言）验证「正在下载」行的取舍与取消按钮。 */
function buildCardHtml(s) {
  const sandbox = {
    window: { ICON: ICON_FOR_TEST },
    ICON: ICON_FOR_TEST,
    document: { createElement: () => ({}) },
    fmtBytes: () => '0 B',
    Number, Math, String, Object, Array, JSON,
    mhAnimeCoverSrc: () => '',
  };
  vm.createContext(sandbox);
  vm.runInContext(D3_SRC, sandbox);
  vm.runInContext(CARD_SRC, sandbox, { filename: 'detail/card.js' });
  const D = {
    ctx: { seriesWatchInfo: () => null },
    esc: (x) => String(x == null ? '' : x),
    post: () => Promise.resolve({ ok: true }),
    toast: () => {},
    scoreBadge: () => '',
    dayStr: () => '',
    SITES: [],
    openSite: () => {},
    pendLine: (p) => ('DL ' + Math.round((Number(p.progress) || 0) * 100) + '%'),
    load: () => {},
    removeLocalAnime: () => {},
  };
  const CARD = sandbox.window.MHANIME_DETAIL_CARD(D);
  return CARD.build({ s, stacked: false, inLib: true });
}

test('card.html：本地已齐（放送数已覆盖）不再渲染 .andepending', () => {
  const eps = [];
  for (let i = 1; i <= 12; i++) eps.push({ e: i, path: 'p' + i });
  const s = {
    name: 't', dir: 'D:\\A', online: false, bytes: 0, count: 12,
    bgmEps: 12, bgmAired: 12, bgmFinished: true, eps,
    pending: { hash: 'h1', progress: 0.11, state: 'live' },
  };
  const out = buildCardHtml(s);
  assert.equal(out.wrap.innerHTML.includes('andepending'), false, '齐了不显示正在下载');
});

test('card.html：pending.state=paused 不当成正在下载', () => {
  const s = {
    name: 't', dir: 'D:\\A', online: false, bytes: 0, count: 0, eps: [],
    pending: { hash: 'hp', progress: 0.11, state: 'paused' },
  };
  const out = buildCardHtml(s);
  assert.equal(out.wrap.innerHTML.includes('andepending'), false, 'paused 不显示');
});

test('card.html：真活动下载渲染取消按钮并携带任务 hash', () => {
  const s = {
    name: 't', dir: 'D:\\A', online: false, bytes: 0, count: 0, eps: [],
    pending: { hash: 'abc123', progress: 0.11, state: 'live' },
  };
  const out = buildCardHtml(s);
  const html = out.wrap.innerHTML;
  assert.ok(html.includes('andepending'), '渲染活动下载行');
  assert.ok(html.includes('data-a="dlcancel"'), '带取消按钮');
  assert.ok(html.includes('data-hash="abc123"'), '带任务 hash');
});
