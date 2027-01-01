'use strict';
/* 回收站重做（R3 / F3）：全新前端回收站页面（新静态骨架 + 新行模板）。
 * 用 vm 直接加载 manage.js 里的 RECYCLE IIFE，配最小假 DOM + 假 api/post 跑通逻辑。
 * 单测全程注入可控时钟 / 假 Promise / 手动假定时器，不用真实 sleep。 */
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
    dataset: {},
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
    querySelector() { return null; },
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
  ['tab-recycle', 'rcHead', 'rcList', 'rcEmpty', 'rcCount', 'rcSearch', 'rcFilters', 'rcClearLost', 'rcBatchActs',
    'rcSelAll', 'rcSelN', 'rcRestore', 'rcDismiss', 'rcPurge', 'rcClearSel'].forEach((id) => { els[id] = makeEl(id); });

  const libIcons = makeEl('rcLibIcons');
  els.rcClearLost.parentNode = libIcons;

  const body = makeEl('body');

  const rows = new Map();
  function rowOf(id) {
    if (!rows.has(id)) {
      const r = makeEl('row-' + id);
      r._attrs['data-rc-id'] = id;
      r._attrs['data-id'] = id;
      const cb = { checked: false };
      r._cb = cb;
      r.querySelector = (sel) => (sel === 'input[data-rc-pick]' ? cb : null);
      rows.set(id, r);
    }
    return rows.get(id);
  }
  els.rcList._qsa = (sel) => {
    if (sel === '.librow' || sel === '.librow[data-rc-id]') return Array.from(rows.values());
    return [];
  };

  const filterDefs = ['all', 'anime', 'manga', 'online', 'lost'];
  const filterBtns = filterDefs.map((k) => {
    const b = makeEl('rcf-' + k);
    b._attrs['data-rc-filter'] = k;
    b._closestMap['[data-rc-filter]'] = b;
    if (k === 'all') b._cls.add('on');
    return b;
  });
  els.rcFilters._qsa = (sel) => (sel === '[data-rc-filter]' ? filterBtns : []);

  const calls = {
    gets: [], posts: [], toasts: [], loadLibrary: 0, aniReload: 0,
    askMsgs: [], askOpts: [], segSyncs: [], elIds: [], selectors: [],
    attach: 0, detach: 0, attachBox: null, attachSel: null, hooks: null,
  };
  const clock = { now: opts.now || 1700000000000 };
  const state = { askResult: opts.askResult !== false };

  const document = {
    body,
    getElementById: (id) => {
      calls.elIds.push(id);
      return els[id] || null;
    },
    querySelector: (sel) => {
      calls.selectors.push(sel);
      return null;
    },
  };

  const api = async (url) => {
    calls.gets.push(url);
    if (opts.api) return opts.api(url, calls);
    return opts.getData ? opts.getData(calls.gets.length) : { ok: true, items: [], counts: { total: 0, anime: 0, manga: 0, online: 0, lost: 0 } };
  };
  const post = async (url, body2) => {
    calls.posts.push({ url, body: body2 });
    if (opts.post) return opts.post(url, body2, calls);
    return { ok: true, done: (body2 && body2.ids) || [], failed: [], removedCount: 0 };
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
    ask: async (m, o) => {
      calls.askMsgs.push(String(m || ''));
      calls.askOpts.push(o);
      return state.askResult;
    },
    appConfirm: async (m, o) => {
      calls.askMsgs.push(String(m || ''));
      calls.askOpts.push(o);
      return state.askResult;
    },
    loadLibrary: () => { calls.loadLibrary++; },
    MHIDDEN: { forget: async () => {}, add: async () => {}, count: () => 0, list: () => [], isLoaded: () => true },
    Date: makeDate(() => clock.now),
    window: null,
    SEG: { sync: (seg) => calls.segSyncs.push(seg) },
  };
  sandbox.window = sandbox;
  sandbox.window.ANI_RELOAD = function () { calls.aniReload++; };
  if (opts.marquee) {
    sandbox.MARQUEE = {
      attach(box, sel, hooks) {
        calls.attach++;
        calls.attachBox = box;
        calls.attachSel = sel;
        calls.hooks = hooks;
        box.dataset.mq = '1';
        // 故意不在 detach 里 delete dataset.mq，验证 RECYCLE.leave 自己清理
        return { detach() { calls.detach++; } };
      },
    };
  }

  const src = fs.readFileSync(path.join(WEB, 'lib-actions', 'manage.js'), 'utf8');
  const start = src.indexOf('var RECYCLE = (function');
  const retMock = 'return { render: render, refresh: refresh, leave: leave };';
  const rIdx = src.indexOf(retMock, start);
  assert.ok(start > 0 && rIdx > start, '定位 RECYCLE IIFE 与三导出');
  const endIdx = src.indexOf('})();', rIdx) + '})();'.length;
  const slice = src.slice(start, endIdx);

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(WEB, 'lib-cover.js'), 'utf8'), sandbox, { filename: 'lib-cover.js' });
  if (!opts.noMHUI) {
    vm.runInContext(fs.readFileSync(path.join(WEB, 'ui-empty.js'), 'utf8'), sandbox, { filename: 'ui-empty.js' });
  }
  vm.runInContext(slice, sandbox, { filename: 'manage.js#RECYCLE' });
  assert.ok(sandbox.RECYCLE && typeof sandbox.RECYCLE.render === 'function', '导出 render');
  assert.equal(typeof sandbox.RECYCLE.refresh, 'function', '导出 refresh');
  assert.equal(typeof sandbox.RECYCLE.leave, 'function', '导出 leave');

  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

  return {
    sandbox, RECYCLE: sandbox.RECYCLE, els, filterBtns, calls, body, libIcons, rowOf,
    setNow: (t) => { clock.now = t; },
    setAskResult: (v) => { state.askResult = !!v; },
    flush,
  };
}

