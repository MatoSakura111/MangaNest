'use strict';

/* C3 票：单包加载 loadBundle（detail-bundle 聚合 subject+aired）+ 与既有缓存/单飞/预热的
   联动 + 关闭内存收束 的行为回归（真加载 anime-detail.js + 真 detail/fill.js + 迷你 DOM，
   非源码字符串伪断言）。子模块 CARD/SELECT/TAGPICK 用可控 stub，FILL 用真实实现以验证
   fetchAired/liveTick/dispose 的联动。覆盖：
    1) 单包合并：openDetail 无本地集只发 1 次 detail-bundle，0 次独立 aired/subject；
    2) 结果共享：bundle 完成后 loadSubject(按 sid)/loadAired 命中缓存 0 新增 HTTP；
    3) 缓存已热不发包：先 loadSubject+loadAired 再 openDetail 同番不发 detail-bundle；
    4) bundle 失败回退：detail-bundle reject → loadAired 回退原 /api/anime/aired，无未处理 rejection；
    5) 关闭清理：interval 全清、window/document 监听注销、关闭后旧回调不抛错不改 DOM、
       META_CACHE 只存纯 JSON（无 DOM）。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DETAIL_SRC = fs.readFileSync(path.join(__dirname, 'anime-detail.js'), 'utf8');
const FILL_SRC = fs.readFileSync(path.join(__dirname, 'detail', 'fill.js'), 'utf8');
const D3_SRC = fs.readFileSync(path.join(__dirname, 'dedup-d3.js'), 'utf8');

/* ---------------- 迷你 DOM（与 anime-detail-fastopen.test.js 同款） ---------------- */
function mockEl(tag, cls, attrs) {
  const set = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
  const el = {
    tagName: tag || 'div', hidden: false, innerHTML: '', textContent: '',
    contentEditable: '', style: {}, _attrs: {}, _classSet: set, children: [],
    parentNode: null, isConnected: true,
    get className() { return Array.from(set).join(' '); },
    set className(v) { set.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => set.add(c)); },
    classList: {
      add(c) { set.add(c); }, remove(c) { set.delete(c); },
      toggle(c, on) { const has = set.has(c); const want = (on === undefined) ? !has : !!on; if (want) set.add(c); else set.delete(c); return want; },
      contains(c) { return set.has(c); },
    },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    removeAttribute(k) { delete this._attrs[k]; },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { c.parentNode = this; this.children.push(c); c.isConnected = true; return c; },
    insertBefore(c) { c.parentNode = this; this.children.push(c); c.isConnected = true; return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    contains(c) { if (!c) return false; if (c === this) return true; return this.children.some((ch) => ch.contains && ch.contains(c)); },
    closest() { return null; },
    querySelector(sel) { return deepFind(this, sel); },
    querySelectorAll(sel) { return deepFindAll(this, sel); },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    get offsetHeight() { return 100; },
    get clientHeight() { return 100; },
    get firstChild() { return this.children[0] || null; },
    get childNodes() { return this.children; },
    focus() {}, click() {}, scrollIntoView() {},
  };
  if (attrs) for (const k in attrs) el._attrs[k] = String(attrs[k]);
  return el;
}
function matchSel(el, sel) {
  sel = String(sel).trim();
  if (!sel) return false;
  const tagM = sel.match(/^([a-zA-Z][a-zA-Z0-9]*)/);
  const tag = tagM ? tagM[1] : null;
  if (tag && String(el.tagName).toLowerCase() !== tag.toLowerCase()) return false;
  const classes = sel.match(/\.([\w-]+)/g) || [];
  for (const c of classes) if (!el._classSet.has(c.slice(1))) return false;
  const attrs = sel.match(/\[[^\]]+\]/g) || [];
  for (const a of attrs) {
    const inner = a.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq < 0) { if (el._attrs[inner] == null) return false; }
    else {
      const k = inner.slice(0, eq).trim();
      const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (el._attrs[k] !== v) return false;
    }
  }
  return !!(tag || classes.length || attrs.length);
}
function deepFind(root, sel) {
  for (const c of root.children) { if (matchSel(c, sel)) return c; const r = deepFind(c, sel); if (r) return r; }
  return null;
}
function deepFindAll(root, sel, out) {
  out = out || [];
  for (const c of root.children) { if (matchSel(c, sel)) out.push(c); deepFindAll(c, sel, out); }
  return out;
}

