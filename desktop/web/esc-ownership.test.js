'use strict';

/* ROOT-ESC 行为回归（真加载 anime-onsrc.js / anime-detail.js / finder/search.js / anime-finder.js）：
   Esc/返回层级所有权唯一：嵌入在线面板不压全局 Esc 层，宿主页面是唯一返回层所有者。
   1) 在线详情 + 停靠播放器：返回先退播放器保留左页/在线面板，再返回才关详情；Esc 栈只有宿主一层；
   2) 搜索页嵌入在线面板：Esc/返回走 host._onsrcQuit→back() 只退面板一层，不残留 Esc 层；
   3) 独立 onsrcPicker 仍保留自己的 Esc 层，按 Esc 关闭自身；
   4) 本地详情返回回归保持。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const ONSRC_SRC = read('anime-onsrc.js');
const DETAIL_SRC = read('anime-detail.js');
const SEARCH_SRC = read('finder/search.js');
const FINDER_SRC = read('anime-finder.js');

function mockEl(tag, cls, attrs) {
  const set = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
  let html = '';
  const el = {
    tagName: tag || 'div', hidden: false, textContent: '', contentEditable: '',
    style: {}, _attrs: {}, _classSet: set, children: [], parentNode: null, isConnected: true,
    value: '', disabled: false,
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v == null ? '' : v); if (!html) this.children.length = 0; },
    get className() { return Array.from(set).join(' '); },
    set className(v) { set.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => set.add(c)); },
    classList: {
      add(...c) { c.forEach((x) => set.add(x)); },
      remove(...c) { c.forEach((x) => set.delete(x)); },
      toggle(c, on) { const has = set.has(c); const want = (on === undefined) ? !has : !!on; if (want) set.add(c); else set.delete(c); return want; },
      contains(c) { return set.has(c); },
    },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    removeAttribute(k) { delete this._attrs[k]; },
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { c.parentNode = this; this.children.push(c); c.isConnected = true; return c; },
    insertBefore(c, ref) {
      c.parentNode = this; c.isConnected = true;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i >= 0) this.children.splice(i, 0, c); else this.children.unshift(c);
      return c;
    },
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
    focus() {}, click() {}, blur() {}, scrollIntoView() {}, dispatchEvent() { return true; },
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

/* ---------------- 真 anime-onsrc.js（子模块用可控 stub，escPush 真记录） ---------------- */
function loadOnsrc() {
  const escEntries = [];
  const runCalls = [];
  const postCalls = [];
  const body = mockEl('body');
  const document = {
    body, getElementById: () => null, createElement: (t) => mockEl(t),
    addEventListener() {}, removeEventListener() {},
  };
  const sandbox = {
    window: null, document, console,
    Promise, Object, Array, String, Number, Math, JSON, Date,
    isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    setTimeout() { return 0; }, clearTimeout() {},
  };
  sandbox.window = sandbox;
  sandbox.MH_ONSRC_DOM = () => ({
    onsrcDom: () => ({ wrap: mockEl('div', 'anosrcp') }),
    onsrcHoist() {}, onsrcSkeleton() {}, onsrcTweenScroll() {},
    onsrcScrollToHost() {}, srcLabelOf: () => '源', removeLocalAnime: () => Promise.resolve(),
  });
  sandbox.MH_ONSRC_PROBE = () => ({});
  sandbox.MH_ONSRC_PLAY = () => ({});
  sandbox.MH_ONSRC_KEEP = () => ({});
  sandbox.MH_ONSRC_RUN = () => ({
    onsrcRun(ui, o, close) {
      let done = false;
      const quit = function () { if (done) return; done = true; close(); };
      runCalls.push({ ui, o, close, quit });
      return quit;
    },
  });
  vm.createContext(sandbox);
  vm.runInContext(ONSRC_SRC, sandbox, { filename: 'anime-onsrc.js' });
  const mod = sandbox.window.MHANIME_ONSRC({
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    api: () => Promise.resolve({ ok: true }),
    post: (url, bodyObj) => {
      postCalls.push({ url, body: bodyObj });
      return Promise.resolve({ ok: true, sid: 'sid-1', title: bodyObj.q, source: 'src1' });
    },
    toast: () => {},
    MHMOTION: {
      leave(el, cb) { if (cb) cb(); if (el && el.parentNode) el.parentNode.removeChild(el); },
    },
    escPush: (fn, opts) => {
      const entry = { fn, opts };
      escEntries.push(entry);
      return function () { const i = escEntries.indexOf(entry); if (i >= 0) escEntries.splice(i, 1); };
    },
    reloadList() {},
  });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return { mod, sandbox, body, escEntries, runCalls, postCalls, flush };
}

