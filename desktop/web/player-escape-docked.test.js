'use strict';
/* ROOT-PLAYER-ESC：停靠播放器返回语义审计与回归守卫。
   真加载 player-dock.js + player/dom-bind.js（releaseDock/paintUnder/clearUnder），
   层模块用可观测桩记录调用，校验 MHPLAYER.escape()/close()/mh-player-gone/cardClosed 契约。 */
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
  const docListeners = {};
  const events = [];
  const layer = {
    ctx: false,
    ctxCloseCalls: 0,
    menuCloseCalls: 0,
    nextCardCalls: 0,
    fullCalls: [],
  };
  let cancelOnlineCount = 0;
  const document = {
    body,
    documentElement: { style: { setProperty() {} } },
    getElementById() { return null; },
    querySelector(sel) { const m = matchSelector(sel, docNodes); return m.length ? m[0] : null; },
    querySelectorAll(sel) { return matchSelector(sel, docNodes).slice(); },
    contains(el) { return el === body || docNodes.indexOf(el) >= 0; },
    addEventListener(type, fn) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const a = docListeners[type];
      if (!a) return;
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    dispatchEvent(ev) {
      events.push(ev.type);
      const a = (docListeners[ev.type] || []).slice();
      for (const fn of a) fn(ev);
      return true;
    },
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
    MH_ONSRC_CANCEL() { cancelOnlineCount += 1; },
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
    o.setFull = function (on, fromKey) {
      layer.fullCalls.push([!!on, fromKey]);
      if (state.S) state.S.full = !!on;
    };
    o.closeMenu = function () {
      if (!state.S || !state.S.menu) return;
      state.S.menu = '';
      layer.menuCloseCalls += 1;
    };
    o.nextCardStay = function () {
      if (!state.S || state.S.nextCard !== 'showing') return;
      state.S.nextCard = 'dismissed';
      layer.nextCardCalls += 1;
    };
    o.ctxOpen = function () { return layer.ctx; };
    o.ctxClose = function () {
      if (!layer.ctx) return;
      layer.ctx = false;
      layer.ctxCloseCalls += 1;
    };
    return o;
  };

  const root = fakeNode('pdock');
  const state = { S: null, C: null, mountHost: null, hostCalls: [] };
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
    });
  };
  const noopFactory = () => Object.assign({}, makeNoops());
  ['MHPD_PAINT', 'MHPD_ENH_PROMPT', 'MHPD_ENH', 'MHPD_CHAPTERS', 'MHPD_DANMAKU_UI',
    'MHPD_LOOK', 'MHPD_KEYS', 'MHPD_MENU_UI', 'MHPD_CTX']
    .forEach((k) => { sandbox.window[k] = noopFactory; });
  sandbox.window.MHPD_STAGE = () => Object.assign({}, makeNoops(), {
    settle() {},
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
    sandbox, document, docNodes, MHPLAYER, state, events, layer,
    get C() { return state.C; },
    get S() { return state.S; },
    get cancelOnlineCount() { return cancelOnlineCount; },
    setMountHost(h) { state.mountHost = h; },
    goneEvents() { return events.filter((t) => t === 'mh-player-gone').length; },
    async open() {
      const p = MHPLAYER.ensure();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    },
  };
}

async function flush(n) {
  for (let i = 0; i < (n || 12); i += 1) await Promise.resolve();
}

async function openedHarness() {
  const h = makeHarness();
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true, 'ensure() 应已打开播放器');
  assert.equal(h.MHPLAYER.isDockedIn(host), true, '停靠宿主 isDockedIn 为 true');
  return { h, host };
}

