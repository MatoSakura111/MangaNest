'use strict';
/* 小窗（独立顶层 owned 小窗）前端回归：
   - player/mini.js 真函数：缩/还原只发宿主命令、不搬 .pdock、不建 #pdMini DOM；
     __mhMiniAction 路由；syncMiniVisible 随 shell-full 切显隐。
   - player/stage.js 真函数：S.mini 时不再挖洞/发 layout，也不再给 body 加 pd-mini。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function fakeClassList(initial) {
  const set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  return {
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
  };
}

function makeMiniHarness() {
  const hostCalls = [];
  const counts = { syncLayer: 0, settle: 0, closed: 0, clickDrop: 0, post: 0, gotoTab: [] };
  let observerCb = null;
  const body = {
    dataset: { tab: 'anime' },
    classList: fakeClassList(''),
  };
  const document = {
    body,
    dispatchEvent() { return true; },
    createElement() { throw new Error('player/mini.js 不应再创建小窗 DOM'); },
    addEventListener() {},
    getElementById() { return null; },
  };
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe(target) { if (target === body) observerCb = this.cb; }
    disconnect() {}
  }
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    setTimeout() { return 0; }, clearTimeout() {},
    CustomEvent: function CustomEvent(name, init) { this.type = name; this.detail = init && init.detail; },
    MutationObserver: FakeMutationObserver,
    document,
    innerWidth: 1280, innerHeight: 720,
    toast() {},
  };
  sandbox.window = sandbox;
  sandbox.MHROUTER = { back() { counts.esc = (counts.esc || 0) + 1; } };
  sandbox.gotoTab = function (tab, opts) { counts.gotoTab.push([tab, opts]); };
  vm.createContext(sandbox);
  vm.runInContext(read('player/mini.js'), sandbox);
  const factory = sandbox.window.MHPD_MINI;
  assert.equal(typeof factory, 'function', 'player/mini.js 必须导出 window.MHPD_MINI');

  const root = { id: 'pdock', parentNode: null };
  const wrap = { id: 'wrap', parentNode: null };
  const S = {
    open: true, root, wrap,
    mini: false, miniTab: '', pdMiniCfg: true, pdPeekDefault: true,
    hostKind: 'detail', cardClosed: false, full: false,
  };
  const C = {
    S,
    $: () => null,
    host(name, arg) { hostCalls.push(arg === undefined ? [name] : [name, arg]); return Promise.resolve({ ok: true }); },
    clickDrop() { counts.clickDrop++; },
    close() { counts.closed++; },
    postJSON(pathName, data) { counts.post++; counts.lastPost = [pathName, data]; return Promise.resolve({ ok: true }); },
    getJSON: () => Promise.resolve({ config: { pdMini: true, pdPeekDefault: false } }),
    syncLayer() { counts.syncLayer++; },
    settle() { counts.settle++; },
  };
  const mini = factory(C);
  return {
    sandbox, document, body, S, C, mini, counts, hostCalls,
    fireBodyClass() { if (observerCb) observerCb([]); },
    names: () => hostCalls.map((c) => c[0]),
  };
}

test('shrinkToMini：调 mh_player_mini_enter(320×180)，不搬 S.root、不建 #pdMini DOM', () => {
  const h = makeMiniHarness();
  assert.equal(h.mini.shrinkToMini('anime'), true);
  assert.equal(h.S.mini, true);
  assert.equal(h.S.miniTab, 'anime');
  assert.equal(h.hostCalls[0][0], 'mh_player_mini_enter', '进入小窗应调宿主 enter');
  assert.equal(h.hostCalls[0][1].w, 320, '小窗宽 320');
  assert.equal(h.hostCalls[0][1].h, 180, '小窗高 180');
  assert.equal(h.S.root.parentNode, null, 'S.root 不得被搬进小窗 DOM');
  assert.ok(!h.hostCalls.some((c) => c[0] === 'mh_player_layout'), '小窗态不向主窗发 layout');
  assert.equal(h.counts.syncLayer, 1, '进入小窗后刷新主窗层状态');
  assert.ok(h.names().includes('mh_player_mini_visible'), '进入后同步小窗可见性');
  assert.equal(h.hostCalls.find((c) => c[0] === 'mh_player_mini_visible')[1], true);
  assert.equal(h.S.pdMiniCfg, true, '小窗开关配置保持');
});

test('finishRestoreMini：调 mh_player_mini_leave 并恢复主窗层', () => {
  const h = makeMiniHarness();
  h.mini.shrinkToMini('anime');
  h.hostCalls.length = 0;
  const syncBefore = h.counts.syncLayer;
  assert.equal(h.mini.finishRestoreMini(), true);
  assert.equal(h.S.mini, false);
  assert.deepEqual(h.hostCalls, [['mh_player_mini_leave']], '还原应调宿主 leave');
  assert.equal(h.counts.syncLayer, syncBefore + 1, '还原后刷新主窗层');
  assert.ok(h.counts.settle >= 1, '还原后 settle 重算几何');
  assert.equal(h.mini.finishRestoreMini(), false, '非小窗态重复还原应 no-op');
});

test('__mhMiniAction：toggle/toggleAuto/restore/close/esc 路由到正确目标', () => {
  const h = makeMiniHarness();
  h.sandbox.__mhMiniAction('toggle');
  assert.equal(h.counts.clickDrop, 1, 'toggle 先 clickDrop');
  assert.deepEqual(h.hostCalls[h.hostCalls.length - 1], ['mh_player_cmd', 'toggle']);

  h.S.mini = false;
  h.sandbox.__mhMiniAction('toggleAuto');
  assert.equal(h.S.pdMiniCfg, false, 'toggleAuto 翻转 pdMini 配置');
  assert.equal(h.counts.post, 1, 'toggleAuto 写回 /api/config');
  assert.equal(h.counts.lastPost[0], '/api/config');
  assert.equal(h.counts.lastPost[1].pdMini, false, '写回 pdMini:false');

  h.S.mini = true; h.S.miniTab = 'anime';
  h.body.dataset.tab = 'lib';
  h.sandbox.__mhMiniAction('restore');
  assert.equal(h.counts.gotoTab.length, 1, 'restore 在其它标签时应切回原标签');
  assert.equal(h.counts.gotoTab[0][0], 'anime');

  h.sandbox.__mhMiniAction('close');
  assert.equal(h.counts.closed, 1, 'close 调播放器 close()');

  h.sandbox.__mhMiniAction('esc');
  assert.equal(h.counts.esc, 1, 'esc 走 MHROUTER.back');
});

test('syncMiniVisible：shell-full 时传 false，退出 shell-full 传 true，仅 S.mini 生效', () => {
  const h = makeMiniHarness();
  h.mini.shrinkToMini('anime');
  const vis = () => h.hostCalls.filter((c) => c[0] === 'mh_player_mini_visible');
  assert.equal(vis()[vis().length - 1][1], true);

  h.body.classList.add('shell-full');
  h.fireBodyClass();
  assert.equal(vis()[vis().length - 1][1], false, 'shell-full 应隐藏小窗');

  h.body.classList.remove('shell-full');
  h.fireBodyClass();
  assert.equal(vis()[vis().length - 1][1], true, '退出 shell-full 应恢复显示');

  h.mini.finishRestoreMini();
  const n = h.hostCalls.length;
  h.body.classList.add('shell-full');
  h.fireBodyClass();
  assert.equal(h.hostCalls.length, n, '非小窗态 body class 变化不发可见性命令');
});

test('onTabLeave/onTabEnter：播放中切标签缩成小窗，回原标签还原', () => {
  const h = makeMiniHarness();
  h.mini.onTabLeave('anime', 'lib');
  assert.equal(h.S.mini, true);
  assert.equal(h.S.miniTab, 'anime');
  assert.ok(h.names().includes('mh_player_mini_enter'));

  h.mini.onTabEnter('lib');
  assert.equal(h.S.mini, true, '进入其它标签不还原');
  h.mini.onTabEnter('anime');
  assert.equal(h.S.mini, false, '回到原标签还原');
  assert.ok(h.names().includes('mh_player_mini_leave'));
});

test('miniCfgLoad：读 config 同步 pdMini/pdPeekDefault，pdMini=false 时缩态自动还原', async () => {
  const h = makeMiniHarness();
  h.C.getJSON = () => Promise.resolve({ config: { pdMini: false, pdPeekDefault: false } });
  await h.mini.miniCfgLoad();
  assert.equal(h.S.pdMiniCfg, false);
  assert.equal(h.S.pdPeekDefault, false);
});

/* ---------------- mini-page.js 真函数 ---------------- */
function makeMiniPageHarness(opts) {
  opts = opts || {};
  const calls = [];
  const rafQ = [];
  let rafSeq = 0;
  let intervalFn = null;
  const els = {};
  function mkEl(id) {
    const set = new Set();
    const listeners = {};
    const el = {
      id, innerHTML: '', title: '', onclick: null,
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
      setAttribute(k, v) { el['attr_' + k] = v; },
      addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
      fire(t, ev) { (listeners[t] || []).forEach((fn) => fn(ev)); },
      setPointerCapture() {},
    };
    return el;
  }
  ['pdMini', 'pdMiniGrip', 'pdMiniStage', 'pdMiniPlay', 'pdMiniAuto', 'pdMiniRestore', 'pdMiniClose', 'pdMiniRs']
    .forEach((id) => { els[id] = mkEl(id); });
  const body = {
    classList: fakeClassList(opts.miniwin === false ? '' : 'miniwin'),
  };
  const document = {
    body, hidden: false,
    getElementById(id) { return els[id] || null; },
    addEventListener() {},
  };
  function XHR() { this.readyState = 0; }
  XHR.prototype.open = function () {};
  XHR.prototype.send = function () {
    this.readyState = 4;
    this.responseText = JSON.stringify({ config: { pdMini: opts.pdMini } });
    if (this.onreadystatechange) this.onreadystatechange();
  };
  const api = {
    mh_player_mini_cmd(action) { calls.push(['cmd', action]); return Promise.resolve({ ok: true }); },
    mh_player_mini_drag() { calls.push(['drag']); return Promise.resolve({ ok: true }); },
    mh_player_mini_resize(size) { calls.push(['resize', size.w, size.h]); return Promise.resolve({ ok: true }); },
    mh_player_state() { calls.push(['state']); return Promise.resolve({ phase: opts.phase || 'playing' }); },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    setTimeout() { return 0; }, clearTimeout() {},
    setInterval(fn) { intervalFn = fn; return 1; },
    requestAnimationFrame(fn) { rafQ.push(fn); return ++rafSeq; },
    cancelAnimationFrame(id) { const i = rafQ.findIndex((_, k) => k + 1 === id); if (i >= 0) rafQ.splice(i, 1); },
    XMLHttpRequest: XHR,
    document,
    screen: { availWidth: 1920, availHeight: 1080 },
    innerWidth: 320, innerHeight: 180,
    manganest: { api },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('mini-page.js'), sandbox);
  const ev = (o) => Object.assign({ button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} }, o);
  return { sandbox, els, calls, ev, flushRaf: () => { const q = rafQ.splice(0, rafQ.length); q.forEach((fn) => fn(0)); } };
}

