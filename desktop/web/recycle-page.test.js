'use strict';
/* 回收站重做（R3）：全新前端回收站页面。
 * 用 vm 直接加载 manage.js 里的 RECYCLE IIFE，配最小假 DOM + 假 api/post 跑通逻辑。
 * 单测全程注入可控时钟 / 假 Promise，不用真实 sleep。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const RealDate = Date;

function makeEl(id) {
  const listeners = {};
  const el = {
    id,
    _cls: new Set(),
    _attrs: {},
    _qsa: null,
    _closestMap: {},
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    style: {},
    classList: {
      add(...c) { c.forEach((x) => el._cls.add(x)); },
      remove(...c) { c.forEach((x) => el._cls.delete(x)); },
      toggle(c, f) {
        if (f === undefined) { if (el._cls.has(c)) el._cls.delete(c); else el._cls.add(c); return el._cls.has(c); }
        if (f) el._cls.add(c); else el._cls.delete(c); return !!f;
      },
      contains(c) { return el._cls.has(c); },
    },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    fire(t, ev) { (listeners[t] || []).forEach((fn) => fn(ev || {})); },
    querySelectorAll(sel) { return el._qsa ? el._qsa(sel) : []; },
    closest(sel) { return (el._closestMap && el._closestMap[sel]) || null; },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(el._attrs, n) ? el._attrs[n] : null; },
    setAttribute(n, v) { el._attrs[n] = v; },
  };
  return el;
}

/** 可注入 now 的 Date 替身：既能 new 也能 Date.now()。 */
function makeDate(getNow) {
  function FakeDate(a, b, c, d, e, f, g) {
    if (arguments.length === 0) return new RealDate(getNow());
    if (arguments.length === 1) return new RealDate(a);
    return new RealDate(a, b, c, d, e, f == null ? 0 : f, g == null ? 0 : g);
  }
  FakeDate.now = () => getNow();
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  FakeDate.prototype = RealDate.prototype;
  return FakeDate;
}