/** 模拟勾选卡片复选框（change 委托 + 行 .sel 同步）。 */
function pickRow(h, id, checked) {
  const row = h.rowOf(id);
  row._cb.checked = checked;
  h.els.rcList.fire('change', {
    target: {
      getAttribute: (n) => (n === 'data-rc-pick' ? id : null),
      checked,
      closest: (sel) => (sel === '.librow[data-rc-id]' ? row : null),
    },
  });
}

/** 模拟点击卡片行内按钮（#rcList 事件委托按 data-rc-act / data-rc-id 分发）。 */
function clickAct(h, id, act) {
  const btn = {
    getAttribute(n) {
      if (n === 'data-rc-act') return act;
      if (n === 'data-rc-id') return id;
      return null;
    },
  };
  h.els.rcList.fire('click', {
    target: { closest: (sel) => (sel === '[data-rc-act]' ? btn : null) },
    preventDefault() {},
    stopPropagation() {},
  });
}

const fullCounts = (items) => {
  const c = { total: items.length, anime: 0, manga: 0, online: 0, lost: 0 };
  items.forEach((it) => { if (c[it.kind] != null) c[it.kind]++; if (it.lost) c.lost++; });
  return c;
};
const rowCount = (html) => (html.match(/class="librow(?:"| sel")/g) || []).length;

test('① render 渲染 .librow/中文 tag/lost/无英文 reason/封面与占位/转义/计数', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: '<b>坏标题</b>', path: 'D:/x/a1 & "q".mkv', deletedAt: 1700000000, reason: 'hidden', cover: 'http://c/1.jpg', count: 12, bytes: 2000000000, existsOnDisk: true, lost: false },
    { id: 'b2', kind: 'manga', title: '漫A & B', path: 'D:/x/b2', deletedAt: 1600000000, reason: '', cover: '', count: 0, bytes: 0, lost: true },
    { id: 'o3', kind: 'online', title: '在线源', path: 'https://x/o3', deletedAt: 1700000000, reason: 'online_keep', cover: '', count: 0, bytes: 0, lost: false },
    { id: 'b3', kind: 'manga', title: '被移出动画库', path: 'D:/x/b3', deletedAt: 1700000000, reason: 'block', cover: '', count: 0, bytes: 0, lost: false },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h.RECYCLE.render();
  await h.flush();
  const html = h.els.rcList.innerHTML;

  assert.equal(rowCount(html), 4, '应渲染 4 行 .librow');
  assert.ok(html.includes('class="rc-path"'), '含 .rc-path 路径');
  assert.ok(html.includes('D:/x/a1 &amp; &quot;q&quot;.mkv'), '路径被转义进 .rc-path');
  assert.ok(html.includes('&lt;b&gt;坏标题&lt;/b&gt;'), '标题 <b> 被转义');
  assert.equal(html.includes('<b>坏标题</b>'), false, '不得原样输出未转义标签');
  assert.ok(html.includes('漫A &amp; B'), '& 被转义');

  // 中文 tag 元信息
  assert.ok(html.includes('<span class="tag">动画</span>'), '动画类型 tag');
  assert.ok(html.includes('<span class="tag">12 集</span>'), '集数 tag');
  assert.ok(html.includes('GB'), '字节格式化为 GB');
  assert.ok(html.includes('<span class="tag">移出书架</span>'), 'reason=hidden 映射为中文 移出书架');
  assert.ok(html.includes('<span class="tag">移出动画库</span>'), 'reason=block 映射为中文 移出动画库');
  assert.ok(html.includes('<span class="tag">仅移出在线源</span>'), 'reason=online_keep 映射为中文');
  assert.ok(html.includes('class="rc-lost"') && html.includes('文件已不在原位'), 'lost 含 rc-lost 文本');

  // 绝不输出英文 reason 文本
  ['hidden', 'block', 'online_keep'].forEach((rk) => {
    assert.equal(html.includes('>' + rk + '<'), false, '不得输出英文 reason >' + rk + '<');
  });

  // 封面 img / 无封面占位
  assert.ok(html.includes('librthumb') && html.includes('<img src="http://c/1.jpg"'), '有封面渲染 librthumb + img');
  assert.ok(html.includes('class="thumbph"'), '无封面渲染 thumbph 占位');
  assert.ok(html.includes('<label class="check chk rowchk"') && html.includes('data-rc-pick="a1"'), '含 .rowchk 勾选框');

  // 行内按钮顺序 restore,dismiss,purge
  const acts = [...html.matchAll(/data-rc-act="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(acts, ['restore', 'dismiss', 'purge', 'restore', 'dismiss', 'purge', 'restore', 'dismiss', 'purge', 'restore', 'dismiss', 'purge'], '每行 3 按钮顺序 restore,dismiss,purge');
  assert.ok(/data-rc-act="dismiss"[^>]*>删除卡片<\/button>/.test(html), 'dismiss 按钮文案 删除卡片');
  assert.ok(html.includes('class="rowact rcdel"') && html.includes('>彻底删除</button>'), 'purge 带 rcdel 类文案 彻底删除');

  assert.equal(h.els.rcCount.textContent, '共 4 项', '页内计数显示总数');
  assert.equal(h.els.rcEmpty.hidden, true, '有数据隐藏空态');
  assert.equal(h.calls.elIds.includes('rcTip'), false, '不再查询 #rcTip');
  assert.equal(h.calls.elIds.includes('railRecycleN'), false, '不查询 railRecycleN');
});

test('② 搜索 input 与类型筛选过滤 + SEG.sync(rcFilters) + 筛选计数', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: '进击的巨人', path: 'D:/ani/a1', deletedAt: 1700000000, cover: '', count: 12, bytes: 0, lost: false },
    { id: 'm2', kind: 'manga', title: '海贼王 漫画', path: 'D:/manga/m2', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false },
    { id: 'o3', kind: 'online', title: '在线源X', path: 'https://x/o3', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: true },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h.RECYCLE.render();
  await h.flush();
  const count = () => rowCount(h.els.rcList.innerHTML);

  assert.equal(count(), 3, '初始 3 行');
  assert.equal(h.els.rcCount.textContent, '共 3 项');

  h.els.rcSearch.value = '海贼';
  h.els.rcSearch.fire('input');
  assert.equal(count(), 1, '搜索“海贼”应剩 1 行');
  assert.ok(h.els.rcList.innerHTML.includes('data-rc-id="m2"'));
  assert.equal(h.els.rcCount.textContent, '筛选 1 / 共 3 项', '搜索时计数显示 筛选 M / 共 N 项');

  h.els.rcSearch.value = '';
  h.els.rcSearch.fire('input');
  assert.equal(count(), 3, '清空搜索恢复 3 行');
  assert.equal(h.els.rcCount.textContent, '共 3 项');

  h.els.rcFilters.fire('click', { target: h.filterBtns[1] });   // 动画
  assert.equal(count(), 1, '筛选动画剩 1 行');
  assert.ok(h.els.rcList.innerHTML.includes('data-rc-id="a1"'));
  assert.equal(h.filterBtns[1].classList.contains('on'), true, '点击的筛选按钮加 .on');
  assert.equal(h.filterBtns[0].classList.contains('on'), false, '旧 .on 被移除');
  assert.equal(h.els.rcCount.textContent, '筛选 1 / 共 3 项');
  assert.ok(h.calls.segSyncs.length >= 1, '筛选点击应调 SEG.sync');
  assert.equal(h.calls.segSyncs[h.calls.segSyncs.length - 1], h.els.rcFilters, 'SEG.sync 实参应为 #rcFilters 元素');

  h.els.rcFilters.fire('click', { target: h.filterBtns[4] });   // 已失效
  assert.equal(count(), 1, '筛选已失效剩 1 行');
  assert.ok(h.els.rcList.innerHTML.includes('data-rc-id="o3"'));

  h.els.rcFilters.fire('click', { target: h.filterBtns[0] });   // 全部
  assert.equal(count(), 3, '回到全部 3 行');
  assert.equal(h.filterBtns[0].classList.contains('on'), true);
  assert.equal(h.els.rcCount.textContent, '共 3 项');
});