test('escape() 逐层消费：右键菜单→抽屉→连播卡→全屏，每层不关播放器不派 mh-player-gone', async () => {
  const { h, host } = await openedHarness();
  h.layer.ctx = true;
  h.S.menu = 'enh';
  h.S.nextCard = 'showing';
  h.S.full = true;

  h.MHPLAYER.escape();
  assert.equal(h.layer.ctxCloseCalls, 1, '最上层右键菜单只收菜单');
  assert.equal(h.layer.menuCloseCalls, 0);
  assert.equal(h.layer.nextCardCalls, 0);
  assert.equal(h.layer.fullCalls.length, 0);
  assert.equal(h.MHPLAYER.isOpen(), true, '收菜单不得关播放器');

  h.S.escAt = 0;
  h.MHPLAYER.escape();
  assert.equal(h.layer.menuCloseCalls, 1, '第二层抽屉只收抽屉');
  assert.equal(h.S.menu, '');
  assert.equal(h.layer.nextCardCalls, 0);
  assert.equal(h.layer.fullCalls.length, 0);
  assert.equal(h.MHPLAYER.isOpen(), true, '收抽屉不得关播放器');

  h.S.escAt = 0;
  h.MHPLAYER.escape();
  assert.equal(h.layer.nextCardCalls, 1, '连播卡只退连播卡（留在本集）');
  assert.equal(h.S.nextCard, 'dismissed');
  assert.equal(h.layer.fullCalls.length, 0, '退连播卡不连带退全屏');
  assert.equal(h.S.full, true, '全屏仍保持');
  assert.equal(h.MHPLAYER.isOpen(), true);

  h.S.escAt = 0;
  h.MHPLAYER.escape();
  assert.equal(h.layer.fullCalls.length, 1, '全屏层只退全屏');
  assert.deepEqual(h.layer.fullCalls[0], [false, true], 'Esc 退全屏保持栏状态（fromKey=true）');
  assert.equal(h.S.full, false);
  assert.equal(h.MHPLAYER.isOpen(), true, '退全屏不得关播放器');
  assert.equal(h.MHPLAYER.isDockedIn(host), true, '停靠宿主未变');
  assert.equal(h.goneEvents(), 0, '未真正关闭前不得派 mh-player-gone');
});

test('停靠详情左页仍开：escape() 只关播放器一层，不派 mh-player-gone、不置 cardClosed、不动左页', async () => {
  const { h, host } = await openedHarness();
  const other = fakeNode('modal anidetail dl-c');
  h.docNodes.push(other);
  assert.equal(h.MHPLAYER.isDockedIn(other), false, '非当前宿主 isDockedIn 为 false');

  const q = {
    items: [{ label: 'e1', path: 'S/e1.mkv' }, { label: 'e2', path: 'S/e2.mkv' }],
    play(i) { h.state.posts.push({ url: '/api/anime/open', i }); },
  };
  h.MHPLAYER.setQueue(q.items, 0, q.play, { series: 'S' });
  assert.equal(h.C.queueHas(), true);
  h.state.posts = [];
  const beforeCancel = h.cancelOnlineCount;
  let sawOpenDuringGone = null;
  h.document.addEventListener('mh-player-gone', () => {
    sawOpenDuringGone = h.MHPLAYER.isOpen();
  });

  h.MHPLAYER.escape();
  await flush(16);

  assert.equal(h.MHPLAYER.isOpen(), false, 'escape 应关闭停靠播放器');
  assert.equal(h.MHPLAYER.isDockedIn(host), false, '关闭后 isDockedIn 变 false');
  assert.equal(h.goneEvents(), 0, '左页仍开的普通停靠关闭不得误派 mh-player-gone');
  assert.equal(sawOpenDuringGone, null, '未派发事件');
  assert.equal(h.S.cardClosed, false, '不得置 cardClosed');
  assert.equal(h.docNodes.indexOf(host) >= 0, true, '宿主详情页保留在文档中，不连带关闭左页');
  assert.equal(host.classList.contains('pd-split'), false, '关闭播放器后清理停靠类');
  assert.equal(h.S.wrap, null, '关闭后不残留宿主引用');
  assert.equal(h.S.queue, null, '正常关闭清空队列');
  assert.equal(h.C.queueHas(), false, '旧队列失效');
  assert.equal(h.state.posts.length, 0, '关闭后旧队列回调不得再触发打开');
  assert.ok(h.cancelOnlineCount > beforeCancel, '关闭必须调用 cancelOnlinePlay');
  assert.ok(h.state.hostCalls.some((c) => c[0] === 'mh_player_detach'), '关闭应 detach 视频子窗');
});

