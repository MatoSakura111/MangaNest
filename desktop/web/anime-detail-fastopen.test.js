'use strict';

/* 详情页秒开 / 缓存 / 代数守卫 / 预热 的行为回归（真加载 anime-detail.js + 迷你 DOM，
   非源码字符串断言）。子模块 CARD/SELECT/FILL/TAGPICK 用可控 stub 注入，聚焦本票在
   anime-detail.js 里新增的编排逻辑：
   a) 有本地集：普通打开默认本地剧集页，sync 即可见，不阻塞在线源；
   b) 无本地集：立即铺已知集数基础编号，在线源回来后原位切到在线面板；
   c) 代数守卫：A 的慢在线源在后到，不会写进 B（A 面板不加 osing）；
   d) aired 缓存 + 预热单飞：两次打开 / 两次 prewarm 同 key 只出一份请求；
   e) 缓存不污染本地集：换传入 s.eps 时列表用最新 eps；
   f) prewarm 容错 + 幂等：接口 reject 不产生 unhandledRejection，5 分钟内不重复打请求。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DETAIL_SRC = fs.readFileSync(path.join(__dirname, 'anime-detail.js'), 'utf8');

/* ---------------- 迷你 DOM ---------------- */
function mockEl(tag, cls, attrs) {
  const set = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
  const el = {
    tagName: tag || 'div',
    hidden: false,
    innerHTML: '',
    textContent: '',
    contentEditable: '',
    style: {},
    _attrs: {},
    _classSet: set,
    children: [],
    parentNode: null,
    isConnected: true,
    get className() { return Array.from(set).join(' '); },
    set className(v) { set.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => set.add(c)); },
    classList: {
      add(c) { set.add(c); }, remove(c) { set.delete(c); },
      toggle(c, on) {
        const has = set.has(c);
        const want = (on === undefined) ? !has : !!on;
        if (want) set.add(c); else set.delete(c);
        return want;
      },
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
  for (const c of root.children) {
    if (matchSel(c, sel)) return c;
    const r = deepFind(c, sel);
    if (r) return r;
  }
  return null;
}
function deepFindAll(root, sel, out) {
  out = out || [];
  for (const c of root.children) { if (matchSel(c, sel)) out.push(c); deepFindAll(c, sel, out); }
  return out;
}

/* 造出 openDetail 会 querySelector 到的整棵静态节点树。 */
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
  // 其余被点名的单点节点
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
  ].forEach(([tag, attrs]) => {
    const cls = attrs.class; const a = Object.assign({}, attrs); delete a.class;
    const node = mockEl(tag, cls || '', a);
    mbody.appendChild(node);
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
  const calls = { aired: 0, posts: [], onsrc: [] };
  const timers = [];
  const intervals = [];
  let tid = 1;
  let fakeNow = 1700000000000;
  const FakeDate = function (v) { return v === undefined ? new Date(fakeNow) : new Date(v); };
  FakeDate.now = () => fakeNow;
  FakeDate.parse = Date.parse; FakeDate.UTC = Date.UTC;
  let onsrcImpl = opts.onsrc || function () { return Promise.resolve(true); };
  let airedImpl = opts.aired || function () { return Promise.resolve({ ok: true, missing: [] }); };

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
    document,
    console,
    String, Number, Math, Object, Array, JSON, Date: FakeDate, Promise, Map, Set,
    encodeURIComponent, isFinite, Infinity, parseInt, parseFloat,
    setTimeout: (fn, ms) => { const id = tid++; timers.push({ id, fn, ms: ms || 0 }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { const id = tid++; intervals.push({ id, fn, ms }); return id; },
    clearInterval: (id) => { const i = intervals.findIndex((t) => t.id === id); if (i >= 0) intervals.splice(i, 1); },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    api: (p) => {
      if (String(p).indexOf('/api/anime/aired') === 0) { calls.aired++; return Promise.resolve().then(() => airedImpl(p)); }
      if (String(p).indexOf('/api/anime/dl/list') === 0) return Promise.resolve({ ok: true, items: [] });
      if (String(p).indexOf('/api/anime/list') === 0) return Promise.resolve({ series: [] });
      return Promise.resolve({ ok: true });
    },
    post: (p, b) => { calls.posts.push({ p, b }); return Promise.resolve().then(() => {
      if (opts.postImpl) return opts.postImpl(p, b);
      return { ok: true };
    }); },
    toast: () => {},
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.removeEventListener = () => {};

  const STATE = { close: null, dir: '' };
  const escEntries = [];

  // stub 子模块（在 anime-detail.js 里以 window.MHANIME_DETAIL_* 形式被调用）
  sandbox.MHANIME_DETAIL_TAGPICK = function () { return { openTagPick: function () {} }; };
  sandbox.MHANIME_DETAIL_CARD = function () {
    return {
      build: function (K) { const out = buildFakeCard(K); built.push(out); return out; },
      bindKeep() {}, wireLinks() {}, syncKeepBtn() {}, handleLocalRemoved() {},
    };
  };
  sandbox.MHANIME_DETAIL_SELECT = function () {
    return {
      create: function (K) {
        return {
          paintLocalEps: function () {
            const all = K.s.eps || [];
            K.epList.innerHTML = all.map((ep, i) =>
              '<div class="eprow" data-path="' + String((ep && ep.path) || ('p' + i)) + '">第 ' + (i + 1) + ' 集</div>'
            ).join('');
            K.epList.hidden = false;
          },
          setSelMode() {}, syncQueue() {}, ensureRow() { return null; },
          destroyList() {}, releaseEsc() {},
        };
      },
    };
  };
  sandbox.MHANIME_DETAIL_FILL = function (D) {
    return {
      create: function (K) {
        return {
          bindFill() {},
          fetchAired() { return D.loadAired(K.s).then(function () {}).catch(function () {}); },
          paintAirBadge() {},
          liveTick() {},
        };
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
    escPush: (fn, opts) => {
      const entry = { fn, opts };
      escEntries.push(entry);
      return function () {
        const i = escEntries.indexOf(entry);
        if (i >= 0) escEntries.splice(i, 1);
      };
    },
    epHtml: () => '', seriesWatchInfo: () => null, pendLine: () => '',
    scoreBadge: () => '', dayStr: () => '',
    completionInfo: () => ({ done: false, reason: '' }),
    toggleSeriesFinished: () => Promise.resolve(),
    fillMissing() {}, openSite() {}, openFinder() {}, reveal() {}, play() {},
    load() {}, wireBrush() {}, SITES: [],
    onsrcByName: (name, host, back, o) => { const rec = { name, host, o }; calls.onsrc.push(rec); return onsrcImpl(name, host, back, o); },
    onsrcTweenScroll() {}, onsrcSkeleton() {}, onsrcScrollToHost() {},
    onsrcSrcLabel: () => '在线源', removeLocalAnime: () => Promise.resolve(),
    state: STATE,
    data: () => ({ series: [] }), setData() {}, render() {},
    seriesWatchInfo: () => null,
  };

  const DETAIL = sandbox.window.MHANIME_DETAIL(ctx);
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const runTimers = async (rounds) => {
    rounds = rounds || 40;
    for (let r = 0; r < rounds; r++) {
      fakeNow += 300;   // 推进可控时钟，让 150ms 限流门槛真正到点
      const pend = timers.splice(0);
      for (const t of pend) { try { t.fn(); } catch (e) { /* ignore */ } }
      await flush();
    }
  };
  return {
    DETAIL, ctx, STATE, built, calls, timers, intervals, sandbox, escEntries,
    setOnsrc: (f) => { onsrcImpl = f; },
    setAired: (f) => { airedImpl = f; },
    flush, runTimers,
  };
}

function localSeries(eps) {
  return {
    dir: 'D:\\Anime\\A', name: '本地番 第一季', sid: '9001', online: false,
    count: (eps || []).length, eps: eps || [],
  };
}

test('a) 有本地集：普通打开默认本地剧集页，sync 即可见，在线源未被调用（不阻塞首屏）', () => {
  const h = loadDetail();
  // 在线源永不 resolve，证明本地首屏不依赖它
  h.setOnsrc(() => new Promise(() => {}));
  const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }, { e: 2, path: 'D:\\Anime\\A\\e2.mkv' }]);
  h.DETAIL.openDetail(s);
  const wrap = h.built[0].wrap;
  const epList = wrap.querySelector('.eplist');
  assert.ok(epList, '有 eplist');
  assert.equal(epList.hidden, false, '本地剧集列表立即可见（未隐藏）');
  const rows = (epList.innerHTML.match(/class="eprow"/g) || []).length;
  assert.equal(rows, 2, '同步渲染出 2 集本地剧集');
  assert.equal(h.calls.onsrc.length, 0, '普通打开不触发在线源（不阻塞首屏）');
});

test('b) 无本地集：立即铺已知集数基础编号，在线源回来后原位切到在线面板', async () => {
  const h = loadDetail();
  let resolveOnsrc;
  const pending = new Promise((res) => { resolveOnsrc = res; });
  h.setOnsrc(() => pending);
  const s = { dir: 'D:\\Anime\\B', name: '在库未下载 番', sid: '9002', online: false, count: 0, eps: [], bgmEps: 13 };
  h.DETAIL.openDetail(s);
  const wrap = h.built[0].wrap;
  const epList = wrap.querySelector('.eplist');
  const phRows = (epList.innerHTML.match(/data-ph="1"/g) || []).length;
  assert.equal(phRows, 13, '在线源挂起时立即有 13 集基础编号占位（非空骨架）');
  assert.equal(h.calls.onsrc.length, 1, '后台发起了在线源加载');
  assert.equal(wrap.classList.contains('osing'), false, '在线源未回时仍在基础态');
  resolveOnsrc(true);
  await h.flush();
  assert.equal(wrap.classList.contains('osing'), true, '在线源回来后原位切到在线面板');
});

test('c) 代数守卫：A 的慢在线源后到不会写进 B（A 面板不加 osing）', async () => {
  const h = loadDetail();
  let resolveA;
  const pendingA = new Promise((res) => { resolveA = res; });
  // 第一次（A，无本地集）走在线源并挂起；之后（B）走本地默认
  let call = 0;
  h.setOnsrc(() => { call++; return call === 1 ? pendingA : Promise.resolve(true); });
  const A = { dir: 'D:\\Anime\\A', name: '番A', sid: '9101', online: false, count: 0, eps: [], bgmEps: 12 };
  h.DETAIL.openDetail(A);
  const wrapA = h.built[0].wrap;

  const B = localSeries([{ e: 1, path: 'D:\\Anime\\B\\e1.mkv' }]);
  B.dir = 'D:\\Anime\\B'; B.name = '番B'; B.sid = '9202';
  h.DETAIL.openDetail(B);
  const wrapB = h.built[1].wrap;

  resolveA(true);       // A 的在线源姗姗来迟
  await h.flush();

  assert.equal(wrapA.classList.contains('osing'), false, 'A 迟到响应被代数守卫丢弃，不写 DOM');
  assert.equal(h.STATE.dir, B.dir, '当前打开仍是 B');
  const epB = wrapB.querySelector('.eplist');
  assert.ok(epB.innerHTML.indexOf('第 1 集') >= 0, 'B 的本地剧集完好，未被 A 覆盖');
});

test('d) aired 缓存 + 预热单飞：两次打开 / 两次 prewarm 同 key 只出一份请求', async () => {
  const h = loadDetail();
  const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }]);
  h.DETAIL.openDetail(s);
  await h.flush(); await h.runTimers();
  h.DETAIL.openDetail(s);
  await h.flush(); await h.runTimers();

  assert.equal(h.calls.aired, 1, 'aired 接口两次打开只打 1 次（命中缓存）');
  const fillWarm = h.calls.posts.filter((x) => x.p === '/api/anime/fill/warm');
  const onsrcPrep = h.calls.posts.filter((x) => x.p === '/api/anime/onsrc/prepare');
  assert.equal(fillWarm.length, 1, 'fill/warm 只出网 1 次（open 预热 5min 去重）');
  /* open 预热不再额外发 onsrc/prepare：无本地集的番由 detOpen(true) 负责；
     本地有集的番这里默认走本地页，故本条打开路径 0 次 onsrc/prepare。 */
  assert.equal(onsrcPrep.length, 0, 'open 预热不再额外发 onsrc/prepare（避免重复两趟在线源比赛）');
});

