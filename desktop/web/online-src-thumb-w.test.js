'use strict';

/* 在线源封面缩略宽度 ?w=：幂等拼接纯函数 + 封面/历史/收藏渲染真调用。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function loadOnlineFns() {
  const src = read('online-src.js');
  const start = src.indexOf('function refererOf');
  const end = src.indexOf('/* 界面渲染', start);
  assert.ok(start > 0 && end > start, 'online-src.js cover functions not found');
  const sandbox = {
    S: { cur: 'src1', inst: null },
    Promise, encodeURIComponent, JSON, Object, String, Number, Math, isFinite,
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end), sandbox);
  return sandbox;
}

test('onlineImgThumbUrl idempotently adds or replaces w only on /api/online_img', () => {
  const s = loadOnlineFns();
  assert.equal(
    s.onlineImgThumbUrl('/api/online_img?u=abc&t=1', 240),
    '/api/online_img?u=abc&t=1&w=240');
  assert.equal(s.onlineImgThumbUrl('/api/online_img', 240), '/api/online_img?w=240');
  assert.equal(
    s.onlineImgThumbUrl('/api/online_img?u=abc&w=999&t=1', 160),
    '/api/online_img?u=abc&t=1&w=160');
  assert.equal(
    s.onlineImgThumbUrl('/api/online_img?u=abc&t=1&w=240', 240),
    '/api/online_img?u=abc&t=1&w=240');
  assert.equal(
    s.onlineImgThumbUrl('https://cdn.example.com/api/online_img?u=abc', 240),
    'https://cdn.example.com/api/online_img?u=abc');
  assert.equal(s.onlineImgThumbUrl('/prebaked/covers/a.jpg', 240), '/prebaked/covers/a.jpg');
  assert.equal(s.onlineImgThumbUrl('', 240), '');
  assert.equal(
    s.onlineImgThumbUrl('/api/online_img?u=abc', 10),
    '/api/online_img?u=abc&w=48');
  assert.equal(
    s.onlineImgThumbUrl('/api/online_img?u=abc', 999),
    '/api/online_img?u=abc&w=480');
});

test('coverUrlFor adds default w=240 and accepts explicit width', async () => {
  const s = loadOnlineFns();
  const inst = {
    comic: {
      onThumbnailLoad(raw) { return Promise.resolve({ url: raw, headers: { Referer: 'https://site/' } }); },
    },
  };
  const comic = { id: 'c1', cover: 'https://img.example/a.jpg' };
  const dflt = await s.coverUrlFor(inst, comic, 'c1');
  assert.match(dflt, /^\/api\/online_img\?u=/);
  assert.match(dflt, /&t=1&w=240$/);
  const small = await s.coverUrlFor(inst, comic, 'c1', 160);
  assert.match(small, /&t=1&w=160$/);
});

function loadHome() {
  const s = loadOnlineFns();
  const sandbox = {
    window: {
      ONLINE_UTILS: { esc0: (x) => String(x == null ? '' : x) },
      safeImgUrl: (() => { const sb = {}; sb.window = sb; vm.createContext(sb); const s = read('core.js'); vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb); return sb.window.safeImgUrl; })(),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('online-src/home.js'), sandbox);
  const O = {
    onlineImgThumbUrl: s.onlineImgThumbUrl,
    S: { covers: {} },
    favHas: () => false,
    histList: () => [{ s: 'src1', id: 'c1', title: '书', cover: '/api/online_img?u=x&t=1', page: 0, total: 3 }],
    curSourceOf: () => ({ name: '源' }),
    iconSvg: () => '',
  };
  return sandbox.window.MHONLINE_HOME(O);
}

test('home card cover and history cover render with w=240 / w=160', () => {
  const home = loadHome();
  const card = home.cardHtml({ id: 'c1', title: '书', __cover: '/api/online_img?u=x&t=1' });
  assert.match(card, /\/api\/online_img\?u=x&t=1&w=240/);
  const hist = home.histHtml();
  assert.match(hist, /\/api\/online_img\?u=x&t=1&w=160/);
  assert.match(hist, /loading="lazy" decoding="async"/);
});

function loadFav() {
  const s = loadOnlineFns();
  const list = [{ s: 'src1', id: 'c1', title: '书', cover: '/api/online_img?u=x&t=1', sub: '' }];
  const sandbox = {
    window: {
      ONLINE_UTILS: { esc0: (x) => String(x == null ? '' : x), flatChapters: () => [] },
      safeImgUrl: (() => { const sb = {}; sb.window = sb; vm.createContext(sb); const s = read('core.js'); vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb); return sb.window.safeImgUrl; })(),
      ONLINE_FAV: () => ({
        all: () => list, pull: () => {}, save: () => {}, key: (sk, id) => sk + ':' + id,
        has: () => false, count: () => 1, list: () => list, saveCover: () => {},
        inst: () => null, refreshCover: () => {}, fixAll: () => {},
        toggle: () => {}, check: () => {},
      }),
    },
    api: () => {}, post: () => {}, toast: () => {},
    document: { addEventListener() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(read('online-src/fav.js'), sandbox);
  const O = {
    onlineImgThumbUrl: s.onlineImgThumbUrl,
    S: { favSel: {}, favAllSources: false },
    curSourceOf: () => ({ name: '源' }),
  };
  return sandbox.window.MHONLINE_FAV(O);
}

test('fav grid cover renders with w=240 and lazy/async attrs', () => {
  const fav = loadFav();
  const html = fav.favHtml();
  assert.match(html, /\/api\/online_img\?u=x&t=1&w=240/);
  assert.match(html, /loading="lazy" decoding="async"/);
});

test('online-src.js exposes onlineImgThumbUrl on shared O context', () => {
  const src = read('online-src.js');
  assert.match(src, /onlineImgThumbUrl:\s*onlineImgThumbUrl/);
});
