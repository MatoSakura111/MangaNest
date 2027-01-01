'use strict';

/* 纯 Node（无真实 DOM）测试阅读器取图/缓存契约。用 vm 沙箱加载真实源码，
   全部断言打真函数的行为，不做源码字符串匹配。

   A. 画质增强缓存（source.js）：
      - readerCacheKey(p, enhOverride) 开/关返回不同 key，override 优先于全局开关；
      - readerByteLoad 在途请求用「发起那一刻的开关快照」算 key、决定是否增强；
      - readerByteSweep 优先淘汰旧开关后缀、不匹配当前 key 的缓存项。
   B. 缓存卫生（source.js / session.js / render.js）：
      T1 本地散图 + 未开增强 → 不建 blob 桶，直接给 HTTP 地址（两次一致，零 createObjectURL）；
      T2 增强开启 → 本地页仍走 blob + enhance 链，第二次命中缓存；
      T3 切开关只留当前后缀桶，另一套 revoke 且 bytes 归位；
      T4 readerOpen / readerOpenRemote 换书换章前清空旧缓存；
      T5 条漫本地非增强页首帧直给 URL 且标 pf=1，readerLazyFill 不重复取图。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, 'source.js'), 'utf8');
const SESSION_SRC = fs.readFileSync(path.join(__dirname, 'session.js'), 'utf8');
const CHROME_SRC = fs.readFileSync(path.join(__dirname, 'chrome.js'), 'utf8');
const RENDER_SRC = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
const READER_SRC = fs.readFileSync(path.join(__dirname, '..', 'reader.js'), 'utf8');

/* 从 reader.js 提取纯状态工厂 / 原地重置 / 核心 setter（不含 DOM 顶层代码），
   注入 session.js 的 vm 沙箱，避免 Proxy 把 resetReaderState 兜成空函数。 */
function readerStateHelpersSrc() {
  const a = READER_SRC.indexOf('function makeReaderState(');
  const b = READER_SRC.indexOf('var readerState = makeReaderState()');
  const c = READER_SRC.indexOf('function setReaderCur(');
  const d = READER_SRC.indexOf('var readerWheelAt');
  assert.ok(a >= 0 && b > a && c > b && d > c, 'reader.js 状态 helper 源码段必须存在');
  return READER_SRC.slice(a, b) + '\n' + READER_SRC.slice(c, d);
}
const READER_STATE_HELPERS_SRC = readerStateHelpersSrc();