test('g) idle 预热只打封面/aired：12 张卡也 0 次 fill/warm 与 onsrc/prepare', async () => {
  const h = loadDetail();
  const cards = [];
  for (let i = 0; i < 12; i++) {
    cards.push({ dir: 'D:\\Anime\\Idle' + i, name: 'idle番' + i, sid: '80' + i, online: false, count: 0, eps: [], bgmEps: 12 });
  }
  cards.forEach((s) => h.DETAIL.prewarm(s, 'idle'));
  await h.flush(); await h.runTimers();
  assert.equal(h.calls.aired, 12, '12 张卡各预热一次 aired');
  const fillWarm = h.calls.posts.filter((x) => x.p === '/api/anime/fill/warm');
  const onsrcPrep = h.calls.posts.filter((x) => x.p === '/api/anime/onsrc/prepare');
  assert.equal(fillWarm.length, 0, 'idle 绝不 fill/warm（防首屏 12 卡并发搜 RSS 源）');
  assert.equal(onsrcPrep.length, 0, 'idle 绝不 onsrc/prepare（防首屏多源在线站比赛打爆外站）');
});

test('h) open 预热只打一次 fill/warm 且不发 onsrc/prepare（5min 内去重）', async () => {
  const h = loadDetail();
  const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }]);
  h.DETAIL.prewarm(s, 'open');
  await h.flush(); await h.runTimers();
  h.DETAIL.prewarm(s, 'open');   // 5 分钟内重复触发
  await h.flush(); await h.runTimers();
  const fillWarm = h.calls.posts.filter((x) => x.p === '/api/anime/fill/warm');
  const onsrcPrep = h.calls.posts.filter((x) => x.p === '/api/anime/onsrc/prepare');
  assert.equal(fillWarm.length, 1, 'open 预热 fill/warm 只出网 1 次（5min 去重）');
  assert.equal(onsrcPrep.length, 0, 'open 预热不额外发 onsrc/prepare（交给 detOpen）');
});

