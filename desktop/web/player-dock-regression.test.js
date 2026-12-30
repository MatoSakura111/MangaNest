'use strict';
/* 玩家停靠播放器回归测试：releaseDock 全栈清理 / 标签页→番剧详情展开不收起 /
   关闭播放器全栈清理 / Esc 优先关播放器。全部走真实源码函数，不做只读字符串断言
   （仅第 5 条 CSS 与 JS 常量对齐做静态校验）。 */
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

function loadDomBind(sandbox) {
  vm.runInContext(read('player/dom-bind.js'), sandbox);
  return vm.runInContext(
    'window.MHPD_DOM({ S: {}, ICON: {}, $: function () { return null; }, A: null, ANIM_MS: 0, VOL_SCALE: 2, DOTS: "" })',
    sandbox
  );
}

/* 1. releaseDock 真函数 */
test('releaseDock: 跳过 keep 节点，其余清掉 4 个停靠类并调 PAGES.rescan 一次', () => {
  const docNodes = [];
  let rescan = 0;
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document: {
      querySelectorAll(sel) { return matchSelector(sel, docNodes); },
      getElementById() { return null; },
      contains(el) { return docNodes.indexOf(el) >= 0; },
      addEventListener() {},
    },
    PAGES: { rescan() { rescan++; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const dom = loadDomBind(sandbox);
  assert.equal(typeof dom.releaseDock, 'function', 'MHPD_DOM 必须返回 releaseDock');

  const keep = fakeNode('modal anidetail dl-c pd-split pd-peek');
  const b = fakeNode('modal anidetail dl-c pd-split pd-peek pd-under');
  const c = fakeNode('modal anifinder pd-split pd-full pd-under');
  docNodes.push(keep, b, c);

  dom.releaseDock(keep);

  assert.equal(keep.classList.contains('pd-split'), true, 'keep 节点保留 pd-split');
  assert.equal(keep.classList.contains('pd-peek'), true, 'keep 节点保留 pd-peek');
  for (const cls of ['pd-split', 'pd-peek', 'pd-under', 'pd-full']) {
    assert.equal(b.classList.contains(cls), false, 'b 应清掉 ' + cls);
    assert.equal(c.classList.contains(cls), false, 'c 应清掉 ' + cls);
  }
  assert.equal(rescan, 1, 'PAGES.rescan 应被调用 1 次');
});

/* 2 + 3 共用的播放器 harness（加载真实 player-dock.js，真实 redock/close 路径） */
function makePlayerHarness() {
  const docNodes = [];
  const body = fakeNode('', 'BODY');
  let rescan = 0;
  const document = {
    body,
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
    PAGES: { rescan() { rescan++; } },
  };
  sandbox.window = sandbox;
  sandbox.matchMedia = () => ({ matches: false });
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  vm.createContext(sandbox);
  /* Z10：从 core/base.js 源码注入生产 mhVisibleEvery；沙箱 setInterval 仍是 mock 桩。 */
  const baseSrc = read('core/base.js');
  vm.runInContext(baseSrc.slice(baseSrc.indexOf('function mhVisibleEvery(')), sandbox,
    { filename: 'core/base.js#mhVisibleEvery' });

  const realDom = loadDomBind(sandbox);
  const src = read('player-dock.js');

  const noopNames = new Set();
  const re = /C\.([A-Za-z_$][\w$]*)/g;
  let mm;
  while ((mm = re.exec(src))) noopNames.add(mm[1]);
  const keepOwn = new Set(['S', 'ICON', '$', 'A', 'ANIM_MS', 'BARS_MS', 'EDGE_TOP', 'EDGE_BOT',
    'EDGE_DWELL', 'DOTS', 'VOL_SCALE', 'ensure', 'close', 'floatIn', 'SRC',
    'host', 'mount', 'paintUnder', 'clearUnder', 'releaseDock', 'setQueue']);
  noopNames.forEach((n) => { if (keepOwn.has(n)) noopNames.delete(n); });
  const makeNoops = () => {
    const o = {};
    noopNames.forEach((n) => { o[n] = function () {}; });
    o.maybePromptEnhanceOnce = () => Promise.resolve(true);
    return o;
  };

  const root = fakeNode('pdock');
  const state = { S: null, mountHost: null };
  const hostCalls = [];
  const hostStub = (name, arg) => {
    hostCalls.push(arg === undefined ? [name] : [name, arg]);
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

  sandbox.window.MHPD_DOM = (C) => {
    state.S = C.S;
    return Object.assign({}, makeNoops(), {
      host: hostStub,
      mount: mountStub,
      releaseDock: realDom.releaseDock,
      paintUnder: realDom.paintUnder,
      clearUnder: realDom.clearUnder,
    });
  };
  const noopFactory = () => Object.assign({}, makeNoops());
  ['MHPD_STAGE', 'MHPD_MENU_UI', 'MHPD_PAINT', 'MHPD_ENH_PROMPT', 'MHPD_ENH', 'MHPD_CHAPTERS',
    'MHPD_DANMAKU_UI', 'MHPD_LOOK', 'MHPD_KEYS', 'MHPD_CTX'].forEach((k) => {
    sandbox.window[k] = noopFactory;
  });
  /* 小窗宿主队列桩：close() 经 C.syncMiniHost() 收敛到小窗离开（宿主 mini_leave）。 */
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
    sandbox, document, docNodes, MHPLAYER,
    realDom, root, hostCalls,
    get rescanCount() { return rescan; },
    resetRescan() { rescan = 0; },
    setMountHost(h) { state.mountHost = h; },
    setMini(on) { if (state.S) state.S.mini = !!on; },
    async open() {
      const p = MHPLAYER.ensure();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    },
  };
}

/* 2. 标签页 → 番剧详情重新停靠：绝不自动加 pd-peek；显式 peek:true 才收起，
   peek:false 强制展开，未传保留该页原有状态（新 host 默认展开） */
test('dockTo(opts.peek): 不传不自动收起（保留原状态），peek:false 展开，peek:true 收起', async () => {
  const h = makePlayerHarness();
  assert.equal(typeof h.realDom.releaseDock, 'function', '需先有 releaseDock');
  const firstHost = fakeNode('modal anidetail dl-c');
  h.docNodes.push(firstHost);
  h.setMountHost(firstHost);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true, 'ensure() 应已打开播放器');

  /* 1) 新 detail host 不传 peek → 默认展开，无 pd-peek */
  const host1 = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host1);
  assert.equal(h.MHPLAYER.dockTo(host1, { keepOld: true }), true, 'dockTo 返回 true');
  assert.equal(host1.classList.contains('pd-split'), true, '新 host 不传 peek 必须有 pd-split');
  assert.equal(host1.classList.contains('pd-peek'), false, '新 host 不传 peek 不得自动加 pd-peek');

  /* 2) 新 detail host 显式 peek:false → 无 pd-peek */
  const h2 = fakeNode('modal anidetail dl-c');
  h.docNodes.push(h2);
  h.MHPLAYER.dockTo(h2, { keepOld: true, peek: false });
  assert.equal(h2.classList.contains('pd-split'), true, 'peek:false 必须有 pd-split');
  assert.equal(h2.classList.contains('pd-peek'), false, 'peek:false 不得带 pd-peek');

  /* 3) 新 detail host 显式 peek:true → 有 pd-peek */
  const h3 = fakeNode('modal anidetail dl-c');
  h.docNodes.push(h3);
  h.MHPLAYER.dockTo(h3, { keepOld: true, peek: true });
  assert.equal(h3.classList.contains('pd-split'), true, 'peek:true 必须有 pd-split');
  assert.equal(h3.classList.contains('pd-peek'), true, 'peek:true 收起 pd-peek');

  /* 4) 已停靠且收起（带 pd-peek）的下层 host 重新停靠，不传 peek → 保留 pd-peek */
  const prevPeek = fakeNode('modal anidetail dl-c pd-split pd-peek');
  h.docNodes.push(prevPeek);
  h.MHPLAYER.dockTo(prevPeek, { keepOld: true });
  assert.equal(prevPeek.classList.contains('pd-split'), true, '已停靠收起页必须有 pd-split');
  assert.equal(prevPeek.classList.contains('pd-peek'), true, '已停靠收起页不传 peek 应保留 pd-peek');

  /* 5) 已停靠且展开（只有 pd-split 无 pd-peek）的下层 host 重新停靠，不传 peek → 仍无 pd-peek */
  const prevOpen = fakeNode('modal anidetail dl-c pd-split');
  h.docNodes.push(prevOpen);
  h.MHPLAYER.dockTo(prevOpen, { keepOld: true });
  assert.equal(prevOpen.classList.contains('pd-split'), true, '已停靠展开页必须有 pd-split');
  assert.equal(prevOpen.classList.contains('pd-peek'), false, '已停靠展开页不传 peek 仍不得带 pd-peek');
});

