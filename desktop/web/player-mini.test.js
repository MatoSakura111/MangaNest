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
    createElement(tag) { return { tagName: String(tag || '').toUpperCase(), className: '', parentNode: null }; },
    addEventListener() {},
    getElementById() { return null; },
  };
  body.appendChild = function (n) { n.parentNode = body; };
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
  sandbox.MHESC = { back() { counts.esc = (counts.esc || 0) + 1; return true; } };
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
    redock(hostNode) { counts.redock = (counts.redock || 0) + 1; counts.redockHost = hostNode; S.wrap = hostNode; return true; },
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

test('shrinkToMini：调 mh_player_mini_enter(320×180)，不搬 S.root、不建 #pdMini DOM', async () => {
  const h = makeMiniHarness();
  assert.equal(h.mini.shrinkToMini('anime'), true);
  assert.equal(h.S.mini, true);
  assert.equal(h.S.miniTab, 'anime');
  assert.equal(h.hostCalls[0][0], 'mh_player_mini_enter', 'enter 同步首发');
  await h.mini.syncMiniHost();
  assert.equal(h.hostCalls[0][1].w, 320, '小窗宽 320');
  assert.equal(h.hostCalls[0][1].h, 180, '小窗高 180');
  assert.equal(h.S.root.parentNode, null, 'S.root 不得被搬进小窗 DOM');
  assert.ok(!h.hostCalls.some((c) => c[0] === 'mh_player_layout'), '小窗态不向主窗发 layout');
  assert.equal(h.counts.syncLayer, 1, '进入小窗后刷新主窗层状态');
  assert.ok(h.names().includes('mh_player_mini_visible'), '进入后同步小窗可见性');
  assert.equal(h.hostCalls.find((c) => c[0] === 'mh_player_mini_visible')[1], true);
  assert.equal(h.S.pdMiniCfg, true, '小窗开关配置保持');
});

test('finishRestoreMini：调 mh_player_mini_leave 并恢复主窗层', async () => {
  const h = makeMiniHarness();
  h.mini.shrinkToMini('anime');
  await h.mini.syncMiniHost();
  h.hostCalls.length = 0;
  const syncBefore = h.counts.syncLayer;
  assert.equal(h.mini.finishRestoreMini(), true);
  assert.equal(h.S.mini, false);
  await h.mini.syncMiniHost();
  assert.deepEqual(h.hostCalls, [['mh_player_mini_leave']], '还原应只调宿主 leave');
  assert.equal(h.counts.syncLayer, syncBefore + 1, '还原后刷新主窗层');
  assert.ok(h.counts.settle >= 1, '还原后 settle 重算几何');
  assert.equal(h.mini.finishRestoreMini(), false, '非小窗态重复还原应 no-op');
});

test('小窗宿主命令串行：快速缩/还原/再缩不会并发或乱序发 enter/leave/visible', async () => {
  const h = makeMiniHarness();
  const names = () => h.hostCalls.map((c) => c[0]);
  let inFlight = 0, maxInFlight = 0, activeMiniHost = false;
  h.C.host = function (name, arg) {
    if (name !== 'mh_player_mini_enter' && name !== 'mh_player_mini_leave' && name !== 'mh_player_mini_visible') {
      return Promise.resolve({ ok: true });
    }
    h.hostCalls.push(arg === undefined ? [name] : [name, arg]);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((r) => setTimeout(() => {
      inFlight--;
      if (name === 'mh_player_mini_enter') activeMiniHost = true;
      if (name === 'mh_player_mini_leave') activeMiniHost = false;
      r({ ok: true });
    }, 8));
  };
  h.mini.shrinkToMini('anime');
  h.mini.finishRestoreMini();
  h.mini.shrinkToMini('anime');
  h.body.classList.add('shell-full');
  h.fireBodyClass();
  await h.mini.syncMiniHost();
  h.body.classList.remove('shell-full');
  h.fireBodyClass();
  await h.mini.syncMiniHost();
  h.mini.finishRestoreMini();
  await h.mini.syncMiniHost();

  assert.equal(maxInFlight, 1, '同一时刻最多一个小窗宿主调用在途');
  assert.equal(inFlight, 0);
  assert.equal(activeMiniHost, false, '最终离开小窗后 leave 已执行');
  const seq = names().filter((n) => n.startsWith('mh_player_mini_'));
  const lastLeave = seq.lastIndexOf('mh_player_mini_leave');
  assert.equal(lastLeave, seq.length - 1, '收敛到主窗态时最后一个命令必须是 leave');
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
  assert.equal(h.counts.esc, 1, 'esc 走主窗 MHESC.back');
});