test('i) hover 预热去抖：同 key 5min 内不重复打（含 onsrc/prepare）', async () => {
  const h = loadDetail();
  const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }]);
  h.DETAIL.prewarm(s, 'hover');
  await h.flush(); await h.runTimers();
  h.DETAIL.prewarm(s, 'hover');  // 5 分钟内重复悬停
  await h.flush(); await h.runTimers();
  const onsrcPrep = h.calls.posts.filter((x) => x.p === '/api/anime/onsrc/prepare');
  const fillWarm = h.calls.posts.filter((x) => x.p === '/api/anime/fill/warm');
  assert.equal(onsrcPrep.length, 1, 'hover 预热 onsrc/prepare 只出网 1 次（去抖有效）');
  assert.equal(fillWarm.length, 0, 'hover 不搜种子（不 fill/warm）');
  assert.equal(h.calls.aired, 1, 'hover aired 也只 1 次（缓存复用）');
});

test('j) open 预热写入缓存后紧接着 openDetail：aired 被 fetchAired 复用只请求一次', async () => {
  const h = loadDetail();
  const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }]);
  h.DETAIL.prewarm(s, 'open');    // 预热：写入 aired 到 META_CACHE
  await h.flush(); await h.runTimers();
  h.DETAIL.openDetail(s);         // 详情打开：fetchAired 应命中缓存，不再重发
  await h.flush(); await h.runTimers();
  assert.equal(h.calls.aired, 1, '预热好的 aired 被详情 fetchAired 复用，不二次出网');
});

