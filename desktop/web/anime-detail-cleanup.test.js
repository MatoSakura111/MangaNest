'use strict';

/* FIX-MEM-WEB 行为回归（真加载 anime-detail.js + 迷你 DOM；CARD/SELECT/FILL/TAGPICK 用可控 stub）：
   1) 停靠态只关左页（leftClosed 早退分支）：监听解绑、定时器清空、peek/fill 收尾，
      不依赖 mh-player-gone 就完成清理；撤回可重新挂回并恢复监听/定时器；
   2) 正常 close：监听/定时器/peek/fill 全清，重复 close 安全；
   3) PREWARM_AT / PREWARM_COVER_SEEN 超上限后集合大小受限且不抛错，淘汰最旧、命中语义不变。 */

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
    insertBefore(c) { c.parentNode = this; this.children.unshift(c); c.isConnected = true; return c; },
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
  dlrightbody.appendChild(fillbox); dlrightbody.appendChild(epList); dlrightbody.appendChild(andgo);
  dlleft.appendChild(factsTog); mbody.appendChild(dlleft); mbody.appendChild(dlright);
  dlright.appendChild(andetseg); dlright.appendChild(dlrightbody);
  modalbox.appendChild(mbody); wrap.appendChild(modalbox);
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
    .filter((n, i, a) => a.indexOf(n) === i).sort((a, b) => a - b);
  const maxEp = Math.max.apply(null, haveEps.concat([0]));
  const missing = [];
  for (let e = 1; e <= maxEp; e++) if (haveEps.indexOf(e) < 0) missing.push(e);
  return { wrap, first: (s.eps && s.eps[0]) ? s.eps[0].path : '', covSrc: '', haveEps, missing };
}

