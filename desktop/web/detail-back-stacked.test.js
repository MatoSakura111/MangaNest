'use strict';

/* 回归：stacked 详情 + 停靠播放器按返回只退一层；左页关闭/撤回状态干净；
   autoLocal + resumeStart 正确起播并同步队列。真实 anime-detail.js + 轻 DOM/stub。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DETAIL_SRC = fs.readFileSync(path.join(__dirname, 'anime-detail.js'), 'utf8');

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
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; c.isConnected = false; return c; },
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
  const head = sel.replace(/\[[^\]]+\]/g, '');
  const classes = head.match(/\.([\w-]+)/g) || [];
  for (const c of classes) if (!el._classSet.has(c.slice(1))) return false;
  const attrs = sel.match(/\[[^\]]+\]/g) || [];
  for (const a of attrs) {
    const inner = a.slice(1, -1);
    const eq = inner.indexOf('=');
    if (eq < 0) { if (el._attrs[inner] == null) return false; }
    else {
      const k = inner.slice(0, eq).trim();
      const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '').replace(/\\(.)/g, '$1');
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
  const haveEps = (s.eps || []).map((x) => x && x.e).filter((n) => Number.isInteger(n) && n > 0);
  return { wrap, first: (s.eps && s.eps[0]) ? s.eps[0].path : '', covSrc: '', haveEps, missing: [] };
}

function loadDetail() {
  const built = [];
  const timers = [];
  const intervals = [];
  const listeners = { window: {}, document: {} };
  const counters = { fillCreated: 0, fillDisposed: 0, selectDestroyed: 0, escReleased: 0, peekAttach: 0, peekUnbind: 0 };
  const escEntries = [];
  const plays = [];
  const syncQueues = [];
  const undoEntries = [];
  const player = {
    open: true, host: null, cardClosed: false,
    escapeCalls: 0, closeCalls: 0, cardClosedCalls: 0, dockToCalls: [],
  };
  let tid = 1;
  function addL(box, type, fn) { (box[type] || (box[type] = new Set())).add(fn); }
  function remL(box, type, fn) { if (box[type]) box[type].delete(fn); }
  function countL(box, type) { return box[type] ? box[type].size : 0; }

  const body = mockEl('body');
  const document = {
    hidden: false, body, documentElement: mockEl('html'),
    createElement: (t) => mockEl(t),
    getElementById: () => null, querySelector: () => null,
    addEventListener: (t, fn) => addL(listeners.document, t, fn),
    removeEventListener: (t, fn) => remL(listeners.document, t, fn),
  };

  const sandbox = {
    window: null, document, console,
    String, Number, Math, Object, Array, JSON, Date, Promise, Map, Set, Image: function () {},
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
  sandbox.MHUNDO = { push: (o) => { undoEntries.push(o); } };
  sandbox.MHPLAYER = {
    isOpen: () => player.open,
    isDockedIn: (el) => !!(player.open && el === player.host),
    escape: () => { player.escapeCalls++; player.open = false; },
    close: () => { player.closeCalls++; player.open = false; },
    cardClosed: () => { player.cardClosedCalls++; player.cardClosed = true; },
    dockTo: (el, opts) => {
      player.dockToCalls.push({ el, opts });
      if (!player.open || !el) return false;
      player.host = el;
      player.cardClosed = false;
      return true;
    },
    watchLayout() {},
  };

  const STATE = { close: null, dir: '' };
  sandbox.MHANIME_DETAIL_TAGPICK = function () { return { openTagPick() {} }; };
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
          paintLocalEps() {
            K.epList.children.length = 0;
            (K.s.eps || []).forEach((ep, i) => {
              if (!ep || !ep.path) return;
              const row = mockEl('div', 'eprow', { 'data-path': ep.path });
              K.epList.appendChild(row);
            });
          },
          setSelMode() {},
          syncQueue(row) { syncQueues.push(row && row.getAttribute('data-path')); },
          ensureRow() { return null; },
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
    fillMissing() {}, openSite() {}, openFinder() {}, reveal() {},
    play: (...args) => { plays.push(args); },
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
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    DETAIL, sandbox, STATE, built, timers, intervals, listeners, counters,
    escEntries, plays, syncQueues, undoEntries, player, body,
    countL, flush,
    pageEscFor(wrap) {
      return escEntries.filter((e) => e.opts && e.opts.page && e.opts.el === wrap).pop();
    },
    dispatchDoc: (type) => {
      const set = listeners.document[type];
      if (!set) return;
      for (const fn of Array.from(set)) { try { fn({}); } catch (e) { /* ignore */ } }
    },
  };
}