/* ---------------- 详情卡假 DOM（同 detail-back-stacked.test.js 口径） ---------------- */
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

function loadDetail(onsrcMod) {
  const built = [];
  const timers = [];
  const intervals = [];
  const listeners = { window: {}, document: {} };
  const escEntries = [];
  const onsrcCalls = [];
  const player = { open: true, host: null, escapeCalls: 0, closeCalls: 0, cardClosedCalls: 0 };
  let tid = 1;
  function addL(box, type, fn) { (box[type] || (box[type] = new Set())).add(fn); }
  function remL(box, type, fn) { if (box[type]) box[type].delete(fn); }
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
  sandbox.MHPEEK = { attach: () => function () {}, syncTog() {}, wireDefaultBtn() {} };
  sandbox.MHUNDO = { push() {} };
  sandbox.MHPLAYER = {
    isOpen: () => player.open,
    isDockedIn: (el) => !!(player.open && el === player.host),
    escape: () => { player.escapeCalls++; player.open = false; },
    close: () => { player.closeCalls++; player.open = false; },
    cardClosed: () => { player.cardClosedCalls++; },
    dockTo: () => false,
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
        return {
          bindFill() {}, fetchAired() { return Promise.resolve(); },
          paintAirBadge() {}, liveTick() {}, dispose() {},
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
      return function () { const i = escEntries.indexOf(entry); if (i >= 0) escEntries.splice(i, 1); };
    },
    epHtml: () => '', pendLine: () => '', scoreBadge: () => '', dayStr: () => '',
    fillMissing() {}, openSite() {}, openFinder() {}, reveal() {}, play() {},
    load() {}, wireBrush() {}, SITES: [],
    onsrcByName: (name, host, back, opts) => {
      onsrcCalls.push({ name, host, opts: opts || {} });
      if (!onsrcMod || !host) return Promise.resolve(false);
      const quit = onsrcMod.onsrcEmbed(host, { sid: 'sid-1', title: name, keepable: true, compact: true }, back);
      return Promise.resolve(!!quit);
    },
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
  return {
    DETAIL, sandbox, STATE, built, escEntries, onsrcCalls, player, body, flush,
    pageEscFor(wrap) {
      return escEntries.filter((e) => e.opts && e.opts.page && e.opts.el === wrap).pop();
    },
  };
}

function localSeries() {
  return {
    dir: 'D:\\Anime\\A', name: '本地番', sid: '9001', online: false,
    count: 1, eps: [{ e: 1, path: 'D:\\Anime\\A\\e1.mkv' }],
  };
}

test('1) 在线详情 + 停靠播放器：Esc 栈只有宿主详情一层；返回先退播放器保留左页/在线面板，再返回才关详情', async () => {
  const on = loadOnsrc();
  const h = loadDetail(on.mod);
  h.DETAIL.openDetail({ name: '在线番', sid: 'sid-1', source: 'src1', online: true, eps: [], count: 0 });
  await h.flush();
  const wrap = h.built[0].wrap;
  const host = wrap.querySelector('[data-osh]');
  assert.ok(host, '在线面板宿主已建立');
  assert.equal(typeof host._onsrcQuit, 'function', '嵌入面板把唯一退出入口挂给 host');
  assert.equal(h.onsrcCalls.length, 1);
  assert.equal(h.onsrcCalls[0].opts.onEsc, undefined, '详情不再传 onEsc 补丁参数');
  assert.equal(h.escEntries.length, 1, '嵌入在线面板不额外压全局 Esc 层，只有详情宿主一层');
  assert.equal(on.escEntries.length, 0, 'onsrcEmbed 自身未调用 escPush');

  h.player.open = true;
  h.player.host = wrap;
  const pageEsc = h.pageEscFor(wrap);
  assert.ok(pageEsc && typeof pageEsc.fn === 'function');

  pageEsc.fn();
  assert.equal(h.player.escapeCalls, 1, '第一次返回只退停靠播放器');
  assert.equal(h.player.closeCalls, 0, '不关闭播放器宿主详情');
  assert.equal(h.player.cardClosedCalls, 0, '不摘左页卡片');
  assert.ok(wrap.parentNode, '详情左页仍在');
  assert.equal(typeof host._onsrcQuit, 'function', '在线面板仍在，退出入口保留');
  assert.ok(host.contains(host.children[0]), '在线面板内容仍在宿主内');
  assert.equal(h.STATE.close !== null, true, '详情仍是当前页');
  assert.equal(h.escEntries.length, 1, 'Esc 栈无重复层');

  pageEsc.fn();
  assert.equal(wrap.parentNode, null, '第二次返回才关闭详情');
  assert.equal(h.STATE.close, null, '详情已收口');
  assert.equal(host._onsrcQuit, null, '在线面板 quit 已清理 host');
  assert.equal(h.escEntries.length, 0, 'Esc 栈无残留监听');
});

test('2) 搜索页嵌入在线面板：Esc/返回走 host._onsrcQuit→back() 只退面板一层，不残留 Esc 层', async () => {
  const on = loadOnsrc();
  const S = {
    TOPIC: 'home', AFMODE: 'os', SEARCH_Q: '', HAS_RESULT: false, RES_Q: '',
    BACKFROM: null, OS_QUIET: 0, OS_GEN: 0, PREV_TOPIC: null, TOPIC_STASH: null,
    VIEW: { mode: 'home', mod: '' }, rows: [],
  };
  const input = mockEl('input');
  const listEl = mockEl('div'); const filtersEl = mockEl('div'); const worksEl = mockEl('div');
  const errBox = mockEl('div'); const afsubEl = mockEl('div'); const pageBar = mockEl('div');
  const osBtn = mockEl('button'); const goBtn = mockEl('button');
  const wrap = mockEl('div', 'modal anifinder page');
  const mbody = mockEl('div', 'mbody');
  wrap.appendChild(mbody);
  let homeShow = 0;
  const C = {
    S, esc: (s) => String(s), escAttr: (s) => String(s),
    api: () => Promise.resolve({ ok: true }), post: () => Promise.resolve({ ok: true }),
    toast: { clear() {} }, input, goBtn,
    listEl, filtersEl, cntEl: mockEl('span'), errBox, afsubEl, worksEl, pageBar,
    modesEl: null, osBtn, sels: {},
    wrap, siteBox: null, backHomeBtn: null,
    onsrcByName: (q, host, back, opts) => {
      onsrcOpts.push(opts || {});
      const quit = on.mod.onsrcEmbed(host, { sid: 'sid-1', title: q, keepable: true }, back);
      return Promise.resolve(!!quit);
    },
    results: { render() {}, showResultShell() {}, paintResults() {}, gotoPage() {}, setWork() {}, setFilter() {} },
    topic: { say() {}, stashTopicView() {}, afPageIn() {}, restoreTopicView() { return true; } },
    home: { showHome() { homeShow++; }, dispose() {}, repaint() {}, restoreTopicView() { return true; } },
    setLast() {}, afHeadForResult() {},
    suggest: { hide() {}, suppress() {} },
  };
  const onsrcOpts = [];
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    setTimeout() { return 0; }, clearTimeout() {}, dotsHtml() { return ''; },
    document: {
      body: { classList: { contains() { return false; } } },
      createElement: (t) => mockEl(t),
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SEARCH_SRC, sandbox, { filename: 'search.js' });
  const mod = sandbox.window.MHFINDER_SEARCH(C);
  mod.bindEvents();
  mod.startSearch('测试番', 'os');
  await on.flush();

  const host = wrap.querySelector('[data-osh]');
  assert.ok(host, '搜索页建立了在线面板宿主');
  assert.equal(typeof host._onsrcQuit, 'function', '在线面板 quit 挂到 host');
  assert.equal(onsrcOpts.length, 1);
  assert.equal(onsrcOpts[0].onEsc, undefined, '搜索页不再传 onEsc 补丁回调');
  assert.equal(on.escEntries.length, 0, '嵌入面板没有额外 Esc 层');
  assert.equal(typeof S.BACKFROM, 'function', '搜索页自己的 back 已登记');

  host._onsrcQuit();
  assert.equal(host._onsrcQuit, null, 'quit 清理 host 退出入口');
  assert.equal(host.parentNode, null, '在线面板宿主已摘除');
  assert.equal(S.BACKFROM, null, '搜索页 back 已收口');
  assert.equal(on.escEntries.length, 0, '不残留 Esc 层');
});

test('3) 搜索页宿主 onBack/stepBack：按 Esc 优先走 host._onsrcQuit 只退在线面板一层，不关搜索页', () => {
  const calls = { quit: 0, escEntries: [] };
  const body = mockEl('body');
  const document = {
    body,
    createElement(t) {
      const el = mockEl(t);
      /* anime-finder.js 从 innerHTML 串里查节点：测试只关心外壳，统一给可挂监听的占位元素。 */
      el.querySelector = () => {
        const g = mockEl('div');
        g.querySelectorAll = () => [];
        return g;
      };
      return el;
    },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    getElementById() { return null; },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date,
    document, setTimeout() { return 0; }, clearTimeout() {},
    MHPLAYER: { isOpen: () => false },
    MHUNDO: { push() {} }, ANIM: { floatIn() {} },
    ICON: { svg() { return ''; } },
    MHEPLIST: { closePop() {} },
    MHPEEK: { attach() { return function () {}; }, syncTog() {}, toggle() {} },
  };
  sandbox.window = sandbox;
  sandbox.window.MHFINDER_HOME = () => ({
    mount() {
      return {
        showHome() {}, dispose() {}, toggleQuarters() {}, showGroup() {},
        modData() { return { items: [], tip: '' }; }, retryTopic() {},
        modOf() { return { title: '' }; }, repaint() {}, restoreTopicView() { return true; },
        addEventListener() {},
      };
    },
  });
  sandbox.window.MHFINDER_TOPIC = () => ({ showSeason() {}, showGroup() {} });
  sandbox.window.MHFINDER_RESULTS = () => ({});
  sandbox.window.MHFINDER_SEARCH = () => ({ bindEvents() {}, startSearch() {}, osTearDown() {}, setMode() {} });
  sandbox.window.MHFINDER_SUGGEST = () => ({ bind() {} });
  vm.createContext(sandbox);
  vm.runInContext(FINDER_SRC, sandbox, { filename: 'anime-finder.js' });
  const ctx = {
    esc: (s) => String(s), escAttr: (s) => String(s),
    api: () => Promise.resolve({ ok: true }), post: () => Promise.resolve({ ok: true }),
    toast() {}, MHMOTION: { leave(el, cb) { if (cb) cb(); } },
    escPush: (fn, opts) => {
      const e = { fn, opts };
      calls.escEntries.push(e);
      return function () { const i = calls.escEntries.indexOf(e); if (i >= 0) calls.escEntries.splice(i, 1); };
    },
    SITES: [], openTorrentPick() {}, openSite() {}, copyText() {}, onsrcByName() {}, setLast() {},
  };
  sandbox.window.MHANIME_FINDER(ctx).openFinder('');
  const wrap = body.children.find((c) => c.classList.contains('anifinder'));
  assert.ok(wrap, '搜索页已挂载');
  assert.equal(calls.escEntries.length, 1, '搜索页只压自己一层 Esc');
  const host = mockEl('div', 'anosrchost', { 'data-osh': '1' });
  host._onsrcQuit = () => { calls.quit++; host._onsrcQuit = null; };
  const origQS = wrap.querySelector.bind(wrap);
  wrap.querySelector = (sel) => (String(sel).indexOf('[data-osh]') >= 0 ? host : origQS(sel));

  calls.escEntries[0].fn();
  assert.equal(calls.quit, 1, 'Esc 走 host._onsrcQuit 退出在线面板一层');
  assert.ok(wrap.parentNode, '搜索页本身仍保留');
  assert.equal(calls.escEntries.length, 1, '宿主 Esc 层仍在，无重复层');
});

test('4) 独立 onsrcPicker 仍保留自己的 Esc 层，按 Esc 关闭自身', async () => {
  const on = loadOnsrc();
  await on.mod.onsrcByName('独立番', null, null, {});
  await on.flush();
  assert.equal(on.escEntries.length, 1, '独立弹层压入自己的 Esc 层');
  assert.equal(on.runCalls.length, 1, 'onsrcRun 已启动');
  assert.equal(on.body.children.length, 1, '独立弹层挂到 body');
  const wrap = on.body.children[0];
  on.escEntries[0].fn();
  assert.equal(on.escEntries.length, 0, '按 Esc 后弹掉自身 Esc 层，无残留');
  assert.equal(wrap.parentNode, null, '独立弹层 DOM 已移除');
});

test('5) 本地详情返回回归：无播放器时返回直接关闭详情并退栈', () => {
  const h = loadDetail(null);
  h.player.open = false;
  h.DETAIL.openDetail(localSeries());
  const wrap = h.built[0].wrap;
  const pageEsc = h.pageEscFor(wrap);
  assert.ok(pageEsc);
  assert.equal(h.escEntries.length, 1);
  pageEsc.fn();
  assert.equal(wrap.parentNode, null, '本地详情返回关闭自身');
  assert.equal(h.STATE.close, null);
  assert.equal(h.escEntries.length, 0, 'Esc 栈无残留');
});