/* ---------------- 装载详情模块 ---------------- */
function loadDetail() {
  const built = [];
  const timers = [];
  const intervals = [];
  const listeners = { window: {}, document: {} };
  const createdMaps = [];
  const createdSets = [];
  const images = [];
  const counters = { fillCreated: 0, fillDisposed: 0, selectDestroyed: 0, escReleased: 0, peekAttach: 0, peekUnbind: 0 };
  let tid = 1;
  let fakeNow = 1700000000000;
  const FakeDate = function (v) { return v === undefined ? new Date(fakeNow) : new Date(v); };
  FakeDate.now = () => fakeNow;
  FakeDate.parse = Date.parse; FakeDate.UTC = Date.UTC;

  class TrackedMap extends Map {
    constructor(...a) { super(...a); createdMaps.push(this); }
  }
  class TrackedSet extends Set {
    constructor(...a) { super(...a); createdSets.push(this); }
  }
  function FakeImage() { this.src = ''; images.push(this); }

  function addL(box, type, fn) { (box[type] || (box[type] = new Set())).add(fn); }
  function remL(box, type, fn) { if (box[type]) box[type].delete(fn); }
  function countL(box, type) { return box[type] ? box[type].size : 0; }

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
    window: null, document, console,
    String, Number, Math, Object, Array, JSON, Date: FakeDate, Promise,
    Map: TrackedMap, Set: TrackedSet, Image: FakeImage,
    encodeURIComponent, decodeURIComponent, isFinite, Infinity, parseInt, parseFloat,
    setTimeout: (fn, ms) => { const id = tid++; timers.push({ id, fn, ms: ms || 0 }); return id; },
    clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    setInterval: (fn, ms) => { const id = tid++; intervals.push({ id, fn, ms }); return id; },
    clearInterval: (id) => { const i = intervals.findIndex((t) => t.id === id); if (i >= 0) intervals.splice(i, 1); },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    api: (p) => {
      p = String(p);
      if (p.indexOf('/api/anime/detail-bundle') === 0) return Promise.resolve({ ok: false });
      if (p.indexOf('/api/anime/aired') === 0) return Promise.resolve({ ok: true, missing: [] });
      if (p.indexOf('/api/anime/dl/list') === 0) return Promise.resolve({ ok: true, items: [] });
      if (p.indexOf('/api/anime/list') === 0) return Promise.resolve({ series: [] });
      return Promise.resolve({ ok: true });
    },
    post: () => Promise.resolve({ ok: true }),
    toast: () => {},
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (t, fn) => addL(listeners.window, t, fn);
  sandbox.window.removeEventListener = (t, fn) => remL(listeners.window, t, fn);
  sandbox.MHPEEK = {
    attach: () => { counters.peekAttach++; return function () { counters.peekUnbind++; }; },
    syncTog() {}, wireDefaultBtn() {},
  };

  const STATE = { close: null, dir: '' };
  const escEntries = [];
  sandbox.MHANIME_DETAIL_TAGPICK = function () { return { openTagPick() {} }; };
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
          destroyList() { counters.selectDestroyed++; },
          releaseEsc() { counters.escReleased++; },
        };
      },
    };
  };
  sandbox.MHANIME_DETAIL_FILL = function () {
    return {
      create: function () {
        counters.fillCreated++;
        return {
          bindFill() {}, fetchAired() { return Promise.resolve(); },
          paintAirBadge() {}, liveTick() {},
          dispose() { counters.fillDisposed++; },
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
    MHMOTION: { enter() {}, showMenu() {}, hideMenu() {}, leave(el, cb) { if (cb) cb(); if (el && el.parentNode) el.parentNode.removeChild(el); } },
    escPush: (fn, opts) => {
      const entry = { fn, opts };
      escEntries.push(entry);
      return function () { const i = escEntries.indexOf(entry); if (i >= 0) escEntries.splice(i, 1); };
    },
    epHtml: () => '', pendLine: () => '', scoreBadge: () => '', dayStr: () => '',
    fillMissing() {}, openSite() {}, openFinder() {}, reveal() {}, play() {},
    load() {}, wireBrush() {}, SITES: [],
    onsrcByName: () => new Promise(function () {}),
    onsrcTweenScroll() {}, onsrcSkeleton() {}, onsrcScrollToHost() {},
    onsrcSrcLabel: () => '在线源', removeLocalAnime: () => Promise.resolve(),
    completionInfo: () => ({ done: false, reason: '' }),
    toggleSeriesFinished: () => Promise.resolve(),
    seriesWatchInfo: () => null,
    state: STATE,
    data: () => ({ series: [] }), setData() {}, render() {},
  };
  const DETAIL = sandbox.window.MHANIME_DETAIL(ctx);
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
    DETAIL, sandbox, STATE, built, timers, intervals, listeners, createdMaps, createdSets, images, counters, escEntries,
    countL, flush, runTimers,
    dispatchDoc: (type) => {
      const set = listeners.document[type];
      if (!set) return;
      for (const fn of Array.from(set)) { try { fn({}); } catch (e) { /* ignore */ } }
    },
  };
}

function localSeries(over) {
  return Object.assign({
    dir: 'D:\\Anime\\A', name: '本地番 第一季', sid: '9001', online: false,
    count: 1, eps: [{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }],
  }, over || {});
}

test('1) 停靠态只关左页（leftClosed 早退）：监听/定时器/peek/fill 当场收尾，不依赖 mh-player-gone', () => {
  const h = loadDetail();
  let playerOpen = true;
  let cardClosed = 0, playerClose = 0, wrap = null;
  h.sandbox.MHPLAYER = {
    isOpen: () => playerOpen,
    isDockedIn: (el) => playerOpen && el === wrap,
    cardClosed: () => { cardClosed++; },
    close: () => { playerClose++; playerOpen = false; },
    watchLayout() {}, dockTo: () => true, escape() {},
  };
  h.DETAIL.openDetail(localSeries());
  wrap = h.built[0].wrap;
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 1);
  assert.equal(h.countL(h.listeners.window, 'mh:anime-finished'), 1);
  assert.equal(h.countL(h.listeners.document, 'mh-player-gone'), 1);
  assert.equal(h.intervals.length, 1, '打开详情创建 live interval');
  const detailGoneFn = Array.from(h.listeners.document['mh-player-gone'])[0];
  const closeFn = h.STATE.close;

  closeFn();
  assert.equal(cardClosed, 1, '停靠态只关左页：通知播放器卡片已收');
  assert.equal(playerClose, 0, '播放器仍继续播，不关闭');
  assert.equal(h.counters.fillDisposed, 1, 'fill 已 dispose');
  assert.equal(h.counters.selectDestroyed, 1, 'select 列表已销毁');
  assert.equal(h.counters.peekUnbind, 1, 'peek 已解绑');
  assert.equal(h.intervals.length, 0, 'live interval 已清');
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 0, 'progress 监听已解绑');
  assert.equal(h.countL(h.listeners.window, 'mh:anime-finished'), 0, 'finished 监听已解绑');
  const goneSet = h.listeners.document['mh-player-gone'] || new Set();
  assert.equal(goneSet.has(detailGoneFn), false, '详情重闭包 mh-player-gone 监听已解绑');
  assert.equal(goneSet.size, 1, '只留一个轻量宿主壳清理监听');
  assert.equal(h.STATE.close, null, 'S.close 已摘除');

  // 播放器真正关闭：轻量监听摘掉宿主壳并自注销
  playerOpen = false;
  h.dispatchDoc('mh-player-gone');
  assert.equal(wrap.parentNode, null, '播放器关闭后宿主壳整层摘除');
  assert.equal(h.countL(h.listeners.document, 'mh-player-gone'), 0, '宿主壳清理监听已自注销');
  assert.doesNotThrow(() => closeFn(), 'leftClosed 后重复 close 安全不抛错');
});