test('③ 批量 #rcRestore：选中 2 行后 POST restore ids + 刷新列表与书库', async () => {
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

  pickRow(h, 'a1', true);
  pickRow(h, 'a2', true);
  h.els.rcRestore.onclick();
  await h.flush();

  const restorePosts = h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'restore');
  assert.equal(restorePosts.length, 1, '应发一次 restore POST');
  assert.deepEqual(Array.from(restorePosts[0].body.ids), ['a1', 'a2'], 'body 应为 {action:"restore", ids:[a1,a2]}');
  assert.ok(h.calls.gets.length > getsAfterRender, '成功后应重新拉取列表');
  assert.ok(h.calls.loadLibrary >= 1, '刷新书库');
  assert.equal(h.els.rcSelN.textContent, '0', '操作后清空勾选数');
});

test('④ purge 取消/确认 + 传入 {danger:true} 第二参', async () => {
  const items = [{ id: 'p1', kind: 'manga', title: 'P1', path: 'D:/p1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false }];

  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }), askResult: false });
  h.RECYCLE.render();
  await h.flush();
  pickRow(h, 'p1', true);
  h.els.rcPurge.onclick();
  await h.flush();
  assert.equal(h.calls.posts.filter((p) => p.body && p.body.action === 'purge').length, 0, '取消时不得发 purge');
  assert.ok(h.calls.askMsgs.length >= 1, 'purge 应先二次确认');
  assert.ok(h.calls.askMsgs[h.calls.askMsgs.length - 1].includes('彻底删除'), '确认文案含“彻底删除”');
  assert.equal(h.calls.askOpts[h.calls.askOpts.length - 1] && h.calls.askOpts[h.calls.askOpts.length - 1].danger, true, 'purge 确认第二参应含 danger:true');

  h.setAskResult(true);
  h.els.rcPurge.onclick();
  await h.flush();
  const purges = h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'purge');
  assert.equal(purges.length, 1, '确认后发一次 purge');
  assert.deepEqual(Array.from(purges[0].body.ids), ['p1']);
  assert.equal(h.calls.askOpts[h.calls.askOpts.length - 1] && h.calls.askOpts[h.calls.askOpts.length - 1].danger, true, '确认路径同样传 danger:true');
});