/* ---- 沙箱 A：只有 source.js，够用的最小全局 ---------------------------- */
function makeCtx(opts) {
  opts = opts || {};
  let urlSeq = 0;
  const stats = { enhanced: 0, revoked: [], created: 0, fetched: 0 };
  const ctx = {
    console, Promise, Map, Blob, Uint8Array, Date, Math, JSON, Object, Array,
    String, Number, Error, encodeURIComponent, setTimeout, clearTimeout,
    URL: {
      createObjectURL: () => { stats.created++; return 'blob:test/' + (++urlSeq); },
      revokeObjectURL: (u) => { stats.revoked.push(u); },
    },
    fetch: () => {
      stats.fetched++;
      return Promise.reject(new Error('no network in test'));
    },
    readerState: { pages: [], cur: 0, online: false, serial: false },
    readerPref: { enhance: !!opts.enhance },
    stats,
  };
  ctx.window = ctx;
  ctx.MHENHANCE = {
    isAvailable: () => true,
    cacheKey: (base, enabled) => (base ? base + (enabled ? '|enh1' : '') : ''),
    enhanceBlob: async (blob) => {
      stats.enhanced++;
      return new Blob([blob], { type: blob.type });
    },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx;
}

/* ---- 沙箱 B：多模块。未声明的全局一律自动兜成空函数，避免为每个 UI
   依赖手写 stub（session/render 依赖面太宽）；显式传进来的才生效。 ------- */
function makeModuleCtx(extra, sources) {
  const target = Object.assign({
    console, Promise, Map, Blob, Uint8Array, Date, Math, JSON, Object, Array,
    String, Number, Boolean, Error, RegExp, parseInt, parseFloat,
    isFinite, isNaN, encodeURIComponent, decodeURIComponent,
    setTimeout, clearTimeout,
    /* 沙箱不跑真实定时器：session.js 的租约心跳 setInterval 若用真实实现会把
       node --test 进程吊住不退出（T4 只验换书清缓存，不依赖心跳） */
    setInterval: () => 1,
    clearInterval: () => { },
  }, extra);
  const ctx = new Proxy(target, {
    has: (t, k) => (typeof k === 'string') || (k in t),
    get: (t, k) => {
      if (k in t) return t[k];
      if (typeof k !== 'string') return undefined;
      const f = function () { };
      t[k] = f;
      return f;
    },
    set: (t, k, v) => { t[k] = v; return true; },
  });
  vm.createContext(ctx);
  vm.runInContext(READER_STATE_HELPERS_SRC, ctx);
  (sources || []).forEach((s) => vm.runInContext(s, ctx));
  return ctx;
}

function seedBytes(ctx, k, u, sz) {
  const c = ctx.readerByteCache;
  c.map.set(k, u);
  c.sizes.set(k, sz);
  c.order.push(k);
  c.bytes += sz;
}

/* ==================================================================== A */

test('readerCacheKey: on/off produce distinct keys and explicit snapshot overrides globals', () => {
  const ctx = makeCtx({ enhance: false });
  const p = { local: 'book/p1.jpg' };
  const base = ctx.readerPageKey(p);
  assert.equal(base, 'L:book/p1.jpg');

  ctx.readerPref.enhance = false;
  assert.equal(ctx.readerCacheKey(p), base);
  ctx.readerPref.enhance = true;
  assert.equal(ctx.readerCacheKey(p), base + '|enh1');
  assert.notEqual(ctx.readerCacheKey(p, false), ctx.readerCacheKey(p, true));

  // 显式快照优先于全局当前开关（在途请求靠这个保持一致）
  ctx.readerPref.enhance = true;
  assert.equal(ctx.readerCacheKey(p, false), base);
  ctx.readerPref.enhance = false;
  assert.equal(ctx.readerCacheKey(p, true), base + '|enh1');

  // 无缓存键的页仍返回空串
  assert.equal(ctx.readerCacheKey({}, true), '');
});

test('readerByteLoad: toggling enhance ON mid-flight still stores into the original-key bucket', async () => {
  const ctx = makeCtx({ enhance: false });
  /* 用在线页（有字节来源）验在途快照语义：本地散图在未增强时已直给 URL、不建桶 */
  const page = { ck: 'p2', url: 'https://x/p2.jpg' };
  ctx.readerState.pages = [page];
  let release;
  ctx.readerFetchPageBlob = () => new Promise((res) => { release = res; });

  const p1 = ctx.readerByteLoad(page);   // 发起：开关=关 → key 不带后缀、不增强
  ctx.readerPref.enhance = true;          // 途中开增强
  release(new Blob([new Uint8Array(16)], { type: 'image/jpeg' }));
  const url = await p1;

  const base = 'K:p2';
  assert.equal(ctx.stats.enhanced, 0, 'must not enhance a request started with enhance OFF');
  assert.equal(ctx.readerByteCache.map.has(base), true, 'result must be stored under base key');
  assert.equal(ctx.readerByteCache.map.has(base + '|enh1'), false, 'enhanced bucket must stay clean');
  assert.equal(url, ctx.readerByteCache.map.get(base));
});

test('readerByteLoad: toggling enhance OFF mid-flight still writes enhanced result into |enh1 bucket', async () => {
  const ctx = makeCtx({ enhance: true });
  const page = { ck: 'p3', url: 'https://x/p3.jpg' };
  ctx.readerState.pages = [page];
  let release;
  ctx.readerFetchPageBlob = () => new Promise((res) => { release = res; });

  const p1 = ctx.readerByteLoad(page);   // 发起：开关=开 → key 带 |enh1、要增强
  ctx.readerPref.enhance = false;         // 途中关增强
  release(new Blob([new Uint8Array(16)], { type: 'image/jpeg' }));
  const url = await p1;

  const base = 'K:p3';
  assert.equal(ctx.stats.enhanced, 1, 'request started with enhance ON must be enhanced');
  assert.equal(ctx.readerByteCache.map.has(base + '|enh1'), true, 'result must land in |enh1 bucket');
  assert.equal(ctx.readerByteCache.map.has(base), false, 'original bucket must not receive enhanced image (off would peek it)');
  assert.equal(url, ctx.readerByteCache.map.get(base + '|enh1'));
});

test('readerByteSweep: stale old-suffix keys are evicted before the current-switch key', () => {
  const ctx = makeCtx({ enhance: false });
  const page = { local: 'book/p4.jpg' };
  ctx.readerState.pages = [page];
  ctx.readerState.cur = 0;
  ctx.READER_BYTES_LRU = 1;               // 只保留 1 条，逼出淘汰
  ctx.READER_BYTES_MAX = 1e9;

  const base = 'L:book/p4.jpg';
  const stale = base + '|enh1';
  const cache = ctx.readerByteCache;
  cache.map.set(base, 'blob:base');
  cache.map.set(stale, 'blob:stale');
  cache.sizes.set(base, 10);
  cache.sizes.set(stale, 10);
  cache.order.push(base, stale);          // 当前 key 排前、旧后缀排后：旧逻辑会误删 base
  cache.bytes = 20;

  ctx.readerByteSweep();

  assert.deepEqual(Array.from(cache.order), [base]);
  assert.equal(cache.map.has(base), true, 'current-switch entry must survive');
  assert.equal(cache.map.has(stale), false, 'old-suffix entry must be evicted first');
  assert.deepEqual(ctx.stats.revoked, ['blob:stale']);
});

/* ==================================================================== B */

test('T1 本地散图未开增强：readerByteLoad 直给 HTTP 地址，零 blob、零桶', async () => {
  const ctx = makeCtx({ enhance: false });
  const p = { local: 'b/p1.jpg' };

  const u1 = await ctx.readerByteLoad(p);
  const u2 = await ctx.readerByteLoad(p);

  assert.equal(ctx.stats.created, 0, '本地非增强页不得 createObjectURL');
  assert.equal(ctx.stats.fetched, 0, '不得为包 blob 再 fetch 一次');
  assert.equal(ctx.readerByteCache.map.size, 0, '不得入 blob 桶');
  assert.equal(ctx.readerByteCache.bytes, 0);
  assert.match(u1, /^\/api\/reader\/page\?path=b%2Fp1\.jpg$/);
  assert.equal(u2, u1, '两次调用必须给出同一个地址');
  // 同步探测路径同样直给该地址（翻页槽位靠它免一帧空白）
  assert.equal(ctx.readerCachePeek(p), u1);
});

test('T2 增强开启：本地页仍走 blob 缓存，命中后不重复增强/重取', async () => {
  const ctx = makeCtx({ enhance: true });
  const p = { local: 'b/p2.jpg' };
  ctx.readerFetchPageBlob = () => {
    ctx.stats.fetched++;
    return Promise.resolve(new Blob([new Uint8Array(16)], { type: 'image/jpeg' }));
  };

  const u1 = await ctx.readerByteLoad(p);
  const u2 = await ctx.readerByteLoad(p);

  assert.equal(ctx.stats.created, 1, '增强页仍要建 blob');
  assert.equal(ctx.stats.enhanced, 1, '第二次命中缓存，不得再增强一遍');
  assert.equal(ctx.stats.fetched, 1, '第二次不得再取一次字节');
  assert.ok(u1.indexOf('blob:') === 0);
  assert.equal(u2, u1);
  assert.equal(ctx.readerByteCache.map.get('L:b/p2.jpg|enh1'), u1);
  assert.equal(ctx.readerByteCache.map.has('L:b/p2.jpg'), false, '原图桶不得混入增强图');
});

test('T3 切开关只留当前后缀桶：另一套 revoke 且 bytes/order 归位', () => {
  const ctx = makeCtx({ enhance: false });
  const c = ctx.readerByteCache;
  seedBytes(ctx, 'L:a', 'blob:a', 10);
  seedBytes(ctx, 'L:b', 'blob:b', 20);
  seedBytes(ctx, 'L:c|enh1', 'blob:ce', 30);

  ctx.readerPref.enhance = true;          // 用户点开增强
  ctx.readerByteKeepSwitchBucket();

  assert.deepEqual(Array.from(c.map.keys()), ['L:c|enh1']);
  assert.equal(c.bytes, 30, 'bytes 必须等于剩余 size 之和');
  assert.deepEqual(ctx.stats.revoked.slice().sort(), ['blob:a', 'blob:b']);
  assert.deepEqual(Array.from(c.order), ['L:c|enh1']);

  ctx.readerPref.enhance = false;         // 再关回去：|enh1 那一套退场
  ctx.readerByteKeepSwitchBucket();
  assert.equal(c.map.size, 0);
  assert.equal(c.bytes, 0);
  assert.equal(c.order.length, 0);
  assert.equal(ctx.stats.revoked.length, 3);
});

test('T4 换书 / 在线切章前清空旧 blob 缓存', async () => {
  let seq = 0;
  const stats = { revoked: [] };
  const ctx = makeModuleCtx({
    stats,
    URL: {
      createObjectURL: () => 'blob:m/' + (++seq),
      revokeObjectURL: (u) => { stats.revoked.push(u); },
    },
    readerPref: { enhance: false, bg: '', full: false },
    readerSizeCache: {},
    readerLastMode: 'vertical',
    localStorage: { getItem: () => null, setItem: () => { } },
    readerState: { pages: [], cur: 0, online: false, serial: false, open: false },
    readerCloudBook: () => null,
    readerHintFromMeta: () => false,
    readerHintRemote: () => false,
    readerLocalBook: async () => ({ title: '书', pages: [{ local: 'b/1.jpg' }] }),
    readerDedupePages: (ps) => ({ pages: ps, map: {} }),
    readerNormMode: (m) => m || 'vertical',
    readerModeStored: () => '',
    readerSetMembership: () => null,
    api: async () => ({ progress: {} }),
  }, [SRC, SESSION_SRC]);

  seedBytes(ctx, 'K:old', 'blob:m/old', 5);
  seedBytes(ctx, 'A:old.zip#0', 'blob:m/old2', 7);
  await ctx.readerOpen('b1');

  assert.equal(ctx.readerByteCache.map.size, 0, '换书后旧桶必须清空');
  assert.equal(ctx.readerByteCache.bytes, 0);
  assert.deepEqual(stats.revoked.slice().sort(), ['blob:m/old', 'blob:m/old2']);
  assert.equal(ctx.readerState.pages.length, 1, '新书的页要照常回填');
  assert.deepEqual(Object.keys(ctx.readerState).sort(), Object.keys(ctx.makeReaderState()).sort(), '打开后 readerState 字段集合与工厂一致');
  assert.notEqual(ctx.readerState.frame, undefined, '缺失字段 frame 要补成默认值');

  seedBytes(ctx, 'K:ch1', 'blob:m/ch1', 9);
  await ctx.readerOpenRemote({
    key: 'online:x', title: '在线', pages: [{ url: 'http://a/1.jpg', ck: 'c1' }],
  });

  assert.equal(ctx.readerByteCache.map.size, 0, '在线切章后旧桶必须清空');
  assert.equal(ctx.readerByteCache.bytes, 0);
  assert.equal(stats.revoked.indexOf('blob:m/ch1') >= 0, true, '旧 blob 要 revoke');
  assert.equal(ctx.readerState.pages.length, 1);
  assert.deepEqual(Object.keys(ctx.readerState).sort(), Object.keys(ctx.makeReaderState()).sort(), '在线打开后 readerState 字段集合与工厂一致');
  assert.notEqual(ctx.readerState.frame, undefined);

  /* 测试 teardown：readerOpen 会启动会话租约（session.js 的 1 小时上限
     setTimeout 用的是本沙箱真实定时器），不停止会把 node --test 进程吊住。 */
  ctx.readerLeaseStop();
});

test('F4 阅读模式按书记忆：本书优先、未命中回退全局、回本恢复本书模式', async () => {
  const store = new Map();
  const ls = {
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(String(k)); },
  };
  const MODES = ['vertical', 'ltr', 'rtl', 'dbl-ltr', 'dbl-rtl'];
  const norm = (m) => {
    const s = String(m || '').trim();
    return MODES.indexOf(s) >= 0 ? s : '';
  };
  const ctx = makeModuleCtx({
    localStorage: ls,
    setTimeout: () => 1,
    clearTimeout: () => { },
    readerNormMode: norm,
    readerEl: () => null,
    readerPref: { enhance: false, bg: '', full: false },
    readerSizeCache: {},
    readerState: { pages: [], cur: 0, online: false, serial: false, open: false },
    readerLocalBook: async () => ({ title: '书', pages: [{ local: 'b/1.jpg' }] }),
    readerDedupePages: (ps) => ({ pages: ps, map: {} }),
    api: async () => ({ progress: {} }),
  }, [SRC, SESSION_SRC, CHROME_SRC]);

  // 打开 bookA：无任何旧数据 → 默认 vertical
  const pA = ctx.readerOpen('bookA');
  assert.equal(ctx.readerState.mode, 'vertical');
  await pA;
  ctx.readerLeaseStop();

  // 在 bookA 切到 rtl：全局与本书 key 同时落盘
  ctx.READER_MODES = MODES;
  ctx.readerSetMode('rtl');
  assert.equal(ctx.readerState.mode, 'rtl');
  assert.equal(store.get('readerMode'), 'rtl');
  assert.equal(store.get('readerMode:bookA'), 'rtl');

  // 打开 bookB（无本书记录）：第一帧与稳定态都回退全局 rtl，且不把全局钉进 bookB
  const pB = ctx.readerOpen('bookB');
  assert.equal(ctx.readerState.mode, 'rtl', '第一帧即回退全局模式');
  await pB;
  ctx.readerLeaseStop();
  assert.equal(store.get('readerMode:bookB'), undefined, '未命中不得把全局值钉成 bookB 专属');

  // 在 bookB 切到 dbl-ltr → 全局与 bookB 都变，bookA 不动
  ctx.readerSetMode('dbl-ltr');
  assert.equal(store.get('readerMode'), 'dbl-ltr');
  assert.equal(store.get('readerMode:bookB'), 'dbl-ltr');
  assert.equal(store.get('readerMode:bookA'), 'rtl');

  // 再打开 bookA：恢复本书 rtl（压过全局 dbl-ltr），第一帧就正确
  const pA2 = ctx.readerOpen('bookA');
  assert.equal(ctx.readerState.mode, 'rtl', '第一帧即用本书模式');
  await pA2;
  assert.equal(ctx.readerState.mode, 'rtl');
  ctx.readerLeaseStop();

  // 在线源 key 同口径：online:<源>:<id> 也按书记忆
  ctx.readerModeBookSet('online:src1:42', 'ltr');
  assert.equal(ctx.readerModeBookStored('online:src1:42'), 'ltr');
  const pOn = ctx.readerOpenRemote({ key: 'online:src1:42', title: '在线', pages: [{ url: 'http://a/1.jpg', ck: 'c1' }] });
  assert.equal(ctx.readerState.mode, 'ltr');
  await pOn;
  ctx.readerLeaseStop();
});

