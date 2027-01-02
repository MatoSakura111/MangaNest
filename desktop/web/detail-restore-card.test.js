'use strict';
/* FIX4-CLEAN：左页撤回（restoreDetail）后同宿主恢复 cardClosed=false、pd-split 与视频洞刷新。
   真加载 player-dock.js + 真实 dom-bind.paintUnder；settle 用计数桩。 */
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
    tagName: tag || 'DIV', id: '', hidden: false, style: {}, children: [], parentNode: null,
    classList: {
      add(...cs) { cs.forEach((c) => set.add(c)); },
      remove(...cs) { cs.forEach((c) => set.delete(c)); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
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
    setAttribute() {}, addEventListener() {},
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
  const counters = { paint: 0, settle: 0 };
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
  const realDom = vm.runInContext(
    'window.MHPD_DOM({ S: {}, ICON: {}, $: function () { return null; }, A: null, ANIM_MS: 0, VOL_SCALE: 2, DOTS: "" })',
    sandbox
  );
  const src = read('player-dock.js');
  const noopNames = new Set();
  const re = /C\.([A-Za-z_$][\w$]*)/g;
  let mm;
  while ((mm = re.exec(src))) noopNames.add(mm[1]);
  const keepOwn = new Set(['S', 'ICON', '$', 'A', 'ANIM_MS', 'BARS_MS', 'EDGE_TOP', 'EDGE_BOT',
    'EDGE_DWELL', 'DOTS', 'VOL_SCALE', 'ensure', 'close', 'floatIn', 'SRC',
    'host', 'mount', 'paintUnder', 'clearUnder', 'releaseDock', 'setQueue']);
  noopNames.forEach((n) => { if (keepOwn.has(n)) noopNames.delete(n); });
  noopNames.delete('settle');
  const makeNoops = () => {
    const o = {};
    noopNames.forEach((n) => { o[n] = function () {}; });
    o.maybePromptEnhanceOnce = () => Promise.resolve(true);
    return o;
  };
  const root = fakeNode('pdock');
  const state = { S: null, mountHost: null };
  const hostStub = () => Promise.resolve({ ok: true });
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
      paintUnder: (h) => { counters.paint++; return realDom.paintUnder(h); },
      clearUnder: realDom.clearUnder,
    });
  };
  const noopFactory = () => Object.assign({}, makeNoops());
  ['MHPD_MENU_UI', 'MHPD_PAINT', 'MHPD_ENH_PROMPT', 'MHPD_ENH', 'MHPD_CHAPTERS',
    'MHPD_DANMAKU_UI', 'MHPD_LOOK', 'MHPD_KEYS', 'MHPD_CTX'].forEach((k) => {
    sandbox.window[k] = noopFactory;
  });
  sandbox.window.MHPD_STAGE = () => {
    const o = makeNoops();
    o.settle = () => { counters.settle++; };
    return o;
  };
  sandbox.window.MHPD_MINI = () => ({ syncMiniHost() { return Promise.resolve(); } });
  sandbox.window.MHPD_ONSRC = () => ({
    setOnsrc() {}, setSrcPending() {}, watchFail() {}, clearFail() {}, paintSrcChip() {},
  });
  vm.runInContext(src, sandbox);
  return {
    MHPLAYER: sandbox.window.MHPLAYER,
    docNodes, counters,
    getState: () => state.S,
    setMountHost(h) { state.mountHost = h; },
    async open() {
      const p = this.MHPLAYER.ensure();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
    },
  };
}

test('reopenCard 同宿主：清 cardClosed、恢复 pd-split 并调用 paintUnder/settle', async () => {
  const h = makeHarness();
  const host = fakeNode('modal anidetail dl-c');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();
  assert.equal(h.MHPLAYER.isOpen(), true, '播放器已打开');
  assert.equal(h.getState().wrap, host, '停靠在当前详情 wrap');

  h.MHPLAYER.cardClosed();
  assert.equal(h.getState().cardClosed, true, 'cardClosed 置位');
  host.classList.remove('pd-split');
  h.counters.paint = 0;
  h.counters.settle = 0;

  assert.equal(h.MHPLAYER.reopenCard(host, false), true, '同宿主 reopenCard 返回 true');
  assert.equal(h.getState().cardClosed, false, '同宿主撤回后 S.cardClosed 复位');
  assert.equal(host.classList.contains('pd-split'), true, 'pd-split 恢复');
  assert.equal(host.classList.contains('pd-peek'), false, 'peek:false 展开左页');
  assert.equal(h.counters.paint >= 1, true, '调用 paintUnder 刷新视频洞');
  assert.equal(h.counters.settle >= 1, true, '调用 settle 刷新布局');
});

test('reopenCard 保留 peek:true 收起态；换宿主仍走 redock', async () => {
  const h = makeHarness();
  const host = fakeNode('modal anidetail dl-c pd-split pd-peek');
  h.docNodes.push(host);
  h.setMountHost(host);
  await h.open();
  h.MHPLAYER.cardClosed();
  assert.equal(h.MHPLAYER.reopenCard(host, true), true);
  assert.equal(host.classList.contains('pd-peek'), true, 'peek:true 保持收起');
  assert.equal(h.getState().cardClosed, false);

  const other = fakeNode('modal anidetail dl-c');
  h.docNodes.push(other);
  assert.equal(h.MHPLAYER.reopenCard(other, false), true, '换宿主委托 redock 成功');
  assert.equal(h.getState().wrap, other, '播放器已换宿主');
  assert.equal(other.classList.contains('pd-split'), true);
  assert.equal(h.getState().cardClosed, false);
});