test('⑤ 批量 #rcDismiss 取消/确认：确认文案含“文件”保留语义 + POST dismiss', async () => {
  const items = [
    { id: 'd1', kind: 'manga', title: 'D1', path: 'D:/d1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false },
    { id: 'd2', kind: 'anime', title: 'D2', path: 'D:/d2', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }), askResult: false });
  h.RECYCLE.render();
  await h.flush();
  pickRow(h, 'd1', true);
  pickRow(h, 'd2', true);

  const getsBefore = h.calls.gets.length;
  h.els.rcDismiss.onclick();
  await h.flush();
  assert.equal(h.calls.posts.filter((p) => p.body && p.body.action === 'dismiss').length, 0, '取消确认不得发 dismiss POST');
  assert.equal(h.calls.gets.length, getsBefore, '取消后不刷新列表');
  assert.ok(h.calls.askMsgs.length >= 1, 'dismiss 应先弹确认');
  assert.ok(h.calls.askMsgs[h.calls.askMsgs.length - 1].includes('文件'), '确认文案含“文件”保留语义');
  assert.ok(h.calls.askMsgs[h.calls.askMsgs.length - 1].includes('保留'), '确认文案说明保留文件');

  h.setAskResult(true);
  h.els.rcDismiss.onclick();
  await h.flush();
  const dismissPosts = h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'dismiss');
  assert.equal(dismissPosts.length, 1, '批量删除卡片发一次 dismiss POST');
  assert.deepEqual(Array.from(dismissPosts[0].body.ids), ['d1', 'd2'], 'ids 含勾选的 2 项');
  assert.ok(h.calls.gets.length > getsBefore, '成功后重新拉取列表');
  assert.ok(h.calls.loadLibrary >= 1, '刷新书库');
});

