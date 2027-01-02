'use strict';
/* FIX-MIX 播放器切集串番回归：队列会话守卫 / close 清队 / 旧闭包失效 / 快速切换不串台。
   全部走真实 player-dock.js + player/dom-bind.js 源码，不做字符串存在断言。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function fakeNode(classes, tag) {
  const set = new Set(String(classes || '').split(/\s+/).filter(Boolean));
  const node = {
    tagName: tag || 'DIV',
    id: '',
    hidden: false,
    style: {},
    children: [],
    parentNode: null,
    classList: {
      add(...cs) { cs.forEach((c) => set.add(c)); },
      remove(...cs) { cs.forEach((c) => set.delete(c)); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c);
          return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
    },
    appendChild(child) {
      if (child && child.parentNode && child.parentNode !== node) child.parentNode.removeChild(child);
      node.children.push(child);
      if (child) child.parentNode = node;
      return child;
    },
    removeChild(child) {
      const i = node.children.indexOf(child);
      if (i >= 0) node.children.splice(i, 1);
      if (child && child.parentNode === node) child.parentNode = null;
      return child;
    },
    contains(other) { return other === node || node.children.indexOf(other) >= 0; },
    setAttribute() {},
    addEventListener() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
  };
  return node;
}

function matchSelector(sel, nodes) {
  const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const n of nodes) {
    for (const p of parts) {
      const cls = p.split('.').filter(Boolean);
      if (cls.length && cls.every((c) => n.classList.contains(c))) { out.push(n); break; }
    }
  }
  return out;
}

function makeHarness() {
  const docNodes = [];
  const body = fakeNode('', 'BODY');
  const document = {
    body,
    documentElement: { style: { setProperty() {} } },
    getElementById() { return null; },
    querySelector(sel) { const m = matchSelector(sel, docNodes); return m.length ? m[0] : null; },
    querySelectorAll(sel) { return matchSelector(sel, docNodes).slice(); },
    contains(el) { return el === body || docNodes.indexOf(el) >= 0; },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    setTimeout() { return 0; }, clearTimeout() {},
    setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    CustomEvent: function CustomEvent(name) { this.type = name; },
    document,
    manganest: { api: {} },
    PAGES: { rescan() {} },
  };
  sandbox.window = sandbox;
  sandbox.matchMedia = () => ({ matches: false });
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  vm.createContext(sandbox);
  const baseSrc = read('core/base.js');
  vm.runInContext(baseSrc.slice(baseSrc.indexOf('function mhVisibleEvery(')), sandbox,
    { filename: 'core/base.js#mhVisibleEvery' });

  vm.runInContext(read('player/dom-bind.js'), sandbox);
  const domFactory = sandbox.window.MHPD_DOM;
  const src = read('player-dock.js');
  const noopNames = new Set();
  const re = /C\.([A-Za-z_$][\w$]*)/g;
  let mm;
  while ((mm = re.exec(src))) noopNames.add(mm[1]);
  const keepOwn = new Set(['S', 'ICON', '$', 'A', 'ANIM_MS', 'BARS_MS', 'EDGE_TOP', 'EDGE_BOT',
    'EDGE_DWELL', 'DOTS', 'VOL_SCALE', 'ensure', 'close', 'floatIn', 'SRC',
    'host', 'mount', 'paintUnder', 'clearUnder', 'releaseDock', 'setQueue', 'goQueue',
    'queueHas', 'paintQueueBtn', 'stepQueue', 'requestAdvance', 'queueCoversPath', 'clearQueue']);
  noopNames.forEach((n) => { if (keepOwn.has(n)) noopNames.delete(n); });
  const makeNoops = () => {
    const o = {};
    noopNames.forEach((n) => { o[n] = function () {}; });
    o.maybePromptEnhanceOnce = () => Promise.resolve(true);
    return o;
  };

  const root = fakeNode('pdock');
  const state = { S: null, C: null, mountHost: null, posts: [], hostCalls: [] };
  const hostStub = (name, arg) => {
    state.hostCalls.push(arg === undefined ? [name] : [name, arg]);
    return Promise.resolve({ ok: true });
  };
  function mountStub() {
    const S = state.S;
    if (!S) return;
    S.root = root;
    S.wrap = state.mountHost;
    S.hostKind = 'detail';
    if (state.mountHost) {
      state.mountHost.classList.add('pd-split');
      state.mountHost.appendChild(root);
    }
  }
  sandbox.post = (url, body) => { state.posts.push({ url, body }); return Promise.resolve({ ok: true }); };
  sandbox.window.MHPD_DOM = (C) => {
    state.S = C.S;
    state.C = C;
    const dom = domFactory(C);
    return Object.assign({}, makeNoops(), dom, {
      host: hostStub,
      mount: mountStub,
      releaseDock: dom.releaseDock,
      paintUnder: dom.paintUnder,
      clearUnder: dom.clearUnder,
      setQueue: dom.setQueue,
      queueHas: dom.queueHas,
      paintQueueBtn: dom.paintQueueBtn,
      stepQueue: dom.stepQueue,
      goQueue: dom.goQueue,
      requestAdvance: dom.requestAdvance,
    });
  };
  const noopFactory = () => Object.assign({}, makeNoops());
  ['MHPD_STAGE', 'MHPD_MENU_UI', 'MHPD_PAINT', 'MHPD_ENH_PROMPT', 'MHPD_ENH', 'MHPD_CHAPTERS',
    'MHPD_DANMAKU_UI', 'MHPD_LOOK', 'MHPD_KEYS', 'MHPD_CTX'].forEach((k) => {
    sandbox.window[k] = noopFactory;
  });
  sandbox.window.MHPD_MINI = () => ({
    syncMiniHost() { return Promise.resolve(hostStub('mh_player_mini_leave')); },
  });
  sandbox.window.MHPD_ONSRC = () => ({
    setOnsrc() {}, setSrcPending() {}, watchFail() {}, clearFail() {}, paintSrcChip() {},
  });

  vm.runInContext(src, sandbox);
  const MHPLAYER = sandbox.window.MHPLAYER;
  assert.ok(MHPLAYER, 'player-dock.js 必须导出 window.MHPLAYER');
  return {
    sandbox, document, docNodes, MHPLAYER, state,
    get C() { return state.C; },
    get S() { return state.S; },
    setMountHost(h) { state.mountHost = h; },
    async open() {
      const p = MHPLAYER.ensure();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    },
  };
}

async function flush(n) {
  for (let i = 0; i < (n || 10); i += 1) await Promise.resolve();
}

function makeQueue(prefix, playFn, series) {
  return {
    items: [
      { label: prefix + ' 第1集', path: prefix + '/e1.mkv' },
      { label: prefix + ' 第2集', path: prefix + '/e2.mkv' },
      { label: prefix + ' 第3集', path: prefix + '/e3.mkv' },
    ],
    series,
    playFn,
  };
}

test('FIX-MIX: close() 清空 S.queue 并作废旧会话，旧回调/越界 goQueue 安全无操作', async () => {
  const h = makeHarness();
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true);

  const played = [];
  const qA = makeQueue('A', function (i) {
    played.push('A' + i);
    h.sandbox.post('/api/anime/open', { path: 'A/e' + (i + 1) + '.mkv', start: 0 });
  }, 'series-A');
  h.MHPLAYER.setQueue(qA.items, 0, qA.playFn, { series: 'series-A' });
  const S = h.S;
  assert.equal(S.queue.series, 'series-A');
  const oldQueue = S.queue;
  assert.equal(h.C.queueHas(), true);

  assert.equal(h.C.goQueue(1), true, '合法切集走当前队列');
  assert.deepEqual(played, ['A1']);
  const postsAfterSwitch = h.state.posts.length;

  h.MHPLAYER.close();
  await flush(12);
  assert.equal(S.queue, null, 'close() 必须清空 S.queue');
  assert.equal(h.C.queueHas(), false, '关闭后队列失效');
  assert.equal(h.C.goQueue(0), false, '关闭后 goQueue 安全 no-op');
  assert.equal(h.C.goQueue(99), false, '越界 goQueue 安全 no-op');
  assert.equal(h.C.stepQueue(1), undefined, '关闭后 stepQueue 安全 no-op');
  assert.equal(h.C.requestAdvance('ended'), false, '关闭后 requestAdvance 安全 no-op');

  oldQueue.play(0);
  await flush();
  assert.deepEqual(played, ['A1'], 'close 后旧队列闭包不得执行');
  assert.equal(h.state.posts.length, postsAfterSwitch, '旧闭包不得再触发 /api/anime/open');
});

test('FIX-MIX: 详情 A setQueue → close → 本地直开 B 建队后只在 B 内切集，不串回 A', async () => {
  const h = makeHarness();
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();

  const played = [];
  const qA = makeQueue('A', function (i) { played.push('A' + i); }, 'series-A');
  h.MHPLAYER.setQueue(qA.items, 0, qA.playFn, { series: 'series-A' });
  assert.equal(h.C.goQueue(1), true);
  assert.deepEqual(played, ['A1']);

  h.MHPLAYER.close();
  await flush(12);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true);

  const qB = makeQueue('B', function (i) { played.push('B' + i); }, 'series-B');
  h.MHPLAYER.setQueue(qB.items, 1, qB.playFn, { series: 'series-B' });
  assert.equal(h.S.queue.series, 'series-B');
  assert.equal(h.C.queueHas(), true);
  assert.equal(h.C.goQueue(2), true, '切到 B 的下一集');
  assert.deepEqual(played, ['A1', 'B2'], '只播 B 当前番剧，不跳 A');
  assert.equal(h.C.goQueue(0, 'pick'), true);
  assert.deepEqual(played, ['A1', 'B2', 'B0']);
  assert.equal(played.some((x) => x.charAt(0) === 'A' && x !== 'A1'), false, '旧番 A 闭包不再触发');
  assert.equal(h.C.goQueue(99), false, '越界 no-op');
  assert.equal(h.C.goQueue(-1), false, '负下标 no-op');
});

test('FIX-MIX: 快速关闭/重开/连续切换 setQueue 不串台，旧队列回调全部失效', async () => {
  const h = makeHarness();
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();

  const played = [];
  const qA = makeQueue('A', function (i) { played.push('A' + i); }, 'series-A');
  h.MHPLAYER.setQueue(qA.items, 0, qA.playFn, { series: 'series-A' });
  const staleA = h.S.queue;

  h.MHPLAYER.close();
  const qC = makeQueue('C', function (i) { played.push('C' + i); }, 'series-C');
  h.MHPLAYER.setQueue(qC.items, 0, qC.playFn, { series: 'series-C' });
  const staleC = h.S.queue;
  await h.open();

  const qD = makeQueue('D', function (i) { played.push('D' + i); }, 'series-D');
  h.MHPLAYER.setQueue(qD.items, 0, qD.playFn, { series: 'series-D' });
  assert.equal(h.S.queue.series, 'series-D');
  assert.equal(h.C.goQueue(1), true);
  assert.deepEqual(played, ['D1']);

  staleA.play(1);
  staleC.play(2);
  await flush();
  assert.deepEqual(played, ['D1'], '被替换/关闭的旧队列回调不得执行');

  // ensure 重开前为本番新设的队列必须接管到新会话，不被内部 close 清掉
  h.MHPLAYER.close();
  await flush(12);
  const qE = makeQueue('E', function (i) { played.push('E' + i); }, 'series-E');
  h.MHPLAYER.setQueue(qE.items, 2, qE.playFn, { series: 'series-E' });
  await h.open();
  assert.equal(h.S.queue && h.S.queue.series, 'series-E', 'ensure 内部 close 不得吞掉新会话队列');
  assert.equal(h.C.goQueue(1), true);
  assert.deepEqual(played, ['D1', 'E1']);
});