/* 3. 关闭播放器全栈清理 */
test('close(): 堆叠页 D1/T/D2 全部清掉停靠类，D2 仍在文档中，PAGES.rescan 被调', async () => {
  const h = makePlayerHarness();
  const D1 = fakeNode('modal anidetail dl-c pd-split pd-peek pd-under');
  const T = fakeNode('modal tagpick page pd-split pd-under');
  const D2 = fakeNode('modal anidetail dl-c pd-split');
  h.docNodes.push(D1, T, D2);
  const firstHost = fakeNode('modal anidetail dl-c');
  h.docNodes.push(firstHost);
  h.setMountHost(firstHost);
  await h.open();
  assert.equal(h.MHPLAYER.dockTo(D2, { keepOld: true }), true, '应能停靠到 D2');
  assert.equal(D2.classList.contains('pd-split'), true, 'D2 当前宿主带 pd-split');
  assert.equal(D1.classList.contains('pd-under'), true, 'D1 下层应有 pd-under');
  assert.equal(T.classList.contains('pd-under'), true, 'T 下层应有 pd-under');

  h.resetRescan();
  h.MHPLAYER.close();
  await Promise.resolve();

  for (const [name, n] of [['D1', D1], ['T', T], ['D2', D2]]) {
    for (const cls of ['pd-split', 'pd-peek', 'pd-under', 'pd-full']) {
      assert.equal(n.classList.contains(cls), false, name + ' 关闭后不得带 ' + cls);
    }
  }
  assert.equal(h.docNodes.indexOf(D2) >= 0, true, 'D2 仍在文档中（停靠页不删弹层）');
  assert.equal(h.rescanCount, 1, 'PAGES.rescan 应被调用一次');
  assert.ok(!h.hostCalls.some((c) => c[0] === 'mh_player_mini_leave'), '非小窗关闭不应调 mini_leave');
  assert.ok(h.hostCalls.some((c) => c[0] === 'mh_player_detach'), '关闭应调 mh_player_detach');

  const h2 = makePlayerHarness();
  const L1 = fakeNode('modal anidetail dl-c pd-split pd-peek pd-under');
  const LT = fakeNode('modal tagpick page pd-split pd-under');
  const C2 = fakeNode('modal anidetail dl-c pd-split');
  h2.docNodes.push(L1, LT, C2);
  h2.setMountHost(C2);
  await h2.open();
  assert.equal(C2.classList.contains('pd-split'), true);
  assert.equal(C2.classList.contains('pd-cardoff'), false, '不再使用 pd-cardoff 状态类');
  h2.resetRescan();
  h2.MHPLAYER.cardClosed();
  h2.MHPLAYER.close();
  await Promise.resolve();

  assert.equal(C2.classList.contains('pd-split'), true, 'cardClosed 关闭后退场期当前宿主保留 pd-split');
  for (const [name, n] of [['L1', L1], ['LT', LT]]) {
    for (const cls of ['pd-split', 'pd-peek', 'pd-under', 'pd-full']) {
      assert.equal(n.classList.contains(cls), false, name + ' 下层页关闭后不得带 ' + cls);
    }
  }
  assert.equal(h2.rescanCount, 1, 'cardClosed 情形 PAGES.rescan 也应被调用一次');
});

