'use strict';

/* 书卡封面宽度契约：/api/thumb|thumbfile|thumbdir 都吃 ?w=，
   书卡按实际列宽 × dpr 请求（默认 300，大屏/高 DPI 自动升档到 480/560），
   不再整张解码 420px 后放大显示而发糊。 */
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
    escAttr: (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    LIBPURE: { isContainerBook() { return false; } },
    LIB: { books: [], isQueued() { return false; } },
    LIBMERGE: { others() { return []; } },
  };
  if (env && env.mhThumbW !== undefined) sandbox.window.MH_THUMB_W = env.mhThumbW;
  if (env && env.dpr !== undefined) sandbox.window.devicePixelRatio = env.dpr;
  sandbox.window = sandbox.window || {};
  vm.createContext(sandbox);
  vm.runInContext(read('lib-cover.js'), sandbox);
  return sandbox;
}

test('libCoverUrl appends ?w= when supplied and always fit=cover', () => {
  const s = loadCover();
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 42 }), '/api/thumb/42?fit=cover');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 42 }, false, 300), '/api/thumb/42?w=300&fit=cover');
  assert.equal(
    s.libCoverUrl({ archiveFile: true, path: 'F:/a b/c.zip' }, false, 281),
    '/api/thumbfile?path=' + encodeURIComponent('F:/a b/c.zip') + '&w=281&fit=cover');
  assert.equal(
    s.libCoverUrl({ thumbSource: 'arch', path: 'F:/x/y.zip' }, false, 300),
    '/api/thumbfile?path=' + encodeURIComponent('F:/x/y.zip') + '&w=300&fit=cover');
  assert.equal(
    s.libCoverUrl({ path: 'F:/lib/book', localExists: true }, false, 300),
    '/api/thumbdir?path=' + encodeURIComponent('F:/lib/book') + '&w=300&fit=cover');
});

test('libCoverUrl clamps width to server range 48..720 and ignores invalid values', () => {
  const s = loadCover();
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 10), '/api/thumb/7?w=48&fit=cover');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 999), '/api/thumb/7?w=720&fit=cover');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 0), '/api/thumb/7?fit=cover');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, 'abc'), '/api/thumb/7?fit=cover');
  assert.equal(s.libCoverUrl({ thumbSource: 'local', id: 7 }, false, -5), '/api/thumb/7?fit=cover');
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

test('libCoverThumbWidth snaps layout-measured width up to 72..720 buckets with 300 fallback', () => {
  assert.deepEqual(
    Array.from(loadCover().LIB_COVER_W_BUCKETS),
    [72, 96, 120, 144, 180, 240, 300, 360, 420, 480, 560, 640, 720]);
  assert.equal(loadCover({ mhThumbW: 0 }).libCoverThumbWidth(), 300);
  assert.equal(loadCover().libCoverThumbWidth(), 300);
  assert.equal(loadCover({ mhThumbW: 281 }).libCoverThumbWidth(), 300);
  assert.equal(loadCover({ mhThumbW: 90 }).libCoverThumbWidth(), 96);
  assert.equal(loadCover({ mhThumbW: 60 }).libCoverThumbWidth(), 72);
  assert.equal(loadCover({ mhThumbW: 120 }).libCoverThumbWidth(), 120);
  assert.equal(loadCover({ mhThumbW: 500 }).libCoverThumbWidth(), 560);
  assert.equal(loadCover({ mhThumbW: 600 }).libCoverThumbWidth(), 640);
  assert.equal(loadCover({ mhThumbW: 700 }).libCoverThumbWidth(), 720);
  assert.equal(loadCover({ mhThumbW: 900 }).libCoverThumbWidth(), 720);
});

test('libCoverFitWidth 按 css 宽 × DPR 取新档位并夹在 72..720，且小尺寸常量已导出', () => {
  const fit = (cssW, dpr) => loadCover({ dpr }).libCoverFitWidth(cssW);
  assert.equal(fit(100, 1), 120);
  assert.equal(fit(100, 1.5), 180);
  assert.equal(fit(100, 2), 240);
  assert.equal(fit(150, 1), 180);
  assert.equal(fit(150, 1.5), 240);
  assert.equal(fit(150, 2), 300);
  assert.equal(fit(30, 1), 72);
  assert.equal(fit(30, 2), 72);
  assert.equal(fit(5000, 2), 720);
  assert.equal(loadCover().libCoverFitWidth(100), 120);
  assert.equal(loadCover({ dpr: 1 }).libCoverFitWidth(undefined), 72);
  assert.equal(loadCover({ dpr: 1 }).libCoverFitWidth('abc'), 72);
  assert.equal(loadCover({ dpr: 0 }).libCoverFitWidth(100), 120);
  const s = loadCover();
  assert.equal(s.LIB_W_ROW, 96);
  assert.equal(s.LIB_W_CLOUD_ROW, 96);
  assert.equal(s.LIB_W_DLM, 96);
  assert.equal(s.LIB_W_VOLTIP, 120);
  assert.equal(s.LIB_W_RECYCLE, 120);
  for (const n of [s.LIB_W_ROW, s.LIB_W_CLOUD_ROW, s.LIB_W_DLM, s.LIB_W_VOLTIP, s.LIB_W_RECYCLE]) {
    assert.ok(s.LIB_COVER_W_BUCKETS.indexOf(n) >= 0, `${n} 不是档位值`);
  }
});

