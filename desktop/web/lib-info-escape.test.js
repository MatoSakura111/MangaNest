'use strict';

/* libShowInfo 的「所属合集」等字段必须经过 HTML 转义，合集名里的标签/实体/引号不能破坏弹层 DOM。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MENU_SRC = fs.readFileSync(path.join(__dirname, 'lib-actions', 'menu.js'), 'utf8');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function setup(sets) {
  let captured = null;
  const fakeNode = { onclick: null };
  const wrap = {
    querySelector: () => fakeNode,
    querySelectorAll: () => [],
  };

  const sandbox = {
    console,
    window: null,
    document: {
      addEventListener() {},
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
    },
    api: () => Promise.resolve({ config: {} }),
    post: () => Promise.resolve({ ok: true }),
    ACTIONS: [],
    escText: esc,
    escAttr: esc,
    esc: esc,
    fmtBytes: (n) => String(n) + ' B',
    libMeta: (b) => ({
      title: b.title || '（未命名）',
      category: b.category || '',
      isArchive: false,
      images: 10,
      localGone: false,
      path: b.path || 'F:/m/x',
      folder: b.folder || 'F:/m',
      diskOnly: false,
      uploaded: 1,
      full: true,
      store: 'main',
      url: b.url || '',
      pages: 1,
    }),
    LIBMERGE: { others: () => [] },
    LIBSET: { ofKey: () => sets },
    SETVIEW: { keyOf: () => 'set-key-1' },
    MHUI: {
      modalShell: (opts) => {
        captured = opts.html;
        return { wrap, close() {} };
      },
    },
    setTimeout,
    clearTimeout,
    Promise,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(MENU_SRC, sandbox, { filename: 'lib-actions/menu.js' });
  return { sandbox, html: () => captured };
}

test('libShowInfo 收藏合集名中的标签、& 和引号被转义且不产生标签', function () {
  const evil = 'My <img src=x onerror="alert(1)"> & "quoted"';
  const { sandbox, html } = setup([{ name: evil, keys: [1, 2, 3] }]);
  sandbox.libShowInfo({ id: 9, title: 'Book <b>x</b> & "y"', category: 'C<1>', path: 'F:/m/x' });
  const out = html();
  assert.ok(out, 'modalShell must receive html');
  assert.ok(out.includes('My &lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &quot;quoted&quot;'), out);
  assert.ok(out.includes('（3 卷）'), '合集体积数保留');
  assert.ok(!out.includes('<img'), '合集名不得产生 img 标签');
  assert.ok(!out.includes('<b>x</b>'), '书名不得产生标签');
  assert.ok(out.includes('Book &lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;'), '书名已转义');
  assert.ok(out.includes('C&lt;1&gt;'), '分类名已转义');
  assert.ok(!out.includes('&amp;lt;'), '不得双重转义');
});
