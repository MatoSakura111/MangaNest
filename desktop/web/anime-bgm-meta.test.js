'use strict';

/* Bangumi 共享元数据加载器 window.MHANIMEMETA + openDetail 真实集行 的行为回归
   （真加载 anime-detail.js + 迷你 DOM，非源码字符串断言）。覆盖：
   1) loadSubject 缓存 + sid 别名互通 + 同 key 并发单飞；
   2) loadAired URL 带 sid + 缓存命中 + 不同 sid 隔离；
   3) openDetail 无本地集但 quick aired → 基础行升级成真实标题/日期，且 DET_SEQ 守卫；
   4) prewarm('idle') 会拉 subject（命中缓存不重复）且 0 次 fill/warm、onsrc/prepare；
   5) prewarm / loadSubject reject 不产生 unhandledRejection。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DETAIL_SRC = fs.readFileSync(path.join(__dirname, 'anime-detail.js'), 'utf8');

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
    ['span', { 'data-epjump-slot': '1' }],
  ].forEach(([tag, attrs]) => {
    const cls = attrs.class; const a = Object.assign({}, attrs); delete a.class;
    mbody.appendChild(mockEl(tag, cls || '', a));
  });
  const haveEps = (s.eps || []).map((x) => x && x.e).filter((n) => Number.isInteger(n) && n > 0)
    .filter((n, i, a) => a.indexOf(n) === i).sort((a, b) => a - b);
  const maxEp = Math.max.apply(null, haveEps.concat([0]));
  const missing = [];
  for (let e = 1; e <= maxEp; e++) if (haveEps.indexOf(e) < 0) missing.push(e);
  return { wrap, first: (s.eps && s.eps[0]) ? s.eps[0].path : '', covSrc: '', haveEps, missing };
}

/* ---------------- 装载详情模块 ---------------- */
function loadDetail(opts) {
  opts = opts || {};
  const built = [];
  const calls = { airedUrls: [], subjectPosts: [], posts: [], onsrc: [] };
  const timers = [];
  const intervals = [];
  let tid = 1;
  let fakeNow = 1700000000000;
  const FakeDate = function (v) { return v === undefined ? new Date(fakeNow) : new Date(v); };
  FakeDate.now = () => fakeNow;
  FakeDate.parse = Date.parse; FakeDate.UTC = Date.UTC;

  let onsrcImpl = opts.onsrc || function () { return new Promise(function () { }); }; // 默认挂起
  let airedImpl = opts.aired || function () { return Promise.resolve({ ok: true, missing: [] }); };
  let subjectImpl = opts.subject || function () { return Promise.resolve({ ok: false }); };

  const document = {
    hidden: false,
    body: mockEl('body'),
    documentElement: mockEl('html'),
    createElement: (t) => mockEl(t),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {}, removeEventListener() {},
  };

  const sandbox = {
    window: null,
    document, console,
    String, Number, Math, Object, Array, JSON, Date: FakeDate, Promise, Map, Set,
    encodeURIComponent, decodeURIComponent, isFinite, Infinity, parseInt, parseFloat,
    setTimeout: (fn, ms) => { const id = tid++; timers.push({ id, fn, ms: ms || 0 }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { const id = tid++; intervals.push({ id, fn, ms }); return id; },
    clearInterval: (id) => { const i = intervals.findIndex((t) => t.id === id); if (i >= 0) intervals.splice(i, 1); },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    api: (p) => {
      if (String(p).indexOf('/api/anime/aired') === 0) {
        calls.airedUrls.push(String(p));
        return Promise.resolve().then(() => airedImpl(String(p)));
      }
      if (String(p).indexOf('/api/anime/dl/list') === 0) return Promise.resolve({ ok: true, items: [] });
      if (String(p).indexOf('/api/anime/list') === 0) return Promise.resolve({ series: [] });
      return Promise.resolve({ ok: true });
    },
    post: (p, b) => {
      calls.posts.push({ p, b });
      if (p === '/api/anime/subject') {
        calls.subjectPosts.push(b);
        return Promise.resolve().then(() => subjectImpl(b));
      }
      return Promise.resolve({ ok: true });
    },
    toast: () => {},
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.removeEventListener = () => {};

  const STATE = { close: null, dir: '' };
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
  sandbox.MHANIME_DETAIL_FILL = function () {
    return {
      create: function () {
        /* fetchAired 不做网络（本例聚焦 openDetail 自身的 aired/subject 编排） */
        return { bindFill() {}, fetchAired() { return Promise.resolve(); }, paintAirBadge() {}, liveTick() {} };
      },
    };
  };

  vm.createContext(sandbox);
  vm.runInContext(DETAIL_SRC, sandbox, { filename: 'anime-detail.js' });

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
  const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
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
    DETAIL, META, ctx, STATE, built, calls,
    setOnsrc: (f) => { onsrcImpl = f; },
    setAired: (f) => { airedImpl = f; },
    setSubject: (f) => { subjectImpl = f; },
    flush, runTimers,
  };
}

/* ---------------- 1) loadSubject 缓存 + 别名 + 单飞 ---------------- */
test('1) loadSubject：同名并发只发 1 次 POST，拿到 sid 后按 sid 调用直接命中别名缓存', async () => {
  const h = loadDetail();
  let resolveSub;
  h.setSubject(() => new Promise((res) => { resolveSub = res; }));
  const p1 = h.META.loadSubject('水星领航员 第一季', 0);
  const p2 = h.META.loadSubject('水星领航员 第一季', 0);   // 同 key 并发
  await h.flush();
  assert.equal(h.calls.subjectPosts.length, 1, '同 key 并发只出 1 次 POST');
  resolveSub({ ok: true, sid: 100, score: 8.1, tags: ['奇幻'], desc: '简介', year: 2005 });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.sid, 100);
  assert.equal(r2.sid, 100);

  // 先按名字拿到 sid → 别名写入；再按 sid（配另一个名字）直接命中，不再发 POST
  const r3 = await h.META.loadSubject('另一个名字', 100);
  assert.equal(r3.sid, 100);
  assert.equal(h.calls.subjectPosts.length, 1, '按 sid 命中别名缓存，无第二次 POST');
});

/* ---------------- 2) loadAired URL 带 sid + 缓存 + 隔离 ---------------- */
test('2) loadAired：URL 含 sid，同参命中缓存，不同 sid 缓存隔离', async () => {
  const h = loadDetail();
  h.setAired(() => Promise.resolve({ ok: true, sid: 101, total: 1, eps: [{ e: 1, name: '启航', nameCn: '启航', date: '2005-10-06' }] }));
  const r1 = await h.META.loadAired({ q: '水星领航员 第一季', dir: '', sid: 101 });
  assert.equal(h.calls.airedUrls.length, 1, '首次 GET 1 次');
  assert.ok(h.calls.airedUrls[0].indexOf('sid=101') >= 0, 'URL 含 sid=101');
  assert.ok(decodeURIComponent(h.calls.airedUrls[0]).indexOf('水星领航员 第一季') >= 0, 'URL 含完整番名');
  assert.equal(r1.sid, 101);

  const r2 = await h.META.loadAired({ q: '水星领航员 第一季', dir: '', sid: 101 });
  assert.equal(h.calls.airedUrls.length, 1, '同参数命中缓存不重复 GET');
  assert.equal(r2.sid, 101);

  await h.META.loadAired({ q: '水星领航员 第一季', dir: '', sid: 202 });
  assert.equal(h.calls.airedUrls.length, 2, '不同 sid（不同季）新发 GET');
  assert.ok(h.calls.airedUrls[1].indexOf('sid=202') >= 0, '第二个 URL 含 sid=202');
});

/* ---------------- 3) openDetail 真实集行 + DET_SEQ 守卫 ---------------- */
test('3) openDetail 无本地集：aired 回来后基础行升级为真实标题/日期（不再加载中占位）', async () => {
  const h = loadDetail();
  h.setAired(() => Promise.resolve({
    ok: true, sid: 100,
    eps: [{ e: 1, name: '启航', nameCn: '启航', date: '2005-10-06' },
          { e: 2, name: '第二集', nameCn: '第二集', date: '2005-10-13' }],
  }));
  h.setOnsrc(() => new Promise(function () { }));   // 在线源挂起，验证只靠 Bangumi 数据也能升级
  const s = { dir: 'D:\\Anime\\Aqua', name: '水星领航员 第一季', online: false, count: 0, eps: [], bgmAired: 2 };
  h.DETAIL.openDetail(s);
  const epList = h.built[0].wrap.querySelector('.eplist');
  const ph0 = (epList.innerHTML.match(/data-ph="1"/g) || []).length;
  assert.equal(ph0, 2, '首帧同步铺 2 集基础编号占位');
  await h.flush(); await h.runTimers();
  assert.ok(epList.innerHTML.indexOf('启航') >= 0, '升级出真实标题「启航」');
  assert.ok(epList.innerHTML.indexOf('2005-10-06') >= 0, '升级出放送日期');
  assert.ok(epList.innerHTML.indexOf('在线线路加载中') < 0, '不再停留在「在线线路加载中…」');
  assert.ok(epList.innerHTML.indexOf('data-ep="1"') >= 0, '真实行带 data-ep 集号属性');
});

test('3b) DET_SEQ 守卫：打开 A 再打开 B，A 的 aired 晚到不改 B 的 DOM', async () => {
  const h = loadDetail();
  let resolveA;
  const pA = new Promise((res) => { resolveA = res; });
  h.setAired((url) => {
    const q = decodeURIComponent(url);
    if (q.indexOf('番A') >= 0) return pA;
    return Promise.resolve({ ok: true, sid: 201, eps: [{ e: 1, name: 'B标题', date: '2020-01-01' }] });
  });
  h.setOnsrc(() => new Promise(function () { }));
  const A = { dir: 'D:\\Anime\\A', name: '番A', online: false, count: 0, eps: [], bgmAired: 1 };
  const B = { dir: 'D:\\Anime\\B', name: '番B', online: false, count: 0, eps: [], bgmAired: 1 };
  h.DETAIL.openDetail(A);
  h.DETAIL.openDetail(B);
  const epA = h.built[0].wrap.querySelector('.eplist');
  const epB = h.built[1].wrap.querySelector('.eplist');
  await h.flush(); await h.runTimers();
  assert.ok(epB.innerHTML.indexOf('B标题') >= 0, 'B 自己的 aired 正常升级');
  resolveA({ ok: true, sid: 101, eps: [{ e: 1, name: 'A标题', date: '1999-01-01' }] });
  await h.flush(); await h.runTimers();
  assert.ok(epB.innerHTML.indexOf('A标题') < 0, 'A 迟到响应不污染 B 的 DOM');
  assert.ok(epA.innerHTML.indexOf('A标题') < 0, 'A 迟到响应被代数守卫丢弃');
});

/* ---------------- 4) prewarm idle 拉 subject，0 fill/warm + 0 onsrc/prepare ---------------- */
test("4) prewarm('idle') 会拉 subject（命中缓存不重复），仍 0 次 fill/warm 与 onsrc/prepare", async () => {
  const h = loadDetail();
  h.setSubject(() => Promise.resolve({ ok: false }));
  const s = { dir: 'D:\\Anime\\Idle', name: '空闲番 第一季', online: false, count: 0, eps: [], bgmEps: 12 };
  h.DETAIL.prewarm(s, 'idle');
  await h.flush(); await h.runTimers();
  assert.ok(h.calls.subjectPosts.length >= 1, 'idle 预热会拉 subject');
  const after1 = h.calls.subjectPosts.length;
  h.DETAIL.prewarm(s, 'idle');   // 5min 内重复触发，应被 PREWARM_AT 去重
  await h.flush(); await h.runTimers();
  assert.equal(h.calls.subjectPosts.length, after1, 'idle 5min 内不重复拉 subject');
  const fillWarm = h.calls.posts.filter((x) => x.p === '/api/anime/fill/warm');
  const onsrcPrep = h.calls.posts.filter((x) => x.p === '/api/anime/onsrc/prepare');
  assert.equal(fillWarm.length, 0, 'idle 绝不 fill/warm（防限流铁律）');
  assert.equal(onsrcPrep.length, 0, 'idle 绝不 onsrc/prepare（防限流铁律）');
});

/* ---------------- 5) reject 不产生 unhandledRejection ---------------- */
test('5) prewarm / loadSubject reject 不产生未捕获异常', async () => {
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  try {
    const h = loadDetail();
    h.setSubject(() => Promise.reject(new Error('subject boom')));
    h.setAired(() => Promise.reject(new Error('aired boom')));
    const s = { dir: 'D:\\Anime\\R', name: '拒绝番', online: false, count: 0, eps: [], bgmEps: 3 };
    h.DETAIL.prewarm(s, 'hover');
    await h.flush(); await h.runTimers();
    // 直接调用 loadSubject 且其 reject：调用方 catch 后不应有未捕获
    await h.META.loadSubject('拒绝番', 0).catch(() => { });
    await h.flush();
    assert.equal(rejections.length, 0, 'reject 全部被吞，无 unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onRej);
  }
});
