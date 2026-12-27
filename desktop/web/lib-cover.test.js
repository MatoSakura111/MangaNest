'use strict';

/* 书卡封面宽度契约：/api/thumb|thumbfile|thumbdir 都吃 ?w=，
   书卡按实际列宽 × dpr 请求（默认 300），不再整张解码 420px。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function loadCover(env) {
  const sandbox = {
    window: {},
    encodeURIComponent,
    Number, String, Boolean, Math, Object,
    LIBPURE: { isContainerBook() { return false; } },
    LIB: { books: [], isQueued() { return false; } },
    LIBMERGE: { others() { return []; } },
  };
  if (env && env.mhThumbW !== undefined) sandbox.window.MH_THUMB_W = env.mhThumbW;
  sandbox.window = sandbox.window || {};
  vm.createContext(sandbox);
  vm.runInContext(read('lib-cover.js'), sandbox);
  return sandbox;
}

test('libCoverUrl only appends ?w= when a width is supplied', () => {
  const s = loadCover();
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 42 }), '/api/thumb/42');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 42 }, false, 300), '/api/thumb/42?w=300');
  assert.equal(
    s.libCoverUrl({ archiveFile: true, path: 'F:/a b/c.zip' }, false, 281),
    '/api/thumbfile?path=' + encodeURIComponent('F:/a b/c.zip') + '&w=281');
  assert.equal(
    s.libCoverUrl({ thumbSource: 'arch', path: 'F:/x/y.zip' }, false, 300),
    '/api/thumbfile?path=' + encodeURIComponent('F:/x/y.zip') + '&w=300');
  assert.equal(
    s.libCoverUrl({ path: 'F:/lib/book', localExists: true }, false, 300),
    '/api/thumbdir?path=' + encodeURIComponent('F:/lib/book') + '&w=300');
});

test('libCoverUrl clamps width to server range 48..420 and ignores invalid values', () => {
  const s = loadCover();
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 10), '/api/thumb/7?w=48');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 999), '/api/thumb/7?w=420');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 0), '/api/thumb/7');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 'abc'), '/api/thumb/7');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, -5), '/api/thumb/7');
});

test('cloud / pack / prebaked cover branches are not modified by width', () => {
  const s = loadCover();
  assert.equal(
    s.libCoverUrl({ thumbSource: 'cloud', thumb: 'https://cdn/x.jpg' }, false, 300),
    'https://cdn/x.jpg');
  assert.equal(
    s.libCoverUrl({ thumbSource: 'pack', id: 9, store: 'main' }, true, 300),
    '/api/cloud/thumb?store=main&id=9');
  assert.equal(
    s.libCoverUrl({ cover: '/prebaked/covers/a.jpg' }, true, 300),
    '/prebaked/covers/a.jpg');
  assert.equal(s.libCoverUrl({ localExists: false, path: 'F:/gone' }, false, 300), '');
});

test('libCoverThumbWidth snaps layout-measured width up to 180/240/300/360/420 buckets with 300 fallback', () => {
  assert.equal(loadCover({ mhThumbW: 0 }).libCoverThumbWidth(), 300);
  assert.equal(loadCover().libCoverThumbWidth(), 300);
  assert.equal(loadCover({ mhThumbW: 281 }).libCoverThumbWidth(), 300);
  assert.equal(loadCover({ mhThumbW: 90 }).libCoverThumbWidth(), 180);
  assert.equal(loadCover({ mhThumbW: 900 }).libCoverThumbWidth(), 420);
});

test('MH_THUMB_W jitter within a few px yields identical thumb URLs (cache hit)', () => {
  const src = read('lib-actions.js');
  const start = src.indexOf('function libMeta(b)');
  const end = src.indexOf('function libCopyLine', start);
  assert.ok(start > 0 && end > start, 'libMeta block not found');

  function thumbFor(mhThumbW, b) {
    const s = loadCover({ mhThumbW });
    vm.runInContext(src.slice(start, end), s);
    return s.libMeta(b).thumb;
  }
  const localUrls = [281, 283, 286].map((w) => thumbFor(w, { thumbSource: 'local', id: 42 }));
  assert.deepEqual(localUrls, ['/api/thumb/42?w=300', '/api/thumb/42?w=300', '/api/thumb/42?w=300']);
  const archUrls = [281, 283, 286].map((w) => thumbFor(w, { archiveFile: true, path: 'F:/c.zip' }));
  const expectedArch = '/api/thumbfile?path=' + encodeURIComponent('F:/c.zip') + '&w=300';
  assert.deepEqual(archUrls, [expectedArch, expectedArch, expectedArch]);
});

test('libMeta feeds libCoverThumbWidth into the card thumbnail URL', () => {
  const src = read('lib-actions.js');
  const start = src.indexOf('function libMeta(b)');
  const end = src.indexOf('function libCopyLine', start);
  assert.ok(start > 0 && end > start, 'libMeta block not found');

  function loadMeta(mhThumbW) {
    const s = loadCover({ mhThumbW });
    vm.runInContext(src.slice(start, end), s);
    return s;
  }
  const s = loadMeta(281);
  assert.equal(s.libMeta({ thumbSource: 'local', id: 42 }).thumb, '/api/thumb/42?w=300');
  assert.equal(
    s.libMeta({ archiveFile: true, path: 'F:/c.zip' }).thumb,
    '/api/thumbfile?path=' + encodeURIComponent('F:/c.zip') + '&w=300');
  const fallback = loadMeta(0);
  assert.equal(fallback.libMeta({ thumbSource: 'local', id: 5 }).thumb, '/api/thumb/5?w=300');
});

test('applyThumbSize records MH_THUMB_W from column width x dpr', () => {
  const src = read('core/layout.js');
  const start = src.indexOf('var THUMB_COL_IDEAL_W');
  const end = src.indexOf('(function initThumbCols()');
  let gridW = 1000;
  const vars = {};
  const grid = {
    get clientWidth() { return gridW; },
    style: { setProperty() {}, removeProperty() {} },
  };
  const ctx = vm.createContext({
    PREF: { thumbCols: 5 },
    document: {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, removeProperty: (k) => { delete vars[k]; } } },
      querySelectorAll: () => [grid],
      querySelector: () => null,
    },
    window: { innerWidth: 1263, devicePixelRatio: 1.5 },
  });
  vm.runInContext(src.slice(start, end), ctx);
  ctx.applyThumbSize();
  assert.equal(ctx.window.MH_THUMB_W, 281);
  /* 手动 5 列在超宽网格大屏上也不会超服务端上限 420 */
  gridW = 1800;
  ctx.window.devicePixelRatio = 2;
  ctx.applyThumbSize();
  assert.equal(ctx.window.MH_THUMB_W, 420);
  /* 旧非法 3 列不再接受：落回自动模式（>=5 列），按 5 列算列宽 */
  gridW = 1000;
  ctx.PREF.thumbCols = 3;
  ctx.window.devicePixelRatio = 1;
  ctx.applyThumbSize();
  assert.equal(vars['--thumb-cols'], '5');
  assert.equal(ctx.window.MH_THUMB_W, 187);
});

test('card grid CSS keeps offscreen cards skipped with an intrinsic height estimate', () => {
  const css = read('css/05c-controls.css').replace(/\r\n/g, '\n');
  const i = css.indexOf('.thumbcell {\n  display:flex;flex-direction:column;position:relative;');
  assert.ok(i >= 0, '.thumbcell main rule not found');
  const block = css.slice(i, css.indexOf('}', i));
  assert.match(block, /content-visibility\s*:\s*auto/);
  assert.match(block, /contain-intrinsic-block-size\s*:\s*auto\s+330px/);
});