test('2) leftClosed 撤回可恢复：重新挂回卡片、重建 fill、重挂监听与定时器，之后正常 close 全清', () => {
  const h = loadDetail();
  let playerOpen = true, wrap = null;
  const reopenCalls = [];
  h.sandbox.MHPLAYER = {
    isOpen: () => playerOpen,
    isDockedIn: (el) => playerOpen && el === wrap,
    cardClosed() {}, close() { playerOpen = false; }, watchLayout() {},
    reopenCard: (el, peek) => { reopenCalls.push({ el, peek }); return true; },
    dockTo: () => { throw new Error('有 reopenCard 时不应退回 dockTo'); },
    escape() {},
  };
  let undoEntry = null;
  h.sandbox.MHUNDO = { push: (o) => { undoEntry = o; } };
  h.DETAIL.openDetail(localSeries());
  wrap = h.built[0].wrap;
  const closeFn = h.STATE.close;
  closeFn(true);
  assert.ok(undoEntry && typeof undoEntry.undo === 'function', '关左页按钮触发 MHUNDO');
  undoEntry.undo();
  assert.equal(h.STATE.close, closeFn, '撤回后 S.close 恢复');
  assert.ok(wrap.querySelector('.modalbox'), '卡片盒重新挂回');
  assert.equal(h.counters.fillCreated, 2, '撤回后重建 fill');
  assert.equal(h.intervals.length, 1, '撤回后重启 live interval');
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 1, '撤回后重挂 progress 监听');
  assert.equal(h.counters.peekAttach, 2, '撤回后重挂 peek');
  assert.equal(h.STATE.cardClosed, false, '撤回后 S.cardClosed 复位');
  assert.equal(reopenCalls.length, 1, '撤回走 MHPLAYER.reopenCard 恢复同宿主停靠态');
  assert.equal(reopenCalls[0].el, wrap, 'reopenCard 传入当前 wrap');
  assert.equal(reopenCalls[0].peek, false, 'peek 状态按 wrap 当前 pd-peek 传入');

  playerOpen = false;
  closeFn();
  assert.equal(h.intervals.length, 0);
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 0);
  assert.equal(h.countL(h.listeners.document, 'mh-player-gone'), 0);
  assert.equal(h.counters.fillDisposed, 2, '新 fill 也被 dispose');
  assert.equal(wrap.parentNode, null, '正常 close 摘除整张详情');
  assert.doesNotThrow(() => closeFn(), '重复 close 安全');
  assert.equal(h.counters.fillDisposed, 2, '重复 close 不重复 dispose（teardown 幂等）');
});

