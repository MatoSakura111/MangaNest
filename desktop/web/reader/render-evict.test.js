'use strict';

/* 条漫位图驻留窗口化（READEREVICT）行为测试：
   卸 src 释放解码位图 / 锁高、保护条件、三条恢复路径、过期回调丢弃。
   用 vm 沙箱跑 render.js 里的**真函数**，不靠 src.includes。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');

function styleObj() {
  const vars = {};
  return {
    aspectRatio: '',
    minHeight: '',
    setProperty(k, v) { vars[k] = String(v); },
    getPropertyValue(k) { return vars[k] || ''; },
    removeProperty(k) { delete vars[k]; },
  };
}

function cl() {
  const set = new Set();
  return {
    add(...c) { c.forEach((x) => set.add(x)); },
    remove(...c) { c.forEach((x) => set.delete(x)); },
    contains(c) { return set.has(c); },
  };
}

function collect(root, sel) {
  const m = /^([a-z]*)(?:\.([\w-]+))?$/i.exec(sel) || [];
  const tag = (m[1] || '').toUpperCase();
  const cls = m[2] || '';
  const out = [];
  (function walk(n) {
    (n.children || []).forEach((c) => {
      if ((!tag || c.tagName === tag) && (!cls || c.classList.contains(cls))) out.push(c);
      walk(c);
    });
  })(root);
  return out;
}

function el(tag) {
  const e = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [],
    dataset: {},
    _attrs: {},
    _on: {},
    parentNode: null,
    clientHeight: 0,
    naturalWidth: 0,
    naturalHeight: 0,
    _h: 0,
    style: styleObj(),
    classList: cl(),
    addEventListener(t, fn) { (e._on[t] = e._on[t] || []).push(fn); },
    fire(t) { (e._on[t] || []).forEach((fn) => fn.call(e)); },
    appendChild(c) { c.parentNode = e; e.children.push(c); return c; },
    setAttribute(k, v) { e._attrs[k] = String(v); },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(e._attrs, k) ? e._attrs[k] : null;
    },
    removeAttribute(k) { delete e._attrs[k]; },
    getBoundingClientRect() { return { top: 0, height: e._h }; },
    querySelectorAll(sel) { return collect(e, sel); },
  };
  Object.defineProperty(e, 'innerHTML', {
    get() { return ''; },
    set(v) { if (v === '') e.children.length = 0; },
  });
  Object.defineProperty(e, 'src', {
    get() { return e._attrs.src || ''; },
    set(v) { e._attrs.src = String(v); },
  });
  return e;
}

function sandbox(opts) {
  const o = opts || {};
  const ios = [];
  const calls = { revoke: 0, byteLoad: 0, fetch: 0 };
  const state = o.state || { pages: [], cur: 0, zoom: 1, sizes: {}, bookId: 'b', loading: false };
  const cache = o.cache || { map: new Map(), hits: 0, order: [], sizes: new Map(), inflight: new Map() };
  const body = el('div');
  body.id = 'readerBody';
  body.clientHeight = o.vh || 1000;

  class FakeIO {
    constructor(cb, o2) {
      this.cb = cb; this.opts = o2; this.observed = []; this.disconnected = false;
      ios.push(this);
    }
    observe(t) { if (this.observed.indexOf(t) < 0) this.observed.push(t); }
    unobserve(t) { this.observed = this.observed.filter((x) => x !== t); }
    disconnect() { this.disconnected = true; this.observed = []; }
  }

  const ctx = {
    console, Date, Math, Promise, Number, String, Object, Array, JSON, Set, Map,
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame(fn) { fn(0); return 0; },
    window: {},
    document: { createElement: (t) => el(t), body: el('body'), getElementById: () => null },
    IntersectionObserver: FakeIO,
    URL: { revokeObjectURL() { calls.revoke++; } },
    fetch: () => { calls.fetch++; return Promise.resolve({ ok: true, blob: () => Promise.resolve(null) }); },
    readerState: state,
    readerByteCache: cache,
    readerCacheKey: (p) => (p && p.ck ? 'K:' + p.ck : ''),
    readerPageKey: (p) => (p && p.ck ? 'K:' + p.ck : ''),
    readerByteLoad: (p) => {
      calls.byteLoad++;
      return (o.byteLoad || (() => Promise.resolve('blob:new')))(p);
    },
    readerSrcOrig: (p) => (p && p.local ? '/api/reader/page?path=' + encodeURIComponent(p.local) : ''),
    readerSrc: (p) => {
      if (!p) return '';
      if (p.ck) {
        const hit = cache.map.get('K:' + p.ck);
        if (hit) return hit;
      }
      return p.local ? '/api/reader/page?path=' + encodeURIComponent(p.local) : '';
    },
    readerEnhanceOn: () => false,
    readerPageDeferred: (p) => !!(p && (p.arch || typeof p.resolve === 'function')),
    readerEl: (id) => (id === 'readerBody' ? body : null),
    readerIsVertical: () => true,
    readerIsDouble: () => false,
    readerUpdateNav() {},
    readerInvalidateFrame() {},
    readerSizeTouch() {},
    readerTrackFill() {},
    readerTrackPlace() {},
    readerScrollToCur() {},
    readerBuildSpreads() {},
    readerSpreadsDirty: false,
    READER_STRIP_RATIO: 3,
    READER_WIDE_RATIO: 1.2,
    readerSpreads: null,
    readerScreenOf: (i) => i,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'render.js' });
  return { ctx, body, ios, calls, state, cache, evictIO: () => ios[ios.length - 1] };
}

function pageImg(body, idx, extra) {
  const im = el('img');
  im.className = 'rpage';
  im.classList.add('rpage');
  im.dataset.idx = String(idx);
  body.appendChild(im);
  if (extra) Object.keys(extra).forEach((k) => { im[k] = extra[k]; });
  return im;
}

test('readerLazyFill 建卸载观察器，rootMargin 为上下各 5 屏', () => {
  const s = sandbox({ vh: 1000, state: { pages: [{ ck: 'a' }], cur: 0, zoom: 1, sizes: {} } });
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = 'blob:1';
  s.ctx.readerLazyFill(s.body);
  const io = s.evictIO();
  assert.ok(io, 'evict observer should exist');
  assert.equal(io.opts.root, s.body);
  assert.equal(io.opts.rootMargin, '5000px 0px 5000px 0px');
  assert.equal(io.observed.length, 1, '本地直给页也要被观察');
});

test('readerLazyStop 同时断开喂图与卸载两个观察器', () => {
  const s = sandbox({ state: { pages: [{ ck: 'a' }], cur: 0, zoom: 1, sizes: {} } });
  const im = pageImg(s.body, 0);
  im.dataset.defer = '1';
  im.dataset.pf = '1';
  s.ctx.readerLazyFill(s.body);
  assert.equal(s.ios.length, 2, 'lazy + evict');
  s.ctx.readerLazyStop();
  assert.ok(s.ios.every((io) => io.disconnected === true));
});

test('readerRenderBody 重建 DOM（切非条漫）前也停掉两个观察器', () => {
  const s = sandbox({ state: { pages: [{ ck: 'a' }], cur: 0, zoom: 1, sizes: {} } });
  const im = pageImg(s.body, 0);
  im.dataset.defer = '1';
  s.ctx.readerLazyFill(s.body);
  assert.equal(s.ios.length, 2);
  s.state.pages.length = 0;
  s.ctx.readerRenderBody();
  assert.ok(s.ios.every((io) => io.disconnected === true));
});

test('离开缓冲区 → 摘 src 释放位图、锁高、blob 缓存与 URL 都不动', () => {
  const state = { pages: [{ ck: 'a', w: 800, h: 1200 }], cur: 99, zoom: 1, sizes: {} };
  const s = sandbox({ state });
  s.cache.map.set('K:a', 'blob:1');
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = 'blob:1';
  im._h = 1500;
  s.ctx.readerLazyFill(s.body);
  s.evictIO().cb([{ target: im, isIntersecting: false }]);
  assert.equal(im.getAttribute('src'), null, 'src 必须被摘掉');
  assert.equal(im.dataset.pf, '2');
  assert.ok(im.classList.contains('revicted'));
  assert.equal(im.style.aspectRatio, '800 / 1200');
  assert.equal(im.style.getPropertyValue('--eh'), '1500');
  assert.equal(s.calls.revoke, 0, '绝不 revokeObjectURL');
  assert.equal(s.cache.map.get('K:a'), 'blob:1', 'blob 缓存必须留着');
  /* 缩放 2 时 --eh 存的是未缩放基准高：1500/2 = 750（CSS 再乘 --rzoom 才是实时高） */
  state.zoom = 2;
  const im2 = pageImg(s.body, 1);
  im2.dataset.pf = '1';
  im2.naturalWidth = 800;
  im2.naturalHeight = 1200;
  im2.src = 'blob:1';
  im2._h = 1500;
  s.ctx.readerEvictDrop(im2, s.body);
  assert.equal(im2.style.getPropertyValue('--eh'), '750');
});