test('mini-page.js：按钮/拖动/缩放/键盘转发宿主命令，缩放锁 16:9 与上下限', async () => {
  const h = makeMiniPageHarness({ pdMini: false, phase: 'playing' });
  await Promise.resolve();
  assert.equal(h.els.pdMiniAuto.classList.contains('on'), false, '读 /api/config pdMini=false 时开关为关');

  h.els.pdMiniPlay.onclick({ stopPropagation() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'toggle'], '播放/暂停 → cmd toggle');
  h.els.pdMiniAuto.onclick({ stopPropagation() {} });
  assert.equal(h.els.pdMiniAuto.classList.contains('on'), true, 'toggleAuto 本地翻转 on 态');
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'toggleAuto']);
  h.els.pdMiniRestore.onclick({ stopPropagation() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'restore']);
  h.els.pdMiniClose.onclick({ stopPropagation() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'close']);

  h.els.pdMiniGrip.fire('pointerdown', h.ev({ clientX: 20, clientY: 20 }));
  assert.deepEqual(h.calls[h.calls.length - 1], ['drag'], '拖动手柄 → 宿主系统拖动');

  const rs = h.els.pdMiniRs;
  rs.fire('pointerdown', h.ev({ pointerId: 2, clientX: 320, clientY: 180 }));
  rs.fire('pointermove', h.ev({ pointerId: 2, clientX: 5000, clientY: 5000 }));
  h.flushRaf();
  assert.deepEqual(h.calls[h.calls.length - 1], ['resize', 384, 216], '上限锁屏宽/5 且高≤屏高/5（16:9）');
  rs.fire('pointermove', h.ev({ pointerId: 2, clientX: -5000, clientY: -5000 }));
  h.flushRaf();
  assert.deepEqual(h.calls[h.calls.length - 1], ['resize', 160, 90], '下限 160×90');
  rs.fire('pointerup', h.ev({ pointerId: 2 }));
  assert.deepEqual(h.calls[h.calls.length - 1], ['resize', 160, 90], '松手补发最终尺寸');

  h.sandbox.onkeydown({ key: 'Escape', preventDefault() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'esc'], 'Esc → cmd esc');
  h.sandbox.onkeydown({ key: ' ', preventDefault() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'toggle'], 'Space → cmd toggle');
});