test('⑥ 行内点击委托：restore/dismiss/purge 各触发对应请求（取消/确认）', async () => {
  const items = [{ id: 'x1', kind: 'manga', title: '行内项', path: 'D:/x1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false }];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }), askResult: false });
  h.RECYCLE.render();
  await h.flush();

  clickAct(h, 'x1', 'restore');
  await h.flush();
  const restores = () => h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'restore');
  assert.equal(restores().length, 1, '行内 restore 发一次 restore POST');
  assert.deepEqual(Array.from(restores()[0].body.ids), ['x1']);

  clickAct(h, 'x1', 'dismiss');
  await h.flush();
  assert.equal(h.calls.posts.filter((p) => p.body && p.body.action === 'dismiss').length, 0, '行内 dismiss 取消确认 0 POST');
  assert.ok(h.calls.askMsgs[h.calls.askMsgs.length - 1].includes('文件'), '单行确认文案含“文件”');

  clickAct(h, 'x1', 'purge');
  await h.flush();
  assert.equal(h.calls.posts.filter((p) => p.body && p.body.action === 'purge').length, 0, '行内 purge 取消确认 0 POST');

  h.setAskResult(true);
  clickAct(h, 'x1', 'dismiss');
  await h.flush();
  const dismissPosts = h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'dismiss');
  assert.equal(dismissPosts.length, 1, '行内 dismiss 确认后发 POST');
  assert.deepEqual(Array.from(dismissPosts[0].body.ids), ['x1']);

  clickAct(h, 'x1', 'purge');
  await h.flush();
  const purgePosts = h.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'purge');
  assert.equal(purgePosts.length, 1, '行内 purge 确认后发 POST');
  assert.deepEqual(Array.from(purgePosts[0].body.ids), ['x1']);
});

test('⑦ 勾选框 change 同步选中态/.sel/rcSelN/按钮 disabled/dock 与 body 类；#rcClearSel 归零', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: 'A1', path: 'D:/a1', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
    { id: 'a2', kind: 'anime', title: 'A2', path: 'D:/a2', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h.RECYCLE.render();
  await h.flush();

  assert.equal(h.els.rcSelN.textContent, '0', '初始选中数 0');
  assert.equal(h.els.rcRestore.disabled, true);
  assert.equal(h.els.rcDismiss.disabled, true);
  assert.equal(h.els.rcPurge.disabled, true);
  assert.equal(h.els.rcBatchActs.hidden, true, '0 选中隐藏 dock');
  assert.equal(h.body.classList.contains('rc-dock-on'), false);
  assert.equal(h.body.classList.contains('has-selbar'), false);

  const r1 = h.rowOf('a1');
  pickRow(h, 'a1', true);
  assert.equal(r1.classList.contains('sel'), true, 'change 后行加 .sel');
  assert.equal(h.els.rcSelN.textContent, '1');
  assert.equal(h.els.rcRestore.disabled, false);
  assert.equal(h.els.rcDismiss.disabled, false);
  assert.equal(h.els.rcPurge.disabled, false);
  assert.equal(h.els.rcBatchActs.hidden, false, 'active && nSel>0 显示 dock');
  assert.equal(h.body.classList.contains('rc-dock-on'), true);
  assert.equal(h.body.classList.contains('has-selbar'), true);

  pickRow(h, 'a1', false);
  assert.equal(r1.classList.contains('sel'), false, '取消勾选移除 .sel');
  assert.equal(h.els.rcSelN.textContent, '0');
  assert.equal(h.els.rcRestore.disabled, true);
  assert.equal(h.els.rcBatchActs.hidden, true);
  assert.equal(h.body.classList.contains('rc-dock-on'), false);
  assert.equal(h.body.classList.contains('has-selbar'), false);

  pickRow(h, 'a1', true);
  pickRow(h, 'a2', true);
  assert.equal(h.els.rcSelN.textContent, '2');
  assert.equal(h.els.rcBatchActs.hidden, false);
  assert.equal(h.body.classList.contains('rc-dock-on'), true);

  h.els.rcClearSel.onclick();
  assert.equal(h.rowOf('a1').classList.contains('sel'), false, '清空后行 1 去 .sel');
  assert.equal(h.rowOf('a2').classList.contains('sel'), false, '清空后行 2 去 .sel');
  assert.equal(h.rowOf('a1')._cb.checked, false, '清空后复选框取消勾选');
  assert.equal(h.rowOf('a2')._cb.checked, false);
  assert.equal(h.els.rcSelN.textContent, '0', '清空后归零');
  assert.equal(h.els.rcRestore.disabled, true);
  assert.equal(h.els.rcDismiss.disabled, true);
  assert.equal(h.els.rcPurge.disabled, true);
  assert.equal(h.els.rcBatchActs.hidden, true);
  assert.equal(h.body.classList.contains('rc-dock-on'), false);
  assert.equal(h.body.classList.contains('has-selbar'), false);
});

