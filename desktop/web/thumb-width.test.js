'use strict';

/* 封面请求宽度档位契约：书库 640/720 档 + layout clamp 720 + 动画网格卡片按 DPR 升档（≤560）。
   纯函数/静态契约，无定时器、无墙钟。 */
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
  vm.createContext(sandbox);
  vm.runInContext(read('lib-cover.js'), sandbox);
  return sandbox;
}

function loadAnimeCards(dpr) {
  const sandbox = {
    window: { devicePixelRatio: dpr },
    document: { hidden: false },
    Math, Number, String, Object, Array, JSON,
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    fmtBytes: (n) => Number(n || 0) + ' B',
    mhAnimeCoverSrc: (u, w) => String(u || '') + (w ? '?w=' + w : ''),
  };
  vm.createContext(sandbox);
  sandbox.window.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    vm.runInContext(read('core.js').slice(read('core.js').indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  vm.runInContext(read(path.join('anime', 'cards.js')), sandbox);
  const AC = {
    SELSET: {}, body: null, sum: null,
    getOnlineWatch: () => null,
    data: () => ({ seen: {}, series: [] }),
    completionInfo: () => ({ done: false }),
    labelOf: () => '第 1 集',
    view: () => 'grid',
    sort: () => 'recent',
    filter: () => '',
    iconText: (name, label) => '<svg data-i="' + name + '"></svg>' + label,
  };
  return { C: sandbox.window.MHANIME_CARDS(AC), sandbox };
}

test('libCoverThumbWidth 档位含 640/720 且不超过 720', () => {
  const s = loadCover({ mhThumbW: 560 });
  assert.equal(s.LIB_COVER_W_BUCKETS.indexOf(640) >= 0, true);
  assert.equal(s.LIB_COVER_W_BUCKETS.indexOf(720) >= 0, true);
  assert.equal(s.libCoverThumbWidth(), 560);
  assert.equal(loadCover({ mhThumbW: 600 }).libCoverThumbWidth(), 640);
  assert.equal(loadCover({ mhThumbW: 700 }).libCoverThumbWidth(), 720);
  assert.equal(loadCover({ mhThumbW: 9999 }).libCoverThumbWidth(), 720);
  /* 任意输入都返回档位内值且 ≤720 */
  const buckets = loadCover().LIB_COVER_W_BUCKETS;
  for (const w of [1, 100, 300, 481, 561, 641, 721, 5000]) {
    const got = loadCover({ mhThumbW: w }).libCoverThumbWidth();
    assert.ok(buckets.indexOf(got) >= 0, `${w} → ${got} 不在档位内`);
    assert.ok(got <= 720, `${w} → ${got} 超 720`);
  }
  /* libCoverUrl 上限同步到 720，并统一带 fit=cover */
  const c = loadCover();
  assert.equal(c.libCoverUrl({ thumbSource: 'local', id: 3 }, false, 720), '/api/thumb/3?w=720&fit=cover');
  assert.equal(c.libCoverUrl({ thumbSource: 'local', id: 3 }, false, 1000), '/api/thumb/3?w=720&fit=cover');
});

test('所有封面缩略图 URL 统一追加 fit=cover，非封面地址不动', () => {
  const c = loadCover();
  assert.equal(c.libCoverUrl({ thumbSource: 'local', id: 3 }), '/api/thumb/3?fit=cover');
  assert.equal(
    c.libCoverUrl({ archiveFile: true, path: 'F:/a b.zip' }, false, 300),
    '/api/thumbfile?path=' + encodeURIComponent('F:/a b.zip') + '&w=300&fit=cover');
  assert.equal(
    c.libCoverUrl({ path: 'F:/lib/book', localExists: true }, false, 0),
    '/api/thumbdir?path=' + encodeURIComponent('F:/lib/book') + '&fit=cover');
  assert.equal(c.coverThumbSrc('/api/thumb/12'), '/api/thumb/12?w=280&fit=cover');
  assert.equal(c.coverThumbSrc('/api/thumb/12?w=320'), '/api/thumb/12?w=320&fit=cover');
  assert.equal(c.coverThumbSrc('/api/thumb/12?w=320&fit=cover'), '/api/thumb/12?w=320&fit=cover');
  assert.equal(c.coverThumbSrc('/api/anime/cover?dir=x&w=320', 320), '/api/anime/cover?dir=x&w=320');
  assert.equal(c.coverThumbSrc('https://cdn/x.jpg', 320), 'https://cdn/x.jpg');
  assert.equal(
    c.mhAnimeCoverSrc('https://example.com/a.jpg', 240),
    '/api/anime/pic?u=' + encodeURIComponent('https://example.com/a.jpg') + '&w=240&fit=cover');
  assert.equal(c.mhAnimeCoverSrc('https://example.com/a.jpg', 0),
    '/api/anime/pic?u=' + encodeURIComponent('https://example.com/a.jpg') + '&fit=cover');
  assert.equal(c.mhAnimeCoverSrc('/prebaked/covers/a.jpg', 100), '/prebaked/covers/s/a.jpg');
  assert.equal(c.mhAnimeCoverSrc('/prebaked/covers/m/a.jpg', 100), '/prebaked/covers/m/a.jpg');
});

test('core/layout.js 的 MH_THUMB_W clamp 放宽到 720 且不影响列数', () => {
  const src = read(path.join('core', 'layout.js'));
  const start = src.indexOf('var THUMB_COL_IDEAL_W');
  const end = src.indexOf('(function initThumbCols()');
  assert.ok(start >= 0 && end > start, 'column controller block not found');
  const block = src.slice(start, end);
  assert.ok(!/Math\.min\(\s*560\s*,/.test(block), 'layout 不应残留 560 clamp');
  const vars = {};
  const grid = {
    clientWidth: 5000,
    style: { setProperty() {}, removeProperty() {} },
  };
  const ctx = vm.createContext({
    PREF: {},
    document: {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, removeProperty: (k) => { delete vars[k]; } } },
      querySelectorAll: () => [grid],
      querySelector: () => null,
    },
    window: { innerWidth: 5000, devicePixelRatio: 2 },
  });
  vm.runInContext(block, ctx);
  ctx.applyThumbSize();
  assert.equal(ctx.window.MH_THUMB_W, 720);
  assert.equal(vars['--thumb-cols'], '10');
});

test('动画网格卡片封面宽度按卡片 CSS 宽×DPR 取档：198px 1x→240 / 1.5x→300 / 2x→420，≤560', () => {
  const { C } = loadAnimeCards(1);
  assert.equal(typeof C.animeGridCoverWidth, 'function');
  const w1 = C.animeGridCoverWidth(198, 1);
  const w125 = C.animeGridCoverWidth(198, 1.25);
  const w15 = C.animeGridCoverWidth(198, 1.5);
  const w2 = C.animeGridCoverWidth(198, 2);
  assert.equal(w1, 240);
  assert.equal(w125, 300);
  assert.equal(w15, 300);
  assert.equal(w2, 420);
  assert.ok(w1 < w125 && w125 <= w15 && w15 < w2, 'DPR 升档应单调递增');
  assert.ok(w2 <= 560, '最大 560');
  assert.ok(w2 < 560, '2x 198px 不应超采到 560');
  assert.equal(C.animeGridCoverWidth(0, 1), 240);
  assert.equal(C.animeGridCoverWidth(198, 0), 240);
  assert.equal(C.animeGridCoverWidth(198, 3), 560);
  assert.equal(C.animeGridCoverWidth(600, 2), 560);
});

test('动画网格卡片不再硬编码 400：2x DPR 输出 w=420，列表行仍 108', () => {
  const cardsSrc = read(path.join('anime', 'cards.js'));
  assert.ok(!/localCoverUrlOf\(\s*s\s*,\s*400\s*\)/.test(cardsSrc),
    '封面不应再硬编码 localCoverUrlOf(s, 400)');
  const { C } = loadAnimeCards(2);
  const s = {
    name: '测试番', dir: 'D:/anime/demo', count: 1, bytes: 1024,
    eps: [{ path: 'D:/anime/demo/01.mkv' }], online: false, score: 8,
  };
  const html = C.cardOf(s);
  assert.match(html, /\/api\/anime\/cover\?dir=[^"]*&w=420/);
  const row = C.rowOf(s);
  assert.match(row, /\/api\/anime\/cover\?dir=[^"]*&w=108/);
});

test('动画封面离屏释放接入 LIBTHUMB.wireRelease，且覆盖 .anicell/.librow 封面', () => {
  const cardsSrc = read(path.join('anime', 'cards.js'));
  const thumbsSrc = read('lib-thumbs.js');
  assert.match(cardsSrc, /LIBTHUMB\.wireRelease|wireRelease\(body\)/);
  assert.match(thumbsSrc, /wireRelease\s*:\s*wireRelease/);
  assert.match(thumbsSrc, /querySelectorAll\('img\[data-act="img"\], \.anicell img, \.librow \.librthumb img'\)/);
  /* 离屏释放写独立 data-rel-src，绝不覆盖渲染器设置的 data-src */
  assert.match(thumbsSrc, /setAttribute\('data-rel-src', cur\)/);
  assert.ok(!/setAttribute\('data-src', cur\)/.test(thumbsSrc));
  assert.match(thumbsSrc, /getAttribute\('data-rel-src'\) \|\| img\.getAttribute\('data-src'\)/);
});

test('content-visibility 契约：.anicell/.librow/.thumbcell 均不启用冲突规则，无强制覆盖', () => {
  const CASCADE_FORCE = '!' + 'important';
  const anime = read(path.join('css', '07b-anime-grid.css'));
  const chrome = read(path.join('css', '05d-chrome.css'));
  const controls = read(path.join('css', '05c-controls.css'));
  assert.ok(!/content-visibility/.test(anime), '.anicell 不得有 content-visibility');
  assert.ok(!/contain-intrinsic-size/.test(anime), '.anicell 不得有 contain-intrinsic-size');
  assert.ok(!/content-visibility/.test(chrome), '.librow 不得有 content-visibility');
  assert.ok(!/contain-intrinsic-size/.test(chrome), '.librow 不得有 contain-intrinsic-size');
  assert.ok(!/content-visibility/.test(controls), '.thumbcell 不得有 content-visibility');
  assert.ok(!/contain-intrinsic-block-size/.test(controls), '.thumbcell 不得有 contain-intrinsic-block-size');
  for (const css of [anime, chrome, controls]) assert.ok(css.indexOf(CASCADE_FORCE) < 0);
});