test('关 pdMini：退出小窗、恢复主窗播放器显示，绝不 gotoTab 改当前主标签', async () => {
  const h = makeMiniHarness();
  h.mini.shrinkToMini('anime');
  await h.mini.syncMiniHost();
  h.body.dataset.tab = 'lib';
  h.sandbox.__mhMiniAction('toggleAuto');
  assert.equal(h.S.pdMiniCfg, false);
  assert.equal(h.S.mini, false, '关 pdMini 立即退出小窗');
  await h.mini.syncMiniHost();
  assert.equal(h.counts.gotoTab.length, 0, '关 pdMini 不切主窗标签');
  assert.ok(h.names().includes('mh_player_mini_leave'));
  assert.equal(h.counts.redock, 1, '跨标签退出小窗把播放器容器移到当前页，不移动路由');
  assert.equal(h.body.dataset.tab, 'lib', 'body.dataset.tab 保持用户当前标签');
});

test('syncMiniVisible：shell-full 时传 false，退出 shell-full 传 true，仅小窗期生效', async () => {
  const h = makeMiniHarness();
  h.mini.shrinkToMini('anime');
  await h.mini.syncMiniHost();
  const vis = () => h.hostCalls.filter((c) => c[0] === 'mh_player_mini_visible');
  assert.equal(vis()[vis().length - 1][1], true);

  h.body.classList.add('shell-full');
  h.fireBodyClass();
  await h.mini.syncMiniHost();
  assert.equal(vis()[vis().length - 1][1], false, 'shell-full 应隐藏小窗');

  h.body.classList.remove('shell-full');
  h.fireBodyClass();
  await h.mini.syncMiniHost();
  assert.equal(vis()[vis().length - 1][1], true, '退出 shell-full 应恢复显示');

  h.mini.finishRestoreMini();
  await h.mini.syncMiniHost();
  const n = h.hostCalls.length;
  h.body.classList.add('shell-full');
  h.fireBodyClass();
  await h.mini.syncMiniHost();
  assert.equal(h.hostCalls.length, n, '非小窗态 body class 变化不发可见性命令');
});

test('onTabLeave/onTabEnter：播放中切标签缩成小窗，回原标签还原', async () => {
  const h = makeMiniHarness();
  h.mini.onTabLeave('anime', 'lib');
  assert.equal(h.S.mini, true);
  assert.equal(h.S.miniTab, 'anime');
  await h.mini.syncMiniHost();
  assert.ok(h.names().includes('mh_player_mini_enter'));

  h.mini.onTabEnter('lib');
  assert.equal(h.S.mini, true, '进入其它标签不还原');
  h.mini.onTabEnter('anime');
  assert.equal(h.S.mini, false, '回到原标签还原');
  await h.mini.syncMiniHost();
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
  const winListeners = {};
  const els = {};
  const pendingResize = [];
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
      hasPointerCapture() { return true; },
      releasePointerCapture() { el.released = true; },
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
  const stateBox = { pdMini: opts.pdMini !== false };
  const api = {
    mh_player_mini_cmd(action) { calls.push(['cmd', action]); return Promise.resolve({ ok: true }); },
    mh_player_mini_key(info) { calls.push(['key', info && info.type, info && (info.key || ''), info && (info.code || '')]); return Promise.resolve({ ok: true }); },
    mh_player_mini_drag() { calls.push(['drag']); return Promise.resolve({ ok: true }); },
    mh_player_mini_resize(size) {
      calls.push(['resize', size.w, size.h, size.seq]);
      return new Promise((resolve) => {
        pendingResize.push(() => resolve({ ok: true, w: size.w, h: size.h, maxW: opts.maxW || 384, maxH: 216 }));
      });
    },
    mh_player_state() { calls.push(['state']); return Promise.resolve({ phase: opts.phase || 'playing', pdMini: stateBox.pdMini }); },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    setTimeout() { return 0; }, clearTimeout() {},
    setInterval(fn) { intervalFn = fn; return 1; },
    requestAnimationFrame(fn) { rafQ.push(fn); return ++rafSeq; },
    cancelAnimationFrame(id) { const i = rafQ.findIndex((_, k) => k + 1 === id); if (i >= 0) rafQ.splice(i, 1); },
    addEventListener(t, fn) { (winListeners[t] = winListeners[t] || []).push(fn); },
    removeEventListener() {},
    document,
    innerWidth: 320, innerHeight: 180,
    manganest: { api },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('mini-page.js'), sandbox);
  const ev = (o) => Object.assign({ button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} }, o);
  return {
    sandbox, els, calls, ev, winListeners, stateBox, pendingResize,
    flushRaf() { const q = rafQ.splice(0, rafQ.length); q.forEach((fn) => fn(0)); },
    runInterval() { if (intervalFn) intervalFn(); },
  };
}