function loadRecycle(opts) {
  opts = opts || {};

  const els = {};
  ['rcList', 'rcEmpty', 'rcTip', 'rcCount', 'rcSelAll', 'rcAll', 'rcRestore', 'rcPurge',
    'rcSearch', 'rcFilters', 'rcClearLost', 'railRecycleN'].forEach((id) => { els[id] = makeEl(id); });

  const filterDefs = ['all', 'anime', 'manga', 'online', 'lost'];
  const filterBtns = filterDefs.map((k) => {
    const b = makeEl('rcf-' + k);
    b._attrs['data-rc-filter'] = k;
    b._closestMap['[data-rc-filter]'] = b;
    if (k === 'all') b._cls.add('on');
    return b;
  });
  els.rcFilters._qsa = (sel) => (sel === '[data-rc-filter]' ? filterBtns : []);

  const navBtn = makeEl('navRecycle');

  const calls = { gets: [], posts: [], toasts: [], loadLibrary: 0, aniReload: 0, lastAsk: '' };
  const clock = { now: opts.now || 1700000000000 };

  const document = {
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => (sel === 'nav button[data-tab="recycle"]' ? navBtn : null),
  };

  const api = async (url) => {
    calls.gets.push(url);
    if (opts.api) return opts.api(url, calls);
    return opts.getData
      ? opts.getData(calls.gets.length)
      : { ok: true, items: [], counts: { total: 0, anime: 0, manga: 0, online: 0, lost: 0 } };
  };
  const post = async (url, body) => {
    calls.posts.push({ url, body });
    if (opts.post) return opts.post(url, body, calls);
    return { ok: true, done: (body && body.ids) || [], failed: [], removedCount: 0 };
  };

  const sandbox = {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp, Math, isNaN,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    document,
    esc: function (s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    },
    api, post,
    toast: (m) => calls.toasts.push(String(m)),
    ask: async (m) => { calls.lastAsk = String(m || ''); return opts.askResult !== false; },
    appConfirm: async () => opts.askResult !== false,
    loadLibrary: () => { calls.loadLibrary++; },
    MHIDDEN: { forget: async () => {}, add: async () => {}, count: () => 0, list: () => [], isLoaded: () => true },
    Date: makeDate(() => clock.now),
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.window.ANI_RELOAD = function () { calls.aniReload++; };

  const src = fs.readFileSync(path.join(WEB, 'lib-actions', 'manage.js'), 'utf8');
  const start = src.indexOf('var RECYCLE = (function');
  const retMock = 'return { render: render, syncBadge: syncBadge };';
  const rIdx = src.indexOf(retMock, start);
  assert.ok(start > 0 && rIdx > start, '定位 RECYCLE IIFE');
  const endIdx = src.indexOf('})();', rIdx) + '})();'.length;
  const slice = src.slice(start, endIdx);
  assert.ok(slice.includes(retMock), '切片含导出语句');

  vm.createContext(sandbox);
  vm.runInContext(slice, sandbox, { filename: 'manage.js#RECYCLE' });
  assert.ok(sandbox.RECYCLE && typeof sandbox.RECYCLE.render === 'function', '导出 render');
  assert.ok(typeof sandbox.RECYCLE.syncBadge === 'function', '导出 syncBadge');

  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

  return { sandbox, RECYCLE: sandbox.RECYCLE, els, filterBtns, navBtn, calls, setNow: (t) => { clock.now = t; }, flush };
}

const fullCounts = (items) => {
  const c = { total: items.length, anime: 0, manga: 0, online: 0, lost: 0 };
  items.forEach((it) => { if (c[it.kind] != null) c[it.kind]++; if (it.lost) c.lost++; });
  return c;
};

test('① render 渲染卡片数、封面 img、lost 徽标与特殊字符转义', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: '<b>坏标题</b>', path: 'D:/x/a1.mkv', deletedAt: 1700000000, reason: '', cover: 'http://c/1.jpg', count: 12, bytes: 2000000000, existsOnDisk: true, lost: false },
    { id: 'b2', kind: 'manga', title: '漫A & B', path: 'D:/x/b2', deletedAt: 1600000000, cover: '', count: 0, bytes: 0, lost: true },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h.RECYCLE.render();
  await h.flush();
  const html = h.els.rcList.innerHTML;
  assert.equal((html.match(/class="rcRow/g) || []).length, 2, '应渲染 2 张卡片');
  assert.ok(html.includes('<img'), '含封面 img');
  assert.ok(html.includes('rcCoverImg'), '封面 img 带 rcCoverImg 类');
  assert.ok(html.includes('rcBadgeLost') && html.includes('文件已不在原位'), '含 lost 徽标文本');
  assert.ok(html.includes('文件保留在原目录'), '非 lost 项显示温和说明');
  assert.ok(html.includes('&lt;b&gt;坏标题&lt;/b&gt;'), '标题 <b> 被转义');
  assert.equal(html.includes('<b>坏标题</b>'), false, '不得原样输出未转义标签');
  assert.ok(html.includes('&amp;'), '& 被转义');
  assert.ok(html.includes('2.00 GB') || html.includes('1.86 GB'), '大字节被格式化为 GB');
});

test('② 搜索 input 与类型筛选正确过滤显示行数', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: '进击的巨人', path: 'D:/ani/a1', deletedAt: 1700000000, cover: '', count: 12, bytes: 0, lost: false },
    { id: 'm2', kind: 'manga', title: '海贼王 漫画', path: 'D:/manga/m2', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false },
    { id: 'o3', kind: 'online', title: '在线源X', path: 'https://x/o3', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: true },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h.RECYCLE.render();
  await h.flush();
  const count = () => (h.els.rcList.innerHTML.match(/class="rcRow/g) || []).length;

  assert.equal(count(), 3, '初始 3 行');

  h.els.rcSearch.value = '海贼';
  h.els.rcSearch.fire('input');
  assert.equal(count(), 1, '搜索“海贼”应剩 1 行');
  assert.ok(h.els.rcList.innerHTML.includes('m2'));

  h.els.rcSearch.value = '';
  h.els.rcSearch.fire('input');
  assert.equal(count(), 3, '清空搜索恢复 3 行');

  h.els.rcFilters.fire('click', { target: h.filterBtns[1] });   // 动画
  assert.equal(count(), 1, '筛选动画剩 1 行');
  assert.ok(h.els.rcList.innerHTML.includes('a1'));

  h.els.rcFilters.fire('click', { target: h.filterBtns[4] });   // 已失效
  assert.equal(count(), 1, '筛选已失效剩 1 行');
  assert.ok(h.els.rcList.innerHTML.includes('o3'));

  h.els.rcFilters.fire('click', { target: h.filterBtns[0] });   // 全部
  assert.equal(count(), 3, '回到全部 3 行');
});

test('③ 放回对选中项发 POST restore 且成功后重新拉取列表', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: 'A1', path: 'D:/a1', deletedAt: 1700000000, cover: '', count: 5, bytes: 0, lost: false },
    { id: 'a2', kind: 'anime', title: 'A2', path: 'D:/a2', deletedAt: 1700000000, cover: '', count: 5, bytes: 0, lost: false },
  ];
  const h = loadRecycle({
    getData: () => ({ ok: true, items, counts: fullCounts(items) }),
    post: (url, body) => ({ ok: true, done: body.ids.slice(), failed: [], removedCount: 0 }),
  });
  h.RECYCLE.render();
  await h.flush();
  const getsAfterRender = h.calls.gets.length;

  // 勾选 a1
  h.els.rcList.fire('change', { target: { getAttribute: (n) => (n === 'data-rc-pick' ? 'a1' : null), checked: true, closest: () => null } });
  // 点批量“放回”
  h.els.rcRestore.onclick();
  await h.flush();

  const restorePosts = h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'restore');
  assert.equal(restorePosts.length, 1, '应发一次 restore POST');
  assert.deepEqual(restorePosts[0].body.ids, ['a1'], 'body 应为 {action:"restore", ids:[...]}');
  assert.ok(h.calls.gets.length > getsAfterRender, '成功后应重新拉取列表');
  assert.ok(h.calls.loadLibrary >= 1, '刷新书库');
});

