'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, 'online-src', 'fav.js'), 'utf8');

const fakeItems = [
  { s: 'jm', id: '101', title: '测试书一', cover: 'https://example.com/1.jpg' },
  { s: 'jm', id: '102', title: '测试书二（离线）', sub: '副标', cover: '' },
  { s: 'jm', id: '103', title: '测试书三', up: 2, cover: '/api/online/x' },
];

function loadFavHtml() {
  const sandbox = {
    console: console,
    api: function () { return Promise.resolve({}); },
    post: function () { return Promise.resolve({}); },
    toast: function () {},
    document: { addEventListener: function () {} },
  };
  sandbox.window = sandbox;
  sandbox.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    const s = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
    vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  sandbox.ONLINE_UTILS = {
    esc0: function (s) { return String(s == null ? '' : s); },
    flatChapters: function () { return []; },
  };
  sandbox.ONLINE_FAV = function () {
    return {
      all: function () { return {}; },
      pull: function () {},
      save: function () {},
      key: function (s, id) { return s + '|' + id; },
      has: function () { return false; },
      count: function () { return 0; },
      list: function () { return fakeItems.slice(); },
      saveCover: function () {},
      inst: function () { return null; },
      refreshCover: function () {},
      fixAll: function () {},
      toggle: function () {},
      check: function () {},
    };
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  const mod = sandbox.MHONLINE_FAV({
    S: { favSel: {}, cur: 'jm' },
    onlineImgThumbUrl: function () { return '/api/thumb/x'; },
    curSourceOf: function () { return { name: '测试源' }; },
    bodyEl: function () { return null; },
    renderHome: function () {},
    openComic: function () {},
    pickSource: function () { return Promise.resolve(); },
  });
  return mod.favHtml();
}

/* 极简 div 结构解析：返回根节点列表；不配对时抛错。节点：{ cls, children } */
function parseDivs(html) {
  const re = /<div\b[^>]*>|<\/div>/g;
  const roots = [];
  const stack = [];
  let m;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (tok === '</div>') {
      assert.ok(stack.length > 0, 'unexpected closing </div> with empty stack');
      stack.pop();
    } else {
      const cm = /\bclass="([^"]*)"/.exec(tok);
      const node = { cls: cm ? cm[1] : '', children: [] };
      if (stack.length) stack[stack.length - 1].children.push(node);
      else roots.push(node);
      stack.push(node);
    }
  }
  assert.equal(stack.length, 0, 'unclosed <div> remains at end of html');
  return roots;
}

function collectByClass(nodes, needle, out) {
  out = out || [];
  for (const n of nodes) {
    if (n.cls.split(/\s+/).indexOf(needle) >= 0) out.push(n);
    collectByClass(n.children, needle, out);
  }
  return out;
}

test('favHtml keeps every favorite card inside the .thumbgrid (no div leak)', () => {
  const html = loadFavHtml();

  // 断言 1：<div 开标签与 </div> 闭标签数量严格相等
  const openCount = (html.match(/<div\b/g) || []).length;
  const closeCount = (html.match(/<\/div>/g) || []).length;
  assert.equal(openCount, closeCount, 'div open/close count mismatch');

  // 断言 2：所有 .oncell 卡片必须全部位于 .thumbgrid.ongrid 内部，且是它的直接子节点
  const roots = parseDivs(html);
  const grids = collectByClass(roots, 'ongrid');
  assert.equal(grids.length, 1, 'expected exactly one .thumbgrid.ongrid root');
  const directCells = grids[0].children.filter(function (n) {
    return n.cls.split(/\s+/).indexOf('oncell') >= 0;
  });
  assert.equal(directCells.length, fakeItems.length,
    'every favorite card must be a direct child of .thumbgrid.ongrid (no card leaked out)');
  const allCells = collectByClass(roots, 'oncell');
  assert.equal(allCells.length, fakeItems.length,
    'total .oncell card count must equal favorite count (no leaked duplicate outside grid)');
});