/* 3c. 小窗态关闭：先 host mini_leave 再 detach（避免视频表面停在已隐藏的小窗目标） */
test('close(): 小窗态先调 mh_player_mini_leave 再调 mh_player_detach', async () => {
  const h = makePlayerHarness();
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true, 'ensure() 应已打开播放器');
  h.setMini(true);
  h.hostCalls.length = 0;

  h.MHPLAYER.close();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  const names = h.hostCalls.map((c) => c[0]);
  const leaveAt = names.indexOf('mh_player_mini_leave');
  const detachAt = names.indexOf('mh_player_detach');
  assert.ok(leaveAt >= 0, '小窗态关闭必须调 mh_player_mini_leave');
  assert.ok(detachAt >= 0, '关闭必须调 mh_player_detach');
  assert.ok(leaveAt < detachAt, '顺序必须是 mini_leave → detach');
  assert.equal(h.document.body.classList.contains('pd-vid'), false, '关闭后摘掉 pd-vid');
});

/* 3b. 关闭播放器回详情页：不得隐藏 .wrap（包着 .rail 顶栏骨架），否则顶栏闪没 360ms */
test('close(): 返回详情页时 .wrap/.rail 全程不被隐藏（无 360ms 顶栏闪失）', async () => {
  const h = makePlayerHarness();
  const wrap = fakeNode('wrap');
  const rail = fakeNode('rail');
  wrap.appendChild(rail);
  h.docNodes.push(wrap);
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true, 'ensure() 应已打开播放器');

  h.MHPLAYER.close();
  await Promise.resolve();
  assert.notEqual(wrap.style.visibility, 'hidden', '关闭动画不得把 .wrap 设为 visibility:hidden');
  assert.notEqual(rail.style.visibility, 'hidden', '.rail 不得被隐藏');
  assert.equal(host.classList.contains('pd-split'), false, '停靠类应已清掉');
});