test('保护条件：当前页 / 未解码 / rfail / 冷却期内 一律不卸', () => {
  const state = { pages: [{ ck: 'a' }, { ck: 'b' }, { ck: 'c' }, { ck: 'd' }], cur: 0, zoom: 1, sizes: {} };
  const s = sandbox({ state });
  const mk = (idx, mut) => {
    const im = pageImg(s.body, idx);
    im.dataset.pf = '1';
    im.naturalWidth = 800;
    im.naturalHeight = 1200;
    im.src = 'blob:1';
    im._h = 1500;
    if (mut) mut(im);
    return im;
  };
  const cur = mk(0);                                  /* idx === readerState.cur */
  const zero = mk(1, (i) => { i.naturalWidth = 0; });  /* 还没解码成功 */
  const fail = mk(2, (i) => i.classList.add('rfail'));
  const cool = mk(3, (i) => { i._rRestoreAt = Date.now() - 1000; });  /* 刚恢复 1 秒 */
  [cur, zero, fail, cool].forEach((im) => s.ctx.readerEvictDrop(im, s.body));
  [cur, zero, fail, cool].forEach((im) => {
    assert.equal(im.dataset.pf, '1', 'still loaded');
    assert.ok(im.getAttribute('src'), 'src kept');
    assert.equal(im.classList.contains('revicted'), false);
  });
});