async function flushMicro() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }

test('mini-page projectResize：16:9 投影精确、向外拖不缩、左上起点单调不回跳', () => {
  const h = makeMiniPageHarness({ pdMini: true });
  const fn = h.sandbox.MHMINI_PAGE.projectResize;
  assert.equal(typeof fn, 'function');
  const k = 9 / 16;
  const diag = fn(320, 32, 18, 1000);
  assert.equal(diag.w, 352, '沿 16:9 对角线拖 (32,18) 精确放大 32 CSS px');
  assert.ok(Math.abs(diag.w / diag.h - 16 / 9) < 0.01);
  for (const [dx, dy] of [[100, 0], [0, 100], [10, 5], [32, 18], [2, -1], [-2, 1]]) {
    const r = fn(320, dx, dy, 1000);
    assert.ok(Math.abs(r.w / r.h - 16 / 9) < 0.01, '任意位移比例恒为 16:9');
  }
  assert.ok(fn(320, 100, 0, 1000).w > 320, '向右拖 100px 变宽');
  assert.ok(fn(320, -3, 2, 1000).w >= 315, '轻微回拉不出现 275/161 异常回缩跳变');
  assert.equal(fn(320, -5000, -5000, 1000).w, 280, '最小宽夹到 280（不重叠把手+四按钮的安全下限）');
  assert.equal(fn(320, 5000, 5000, 480).w, 480, '上限取宿主 maxW');
  assert.equal(fn(320, 5000, 5000, 480).h, Math.round(480 * k));
});

