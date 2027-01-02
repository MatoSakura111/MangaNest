'use strict';

/* FIX-MEM-TAG 行为回归：vm 加载 detail/tagpick.js，只验预取绑定逻辑：
   1) 同一 tag 不重复预取（pointerover/touchstart/focusin 三路事件共享去重）；
   2) 预取记录有上限 256，超限淘汰最旧，最新仍命中、最旧重新触发；
   3) 空白/非标签目标与重复触发不抛错。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const TAGPICK_SRC = fs.readFileSync(path.join(__dirname, 'detail', 'tagpick.js'), 'utf8');

function loadTagPick() {
  const listeners = { document: {} };
  const posts = [];
  function addL(box, type, fn) { (box[type] || (box[type] = new Set())).add(fn); }
  function dispatchDoc(type, ev) {
    const set = listeners.document[type];
    if (!set) return;
    for (const fn of Array.from(set)) fn(ev || {});
  }
  const document = {
    body: { appendChild() {} },
    createElement: () => ({ querySelector: () => null }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t, fn) => addL(listeners.document, t, fn),
    removeEventListener: (t, fn) => { if (listeners.document[t]) listeners.document[t].delete(fn); },
  };
  const sandbox = {
    window: null, document, console,
    Set, Map, String, Number, Object, Array, JSON, Promise, Math, Date,
    setTimeout, clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.ICON = { peekTogHtml: '' };
  sandbox.normTitle = (s) => String(s || '').toLowerCase();
  sandbox.MHPEEK = { attach: () => null, wireDefaultBtn() {}, syncTog() {} };
  vm.createContext(sandbox);
  vm.runInContext(TAGPICK_SRC, sandbox, { filename: 'detail/tagpick.js' });

  const post = (url, body) => { posts.push({ url, body }); return Promise.resolve({ ok: true }); };
  const D = {
    ctx: { data: () => ({ series: [] }) },
    esc: (x) => String(x == null ? '' : x),
    post,
    escPush: () => () => {},
    pageIn() {},
    openDetail() {},
  };
  sandbox.MHANIME_DETAIL_TAGPICK(D);

  function fire(type, tag) {
    const target = {
      closest: (sel) => (sel === '[data-ostag]' && tag != null
        ? { getAttribute: (k) => (k === 'data-ostag' ? tag : null) }
        : null),
    };
    dispatchDoc(type, { target });
  }
  return { sandbox, listeners, posts, fire, dispatchDoc, post };
}

test('1) 同一 tag 不重复预取：三路事件共享去重，空白/非标签目标被忽略', () => {
  const h = loadTagPick();
  assert.equal((h.listeners.document.pointerover || new Set()).size, 1, 'pointerover 已绑定');
  assert.equal((h.listeners.document.touchstart || new Set()).size, 1, 'touchstart 已绑定');
  assert.equal((h.listeners.document.focusin || new Set()).size, 1, 'focusin 已绑定');

  h.fire('pointerover', ' 科幻 ');
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, '/api/anime/tag');
  assert.equal(h.posts[0].body.tag, '科幻');
  assert.equal(h.posts[0].body.offset, 0);

  assert.doesNotThrow(() => {
    h.fire('pointerover', ' 科幻 ');
    h.fire('touchstart', '科幻');
    h.fire('focusin', '科幻');
    h.fire('pointerover', '   ');
    h.fire('pointerover', '');
    h.fire('pointerover', null);
    h.dispatchDoc('pointerover', {});
    h.dispatchDoc('pointerover', { target: {} });
  });
  assert.equal(h.posts.length, 1, '同一 tag 只预取一次');

  h.fire('focusin', ' 科幻 ');
  h.fire('touchstart', '科幻 ');
  assert.equal(h.posts.length, 1, '去重按 trim 后 tag 命中');
});

test('2) 预取记录加帽 256：超限淘汰最旧，最新仍命中、最旧重新预取', () => {
  const h = loadTagPick();
  const N = 280;
  assert.doesNotThrow(() => {
    for (let i = 0; i < N; i++) h.fire('pointerover', 'tag-' + i);
  });
  assert.equal(h.posts.length, N, '每个唯一 tag 各预取一次');

  const before = h.posts.length;
  h.fire('pointerover', 'tag-' + (N - 1));
  h.fire('touchstart', 'tag-' + (N - 20));
  assert.equal(h.posts.length, before, '最近 256 个内的 tag 仍命中缓存，不重复预取');

  h.fire('pointerover', 'tag-0');
  assert.equal(h.posts.length, before + 1, '最旧 tag-0 已被淘汰，重新触发会预取');
  assert.equal(h.posts[h.posts.length - 1].body.tag, 'tag-0');

  const afterOld = h.posts.length;
  h.fire('pointerover', 'tag-0');
  assert.equal(h.posts.length, afterOld, '重新预取后再次命中，不重复');

  // 再次触发旧 tag 会把新加入的挤到最旧侧，集合仍受限
  for (let i = 0; i < 300; i++) h.fire('focusin', 'round2-' + i);
  const afterRound = h.posts.length;
  assert.ok(afterRound <= N + 1 + 300, '不抛错且只按新唯一 tag 增长');
  h.fire('pointerover', 'round2-299');
  assert.equal(h.posts.length, afterRound, '最新 tag 命中');
  h.fire('pointerover', 'tag-1');
  assert.equal(h.posts.length, afterRound + 1, '早期 tag 已被淘汰');
});