function buildFakeCard(K) {
  const s = K.s;
  const wrap = mockEl('div', 'modal anidetail');
  const modalbox = mockEl('div', 'modalbox');
  const mbody = mockEl('div', 'mbody');
  const dlleft = mockEl('div', 'dlleft');
  const factsTog = mockEl('button', 'pd-facts-tog', { 'data-pd-facts-tog': '1' });
  factsTog.appendChild(mockEl('i'));
  const dlright = mockEl('div', 'dlright');
  const andetseg = mockEl('div', 'seg', { 'data-andetseg': '1' });
  andetseg.appendChild(mockEl('button', 'on', { 'data-osw': 'online', 'data-a': 'onsrc' }));
  andetseg.appendChild(mockEl('button', '', { 'data-osw': 'local' }));
  const dlrightbody = mockEl('div', 'dlrightbody');
  const fillbox = mockEl('div', 'fillbox', { 'data-fillbox': '1' });
  const epList = mockEl('div', 'eplist');
  const andgo = mockEl('span', 'andgo');
  dlrightbody.appendChild(fillbox);
  dlrightbody.appendChild(epList);
  dlrightbody.appendChild(andgo);
  dlleft.appendChild(factsTog);
  mbody.appendChild(dlleft);
  mbody.appendChild(dlright);
  dlright.appendChild(andetseg);
  dlright.appendChild(dlrightbody);
  modalbox.appendChild(mbody);
  wrap.appendChild(modalbox);
  [
    ['button', { 'data-a': 'del' }], ['button', { 'data-a': 'epmode' }],
    ['button', { 'data-a': 'epall' }], ['button', { 'data-a': 'epcancel' }],
    ['button', { 'data-a': 'finished' }], ['button', { 'data-a': 'dir' }],
    ['button', { 'data-a': 'play' }], ['button', { 'data-a': 'fill' }],
    ['button', { 'data-a': 'peektog' }], ['div', { 'data-dlrn-count': '1' }],
    ['div', { 'data-card-keep': '1' }], ['div', { 'data-seen-fact': '1' }],
    ['div', { 'data-bytes-fact': '1' }], ['div', { 'data-air': '1' }],
    ['em', { 'class': 'anilack' }],
    ['div', { 'data-slot-src': '1' }], ['div', { 'data-slot-name': '1' }],
    ['div', { 'data-slot-facts': '1' }], ['div', { 'data-slot-desc': '1' }],
    ['div', { 'data-fillmsg': '1' }],
  ].forEach(([tag, attrs]) => {
    const cls = attrs.class; const a = Object.assign({}, attrs); delete a.class;
    mbody.appendChild(mockEl(tag, cls || '', a));
  });
  const haveEps = (s.eps || []).map((x) => x && x.e).filter((n) => Number.isInteger(n) && n > 0)
    .filter((n, i, a2) => a2.indexOf(n) === i).sort((a, b) => a - b);
  const maxEp = Math.max.apply(null, haveEps.concat([0]));
  const missing = [];
  for (let e = 1; e <= maxEp; e++) if (haveEps.indexOf(e) < 0) missing.push(e);
  return { wrap, first: (s.eps && s.eps[0]) ? s.eps[0].path : '', covSrc: '', haveEps, missing };
}