test('停靠详情左页已收起（cardClosed）：escape() 真正关闭后只派一次 mh-player-gone，重复 escape/close 不重复不抛错', async () => {
  const { h, host } = await openedHarness();
  const seen = [];
  h.document.addEventListener('mh-player-gone', () => {
    seen.push({ open: h.MHPLAYER.isOpen(), docked: h.MHPLAYER.isDockedIn(host), cardClosed: h.S.cardClosed });
  });

  h.MHPLAYER.cardClosed();
  assert.equal(h.S.cardClosed, true, 'cardClosed() 置位');

  h.MHPLAYER.escape();
  h.MHPLAYER.escape();            /* 同拍连按：闸门拦住，不重复关闭 */
  await flush(16);

  assert.equal(h.MHPLAYER.isOpen(), false);
  assert.equal(h.goneEvents(), 1, 'mh-player-gone 仅派发一次');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].open, false, '事件只在播放器真正关闭后派发');
  assert.equal(seen[0].docked, false, '事件派发时已不在停靠态');
  assert.equal(seen[0].cardClosed, false, '事件派发时 cardClosed 已复位，监听方可安全收尾');
  assert.equal(h.S.cardClosed, false, '关闭后 cardClosed 复位');

  /* 关闭完成后再按 Esc / 再调 close()：静默 no-op，不抛错、不重复派事件 */
  h.S.escAt = 0;
  assert.doesNotThrow(() => h.MHPLAYER.escape());
  await assert.doesNotReject(Promise.resolve(h.MHPLAYER.close()));
  await flush(8);
  assert.equal(h.MHPLAYER.isOpen(), false);
  assert.equal(h.goneEvents(), 1, '重复 escape/close 不得重复派发 mh-player-gone');
});

test('cardClosed()/close(true)/reopenCard：关闭态不残留 cardClosed，静默关闭保留新队列，撤回清状态', async () => {
  const { h, host } = await openedHarness();
  h.MHPLAYER.cardClosed();
  assert.equal(h.S.cardClosed, true);
  assert.equal(h.MHPLAYER.reopenCard(host, false), true, '同宿主 reopenCard 成功');
  assert.equal(h.S.cardClosed, false, 'reopenCard 清 cardClosed');
  assert.equal(host.classList.contains('pd-split'), true, 'reopenCard 恢复 pd-split');

  h.MHPLAYER.close();
  await flush(16);
  assert.equal(h.MHPLAYER.isOpen(), false);
  const beforeCancel = h.cancelOnlineCount;

  /* 播放器已关闭：cardClosed() 不得把残留态写进下一次会话 */
  h.MHPLAYER.cardClosed();
  assert.equal(h.S.cardClosed, false, '关闭态 cardClosed() 不置位');

  /* 静默 close(true) 不得清掉调用方刚为下一会话设好的队列 */
  const q = {
    items: [{ label: 'e1', path: 'Q/e1.mkv' }, { label: 'e2', path: 'Q/e2.mkv' }],
    play() {},
  };
  h.MHPLAYER.setQueue(q.items, 0, q.play, { series: 'Q' });
  const keptQ = h.S.queue;
  const keptTok = h.S.queueToken;
  await h.MHPLAYER.close(true);
  assert.equal(h.S.queue, keptQ, 'close(true) 保留新设队列');
  assert.equal(h.S.queueToken, keptTok, 'close(true) 不推进 queueToken');
  assert.equal(h.C.queueHas(), true);
  assert.ok(h.cancelOnlineCount > beforeCancel, '已关闭态 close(true) 仍调用 cancelOnlinePlay');

  /* 正常 close() 才清队作废旧会话 */
  await h.MHPLAYER.close();
  assert.equal(h.S.queue, null, '正常 close() 清空队列');
  assert.equal(h.C.queueHas(), false, '正常 close() 后旧队列失效');

  /* 新会话重置 cardClosed/escAt，关闭不再误派 mh-player-gone */
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true);
  assert.equal(h.S.cardClosed, false, '新会话 cardClosed 复位');
  h.MHPLAYER.escape();
  await flush(16);
  assert.equal(h.MHPLAYER.isOpen(), false);
  assert.equal(h.goneEvents(), 0, '新会话普通停靠关闭不得因残留 cardClosed 误派事件');
});