test('MH_THUMB_W jitter within a few px yields identical thumb URLs (cache hit)', () => {
  const src = read('lib-actions.js');
  const start = src.indexOf('function libMeta(b');
  const end = src.indexOf('function libCopyLine', start);
  assert.ok(start > 0 && end > start, 'libMeta block not found');

  function thumbFor(mhThumbW, b) {
    const s = loadCover({ mhThumbW });
    vm.runInContext(src.slice(start, end), s);
    return s.libMeta(b).thumb;
  }
  const localUrls = [281, 283, 286].map((w) => thumbFor(w, { thumbSource: 'local', id: 42 }));
  assert.deepEqual(localUrls, ['/api/thumb/42?w=300&fit=cover', '/api/thumb/42?w=300&fit=cover', '/api/thumb/42?w=300&fit=cover']);
  const archUrls = [281, 283, 286].map((w) => thumbFor(w, { archiveFile: true, path: 'F:/c.zip' }));
  const expectedArch = '/api/thumbfile?path=' + encodeURIComponent('F:/c.zip') + '&w=300&fit=cover';
  assert.deepEqual(archUrls, [expectedArch, expectedArch, expectedArch]);
});

test('libMeta feeds libCoverThumbWidth into the card thumbnail URL', () => {
  const src = read('lib-actions.js');
  const start = src.indexOf('function libMeta(b');
  const end = src.indexOf('function libCopyLine', start);
  assert.ok(start > 0 && end > start, 'libMeta block not found');

  function loadMeta(mhThumbW) {
    const s = loadCover({ mhThumbW });
    vm.runInContext(src.slice(start, end), s);
    return s;
  }
  const s = loadMeta(281);
  assert.equal(s.libMeta({ thumbSource: 'local', id: 42 }).thumb, '/api/thumb/42?w=300&fit=cover');
  assert.equal(
    s.libMeta({ archiveFile: true, path: 'F:/c.zip' }).thumb,
    '/api/thumbfile?path=' + encodeURIComponent('F:/c.zip') + '&w=300&fit=cover');
  const fallback = loadMeta(0);
  assert.equal(fallback.libMeta({ thumbSource: 'local', id: 5 }).thumb, '/api/thumb/5?w=300&fit=cover');
  // 大屏 / 150% 缩放：自动升到 720 档，避免放大发糊
  const big = loadMeta(900);
  assert.equal(big.libMeta({ thumbSource: 'local', id: 5 }).thumb, '/api/thumb/5?w=720&fit=cover');
  // 可选宽度参数优先于网格宽度（列表行/轮播按位置固定档位）
  assert.equal(s.libMeta({ thumbSource: 'local', id: 9 }, 96).thumb, '/api/thumb/9?w=96&fit=cover');
  assert.equal(
    s.libMeta({ archiveFile: true, path: 'F:/c.zip' }, 120).thumb,
    '/api/thumbfile?path=' + encodeURIComponent('F:/c.zip') + '&w=120&fit=cover');
  assert.equal(big.libMeta({ thumbSource: 'local', id: 6 }, 96).thumb, '/api/thumb/6?w=96&fit=cover');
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
    /* 旧残留 thumbCols=5：已被忽略，全程自动响应式 */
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
  /* 1800px 宽网格自动 9 列（1800/198≈9）→ 列宽 ×2 dpr ≈ 372，不超 560 上限 */
  gridW = 1800;
  ctx.window.devicePixelRatio = 2;
  ctx.applyThumbSize();
  assert.equal(ctx.window.MH_THUMB_W, 372);
  /* 旧非法 3 列不再接受：落回自动模式（>=5 列），按 5 列算列宽 */
  gridW = 1000;
  ctx.PREF.thumbCols = 3;
  ctx.window.devicePixelRatio = 1;
  ctx.applyThumbSize();
  assert.equal(vars['--thumb-cols'], '5');
  assert.equal(ctx.window.MH_THUMB_W, 187);
});