test('3) 正常 close：监听/定时器/peek/fill/select 全清，重复 close 安全', () => {
  const h = loadDetail();
  h.DETAIL.openDetail(localSeries());
  const wrap = h.built[0].wrap;
  const closeFn = h.STATE.close;
  assert.equal(h.intervals.length, 1);
  assert.equal(h.countL(h.listeners.document, 'mh-player-gone'), 1);
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 1);
  closeFn();
  assert.equal(h.intervals.length, 0);
  assert.equal(h.countL(h.listeners.document, 'mh-player-gone'), 0);
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 0);
  assert.equal(h.countL(h.listeners.window, 'mh:anime-finished'), 0);
  assert.equal(h.counters.fillDisposed, 1);
  assert.equal(h.counters.peekUnbind, 1);
  assert.equal(h.counters.selectDestroyed, 1);
  assert.equal(h.counters.escReleased, 1);
  assert.equal(h.escEntries.length, 0);
  assert.equal(wrap.parentNode, null);
  assert.doesNotThrow(() => closeFn());
  assert.equal(h.counters.fillDisposed, 1, '重复 close 幂等');
});

test('4) 预热缓存加帽：PREWARM_AT / PREWARM_COVER_SEEN 超上限后大小受限、淘汰最旧且不抛错', async () => {
  const h = loadDetail();
  const N = 280;
  const cards = [];
  for (let i = 0; i < N; i++) {
    cards.push({
      dir: 'D:\\Anime\\P' + i, name: '预热番' + i, sid: 'p' + i,
      online: true, cover: 'https://example.test/cover-' + i + '.jpg',
      eps: [], count: 0, bgmEps: 1, bgmAired: 1,
    });
  }
  assert.doesNotThrow(() => {
    for (const s of cards) h.DETAIL.prewarm(s, 'idle');
  });
  await h.flush();
  await h.runTimers(900);

  const mapMax = Math.max(0, ...h.createdMaps.map((m) => m.size));
  const setMax = Math.max(0, ...h.createdSets.map((s) => s.size));
  assert.ok(mapMax <= 256, 'Map 集合最大不超过 256（实际 ' + mapMax + '）');
  assert.ok(setMax <= 256, 'Set 集合最大不超过 256（实际 ' + setMax + '）');
  assert.ok(h.createdMaps.some((m) => m.size === 256), 'PREWARM_AT 达到上限 256 后淘汰最旧而非无限增长');
  assert.ok(h.createdSets.some((s) => s.size === 256), 'PREWARM_COVER_SEEN 达到上限 256 后淘汰最旧');
  assert.equal(h.images.length, N, '每张唯一封面各预加载一次');

  // 最旧卡已被淘汰：再次 prewarm 会重新预加载封面；最新卡仍命中 5min 去重
  const imgBefore = h.images.length;
  h.DETAIL.prewarm(cards[0], 'idle');
  await h.flush();
  await h.runTimers(20);
  assert.equal(h.images.length, imgBefore + 1, '最旧记录被淘汰后重新预热生效');
  const imgAfterOld = h.images.length;
  h.DETAIL.prewarm(cards[N - 1], 'idle');
  await h.flush();
  await h.runTimers(20);
  assert.equal(h.images.length, imgAfterOld, '最近记录仍命中 5min 去重（命中语义不变）');
  assert.ok(Math.max(0, ...h.createdMaps.map((m) => m.size)) <= 256, '再次预热后 Map 仍受限');
  assert.ok(Math.max(0, ...h.createdSets.map((s) => s.size)) <= 256, '再次预热后 Set 仍受限');
});
