'use strict';

/* 书架封面 ?w=：只对同源 /api/thumb* 接口拼接、幂等、外链原样 —— 纯函数 + libRow 真调用。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
/* helper 的唯一真源在 desktop/web/lib-cover.js（反补丁 Z4/Z6：render.js / lib-view.js 都不许再存一份）。 */
const LC = fs.readFileSync(path.join(__dirname, '..', 'lib-cover.js'), 'utf8');
const HELPER_CORE = /var COVER_THUMB_W = [\s\S]*?\nfunction coverThumbSrc\(u, w\) \{[\s\S]*?\n\}/.exec(LC)[0];
const CONSTS = /var LIB_COVER_W_FALLBACK = [\s\S]*?var LIB_W_RECYCLE = \d+;/.exec(LC)[0];
const WIDTH_FN = /function libCoverThumbWidth\(\) \{[\s\S]*?\n\}/.exec(LC)[0];
const HELPER = CONSTS + '\n' + HELPER_CORE + '\n' + WIDTH_FN;
const ROW_START = SRC.indexOf('function libRow');
const ROW = SRC.slice(ROW_START, SRC.indexOf('\nfunction ', ROW_START + 10));
const VIEW = fs.readFileSync(path.join(__dirname, '..', 'lib-view.js'), 'utf8');
const CELL_START = VIEW.indexOf('function thumbCell');
const CELL = VIEW.slice(CELL_START, VIEW.indexOf('\nfunction ', CELL_START + 10));

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'return', 'typeof', 'function', 'catch',
  'String', 'Number', 'Object', 'Array', 'JSON', 'Math', 'parseInt', 'parseFloat', 'isNaN',
  'Boolean', 'Date', 'new', 'else', 'do']);