test('coverThumbSrc(u, w)：默认 280，显式 w=320 生效，已有 w= 不重复叠加，统一带 fit=cover', () => {
  const s = loadCover();
  assert.equal(s.coverThumbSrc('/api/thumb/12'), '/api/thumb/12?w=280&fit=cover');
  assert.equal(s.coverThumbSrc('/api/thumb/12', 320), '/api/thumb/12?w=320&fit=cover');
  assert.equal(s.coverThumbSrc('/api/thumbfile?path=x', 320), '/api/thumbfile?path=x&w=320&fit=cover');
  assert.equal(s.coverThumbSrc('/api/thumb/12?w=320', 280), '/api/thumb/12?w=320&fit=cover');
  assert.equal(s.coverThumbSrc('/api/thumb/12?w=180', 320), '/api/thumb/12?w=180&fit=cover');
  assert.equal(s.coverThumbSrc('/api/thumb/12', 0), '/api/thumb/12?w=280&fit=cover');
  assert.equal(s.coverThumbSrc('/api/thumb/12', 'abc'), '/api/thumb/12?w=280&fit=cover');
  assert.equal(s.coverThumbSrc('https://cdn/x.jpg', 320), 'https://cdn/x.jpg');
  assert.equal(s.coverThumbSrc('/api/anime/cover?dir=x&w=320', 320), '/api/anime/cover?dir=x&w=320');
});

test('coverImgHtml 默认属性顺序与书卡/列表行模板逐字符一致', () => {
  const s = loadCover();
  assert.equal(
    s.coverImgHtml('/api/thumb/7', {
      cls: 'skel', width: 300, height: 400, loading: 'lazy', decoding: 'async',
      alt: '', dataAct: 'img',
    }),
    '<img class="skel" width="300" height="400" src="/api/thumb/7?w=280&amp;fit=cover"'
      + ' data-src="/api/thumb/7?w=280&amp;fit=cover"'
      + ' loading="lazy" decoding="async" alt="" data-act="img">');
});

test('coverImgHtml 自定义 order：合集轮播、云端卡/行、继续阅读/观看属性顺序原样保持', () => {
  const s = loadCover();
  assert.equal(
    s.coverImgHtml('/api/thumb/9', {
      cls: 'skel on', width: 300, height: 400, loading: 'lazy', decoding: 'async',
      alt: '', dataAct: 'img',
      order: ['class', 'data-act', 'width', 'height', 'src', 'loading', 'decoding', 'alt'],
    }),
    '<img class="skel on" data-act="img" width="300" height="400" src="/api/thumb/9?w=280&amp;fit=cover"'
      + ' data-src="/api/thumb/9?w=280&amp;fit=cover"'
      + ' loading="lazy" decoding="async" alt="">');
  assert.equal(
    s.coverImgHtml('https://img.test/a.jpg', {
      cls: 'cloudthumb skel', loading: 'lazy', decoding: 'async', alt: '',
      onerror: 'this.parentNode.hidden=true',
      order: ['class', 'loading', 'decoding', 'alt', 'src', 'onerror'],
    }),
    '<img class="cloudthumb skel" loading="lazy" decoding="async" alt=""'
      + ' src="https://img.test/a.jpg" data-src="https://img.test/a.jpg"'
      + ' onerror="this.parentNode.hidden=true">');
  assert.equal(
    s.coverImgHtml('/api/thumb/a1', {
      cls: 'rrcov skel', width: 300, height: 400, w: 320, alt: '',
      loading: 'lazy', decoding: 'async',
      order: ['class', 'width', 'height', 'src', 'alt', 'loading', 'decoding'],
    }),
    '<img class="rrcov skel" width="300" height="400" src="/api/thumb/a1?w=320&amp;fit=cover"'
      + ' data-src="/api/thumb/a1?w=320&amp;fit=cover"'
      + ' alt="" loading="lazy" decoding="async">');
});

test('coverImgHtml 属性值经 escAttr 转义：& / " / \' 不破坏属性边界', () => {
  const s = loadCover();
  assert.equal(
    s.coverImgHtml('/api/thumbfile?path=A%20B&x=1', {
      cls: 'skel', width: 300, height: 400, loading: 'lazy', decoding: 'async',
      alt: '', w: 320,
    }),
    '<img class="skel" width="300" height="400"'
      + ' src="/api/thumbfile?path=A%20B&amp;x=1&amp;w=320&amp;fit=cover"'
      + ' data-src="/api/thumbfile?path=A%20B&amp;x=1&amp;w=320&amp;fit=cover"'
      + ' loading="lazy" decoding="async" alt="">');
  assert.equal(
    s.coverImgHtml('https://cdn/x.jpg?a="1"&b=2', {
      cls: 'skel', loading: 'lazy', decoding: 'async', alt: '',
      onerror: "this.style.display='none'",
      order: ['class', 'loading', 'decoding', 'alt', 'src', 'onerror'],
    }),
    '<img class="skel" loading="lazy" decoding="async" alt=""'
      + ' src="https://cdn/x.jpg?a=&quot;1&quot;&amp;b=2"'
      + ' data-src="https://cdn/x.jpg?a=&quot;1&quot;&amp;b=2"'
      + ' onerror="this.style.display=&#39;none&#39;">');
});