/* ---------------- 装载详情模块（真 fill.js + 真 anime-detail.js） ---------------- */
function loadDetail(opts) {
  opts = opts || {};
  const built = [];
  const calls = { bundleUrls: [], airedUrls: [], subjectPosts: [], posts: [], onsrc: [] };
  const timers = [];
  const intervals = [];
  const intervalLog = { created: 0, cleared: 0 };
  const listeners = { window: {}, document: {} };
  let tid = 1;
  let fakeNow = 1700000000000;
  const FakeDate = function (v) { return v === undefined ? new Date(fakeNow) : new Date(v); };
  FakeDate.now = () => fakeNow;
  FakeDate.parse = Date.parse; FakeDate.UTC = Date.UTC;

  let onsrcImpl = opts.onsrc || function () { return new Promise(function () { }); };
  let airedImpl = opts.aired || function () { return Promise.resolve({ ok: true, missing: [] }); };
  let subjectImpl = opts.subject || function () { return Promise.resolve({ ok: false }); };
  let bundleImpl = opts.bundle || function () { return Promise.resolve({ ok: true, subject: { ok: false }, aired: { ok: false } }); };

  function addL(box, type, fn) { (box[type] || (box[type] = new Set())).add(fn); }
  function remL(box, type, fn) { if (box[type]) box[type].delete(fn); }

  const document = {
    hidden: false,
    body: mockEl('body'),
    documentElement: mockEl('html'),
    createElement: (t) => mockEl(t),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener: (t, fn) => addL(listeners.document, t, fn),
    removeEventListener: (t, fn) => remL(listeners.document, t, fn),
  };

  const sandbox = {
    window: null,
    document, console,
    String, Number, Math, Object, Array, JSON, Date: FakeDate, Promise, Map, Set,
    encodeURIComponent, decodeURIComponent, isFinite, Infinity, parseInt, parseFloat,
    setTimeout: (fn, ms) => { const id = tid++; timers.push({ id, fn, ms: ms || 0 }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { const id = tid++; intervals.push({ id, fn, ms }); intervalLog.created++; return id; },
    clearInterval: (id) => {
      const i = intervals.findIndex((t) => t.id === id);
      if (i >= 0) intervals.splice(i, 1);
      intervalLog.cleared++;
    },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    api: (p) => {
      p = String(p);
      if (p.indexOf('/api/anime/detail-bundle') === 0) {
        calls.bundleUrls.push(p);
        return Promise.resolve().then(() => bundleImpl(p));
      }
      if (p.indexOf('/api/anime/aired') === 0) {
        calls.airedUrls.push(p);
        return Promise.resolve().then(() => airedImpl(p));
      }
      if (p.indexOf('/api/anime/dl/list') === 0) return Promise.resolve({ ok: true, items: [] });
      if (p.indexOf('/api/anime/list') === 0) return Promise.resolve({ series: [] });
      return Promise.resolve({ ok: true });
    },
    post: (p, b) => {
      calls.posts.push({ p, b });
      if (p === '/api/anime/subject') { calls.subjectPosts.push(b); return Promise.resolve().then(() => subjectImpl(b)); }
      return Promise.resolve({ ok: true });
    },
    toast: () => {},
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (t, fn) => addL(listeners.window, t, fn);
  sandbox.window.removeEventListener = (t, fn) => remL(listeners.window, t, fn);

  const STATE = { close: null, dir: '' };

  vm.createContext(sandbox);
  vm.runInContext(D3_SRC, sandbox, { filename: 'dedup-d3.js' });
  vm.runInContext(DETAIL_SRC, sandbox, { filename: 'anime-detail.js' });
  vm.runInContext(FILL_SRC, sandbox, { filename: 'detail/fill.js' });

  sandbox.MHANIME_DETAIL_TAGPICK = function () { return { openTagPick: function () {} }; };
  sandbox.MHANIME_DETAIL_CARD = function () {
    return {
      build: function (K) { const out = buildFakeCard(K); built.push(out); return out; },
      bindKeep() {}, wireLinks() {}, syncKeepBtn() {}, handleLocalRemoved() {},
    };
  };
  sandbox.MHANIME_DETAIL_SELECT = function () {
    return {
      create: function () {
        return {
          paintLocalEps() {}, setSelMode() {}, syncQueue() {}, ensureRow() { return null; },
          destroyList() {}, releaseEsc() {},
        };
      },
    };
  };

  const ctx = {
    esc: (x) => String(x == null ? '' : x),
    api: sandbox.api, post: sandbox.post, toast: sandbox.toast,
    appConfirm: () => Promise.resolve(true),
    MHMOTION: {
      enter() {}, showMenu() {}, hideMenu() {},
      leave(el, cb) { if (cb) cb(); if (el && el.parentNode) el.parentNode.removeChild(el); },
    },
    escPush: () => function () {},
    epHtml: () => '', seriesWatchInfo: () => null, pendLine: () => '',
    scoreBadge: () => '', dayStr: () => '',
    completionInfo: () => ({ done: false, reason: '' }),
    toggleSeriesFinished: () => Promise.resolve(),
    fillMissing() {}, openSite() {}, openFinder() {}, reveal() {}, play() {},
    load() {}, wireBrush() {}, SITES: [],
    onsrcByName: (name, host, back, o) => { calls.onsrc.push({ name, host, o }); return onsrcImpl(name, host, back, o); },
    onsrcTweenScroll() {}, onsrcSkeleton() {}, onsrcScrollToHost() {},
    onsrcSrcLabel: () => '在线源', removeLocalAnime: () => Promise.resolve(),
    state: STATE,
    data: () => ({ series: [] }), setData() {}, render() {},
  };

  const DETAIL = sandbox.window.MHANIME_DETAIL(ctx);
  const META = sandbox.window.MHANIMEMETA;
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const runTimers = async (rounds) => {
    rounds = rounds || 60;
    for (let r = 0; r < rounds; r++) {
      fakeNow += 300;
      const pend = timers.splice(0);
      for (const t of pend) { try { t.fn(); } catch (e) { /* ignore */ } }
      await flush();
    }
  };
  return {
    DETAIL, META, ctx, STATE, built, calls, timers, intervals, intervalLog, listeners,
    setOnsrc: (f) => { onsrcImpl = f; },
    setAired: (f) => { airedImpl = f; },
    setSubject: (f) => { subjectImpl = f; },
    setBundle: (f) => { bundleImpl = f; },
    flush, runTimers,
  };
}

function noLocalSeries(over) {
  return Object.assign({
    dir: 'D:\\Anime\\Aq', name: '水星领航员 第一季', online: false, count: 0, eps: [], bgmAired: 2,
  }, over || {});
}

/* ---------------- 1) 单包合并 ---------------- */
test('1) 单包合并：openDetail 无本地集只发 1 次 detail-bundle，0 次独立 aired/subject', async () => {
  const h = loadDetail({
    bundle: () => Promise.resolve({
      ok: true,
      subject: { ok: true, sid: 123, score: 8.9, tags: ['奇幻', '冒险'], desc: '简介文本', year: 2005, kind: 'TV' },
      aired: {
        ok: true, sid: 123, total: 2,
        eps: [{ e: 1, name: '启航', nameCn: '启航', date: '2005-10-06' },
              { e: 2, name: '第二集', nameCn: '第二集', date: '2005-10-13' }],
      },
    }),
  });
  const s = noLocalSeries();
  h.DETAIL.openDetail(s);
  const epList = h.built[0].wrap.querySelector('.eplist');
  assert.equal((epList.innerHTML.match(/data-ph="1"/g) || []).length, 2, '首帧同步铺 2 集基础编号占位（不等 bundle）');
  await h.flush(); await h.runTimers();

  assert.equal(h.calls.bundleUrls.length, 1, 'detail-bundle 只发 1 次');
  assert.equal(h.calls.airedUrls.length, 0, '不再单独发 /api/anime/aired');
  assert.equal(h.calls.subjectPosts.length, 0, '不再单独发 /api/anime/subject');
  assert.ok(epList.innerHTML.indexOf('启航') < 0, 'bundle aired 不再往本地 .eplist 铺第二份放送列表');
  assert.ok(epList.innerHTML.indexOf('2005-10-06') < 0, '不再生成放送日期行');
  assert.equal(epList.hidden, true, '在线看页激活时本地 .eplist 保持隐藏');
  assert.equal(s.bgmSid, 123, 'bundle aired 的 sid 仍正常回填');
});

/* ---------------- 2) 结果共享 ---------------- */
test('2) 结果共享：bundle 之后 loadSubject(按sid)/loadAired 命中缓存，0 新增 HTTP', async () => {
  const h = loadDetail({
    bundle: () => Promise.resolve({
      ok: true,
      subject: { ok: true, sid: 321, score: 8.0, tags: ['x'], desc: 'd' },
      aired: { ok: true, sid: 321, total: 1, eps: [{ e: 1, name: '一', date: '2020-01-01' }] },
    }),
  });
  const b = await h.META.loadBundle({ q: '某番 第一季', dir: '', sid: 0 });
  assert.equal(h.calls.bundleUrls.length, 1, '首次 bundle 1 次');
  assert.equal(b.ok, true);
  const before = { aired: h.calls.airedUrls.length, subj: h.calls.subjectPosts.length };

  const sub = await h.META.loadSubject('某番 第一季', 321);   // 命中 bundle 写入的 sid 别名
  const air = await h.META.loadAired({ q: '某番 第一季', dir: '', sid: 0 }); // 命中 bundle 写入的 aired
  assert.equal(sub.sid, 321, 'loadSubject 按 sid 命中缓存');
  assert.equal(air.sid, 321, 'loadAired 命中缓存');
  assert.equal(h.calls.airedUrls.length, before.aired, 'loadAired 命中缓存不再发 /api/anime/aired');
  assert.equal(h.calls.subjectPosts.length, before.subj, 'loadSubject 命中别名缓存不再发 POST');
});

/* ---------------- 3) 缓存已热不发包 ---------------- */
test('3) 缓存已热不发包：先 loadSubject+loadAired 填充缓存再 openDetail 同番不发 detail-bundle', async () => {
  const h = loadDetail({
    aired: () => Promise.resolve({ ok: true, sid: 500, total: 1, eps: [{ e: 1, name: '预热集', date: '2019-01-01' }] }),
    subject: () => Promise.resolve({ ok: true, sid: 500, score: 7.7, tags: ['t'], desc: 'pre' }),
  });
  const s = noLocalSeries({ dir: 'D:\\Anime\\Warm', name: '预热番', bgmAired: 1 });
  await h.META.loadSubject(s.name, 0);                        // 填 subject|name:预热番
  await h.META.loadAired({ q: s.name, dir: s.dir, sid: 0 });  // 填 aired
  const before = h.calls.bundleUrls.length;

  h.DETAIL.openDetail(s);
  await h.flush(); await h.runTimers();

  assert.equal(h.calls.bundleUrls.length, before, '缓存双热时 openDetail 不发 detail-bundle');
  assert.equal(h.calls.bundleUrls.length, 0, '确实 0 次 bundle');
  const epList = h.built[0].wrap.querySelector('.eplist');
  assert.ok(epList.innerHTML.indexOf('预热集') < 0, '命中缓存的 aired 也不再往本地 .eplist 铺第二份放送列表');
  assert.equal(epList.hidden, true, '本地 .eplist 在在线看页保持隐藏');
});

/* ---------------- 4) bundle 失败回退 ---------------- */
test('4) bundle 失败回退：detail-bundle reject 时 loadAired 回退原 /api/anime/aired，无未捕获 rejection', async () => {
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  try {
    const h = loadDetail({
      bundle: () => Promise.reject(new Error('bundle 404')),
      aired: () => Promise.resolve({ ok: true, sid: 700, total: 1, eps: [{ e: 1, name: '回退集', date: '2018-01-01' }] }),
    });
    const pBundle = h.META.loadBundle({ q: '回退番', dir: 'D:\\Anime\\FB', sid: 0 });
    const pAired = h.META.loadAired({ q: '回退番', dir: 'D:\\Anime\\FB', sid: 0 });
    const [b, a] = await Promise.all([pBundle, pAired]);
    await h.flush();

    assert.equal(h.calls.bundleUrls.length, 1, 'bundle 已尝试 1 次');
    assert.equal(b.ok, false, 'bundle 失败返回 ok:false（不白屏、不抛）');
    assert.equal(h.calls.airedUrls.length, 1, 'loadAired 回退发 1 次 /api/anime/aired');
    assert.equal(a.ok, true, '回退拿到 aired 数据');
    assert.equal(a.eps[0].name, '回退集', '回退数据正确');
    assert.equal(rejections.length, 0, '无未处理 rejection');
  } finally {
    process.removeListener('unhandledRejection', onRej);
  }
});

/* ---------------- 5) 关闭清理 ---------------- */
test('5) 关闭清理：interval 全清、window/document 监听注销、关闭后旧回调不抛错不改 DOM、缓存只存纯 JSON', async () => {
  const h = loadDetail({
    bundle: () => Promise.resolve({
      ok: true,
      subject: { ok: true, sid: 900, score: 8, desc: 'x' },
      aired: { ok: true, sid: 900, total: 1, eps: [{ e: 1, name: '集', date: '2001-01-01' }] },
    }),
  });
  const s = noLocalSeries({ dir: 'D:\\Anime\\Cl', name: '清理番', bgmAired: 1 });
  h.DETAIL.openDetail(s);
  await h.flush();

  assert.ok(h.intervalLog.created >= 1, '打开详情创建了 interval（liveT）');
  assert.equal(h.intervals.length, h.intervalLog.created, '当前活跃 interval 数 = 创建数');
  const ivFn = h.intervals[0].fn;
  assert.ok(h.listeners.window['mh:anime-progress'] && h.listeners.window['mh:anime-progress'].size === 1, '挂了 progress 监听');
  assert.ok(h.listeners.window['mh:anime-finished'] && h.listeners.window['mh:anime-finished'].size === 1, '挂了 finished 监听');
  assert.ok(h.listeners.document['mh-player-gone'] && h.listeners.document['mh-player-gone'].size === 1, '挂了 player-gone 监听');

  // 缓存只存纯 JSON：loadAired 取回的就是 bundle 写进的 aired 对象，不含任何 DOM 节点
  const cachedAir = await h.META.loadAired({ q: s.name, dir: s.dir, sid: 0 });
  assert.equal(cachedAir.eps[0].name, '集', 'bundle 把 aired 纯 JSON 写进 META_CACHE');
  assert.equal(typeof cachedAir.eps[0], 'object', '缓存值是纯数据对象');
  assert.ok(!('innerHTML' in cachedAir) && !('tagName' in cachedAir), '缓存里没有 DOM 节点');

  const htmlBefore = h.built[0].wrap.querySelector('.eplist').innerHTML;
  h.STATE.close();
  await h.flush();

  assert.equal(h.intervals.length, 0, '关闭后所有 interval 被 clear');
  assert.equal(h.intervalLog.cleared, h.intervalLog.created, 'clear 次数 = 创建次数');
  assert.equal((h.listeners.window['mh:anime-progress'] || new Set()).size, 0, 'progress 监听已注销');
  assert.equal((h.listeners.window['mh:anime-finished'] || new Set()).size, 0, 'finished 监听已注销');
  assert.equal((h.listeners.document['mh-player-gone'] || new Set()).size, 0, 'player-gone 监听已注销');

  // 关闭后手动触发旧的 interval 回调：不抛错、不改 DOM（fill.dispose 已清 s，isStale/守卫短路）
  assert.doesNotThrow(() => ivFn(), '关闭后旧 interval 回调不抛错');
  assert.equal(h.built[0].wrap.querySelector('.eplist').innerHTML, htmlBefore, '关闭后旧回调不再改 DOM');
});