test('readerState 工厂/原地重置：字段集合统一、引用不变、旧字段清干净', () => {
  const ctx = makeModuleCtx({
    readerState: { pages: [], cur: 0, online: false, serial: false, open: false },
  }, []);
  const a = ctx.makeReaderState({ title: 'A' });
  const b = ctx.makeReaderState({ bookId: 'b2', online: true });
  const baseKeys = Object.keys(ctx.makeReaderState()).sort();
  assert.deepEqual(Object.keys(a).sort(), baseKeys);
  assert.deepEqual(Object.keys(b).sort(), baseKeys);
  assert.notEqual(a.pages, b.pages, 'pages 引用不能共享');
  assert.notEqual(a.fallback, b.fallback, 'fallback 引用不能共享');
  assert.equal(a.title, 'A');
  assert.equal(a.online, false);

  const ref = ctx.readerState;
  ctx.resetReaderState({ title: '旧书', online: true });
  assert.equal(ctx.readerState, ref, 'reset 必须保留 readerState 对象引用');
  assert.equal(ctx.readerState.title, '旧书');
  assert.equal(ctx.readerState.online, true);
  ctx.resetReaderState({ bookId: '新书' });
  assert.equal(ctx.readerState, ref);
  assert.equal(ctx.readerState.title, '', '旧书残留字段必须清回默认值');
  assert.equal(ctx.readerState.online, false);
  assert.equal(ctx.readerState.bookId, '新书');
  assert.deepEqual(Object.keys(ctx.readerState).sort(), baseKeys);
});