test('rail-resume cardOf/aniCardOf 走 coverImgHtml：卡片结构不变、漫画 w=320 不重复、动画 src 转义', async () => {
  const boxes = {
    railResume: { innerHTML: '', hidden: false, addEventListener() {}, querySelector: () => null },
    aniResume: { innerHTML: '', hidden: false, addEventListener() {}, querySelector: () => null },
  };
  const api = (url) => Promise.resolve(url === '/api/reading/resume'
    ? { items: [{ id: 'a1', title: '书A', page: 5, total: 10 }] }
    : { items: [{ online: false, dir: 'D:/a', path: 'D:/a/1.mkv', name: '番', count: 2, ep: 1, pos: 0, label: '第1集' }] });
  const sandbox = {
    window: {}, document: {
      hidden: false, readyState: 'complete', body: {},
      getElementById: (id) => boxes[id] || null,
      addEventListener() {},
    },
    encodeURIComponent, Number, String, Boolean, Math, Object, Array, JSON, Promise,
    api, esc: (v) => String(v == null ? '' : v),
    escAttr: (v) => String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.dispatchEvent = () => {};
  vm.createContext(sandbox);
  vm.runInContext(read('lib-cover.js'), sandbox);
  vm.runInContext(read('rail-resume.js'), sandbox);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.match(boxes.railResume.innerHTML, /<button class="rrcard" type="button" data-id="a1"/);
  assert.ok(boxes.railResume.innerHTML.includes(
    '<span class="rrpic"><img class="rrcov skel" width="300" height="400"'
    + ' src="/api/thumb/a1?w=120&amp;fit=cover" data-src="/api/thumb/a1?w=120&amp;fit=cover"'
    + ' alt="" loading="lazy" decoding="async">'));
  assert.equal((boxes.railResume.innerHTML.match(/w=120/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');
  assert.ok(boxes.railResume.innerHTML.includes('data-src="/api/thumb/a1?w=120&amp;fit=cover"'));
  assert.ok(boxes.aniResume.innerHTML.includes(
    '<button class="rrcard anircard" type="button" data-key="local:D:/a"'));
  assert.ok(boxes.aniResume.innerHTML.includes(
    '<span class="rrpic"><img class="rrcov skel" width="300" height="400"'
    + ' alt="" loading="eager" decoding="async"'
    + ' src="/api/anime/cover?dir=D%3A%2Fa&amp;path=D%3A%2Fa%2F1.mkv&amp;w=120"'
    + ' data-fbdir="D:/a" onerror="rrCoverError(this)">'));
  assert.ok(boxes.aniResume.innerHTML.includes('data-fbdir="D:/a"'));
  assert.equal(typeof sandbox.rrCoverError, 'function');
});

test('card grid CSS does not skip offscreen cards with content-visibility', () => {
  const css = read('css/05c-controls.css').replace(/\r\n/g, '\n');
  const i = css.indexOf('.thumbcell {\n  display:flex;flex-direction:column;position:relative;');
  assert.ok(i >= 0, '.thumbcell main rule not found');
  const block = css.slice(i, css.indexOf('}', i));
  assert.ok(!/content-visibility\s*:/.test(block), '.thumbcell 不得启 content-visibility 导致离屏判定误伤');
  assert.ok(!/contain-intrinsic-block-size\s*:/.test(block));
  assert.match(block, /display:flex;flex-direction:column;position:relative;/);
});

test('coverPhHtml 统一封面失败占位：线性图标 + 说明 + 重试按钮，cls 可追加语义类', () => {
  const s = loadCover();
  const html = s.coverPhHtml({ title: 'a"b' });
  assert.match(html, /^<div class="mh-coverph"/);
  assert.match(html, /class="mh-coverph-ico"/);
  assert.match(html, /<svg viewBox="0 0 24 24"/);
  assert.match(html, /class="mh-coverph-txt">封面加载不出来</);
  assert.match(html, /class="mh-coverph-retry"/);
  assert.match(html, /title="a&quot;b"/, 'title 经 escAttr 转义');
  assert.match(s.coverPhHtml({ cls: 'imgfail' }), /class="mh-coverph imgfail"/);
});