function localSeries(eps) {
  return {
    dir: 'D:\\Anime\\A', name: '本地番 第一季', sid: '9001', online: false,
    count: (eps || []).length,
    eps: eps || [{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }],
  };
}

test('stacked 详情 + 停靠播放器：返回先退播放器一层，不关左页/不回 below；再返回才退详情', () => {
  const h = loadDetail();
  const below = mockEl('div', 'modal tagpick page');
  h.body.appendChild(below);
  h.DETAIL.openDetail(localSeries(), { keepPrev: true, below });
  const wrap = h.built[0].wrap;
  assert.ok(wrap.parentNode, 'stacked 详情已挂载');
  assert.equal(h.player.host, wrap, '打开即停靠到详情左页');

  const pageEsc = h.pageEscFor(wrap);
  assert.ok(pageEsc && typeof pageEsc.fn === 'function', 'stacked 详情也压入 page Esc 栈');
  const dockBefore = h.player.dockToCalls.length;

  pageEsc.fn();
  assert.equal(h.player.escapeCalls, 1, '第一次返回只退播放器');
  assert.equal(h.player.closeCalls, 0, '不得直接关闭播放器宿主卡');
  assert.equal(h.player.cardClosedCalls, 0, '不得走只关左页分支');
  assert.equal(h.player.dockToCalls.length, dockBefore, '不得 dockTo below 回退更前一层');
  assert.ok(wrap.parentNode, '详情左页仍在');
  assert.ok(wrap.querySelector('.modalbox'), '卡片仍在');
  assert.equal(h.STATE.close !== null, true, '详情仍是当前页');
  assert.ok(below.parentNode, '下层标签页仍在');

  pageEsc.fn();
  assert.equal(wrap.parentNode, null, '第二次返回才关闭详情并回 below');
  assert.ok(below.parentNode, '下层标签页保留');
  assert.equal(h.STATE.close, null);
});

test('非 stacked 详情 + 停靠播放器：返回行为与 stacked 一致，只退一层', () => {
  const h = loadDetail();
  h.DETAIL.openDetail(localSeries());
  const wrap = h.built[0].wrap;
  h.player.host = wrap;
  const pageEsc = h.pageEscFor(wrap);
  assert.ok(pageEsc);
  pageEsc.fn();
  assert.equal(h.player.escapeCalls, 1);
  assert.equal(h.player.closeCalls, 0);
  assert.ok(wrap.parentNode, '详情页保留');
  pageEsc.fn();
  assert.equal(wrap.parentNode, null, '再返回关闭详情');
});