/* 4. Esc 优先关播放器（截取真实 MHESC IIFE） */
function loadMhEsc() {
  const base = read('core/base.js');
  const start = base.indexOf('window.MHESC = (function () {');
  assert.ok(start >= 0, 'core/base.js 应包含 window.MHESC IIFE');
  const end = base.indexOf('var _shortcutEscPop', start);
  assert.ok(end > start, '应能定位 MHESC IIFE 末尾（var _shortcutEscPop 之前）');
  const code = base.slice(start, end);
  assert.ok(/\}\)\(\);\s*$/.test(code), '截取必须完整结束在 })();');
  const listeners = [];
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document: { getElementById() { return null; }, addEventListener() {} },
    MHMOTION: { hide() {}, hideMenu() {} },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, listeners, MHESC: sandbox.window.MHESC };
}

function fireEscape(listeners) {
  const ev = {
    key: 'Escape',
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  };
  for (const l of listeners) if (l.type === 'keydown') l.fn(ev);
  return ev;
}

test('MHESC: 播放器打开时 Esc 只调 MHPLAYER.escape，关闭后才退页面栈；hasLayer 同', () => {
  const { sandbox, listeners, MHESC } = loadMhEsc();
  assert.equal(typeof MHESC.push, 'function');
  assert.equal(listeners.some((l) => l.type === 'keydown' && l.capture), true, '应注册 keydown 捕获监听');

  const log = [];
  let popPage;
  popPage = MHESC.push(() => { log.push('page'); popPage(); }, { page: true });
  sandbox.window.MHPLAYER = { isOpen: () => true, escape: () => log.push('player'), hasLayer: () => false };
  fireEscape(listeners);
  assert.deepEqual(log, ['player'], '播放器打开时只调 player，page fn 不执行');
  assert.equal(MHESC.size(), 1, '页面栈未被 Esc 弹出');

  sandbox.window.MHPLAYER.isOpen = () => false;
  fireEscape(listeners);
  assert.deepEqual(log, ['player', 'page'], '播放器关闭后 Esc 才调页面栈顶 fn');
  assert.equal(MHESC.size(), 0, '页面栈已弹出');

  let popPage2;
  popPage2 = MHESC.push(() => { log.push('page2'); popPage2(); }, { page: true });
  sandbox.window.MHPLAYER = { isOpen: () => true, escape: () => log.push('player2'), hasLayer: () => true };
  fireEscape(listeners);
  assert.deepEqual(log, ['player', 'page', 'player2'], 'hasLayer 时也优先 player');
  assert.equal(MHESC.size(), 1, 'hasLayer 时 page fn 未执行');
});