test('恢复：blob 仍在缓存 → 同步赋回、0 次重新取', () => {
  const state = { pages: [{ ck: 'a' }], cur: 99, zoom: 1, sizes: {} };
  const s = sandbox({ state });
  s.cache.map.set('K:a', 'blob:1');
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = 'blob:1';
  im._h = 1500;
  s.ctx.readerLazyFill(s.body);
  const io = s.evictIO();
  io.cb([{ target: im, isIntersecting: false }]);
  const before = s.calls.byteLoad;
  io.cb([{ target: im, isIntersecting: true }]);
  assert.equal(im.src, 'blob:1', '同步恢复原 blob');
  assert.equal(im.dataset.pf, '1');
  assert.equal(s.calls.byteLoad - before, 0, 'blob 还在就不该重新取');
  assert.equal(s.calls.fetch, 0);
});

test('恢复：blob 被 LRU 淘汰 → 走 readerByteLoad，resolve 后赋新 src', async () => {
  let resolveFn = null;
  const state = { pages: [{ ck: 'a' }], cur: 99, zoom: 1, sizes: {} };
  const s = sandbox({
    state,
    byteLoad: () => new Promise((res) => { resolveFn = res; }),
  });
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = 'blob:old';
  im._h = 1500;
  s.ctx.readerEvictDrop(im, s.body);
  s.ctx.readerEvictRestore(im);        /* 缓存里没有 K:a → 重新取 */
  assert.equal(s.calls.byteLoad, 1);
  resolveFn('blob:new');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(im.src, 'blob:new');
  assert.equal(im.dataset.pf, '1');
});

test('恢复：等了半天回来时页又被卸掉了 → 过期回调丢弃，不塞 src', async () => {
  let resolveFn = null;
  const state = { pages: [{ ck: 'a' }], cur: 99, zoom: 1, sizes: {} };
  const s = sandbox({
    state,
    byteLoad: () => new Promise((res) => { resolveFn = res; }),
  });
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = 'blob:old';
  im._h = 1500;
  s.ctx.readerEvictDrop(im, s.body);
  s.ctx.readerEvictRestore(im);
  im.dataset.pf = '2';                  /* 又离开了缓冲区 */
  im.removeAttribute('src');
  resolveFn('blob:new');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(im.getAttribute('src'), null, '过期回调必须丢弃');
  assert.equal(im.src, '');
});

test('恢复：本地直给 URL 页 → 同步赋回原 URL，0 次重新取', () => {
  const state = { pages: [{ local: 'a/b.jpg' }], cur: 99, zoom: 1, sizes: {} };
  const s = sandbox({ state });
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = '/api/reader/page?path=a%2Fb.jpg';
  im._h = 1500;
  s.ctx.readerEvictDrop(im, s.body);
  assert.equal(im.getAttribute('src'), null);
  s.ctx.readerEvictRestore(im);
  assert.equal(im.src, '/api/reader/page?path=a%2Fb.jpg');
  assert.equal(im.dataset.pf, '1');
  assert.equal(s.calls.byteLoad, 0);
  assert.equal(s.calls.fetch, 0);
});

test('恢复完成后 load 回调撤销锁高（revicted / --eh 清掉）', () => {
  const state = { pages: [{ ck: 'a' }], cur: 99, zoom: 1, sizes: {} };
  const s = sandbox({ state });
  s.cache.map.set('K:a', 'blob:1');
  const im = pageImg(s.body, 0);
  im.dataset.pf = '1';
  im.naturalWidth = 800;
  im.naturalHeight = 1200;
  im.src = 'blob:1';
  im._h = 1500;
  s.ctx.readerTrackSize(im, state.pages[0]);
  im.classList.remove('rpending');   /* 真机上 load 后撤掉骨架，这里手动对齐 */
  s.ctx.readerEvictDrop(im, s.body);
  assert.ok(im.classList.contains('revicted'));
  im.fire('load');
  assert.equal(im.classList.contains('revicted'), false);
  assert.equal(im.style.getPropertyValue('--eh'), '');
});