test('mini-page.js：主页面（无 body.miniwin）加载为 no-op', () => {
  const h = makeMiniPageHarness({ miniwin: false });
  assert.ok(!h.els.pdMiniPlay.onclick, '主页面不绑定播放按钮');
  h.els.pdMiniRs.fire('pointerdown', h.ev({ clientX: 1, clientY: 1 }));
  assert.equal(h.calls.length, 0, '主页面加载 mini-page.js 不发任何宿主调用');
  assert.equal(h.sandbox.onkeydown, undefined, '主页面不挂 keydown');
});

/* ---------------- player/stage.js 真函数 ---------------- */
test('stage.js：S.mini 时 layoutOnce 返回 false 且不发 mh_player_layout；syncLayer 不切 pd-mini', () => {
  const hostCalls = [];
  const bodyClass = fakeClassList('');
  const sandbox = {
    console, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    document: {
      body: { classList: bodyClass },
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      getElementById() { return null; },
    },
    innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    setTimeout() { return 0; }, clearTimeout() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('player/stage.js'), sandbox);
  const factory = sandbox.window.MHPD_STAGE;
  assert.equal(typeof factory, 'function', 'player/stage.js 必须导出 window.MHPD_STAGE');
  const S = {
    open: true, mini: true, full: false, vidShown: true, root: null, wrap: null,
    st: null, holeKey: '', sentVid: null,
  };
  const C = {
    S, ICON: {}, $: () => null,
    BARS_MS: 1700, EDGE_TOP: 38, EDGE_BOT: 56, EDGE_DWELL: 120,
    host(name, arg) { hostCalls.push([name, arg]); return Promise.resolve({ ok: true }); },
  };
  const stage = factory(C);

  assert.equal(stage.layoutOnce(), false, '小窗态主窗不计算几何');
  assert.equal(hostCalls.filter((c) => c[0] === 'mh_player_layout').length, 0, '小窗态不发 mh_player_layout');

  stage.syncLayer();
  assert.equal(bodyClass.contains('pd-mini'), false, 'syncLayer 不再切 body.pd-mini');
  assert.equal(bodyClass.contains('pd-vid'), false, '小窗态 body.pd-vid 为 false');

  S.mini = false;
  stage.syncLayer();
  assert.equal(bodyClass.contains('pd-vid'), true, '非小窗态恢复 body.pd-vid');
  assert.equal(bodyClass.contains('pd-mini'), false, '始终不产生 body.pd-mini');
});