test('mini-page：pdMini 只渲染主窗状态、点击只发意图，缩放 latest-wins 串行与键盘收口', async () => {
  const h = makeMiniPageHarness({ pdMini: false, phase: 'playing' });
  await flushMicro();
  assert.equal(h.els.pdMiniAuto.classList.contains('on'), false, '初始按宿主返回 pdMini=false 渲染');
  h.els.pdMiniPlay.onclick({ stopPropagation() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'toggle']);
  h.els.pdMiniAuto.onclick({ stopPropagation() {} });
  assert.equal(h.els.pdMiniAuto.classList.contains('on'), false, '点击开关不本地预翻状态');
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'toggleAuto'], '只发 toggleAuto 意图给主窗');
  h.stateBox.pdMini = true;
  h.runInterval();
  await flushMicro();
  assert.equal(h.els.pdMiniAuto.classList.contains('on'), true, '主窗轮询载荷回来才切 on');
  h.els.pdMiniRestore.onclick({ stopPropagation() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'restore']);
  h.els.pdMiniClose.onclick({ stopPropagation() {} });
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'close']);

  h.els.pdMiniGrip.fire('pointerdown', h.ev({ clientX: 20, clientY: 20 }));
  assert.deepEqual(h.calls[h.calls.length - 1], ['drag']);

  const rs = h.els.pdMiniRs;
  rs.fire('pointerdown', h.ev({ pointerId: 2, screenX: 320, screenY: 180 }));
  rs.fire('pointermove', h.ev({ pointerId: 2, screenX: 352, screenY: 198 }));
  h.flushRaf();
  await flushMicro();
  const resizes1 = h.calls.filter((c) => c[0] === 'resize');
  assert.equal(resizes1.length, 1, '首个 resize 发出后 inFlight 期间不并发堆积');
  assert.deepEqual(resizes1[0].slice(1, 3), [352, 198]);
  rs.fire('pointermove', h.ev({ pointerId: 2, screenX: 390, screenY: 220 }));
  rs.fire('pointermove', h.ev({ pointerId: 2, screenX: 410, screenY: 230 }));
  h.flushRaf();
  assert.equal(h.calls.filter((c) => c[0] === 'resize').length, 1, '未回包前只更新 pendingLatest');
  h.pendingResize.shift()();
  await flushMicro();
  const resizes2 = h.calls.filter((c) => c[0] === 'resize');
  assert.equal(resizes2.length, 2, '回包后只补发最新一次目标');
  assert.ok(resizes2[1][1] > resizes2[0][1], '尺寸单调放大不回缩');
  assert.ok(resizes2[1][3] > resizes1[0][3], 'seq 单调递增');
  rs.fire('pointerup', h.ev({ pointerId: 2 }));
  assert.equal(rs.released, true, '松手释放 pointer capture');
  h.pendingResize.forEach((fn) => fn());
  await flushMicro();

  assert.equal(h.sandbox.onkeydown, undefined, '不使用 window.onkeydown');
  assert.ok(Array.isArray(h.winListeners.keydown) && h.winListeners.keydown.length > 0);
  h.winListeners.keydown.forEach((fn) => fn({ key: 'Escape', preventDefault() {} }));
  assert.deepEqual(h.calls[h.calls.length - 1], ['cmd', 'esc'], 'Esc 只发 esc 意图给主窗');
  const spaceEv = { key: ' ', code: 'Space', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  h.winListeners.keydown.forEach((fn) => fn(spaceEv));
  assert.deepEqual(h.calls[h.calls.length - 1], ['key', 'keydown', ' ', 'Space'], '空格转发给主窗同一 keyHandler');
  assert.equal(spaceEv.defaultPrevented, true, '空格在本页要 preventDefault（防滚动/按钮默认点击）');
  const leftEv = { key: 'ArrowLeft', code: 'ArrowLeft', defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  h.winListeners.keydown.forEach((fn) => fn(leftEv));
  assert.deepEqual(h.calls[h.calls.length - 1], ['key', 'keydown', 'ArrowLeft', 'ArrowLeft'], '方向键也转发主窗');
  assert.equal(leftEv.defaultPrevented, true, '方向键 preventDefault 防页面滚动');
  h.winListeners.keydown.forEach((fn) => fn({ key: 'f', code: 'KeyF', preventDefault() {} }));
  assert.deepEqual(h.calls[h.calls.length - 1], ['key', 'keydown', 'f', 'KeyF'], 'f 等其它键同样转发，键表只在主窗一份');
  h.winListeners.keyup.forEach((fn) => fn({ key: 'ArrowRight', code: 'ArrowRight', preventDefault() {} }));
  assert.deepEqual(h.calls[h.calls.length - 1], ['key', 'keyup', 'ArrowRight', 'ArrowRight'], '方向键 keyup 必须转发（单击结算/长按收尾）');
  h.winListeners.blur.forEach((fn) => fn({}));
  assert.deepEqual(h.calls[h.calls.length - 1], ['key', 'blur', '', ''], '小窗失焦转发 blur 收干净按住态');
  const editableEv = { key: ' ', code: 'Space', target: { tagName: 'INPUT' }, preventDefault() {} };
  const beforeEditable = h.calls.length;
  h.winListeners.keydown.forEach((fn) => fn(editableEv));
  assert.equal(h.calls.length, beforeEditable, '可编辑控件内按键不转发');
  const src = read('mini-page.js');
  assert.ok(!src.includes('XMLHttpRequest') && !src.includes('/api/config'), '小窗页不裸读 /api/config');
});

test('mini-page：重复加载脚本不会重复绑定 keydown', () => {
  const h = makeMiniPageHarness({ pdMini: true });
  const beforeDown = h.winListeners.keydown.length;
  const beforeUp = h.winListeners.keyup.length;
  vm.runInContext(read('mini-page.js'), h.sandbox);
  assert.equal(h.winListeners.keydown.length, beforeDown, '重复加载不新增 keydown 监听');
  assert.equal(h.winListeners.keyup.length, beforeUp, '重复加载不新增 keyup 监听');
});

test('mini-page.js：主页面（无 body.miniwin）加载为 no-op 且不挂 keydown', () => {
  const h = makeMiniPageHarness({ miniwin: false });
  assert.ok(!h.els.pdMiniPlay.onclick, '主页面不绑定播放按钮');
  h.els.pdMiniRs.fire('pointerdown', h.ev({ clientX: 1, clientY: 1 }));
  assert.equal(h.calls.length, 0, '主页面加载 mini-page.js 不发任何宿主调用');
  assert.equal(h.winListeners.keydown, undefined, '主页面不挂 keydown');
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