test('MHESC: 非小窗播放器停靠在当前标签页面栈顶时，Esc 先退栈顶（详情/标签/选择模式），再关播放器', () => {
  const { sandbox, listeners, MHESC } = loadMhEsc();
  const log = [];
  const el = { id: 'detailWrap' };
  let popPage;
  popPage = MHESC.push(() => { log.push('page'); popPage(); }, { page: true, el });
  sandbox.window.MHPLAYER = {
    isOpen: () => true,
    escape: () => log.push('player'),
    hasLayer: () => false,
    isDockedIn: (e) => e === el,
  };
  fireEscape(listeners);
  assert.deepEqual(log, ['page'], '停靠在详情页时 Esc 先退详情栈，不关播放器');
  assert.equal(MHESC.size(), 0, '详情栈已弹出');
  assert.equal(log.includes('player'), false, '不得触发 player.escape');

  // 选择模式等普通栈顶：先退普通层，再退停靠页面，最后才关播放器
  const log2 = [];
  let popPage2, popSel;
  popPage2 = MHESC.push(() => { log2.push('page2'); popPage2(); }, { page: true, el });
  popSel = MHESC.push(() => { log2.push('select'); popSel(); }, {});
  sandbox.window.MHPLAYER = {
    isOpen: () => true,
    escape: () => log2.push('player2'),
    hasLayer: () => false,
    isDockedIn: (e) => e === el,
  };
  fireEscape(listeners);
  assert.deepEqual(log2, ['select'], '普通栈顶（选择模式）先退');
  fireEscape(listeners);
  assert.deepEqual(log2, ['select', 'page2'], '再次 Esc 退停靠详情栈');
  fireEscape(listeners);
  assert.deepEqual(log2, ['select', 'page2', 'player2'], '栈空后 Esc 才关播放器');
});

test('MHESC: isComposing 或焦点在输入控件时放行原生 Esc，不 preventDefault', () => {
  const { sandbox, listeners, MHESC } = loadMhEsc();
  let popPage;
  popPage = MHESC.push(() => { popPage(); }, { page: true });
  let ev = fireEscape(listeners);
  assert.equal(ev.defaultPrevented, true, '普通 Esc 仍被拦截');
  assert.equal(MHESC.size(), 0);
  popPage = MHESC.push(() => { popPage(); }, { page: true });
  sandbox.document.activeElement = { tagName: 'INPUT' };
  ev = fireEscape(listeners);
  assert.equal(ev.defaultPrevented, false, '焦点在 INPUT 时不 preventDefault');
  assert.equal(MHESC.size(), 1, '输入框内 Esc 不弹栈');
  sandbox.document.activeElement = { tagName: 'DIV', isContentEditable: true };
  ev = fireEscape(listeners);
  assert.equal(ev.defaultPrevented, false, 'contentEditable 放行');
  assert.equal(MHESC.size(), 1);
  sandbox.document.activeElement = { tagName: 'DIV', getAttribute: (n) => (n === 'role' ? 'textbox' : null) };
  ev = fireEscape(listeners);
  assert.equal(ev.defaultPrevented, false, 'role=textbox 放行');
  sandbox.document.activeElement = null;
  const comp = {
    key: 'Escape', isComposing: true, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() {},
  };
  for (const l of listeners) if (l.type === 'keydown') l.fn(comp);
  assert.equal(comp.defaultPrevented, false, 'isComposing 放行原生处理');
  assert.equal(MHESC.size(), 1, 'isComposing 时不弹栈');
  ev = fireEscape(listeners);
  assert.equal(ev.defaultPrevented, true, '普通状态恢复拦截');
  assert.equal(MHESC.size(), 0);
});