/* libRow 里的外部依赖很多（escAttr/offTag/dupTag…）：没给的按空串桩补上，只测封面 src。 */
function fillStubs(code, box) {
  const re = /([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const name = m[1];
    if (KEYWORDS.has(name) || name in box) continue;
    box[name] = () => '';
  }
}

function loadRow(thumb) {
  const metaWidths = [];
  const box = {
    String, Object, Array, JSON,
    escAttr: (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
    escText: (s) => String(s),
    libMeta: (b, w) => {
      metaWidths.push(w);
      return {
        thumb, title: '书', category: '', container: '',
        localGone: false, localExists: true, isArchive: false,
      };
    },
  };
  fillStubs(ROW, box);
  vm.createContext(box);
  vm.runInContext(HELPER, box);
  vm.runInContext(ROW, box);
  box._metaWidths = metaWidths;
  return box;
}

/* libRow 调用期才会碰到的全局（ICON 之类）按 ReferenceError 补桩，避免为细节改断言。 */
function callRow(box, b) {
  for (let i = 0; i < 30; i++) {
    try {
      return box.libRow(b);
    } catch (err) {
      const miss = /^(\w+) is not defined/.exec(err.message);
      if (!miss) throw err;
      box[miss[1]] = new Proxy(function () {}, { get: () => box[miss[1]], apply: () => '' });
    }
  }
  throw new Error('libRow 依赖补桩失败');
}

test('本地 /api/thumb 接口追加 w=，已有 query 用 & 连接', () => {
  const box = {};
  vm.createContext(box);
  vm.runInContext(HELPER, box);
  assert.equal(box.coverThumbSrc('/api/thumb/12'), '/api/thumb/12?w=280&fit=cover');
  assert.equal(box.coverThumbSrc('/api/thumbfile?path=C%3A%2Fa.pdf'), '/api/thumbfile?path=C%3A%2Fa.pdf&w=280&fit=cover');
});

test('已带 w= 不重复叠加，重复调用幂等', () => {
  const box = {};
  vm.createContext(box);
  vm.runInContext(HELPER, box);
  const f = box.coverThumbSrc;
  assert.equal(f('/api/thumb/12?w=320'), '/api/thumb/12?w=320&fit=cover');
  assert.equal(f('/api/thumbfile?path=x&w=120'), '/api/thumbfile?path=x&w=120&fit=cover');
  const once = f('/api/thumb/12');
  assert.equal(f(once), once);
  const withQuery = f('/api/thumbfile?path=x');
  assert.equal(f(withQuery), withQuery);
});

test('外链 / data: / blob: / 静态路径 / 空值原样返回', () => {
  const box = {};
  vm.createContext(box);
  vm.runInContext(HELPER, box);
  const f = box.coverThumbSrc;
  assert.equal(f('https://cdn.example.com/c.jpg'), 'https://cdn.example.com/c.jpg');
  assert.equal(f('https://cdn.example.com/api/thumb/1'), 'https://cdn.example.com/api/thumb/1');
  assert.equal(f('data:image/png;base64,AAA'), 'data:image/png;base64,AAA');
  assert.equal(f('blob:http://127.0.0.1/abc'), 'blob:http://127.0.0.1/abc');
  assert.equal(f('/prebaked/covers/a.jpg'), '/prebaked/covers/a.jpg');
  assert.equal(f(''), '');
  assert.equal(f(null), '');
});

test('宽度落在后端 48..420 内且覆盖 200~240px 卡片的 1.25x 缩放', () => {
  const box = {};
  vm.createContext(box);
  vm.runInContext(HELPER, box);
  assert.ok(box.COVER_THUMB_W >= 260 && box.COVER_THUMB_W <= 320, 'w=' + box.COVER_THUMB_W);
  assert.ok(box.COVER_THUMB_W <= 420);
});

test('libRow 的封面 src 走同一个 helper 且固定 LIB_W_ROW=96', () => {
  const box = loadRow('/api/thumb/7');
  const html = callRow(box, { id: 7 });
  assert.equal(box.LIB_W_ROW, 96);
  assert.ok(box._metaWidths.length >= 1 && box._metaWidths.every((w) => w === 96));
  assert.match(html, /src="\/api\/thumb\/7\?w=96&amp;fit=cover"/);
  assert.match(html, /width="300" height="400"/);
  assert.equal((html.match(/w=96/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');
  assert.equal((html.match(/fit=cover/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');
});

test('libRow 遇到外链封面不加 w', () => {
  const html = callRow(loadRow('https://cdn.example.com/c.jpg'), { id: 8 });
  assert.match(html, /src="https:\/\/cdn\.example\.com\/c\.jpg"/);
  assert.ok(html.indexOf('w=') < 0, '外链不该带 w=');
});

/* 网格卡（主书架 thumbCell）：封面必须和列表行走同一个 helper，且真跑函数看输出 HTML 的 src。 */
function loadCell(thumb, mhThumbW) {
  const box = {
    String, Object, Array, JSON, Math, Number, RegExp,
    window: { MH_THUMB_W: mhThumbW },
    escAttr: (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
    escText: (s) => String(s),
    libMeta: () => ({ thumb, title: '书', category: '漫画', container: '', localGone: true }),
    archThumbPh: () => '<i class="ph"></i>',
    uniqUrls: (a) => a.filter((x, i) => a.indexOf(x) === i),
    SETVIEW: { coverUrlOf: (x) => (x && x.cover) || '' },
  };
  fillStubs(CELL, box);
  vm.createContext(box);
  vm.runInContext(HELPER, box);
  vm.runInContext(CELL, box);
  return box;
}

function callCell(box, b) {
  for (let i = 0; i < 30; i++) {
    try {
      return box.thumbCell(b);
    } catch (err) {
      const miss = /^(\w+) is not defined/.exec(err.message);
      if (!miss) throw err;
      box[miss[1]] = new Proxy(function () {}, { get: () => box[miss[1]], apply: () => '' });
    }
  }
  throw new Error('thumbCell 兜底桩失败');
}

test('网格卡封面：同源 /api/thumb 用网格档位宽度且只一次', () => {
  const box = loadCell('/api/thumb/42', 500);
  const html = callCell(box, { id: 42 });
  assert.match(html, /src="\/api\/thumb\/42\?w=560&amp;fit=cover"/);
  assert.equal((html.match(/w=560/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');
  assert.equal((html.match(/fit=cover/g) || []).length, 2, 'src 与 data-src 同 URL 各一次');
});

test('合集轮播 .tcslide 首图与 data-covers 都用网格档位宽度', () => {
  const box = loadCell('', 500);
  const html = callCell(box, {
    id: 44,
    _set: { keys: ['a', 'b'] },
    _setMembers: [{ cover: '/api/thumb/44' }, { cover: '/api/thumb/45' }],
  });
  assert.match(html, /class="tcslide"/);
  assert.match(html, /src="\/api\/thumb\/44\?w=560&amp;fit=cover"/);
  const covers = /data-covers="([^"]*)"/.exec(html);
  assert.ok(covers, 'data-covers 存在');
  assert.ok(covers[1].includes('/api/thumb/45?w=560&amp;fit=cover'), covers[1]);
});

test('网格卡外链封面原样不加 w', () => {
  const box = loadCell('https://cdn.example.com/c.jpg');
  const html = callCell(box, { id: 43 });
  assert.match(html, /src="https:\/\/cdn\.example\.com\/c\.jpg"/);
  assert.equal(html.indexOf('w='), -1);
});

test('coverThumbSrc 全仓只有 lib-cover.js 一份定义', () => {
  const files = ['lib-cover.js', 'lib-view.js', path.join('lib-view', 'render.js')];
  const hits = files.map((f) => (fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
    .match(/function coverThumbSrc\s*\(/g) || []).length);
  assert.deepEqual(hits, [1, 0, 0]);
});