test('④ purge 确认取消不发请求；确认后发 POST purge', async () => {
  const items = [{ id: 'p1', kind: 'manga', title: 'P1', path: 'D:/p1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false }];

  const cancel = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }), askResult: false });
  cancel.RECYCLE.render();
  await cancel.flush();
  cancel.els.rcList.fire('change', { target: { getAttribute: (n) => (n === 'data-rc-pick' ? 'p1' : null), checked: true, closest: () => null } });
  cancel.els.rcPurge.onclick();
  await cancel.flush();
  assert.equal(cancel.calls.posts.filter((p) => p.body && p.body.action === 'purge').length, 0, '取消时不得发 purge');

  const ok = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }), askResult: true });
  ok.RECYCLE.render();
  await ok.flush();
  ok.els.rcList.fire('change', { target: { getAttribute: (n) => (n === 'data-rc-pick' ? 'p1' : null), checked: true, closest: () => null } });
  ok.els.rcPurge.onclick();
  await ok.flush();
  const purges = ok.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'purge');
  assert.equal(purges.length, 1, '确认后发一次 purge');
  assert.deepEqual(purges[0].body.ids, ['p1']);
});

test('⑤ syncBadge 更新角标数字与 hidden，2 秒内连续两次只发 1 次 GET', async () => {
  const t = 1700000000000;
  const items = [{ id: 'a', kind: 'anime', title: 'A', path: 'D:/a', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false }];
  const h = loadRecycle({ now: t, getData: () => ({ ok: true, items, counts: { total: 3, anime: 3, manga: 0, online: 0, lost: 0 } }) });
  h.setNow(t);

  h.RECYCLE.syncBadge();
  await h.flush();
  assert.equal(h.calls.gets.length, 1, '首次应发 1 次 GET');
  assert.equal(h.els.railRecycleN.textContent, '3', '角标显示总数');
  assert.equal(h.els.railRecycleN.hidden, false, 'total>0 去掉 hidden');
  assert.ok(h.navBtn.classList.contains('has-any'), '有内容时加 has-any');

  h.setNow(t + 1000);           // 2 秒内
  h.RECYCLE.syncBadge();
  await h.flush();
  assert.equal(h.calls.gets.length, 1, '2 秒内复用缓存，不再 GET');

  h.setNow(t + 2500);           // 超过 2 秒
  h.RECYCLE.syncBadge();
  await h.flush();
  assert.equal(h.calls.gets.length, 2, '超过 2 秒应重新 GET');
});

test('⑥ syncBadge total 为 0 时隐藏角标并移除 has-any', async () => {
  const h = loadRecycle({ getData: () => ({ ok: true, items: [], counts: { total: 0, anime: 0, manga: 0, online: 0, lost: 0 } }) });
  h.els.railRecycleN.hidden = false;   // 预设可见，验证会被置回 hidden
  h.navBtn.classList.add('has-any');
  h.RECYCLE.syncBadge();
  await h.flush();
  assert.equal(h.els.railRecycleN.textContent, '0');
  assert.equal(h.els.railRecycleN.hidden, true, 'total=0 隐藏角标');
  assert.equal(h.navBtn.classList.contains('has-any'), false, '无内容移除 has-any');
});

test('⑦ cover 原样进入 <img src>，空 cover 不渲染 img 走占位块', async () => {
  const url = '/api/thumbfile?path=D%3A%5CCovers%5C%E5%90%8D.zip';
  const withCover = [{ id: 'm1', kind: 'manga', title: '有封面', path: 'D:/x/m1.zip', deletedAt: 1700000000, cover: url, count: 0, bytes: 0, lost: false }];
  const h1 = loadRecycle({ getData: () => ({ ok: true, items: withCover, counts: fullCounts(withCover) }) });
  h1.RECYCLE.render();
  await h1.flush();
  const html1 = h1.els.rcList.innerHTML;
  assert.ok(html1.includes('class="rcCoverImg"'), '封面 img 带 rcCoverImg 类');
  assert.ok(html1.includes('src="' + url + '"'), '后端 /api/... 路径原样作为 <img src>：' + html1);

  const noCover = [{ id: 'm2', kind: 'manga', title: '无封面', path: 'D:/x/m2.zip', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false }];
  const h2 = loadRecycle({ getData: () => ({ ok: true, items: noCover, counts: fullCounts(noCover) }) });
  h2.RECYCLE.render();
  await h2.flush();
  const html2 = h2.els.rcList.innerHTML;
  assert.equal(html2.includes('<img'), false, '空 cover 不渲染 img');
  assert.ok(html2.includes('rcPh'), '空 cover 走占位块 rcPh');
});