test('⑧ #rcSelAll 全选/全不选切换（文案 全选→全不选→全选）', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: 'A1', path: 'D:/a1', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
    { id: 'a2', kind: 'anime', title: 'A2', path: 'D:/a2', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h.RECYCLE.render();
  await h.flush();
  assert.equal(h.els.rcSelAll.textContent, '全选', '初始文案 全选');

  h.els.rcSelAll.onclick();
  const htmlAfterAll = h.els.rcList.innerHTML;
  assert.equal((htmlAfterAll.match(/class="librow sel"/g) || []).length, 2, '全选后 2 行带 sel');
  assert.equal(h.els.rcSelN.textContent, '2');
  assert.equal(h.els.rcSelAll.textContent, '全不选', '全选后文案变 全不选');
  assert.equal(h.els.rcBatchActs.hidden, false);
  assert.equal(h.els.rcRestore.disabled, false);

  h.els.rcSelAll.onclick();
  const htmlAfterNone = h.els.rcList.innerHTML;
  assert.equal((htmlAfterNone.match(/class="librow sel"/g) || []).length, 0, '全不选后无 sel 行');
  assert.equal(rowCount(htmlAfterNone), 2, '行数不变');
  assert.equal(h.els.rcSelN.textContent, '0');
  assert.equal(h.els.rcSelAll.textContent, '全选', '取消全选后文案回到 全选');
  assert.equal(h.els.rcBatchActs.hidden, true);
  assert.equal(h.els.rcRestore.disabled, true);
});

test('⑨ #rcClearLost 文案与 hidden 随 counts.lost 显隐，点击发 clear_lost', async () => {
  const withLost = [
    { id: 'l1', kind: 'online', title: '失效项', path: 'https://x/l1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: true },
    { id: 'n1', kind: 'manga', title: '正常项', path: 'D:/n1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false },
  ];
  const h1 = loadRecycle({ getData: () => ({ ok: true, items: withLost, counts: fullCounts(withLost) }) });
  h1.RECYCLE.render();
  await h1.flush();
  assert.equal(h1.els.rcClearLost.hidden, false, 'lost>0 显示 #rcClearLost');
  assert.equal(h1.els.rcClearLost.textContent, '清理失效 1', '文案 清理失效 N');
  const getsBefore = h1.calls.gets.length;
  h1.els.rcClearLost.onclick();
  await h1.flush();
  const clears = h1.calls.posts.filter((p) => p.url === '/api/recycle' && p.body && p.body.action === 'clear_lost');
  assert.equal(clears.length, 1, '点击清理失效发 clear_lost POST');
  assert.ok(h1.calls.gets.length > getsBefore, '清理后刷新列表');

  const noLost = [{ id: 'n2', kind: 'manga', title: '正常项 2', path: 'D:/n2', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: false }];
  const h2 = loadRecycle({ getData: () => ({ ok: true, items: noLost, counts: fullCounts(noLost) }) });
  h2.RECYCLE.render();
  await h2.flush();
  assert.equal(h2.els.rcClearLost.hidden, true, 'lost<=0 隐藏 #rcClearLost');
  assert.equal(h2.els.rcClearLost.textContent, '清理失效', '无失效时基础文案');
});

test('⑩ refresh 2 秒节流复用 Promise，拨快假钟后重拉；无 syncBadge/updateBadge、不查 railRecycleN', async () => {
  const t = 1700000000000;
  const items = [{ id: 'a', kind: 'anime', title: 'A', path: 'D:/a', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false }];
  const h = loadRecycle({
    now: t,
    getData: () => ({ ok: true, items, counts: { total: 3, anime: 3, manga: 0, online: 0, lost: 0 } }),
  });
  h.setNow(t);

  assert.equal(typeof h.RECYCLE.refresh, 'function', '导出 refresh');
  assert.equal(typeof h.RECYCLE.leave, 'function', '导出 leave');
  assert.equal(h.RECYCLE.syncBadge, undefined, 'syncBadge 已彻底删除');
  assert.equal(h.RECYCLE.updateBadge, undefined, 'updateBadge 已彻底删除');

  h.RECYCLE.refresh();
  await h.flush();
  assert.equal(h.calls.gets.length, 1, '首次 refresh 应发 1 次 GET');
  assert.ok(h.els.rcList.innerHTML.includes('data-rc-id="a"'), '拉完数据应重画');

  h.setNow(t + 1000);           // 2 秒内
  h.RECYCLE.refresh();
  await h.flush();
  assert.equal(h.calls.gets.length, 1, '2 秒内复用同一 Promise，不再 GET');

  h.setNow(t + 2500);           // 超过 2 秒
  h.RECYCLE.refresh();
  await h.flush();
  assert.equal(h.calls.gets.length, 2, '超过 2 秒应重新 GET');
  assert.equal(h.calls.elIds.includes('railRecycleN'), false, '全程不查询 railRecycleN 节点');
  assert.equal(h.calls.elIds.includes('rcTip'), false, '全程不查询 rcTip 节点');
  assert.equal(h.calls.selectors.some((s) => s.includes('data-tab="recycle"')), false, '不触碰导航按钮 has-any');
});

test('⑪ 空态：空数据清空列表、rcEmpty 用 MHUI.empty 渲染分层空态、hidden 随筛选切换', async () => {
  const h = loadRecycle({ getData: () => ({ ok: true, items: [], counts: { total: 0, anime: 0, manga: 0, online: 0, lost: 0 } }) });
  h.RECYCLE.render();
  await h.flush();
  assert.equal(h.els.rcList.innerHTML, '', '空列表不渲染卡片');
  assert.equal(h.els.rcEmpty.hidden, false, '显示空态');
  const emptyHtml = h.els.rcEmpty.innerHTML;
  assert.ok(emptyHtml.includes('class="mh-empty"'), '空态走统一 .mh-empty 组件');
  assert.ok(emptyHtml.includes('class="mh-empty-ico"'), '空态含图标槽');
  assert.ok(emptyHtml.includes('<div class="mh-empty-b">回收站是空的</div>'), '标题单独一层，不再拼进说明');
  assert.ok(emptyHtml.includes('<p class="mh-empty-p">'), '说明单独一段');
  assert.ok(emptyHtml.includes('漫画「只移出」、动画「从库里移除」的条目会出现在这里。'), '说明含来源文案');
  assert.ok(emptyHtml.includes('可放回书架、只删除卡片（保留文件），或彻底删除到 Windows 回收站。'), '说明含操作解释');
  assert.equal(emptyHtml.includes('mh-empty-acts'), false, '空回收站不显示操作按钮');
  assert.equal(h.els.rcCount.textContent, '共 0 项');
  assert.equal(h.els.rcClearLost.hidden, true, '无失效隐藏清理失效');
  assert.equal(h.libIcons.classList.contains('is-empty'), true, '无失效时 .libicons 标记 is-empty 隐藏占位');

  const items = [{ id: 'm1', kind: 'manga', title: '匹配项', path: 'D:/m1', deletedAt: 1700000000, cover: '', count: 0, bytes: 0, lost: true }];
  const h2 = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }) });
  h2.RECYCLE.render();
  await h2.flush();
  assert.equal(h2.els.rcEmpty.hidden, true, '有匹配隐藏空态');
  assert.equal(h2.els.rcEmpty.innerHTML, '', '有匹配清空空态内容');
  assert.equal(h2.libIcons.classList.contains('is-empty'), false, '有数据时 .libicons 正常占位');

  h2.els.rcSearch.value = '没有这个词';
  h2.els.rcSearch.fire('input');
  assert.equal(rowCount(h2.els.rcList.innerHTML), 0, '搜索无匹配 0 行');
  assert.equal(h2.els.rcEmpty.hidden, false, '搜索无匹配显示空态');
  const noMatchHtml = h2.els.rcEmpty.innerHTML;
  assert.ok(noMatchHtml.includes('class="mh-empty"'), '无匹配同样走统一空态组件');
  assert.ok(noMatchHtml.includes('<div class="mh-empty-b">没有匹配的条目</div>'), '无匹配标题分层');
  assert.ok(noMatchHtml.includes('<p class="mh-empty-p">换个关键词或筛选条件试试。</p>'), '无匹配说明分层');
  assert.equal(noMatchHtml.includes('mh-empty-acts'), false, '无匹配不显示操作按钮');
});