test('e) 缓存不污染本地集：传入的 s.eps 变化时列表用最新 eps', async () => {
  const h = loadDetail();
  const s1 = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }, { e: 2, path: 'D:\\Anime\\A\\e2.mkv' }]);
  h.DETAIL.openDetail(s1);
  await h.flush();
  // 同一部番，又下好一集：重开时传入最新 s
  const s2 = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }, { e: 2, path: 'D:\\Anime\\A\\e2.mkv' }, { e: 3, path: 'D:\\Anime\\A\\e3.mkv' }]);
  h.DETAIL.openDetail(s2);
  await h.flush();
  const epList = h.built[1].wrap.querySelector('.eplist');
  const rows = (epList.innerHTML.match(/class="eprow"/g) || []).length;
  assert.equal(rows, 3, '始终用最新传入的 s.eps（缓存不覆盖本地集）');
});

test('k) 停靠播放器时 Esc/返回：先退播放器回到完整详情页，再按一次才关详情页', () => {
  const h = loadDetail();
  const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }]);
  let wrap = null;
  let playerOpen = true;
  let cardClosed = 0, closeCalls = 0, escCalls = 0;
  h.sandbox.MHPLAYER = {
    isOpen: () => playerOpen,
    isDockedIn: (el) => playerOpen && el === wrap,
    cardClosed: () => { cardClosed++; },
    close: () => { closeCalls++; playerOpen = false; },
    escape: () => { escCalls++; playerOpen = false; },
    dockTo: () => true,
    watchLayout() {},
  };
  h.DETAIL.openDetail(s);
  wrap = h.built[0].wrap;
  assert.ok(wrap.parentNode, '详情页已挂到 body');
  const pageEsc = h.escEntries.filter((e) => e.opts && e.opts.page && e.opts.el === wrap).pop();
  assert.ok(pageEsc && typeof pageEsc.fn === 'function', '详情页已压入 page 级 Esc/返回栈');

  pageEsc.fn();   // 第一次 Esc / 顶栏返回：只退播放器，回完整详情页
  assert.equal(escCalls, 1, '停靠态返回应先退播放器');
  assert.equal(closeCalls, 0, '不应直接关闭详情页');
  assert.equal(cardClosed, 0, '不应走只关左页路径');
  assert.ok(wrap.parentNode, '详情页节点保留，回到完整详情页');

  pageEsc.fn();   // 第二次 Esc / 顶栏返回：关详情页
  assert.equal(wrap.parentNode, null, '播放器退掉后再返回才关闭详情页');
});

test('f) prewarm 容错 + 幂等：接口 reject 不产生 unhandledRejection，5 分钟内不重复打请求', async () => {
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  try {
    const h = loadDetail({
      aired: () => Promise.reject(new Error('aired boom')),
      postImpl: (p) => Promise.reject(new Error('post boom ' + p)),
    });
    const s = localSeries([{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }]);
    // 只测 prewarm，不触发 openDetail 的 fetchAired 计数噪音
    h.DETAIL.prewarm(s);
    await h.flush(); await h.runTimers();
    h.DETAIL.prewarm(s);   // 5 分钟内应被去重
    await h.flush(); await h.runTimers();

    assert.equal(rejections.length, 0, 'prewarm 内部 reject 全部被吞，无 unhandledRejection');
    const fillWarm = h.calls.posts.filter((x) => x.p === '/api/anime/fill/warm');
    assert.equal(fillWarm.length, 1, '重复 prewarm 同 key 不重复出网');
  } finally {
    process.removeListener('unhandledRejection', onRej);
  }
});
