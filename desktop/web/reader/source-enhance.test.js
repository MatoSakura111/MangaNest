'use strict';

/* 纯 Node（无 DOM）测试 source.js 的画质增强缓存契约：
   - readerCacheKey(p, enhOverride) 开/关返回不同 key，override 优先于全局开关；
   - readerByteLoad 在途请求用「发起那一刻的开关快照」算 key、决定是否增强：
     途中翻转全局开关不会把增强图写进原图桶（或反之）；
   - readerByteSweep 优先淘汰旧开关后缀、不匹配当前 key 的缓存项。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, 'source.js'), 'utf8');

function makeCtx(opts) {
  opts = opts || {};
  let urlSeq = 0;
  const stats = { enhanced: 0, revoked: [] };
  const ctx = {
    console, Promise, Map, Blob, Uint8Array, Date, Math, JSON, Object, Array,
    String, Number, Error, encodeURIComponent, setTimeout, clearTimeout,
    URL: {
      createObjectURL: () => 'blob:test/' + (++urlSeq),
      revokeObjectURL: (u) => { stats.revoked.push(u); },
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
  const page = { local: 'book/p2.jpg' };
  ctx.readerState.pages = [page];
  let release;
  ctx.readerFetchPageBlob = () => new Promise((res) => { release = res; });

  const p1 = ctx.readerByteLoad(page);   // 发起：开关=关 → key 不带后缀、不增强
  ctx.readerPref.enhance = true;          // 途中开增强
  release(new Blob([new Uint8Array(16)], { type: 'image/jpeg' }));
  const url = await p1;

  const base = 'L:book/p2.jpg';
  assert.equal(ctx.stats.enhanced, 0, 'must not enhance a request started with enhance OFF');
  assert.equal(ctx.readerByteCache.map.has(base), true, 'result must be stored under base key');
  assert.equal(ctx.readerByteCache.map.has(base + '|enh1'), false, 'enhanced bucket must stay clean');
  assert.equal(url, ctx.readerByteCache.map.get(base));
});

test('readerByteLoad: toggling enhance OFF mid-flight still writes enhanced result into |enh1 bucket', async () => {
  const ctx = makeCtx({ enhance: true });
  const page = { local: 'book/p3.jpg' };
  ctx.readerState.pages = [page];
  let release;
  ctx.readerFetchPageBlob = () => new Promise((res) => { release = res; });

  const p1 = ctx.readerByteLoad(page);   // 发起：开关=开 → key 带 |enh1、要增强
  ctx.readerPref.enhance = false;         // 途中关增强
  release(new Blob([new Uint8Array(16)], { type: 'image/jpeg' }));
  const url = await p1;

  const base = 'L:book/p3.jpg';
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