test('stacked 详情停靠态关闭只关左页（不 dockTo below），restoreDetail 后状态干净', () => {
  const h = loadDetail();
  const below = mockEl('div', 'modal tagpick page');
  h.body.appendChild(below);
  h.DETAIL.openDetail(localSeries(), { keepPrev: true, below });
  const wrap = h.built[0].wrap;
  const closeFn = h.STATE.close;
  const dockBefore = h.player.dockToCalls.length;
  assert.ok(closeFn);

  closeFn(true);
  assert.equal(h.player.cardClosedCalls, 1, '只关左页通知播放器');
  assert.equal(h.player.cardClosed, true);
  assert.equal(h.player.closeCalls, 0, '播放器继续播');
  assert.equal(h.player.dockToCalls.length, dockBefore, '不得 dockTo below');
  assert.equal(wrap.querySelector('.modalbox'), null, '左页卡片已摘');
  assert.ok(wrap.parentNode, '播放器宿主壳保留');
  assert.ok(below.parentNode);
  assert.equal(h.STATE.close, null, '左页关闭后 S.close 摘除');
  assert.equal(h.counters.fillDisposed, 1);
  assert.equal(h.intervals.length, 0);
  assert.equal(h.escEntries.length, 0, '左页关闭后 Esc 栈已退');
  assert.ok(h.undoEntries.length === 1 && typeof h.undoEntries[0].undo === 'function', '左页关闭写入 MHUNDO');

  h.undoEntries[0].undo();
  assert.ok(wrap.querySelector('.modalbox'), '撤回后卡片重新挂回');
  assert.equal(h.STATE.close, closeFn, '撤回后 S.close 恢复');
  assert.equal(h.STATE.cardClosed, false, '撤回后 S.cardClosed 重置');
  assert.equal(h.player.cardClosed, false, '播放器卡片关闭态重置');
  assert.equal(h.counters.fillCreated, 2, '撤回后重建 fill');
  assert.equal(h.intervals.length, 1, '撤回后恢复 live interval');
  assert.equal(h.countL(h.listeners.window, 'mh:anime-progress'), 1, '撤回后重挂进度监听');
  assert.ok(h.pageEscFor(wrap), '撤回后重新压入 page Esc 栈');

  h.player.open = false;
  h.player.host = null;
  closeFn();
  assert.equal(wrap.parentNode, null, '播放器关闭后再关详情正常摘除');
  assert.equal(h.counters.fillDisposed, 2, 'teardown 幂等不重复 dispose');
  assert.doesNotThrow(() => closeFn(), '重复 close 安全');
  assert.equal(h.counters.fillDisposed, 2);
});

test('autoLocal + resumeStart：定位目标集行建队并把进度传给 play', () => {
  const h = loadDetail();
  const s = localSeries([
    { e: 1, path: 'D:\\Anime\\A\\e1.mkv' },
    { e: 2, path: 'D:\\Anime\\A\\e2.mkv' },
    { e: 3, path: 'D:\\Anime\\A\\e3.mkv' },
  ]);
  h.DETAIL.openDetail(s, {
    autoLocal: 'D:\\Anime\\A\\e2.mkv', resumeEp: 2, resumeStart: 42,
  });
  assert.equal(h.plays.length, 1, '自动本地播放触发一次');
  const args = h.plays[0];
  assert.equal(args[0], 'D:\\Anime\\A\\e2.mkv', '播放目标集路径');
  assert.ok(args[1], '传入目标集行');
  assert.equal(args[1].getAttribute('data-path'), 'D:\\Anime\\A\\e2.mkv', '不是固定第一行');
  assert.equal(args[2], 42, 'resumeStart 透传给 play');
  assert.deepEqual(h.syncQueues, ['D:\\Anime\\A\\e2.mkv'], '队列同步定位到目标集行');
});

test('autoLocal 找不到目标行时安全降级：仍按路径与进度起播且不抛错', () => {
  const h = loadDetail();
  const s = localSeries([
    { e: 1, path: 'D:\\Anime\\A\\e1.mkv' },
    { e: 2, path: 'D:\\Anime\\A\\e2.mkv' },
  ]);
  assert.doesNotThrow(() => {
    h.DETAIL.openDetail(s, { autoLocal: 'D:\\Anime\\A\\missing.mkv', resumeStart: 7 });
  });
  assert.equal(h.plays.length, 1);
  assert.equal(h.plays[0][0], 'D:\\Anime\\A\\missing.mkv');
  assert.equal(h.plays[0][1], null);
  assert.equal(h.plays[0][2], 7);
  assert.equal(h.syncQueues.length, 0, '无匹配行不建错队列');
});