test('T5 条漫本地非增强页首帧直给 URL 并标 pf，readerLazyFill 不重复取图', () => {
  const stats = { created: 0, fetched: 0 };
  const imgs = [];
  const mkImg = () => {
    const im = {
      className: '', dataset: {}, style: {}, attrs: {}, src: '',
      classList: { add: () => { }, remove: () => { }, toggle: () => { }, contains: () => false },
      setAttribute: (k, v) => { im.attrs[k] = v; },
      getAttribute: (k) => (k in im.attrs ? im.attrs[k] : null),
      addEventListener: () => { },
      appendChild: () => { },
    };
    return im;
  };
  const body = {
    innerHTML: '', className: '', dataset: {},
    classList: { add: () => { }, remove: () => { }, toggle: () => { }, contains: () => false },
    appendChild: (f) => { (f.children || []).forEach((c) => imgs.push(c)); },
    querySelectorAll: () => imgs.filter((i) => String(i.className).indexOf('rpage') >= 0),
  };
  const ctx = makeModuleCtx({
    stats,
    document: {
      createElement: (t) => (t === 'img' ? mkImg() : { style: {}, appendChild: () => { }, getContext: () => ({}) }),
      createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); } }),
    },
    URL: { createObjectURL: () => { stats.created++; return 'blob:t/x'; }, revokeObjectURL: () => { } },
    fetch: () => { stats.fetched++; return Promise.reject(new Error('no network in test')); },
    IntersectionObserver: function () { this.observe = () => { }; this.disconnect = () => { }; },
    readerPref: { enhance: false },
    readerState: {
      open: true, bookId: 'b', pages: [], cur: 0, total: 0,
      sizes: {}, mode: 'vertical', loading: false,
    },
    readerEl: (id) => (id === 'readerBody' ? body : null),
    readerIsVertical: () => true,
    readerIsDouble: () => false,
    readerPageIndex: (p) => (p && p.pg != null ? p.pg : 0),
    readerSizeTouch: () => { },
    requestAnimationFrame: () => 0,
    READER_VERT_EAGER: 6,
    READER_STRIP_RATIO: 2.5,
    READER_WIDE_RATIO: 1.2,
  }, [SRC, RENDER_SRC]);

  ctx.readerState.pages = [{ local: 'b/1.jpg', pg: 0 }, { local: 'b/2.jpg', pg: 1 }];
  ctx.readerState.total = 2;
  ctx.readerRenderBody();

  assert.equal(imgs.length, 2);
  assert.equal(imgs[0].src, '/api/reader/page?path=b%2F1.jpg&i=0&n=2');
  assert.equal(imgs[1].src, '/api/reader/page?path=b%2F2.jpg&i=1&n=2');
  assert.equal(imgs[0].dataset.pf, '1', '直给的页必须标 pf=1，否则 lazyFill 会再抓一次');
  assert.equal(imgs[1].dataset.pf, '1');
  assert.equal(imgs[0].dataset.defer, undefined, '本地非增强页不该进 defer 通道');
  assert.equal(stats.created, 0);
  assert.equal(stats.fetched, 0);
  assert.equal(ctx.readerByteCache.map.size, 0);

  ctx.readerLazyFill(body);
  assert.equal(stats.fetched, 0, 'readerLazyFill 不得对已直给 URL 的本地页重复取图');
  assert.equal(stats.created, 0);
  assert.equal(imgs[0].src, '/api/reader/page?path=b%2F1.jpg&i=0&n=2');
});