/* 5. CSS 与 JS 拖动常量对齐 */
test('pd-peek CSS 留白/收起/悬停与 anime-peek.js 常量同源', () => {
  const css = read('css/14b-detail-d.css');
  const peekRule = /\.pd-split\.pd-peek:not\(\.pd-full\)\s*\{([^}]*)\}/.exec(css);
  assert.ok(peekRule, '应找到 .pd-split.pd-peek:not(.pd-full) 规则');
  assert.match(peekRule[1], /padding-left\s*:\s*24px/, 'pd-peek 留白 24px');

  const collapsed = /\.modalbox\s*\{\s*transform\s*:\s*translate3d\(calc\(-100% \+ 12px\),0,0\)/.test(css);
  assert.equal(collapsed, true, '收起平移 calc(-100% + 12px)');
  const hover = /:hover\s*\{[^}]*calc\(-100% \+ 20px\)/.test(css);
  assert.equal(hover, true, 'hover 平移 calc(-100% + 20px)');

  const peekJs = read('anime-peek.js');
  assert.ok(peekJs.includes('PEEK_PAD = 24, PEEK_EXPOSED = 12, PEEK_GAP = 24'), 'anime-peek.js 常量须与 CSS 同源');
  const handleRule = /\.pd-split:not\(\.pd-full\) \.pd-peek-handle\{([^}]*)\}/.exec(css);
  assert.ok(handleRule, '应找到 .pd-peek-handle 规则');
  assert.match(handleRule[1], /cursor\s*:\s*pointer/, '边缘切换键应为 pointer 可点击观感');
  assert.ok(!/col-resize/.test(css), '14b 不再使用拖拽握把的 col-resize 光标');
  assert.match(css, /\.pd-peek-handle::after\{[\s\S]*?border-top:2px solid currentColor;[\s\S]*?border-right:2px solid currentColor/, 'handle 使用 chevron 箭头图标');
  assert.match(css, /\.pd-split\.pd-peek:not\(\.pd-full\) \.pd-peek-handle::after\{[\s\S]*?rotate\(45deg\)/, '收起态箭头朝右提示展开左页');
});

/* 6. 窄窗（≤1024px）左页浮层抽屉：不 display:none、保留握把与宽屏布局 */
test('窄窗 ≤1024px：modalbox 不再 display:none，改为左侧浮层抽屉且保留握把', () => {
  const css14 = read('css/14b-detail-d.css');
  const css12 = read('css/12b-player-menu.css');
  const narrow14 = css14.slice(css14.indexOf('@media (max-width:1024px)'));
  assert.ok(narrow14.length > 0, '14b 应含窄窗媒体查询');
  assert.ok(!/\.modalbox\s*\{[^}]*display\s*:\s*none/.test(narrow14), '窄窗不得把 .modalbox display:none');
  assert.match(narrow14, /min\(var\(--pd-drawer-w\),\s*calc\(100vw - 16px\)\)/, '窄窗抽屉宽度受视口约束');
  assert.match(narrow14, /z-index\s*:/, '窄窗抽屉需压过播放器/视频层');
  assert.match(narrow14, /overflow-y\s*:\s*auto/, '窄窗抽屉内容可滚动');
  const narrow12 = css12.slice(css12.indexOf('@media (max-width:1024px)'));
  assert.ok(narrow12.length > 0, '12b 应含窄窗媒体查询');
  assert.ok(!/\.modalbox\s*\{[^}]*display\s*:\s*none/.test(narrow12), '12b 窄窗不得隐藏 .modalbox');
  assert.ok(css14.includes('padding-left:calc(var(--pd-drawer-w) + 24px)'), '宽屏展开留白不回归');
  assert.match(css14, /\.pd-split:not\(\.pd-full\) \.pd-peek-handle\{[\s\S]*?display:block/, '握把在停靠态可见');
  assert.ok(css14.includes('transform:translate3d(calc(-100% + 12px),0,0)'), '收起态保留 12px 露出与握把');
});

/* 7. MHPEEK.toggle/handle 只切当前状态；默认态仅由配置/设置 #pdPeekSw 决定 */
function makePeekHarness(cfgDefault) {
  const posts = [];
  const docListeners = {};
  function makeEl(cls) {
    const set = new Set(String(cls || '').split(/\s+/).filter(Boolean));
    const el = {
      className: cls || '',
      style: {},
      children: [],
      title: '',
      attrs: {},
      handlers: {},
      classList: {
        add(...cs) { cs.forEach((c) => set.add(c)); },
        remove(...cs) { cs.forEach((c) => set.delete(c)); },
        contains(c) { return set.has(c); },
        toggle(c, force) {
          if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
          if (force) set.add(c); else set.delete(c);
          return !!force;
        },
      },
      setAttribute(k, v) { el.attrs[k] = v; },
      addEventListener(type, fn) { (el.handlers[type] = el.handlers[type] || []).push(fn); },
      appendChild(ch) { el.children.push(ch); ch.parentNode = el; return ch; },
      contains(o) { return o === el || el.children.indexOf(o) >= 0; },
      querySelector(sel) {
        if (sel === '.modalbox') return box;
        if (sel === '[data-a="peektog"]') return btn;
        if (sel === '.pd-peek-handle') {
          return box.children.find((c) => String(c.className).indexOf('pd-peek-handle') >= 0) || handle;
        }
        return null;
      },
    };
    return el;
  }
  const btn = makeEl('pd-peek-tog');
  const handle = makeEl('pd-peek-handle');
  const box = makeEl('modalbox');
  const wrap = makeEl('modal anidetail dl-c pd-split');
  const sw = { checked: true };
  const document = {
    getElementById(id) { return id === 'pdPeekSw' ? sw : null; },
    addEventListener(t, fn) { (docListeners[t] = docListeners[t] || []).push(fn); },
    dispatchEvent(ev) { (docListeners[ev.type] || []).forEach((fn) => fn(ev)); return true; },
    createElement() { return makeEl(''); },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document,
    post(p, b) { posts.push([p, b]); return Promise.resolve({ ok: true }); },
    MHCFG: { get() { return Promise.resolve({ config: { pdPeekDefault: cfgDefault } }); } },
    matchMedia() { return { matches: false }; },
    addEventListener() {}, removeEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.CustomEvent = function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; };
  vm.createContext(sandbox);
  vm.runInContext(read('anime-peek.js'), sandbox, { filename: 'anime-peek.js' });
  return { sandbox, MHPEEK: sandbox.MHPEEK, wrap, btn, handle, box, sw, posts };
}

test('MHPEEK.toggle/handle 只切当前状态不写默认配置，defaultPeek 仍从配置读取', async () => {
  const h = makePeekHarness(false);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.MHPEEK.defaultPeek(), false, '初始默认态应按配置 pdPeekDefault:false 载入');
  assert.equal(h.sw.checked, true, 'anime-peek 载入默认态不改写 #pdPeekSw（由设置自身同步）');
  assert.equal(h.posts.length, 0, '载入默认态不写配置');

  h.MHPEEK.toggle(h.wrap);
  assert.equal(h.wrap.classList.contains('pd-peek'), true, 'toggle 应收起左页');
  assert.equal(h.posts.length, 0, 'toggle 不收写 /api/config');
  assert.equal(h.MHPEEK.defaultPeek(), false, 'toggle 不改 defaultPeek 默认态');
  assert.equal(h.sw.checked, true, 'toggle 不改 #pdPeekSw 设置开关');
  assert.equal(h.btn.attrs['aria-label'], '展开左页', '收起后头部切换键文案为展开左页');

  h.MHPEEK.toggle(h.wrap);
  assert.equal(h.wrap.classList.contains('pd-peek'), false, '再次 toggle 应展开');
  assert.equal(h.posts.length, 0, '再次 toggle 仍不写配置');
  assert.equal(h.MHPEEK.defaultPeek(), false);
  assert.equal(h.sw.checked, true);
  assert.equal(h.btn.attrs['aria-label'], '收起左页');

  const unbind = h.MHPEEK.attach(h.wrap);
  const hEl = h.box.children[h.box.children.length - 1];
  assert.equal(hEl.className, 'pd-peek-handle', 'attach 应插入切换键');
  assert.equal(hEl.type, 'button', 'handle 应为原生 button 切换键');
  assert.equal(hEl.attrs['aria-hidden'], undefined, 'handle 不应 aria-hidden');
  assert.equal(hEl.attrs['aria-label'], '收起左页', '展开态 handle aria-label 为收起左页');
  assert.equal(hEl.title, '收起左页');
  hEl.handlers.click[0]({ stopPropagation() {}, preventDefault() {} });
  assert.equal(h.wrap.classList.contains('pd-peek'), true, '点切换键应收起左页');
  assert.equal(hEl.attrs['aria-label'], '展开左页', '收起态 handle aria-label 为展开左页');
  assert.equal(hEl.title, '展开左页');
  assert.equal(h.posts.length, 0, 'handle 切换不写配置');
  assert.equal(h.MHPEEK.defaultPeek(), false, 'handle 切换不改默认态');
  assert.equal(h.sw.checked, true, 'handle 切换不改 #pdPeekSw');
  if (unbind) unbind();

  h.sandbox.document.dispatchEvent(new h.sandbox.CustomEvent('mh-pd-peek', { detail: { on: true } }));
  assert.equal(h.MHPEEK.defaultPeek(), true, '仅设置 #pdPeekSw 发出的 mh-pd-peek 更新默认态');
  assert.equal(h.posts.length, 0, '默认态更新不由切换键触发写配置');

  const peek = read('anime-peek.js');
  assert.ok(!peek.includes('/api/config'), 'anime-peek.js 切换键不再写 /api/config');
  assert.ok(!peek.includes('persistDefault'), 'anime-peek.js 不再持久化默认态');
  assert.ok(!peek.includes('pointermove'), 'handle 不再走拖拽阈值逻辑');

  const detail = read('anime-detail.js');
  assert.ok(!detail.includes('peek: false'), 'anime-detail.js 不得固定传 peek:false 强制展开');
  assert.ok(detail.includes('MHPEEK.defaultPeek'), '进详情停靠应读取 MHPEEK.defaultPeek()');
  const bind = read('player/dom-bind.js');
  assert.ok(/hostModal\.classList\.toggle\('pd-peek', S\.pdPeekDefault !== false\)/.test(bind), 'mount 应按 S.pdPeekDefault 显式同步 pd-peek');
  const mini = read('player/mini.js');
  assert.ok(mini.includes('mh-pd-peek'), 'mini.js 应监听 mh-pd-peek 同步 S.pdPeekDefault');
  const settings = read('player-settings.js');
  assert.ok(settings.includes('mh-pd-peek'), 'player-settings.js 应监听 mh-pd-peek 同步开关');
});