test('⑪b 空态兜底：MHUI 缺失时退回静态 <b> + .hint，不抛错', async () => {
  const h = loadRecycle({
    noMHUI: true,
    getData: () => ({ ok: true, items: [], counts: { total: 0, anime: 0, manga: 0, online: 0, lost: 0 } }),
  });
  h.RECYCLE.render();
  await h.flush();
  assert.equal(h.els.rcEmpty.hidden, false, '显示空态');
  assert.ok(h.els.rcEmpty.innerHTML.includes('<b>回收站是空的</b>'), '兜底保留静态标题');
  assert.ok(h.els.rcEmpty.innerHTML.includes('<p class="hint">'), '兜底保留说明 hint');
});

test('⑫ leave()：detach 被调、dataset.mq 清理、dock 隐藏、body 类移除', async () => {
  const items = [
    { id: 'a1', kind: 'anime', title: 'A1', path: 'D:/a1', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
    { id: 'a2', kind: 'anime', title: 'A2', path: 'D:/a2', deletedAt: 1700000000, cover: '', count: 1, bytes: 0, lost: false },
  ];
  const h = loadRecycle({ getData: () => ({ ok: true, items, counts: fullCounts(items) }), marquee: true });
  h.RECYCLE.render();
  await h.flush();
  assert.equal(h.calls.attach, 1, 'render 应 attach MARQUEE 一次');
  assert.equal(h.calls.attachBox, h.els['tab-recycle'], 'attach 目标为 #tab-recycle（头部 + 列表整体起笔）');
  assert.equal(h.calls.attachSel, '.librow', '条目选择器为 .librow');
  assert.equal(h.els['tab-recycle'].dataset.mq, '1', 'attach 后 dataset.mq 置 1');

  h.RECYCLE.render();
  await h.flush();
  assert.equal(h.calls.attach, 1, 'dataset.mq 已存在时幂等不再重挂');

  pickRow(h, 'a1', true);
  assert.equal(h.els.rcBatchActs.hidden, false, '选中后 dock 显示');
  assert.equal(h.body.classList.contains('has-selbar'), true);
  assert.equal(h.body.classList.contains('rc-dock-on'), true);

  h.RECYCLE.leave();
  assert.equal(h.calls.detach, 1, 'leave 应调用 MARQUEE 句柄 detach');
  assert.equal(h.els['tab-recycle'].dataset.mq, undefined, 'leave 清掉 box.dataset.mq');
  assert.equal(h.els.rcBatchActs.hidden, true, 'leave 隐藏 dock');
  assert.equal(h.body.classList.contains('has-selbar'), false, 'leave 移除 has-selbar');
  assert.equal(h.body.classList.contains('rc-dock-on'), false, 'leave 移除 rc-dock-on');
});

test('⑬ 回收站头部 DOM/布局：计数移入 .libbar 紧邻筛选左侧，搜索框固定宽不被计数变化推挤', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const css2 = fs.readFileSync(path.join(WEB, 'css', '08b-interactions2.css'), 'utf8');
  const interCss = fs.readFileSync(path.join(WEB, 'css', '08-interactions.css'), 'utf8');

  const headStart = html.indexOf('<div class="libhead" id="rcHead">');
  const headEnd = html.indexOf('<div class="librows" id="rcList">', headStart);
  assert.ok(headStart > 0 && headEnd > headStart, '定位 #rcHead 与 #rcList');
  const head = html.slice(headStart, headEnd);
  const titleIdx = head.indexOf('class="rc-title"');
  const searchIdx = head.indexOf('id="rcSearch"');
  const barIdx = head.indexOf('<div class="libbar">');
  const countIdx = head.indexOf('id="rcCount"');
  const filtersIdx = head.indexOf('id="rcFilters"');
  assert.ok(titleIdx >= 0 && searchIdx > titleIdx && barIdx > searchIdx, '左侧只留标题 + 搜索框');
  assert.ok(countIdx > barIdx && countIdx < filtersIdx, '#rcCount 位于 .libbar 内、#rcFilters 左侧');
  assert.ok(head.indexOf('id="rcCount"', titleIdx) > barIdx, '#rcCount 不再夹在标题与搜索框之间');

  assert.ok(/#tab-recycle \.rtsearch\.rc-search\{[^}]*flex:0 0 230px/.test(css2), '搜索框固定 230px 不伸缩');
  assert.ok(/#tab-recycle #rcCount\{[^}]*flex:0 0 10\.5em/.test(css2), '计数固定 10.5em 占位');
  assert.ok(/#tab-recycle #rcCount\{[^}]*text-align:right/.test(css2), '计数右对齐');
  assert.ok(/#tab-recycle #rcCount\{[^}]*font-variant-numeric:tabular-nums/.test(css2), '计数等宽数字');
  assert.ok(/#rcList,#rcHead\{user-select:none/.test(interCss), '#rcList/#rcHead 禁用原生选字');
  assert.ok(/#tab-recycle #rcEmpty\{[^}]*padding:0/.test(css2), '#rcEmpty 清掉旧 .aniempty 内边距');
  assert.ok(/#tab-recycle #rcEmpty \.mh-empty\{[^}]*margin-top/.test(css2), '#rcEmpty 内 .mh-empty 与顶栏留间距');
  assert.ok(/#tab-recycle \.libicons\.is-empty\{display:none;\}/.test(css2), '空 .libicons 隐藏不占位');
  const mqStart = css2.indexOf('@media (max-width:1240px){');
  const mqEnd = css2.indexOf('\n}', mqStart);
  const mq1240 = css2.slice(mqStart, mqEnd);
  assert.ok(/#tab-recycle \.libbar\{[^}]*justify-content:flex-end/.test(mq1240), '窄窗 .libbar 右对齐而非 space-between 悬空');
  assert.equal(mq1240.includes('space-between'), false, '窄窗顶栏不再用 space-between 把筛选悬到中间');
  assert.equal(css2.includes('#tab-recycle .aniempty'), false, '旧回收站 .aniempty 规则已清理');
  assert.ok(!css2.includes('!' + 'important'), '08b 不引入层叠强制词');
});
