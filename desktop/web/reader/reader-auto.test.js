'use strict';

/* 阅读器自动翻页 / 自动滚动行为测试：
   速度档映射、启动/停止条件、用户输入即停、hidden 暂停恢复、卷尾停止不跨卷、退出清理。
   用 vm 沙箱跑 nav.js / input.js / chrome.js 里的真函数，不靠 src.includes。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const NAV_SRC = fs.readFileSync(path.join(__dirname, 'nav.js'), 'utf8');
const INPUT_SRC = fs.readFileSync(path.join(__dirname, 'input.js'), 'utf8');
const CHROME_SRC = fs.readFileSync(path.join(__dirname, 'chrome.js'), 'utf8');
const RENDER_SRC = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
const SESSION_SRC = fs.readFileSync(path.join(__dirname, 'session.js'), 'utf8');

function sandbox(opts) {
  const o = opts || {};
  const timers = new Map();
  const rafs = new Map();
  let nextId = 1;
  let nextRaf = 1;
  const calls = { turn: [], toast: [], syncVol: 0, menuSync: 0 };
  const state = o.state || { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'ltr', zoom: 1 };
  const body = o.body || { scrollTop: 0, clientHeight: 500, scrollHeight: 2000 };
  const listeners = {};
  const layerListeners = {};
  const layer = {
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
    clientWidth: 1000, clientHeight: 800,
    getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 800 }; },
    addEventListener(t, fn) { (layerListeners[t] = layerListeners[t] || []).push(fn); },
    removeEventListener(t, fn) {
      layerListeners[t] = (layerListeners[t] || []).filter((f) => f !== fn);
    },
    fire(t, ev) { (layerListeners[t] || []).slice().forEach((fn) => fn(ev)); },
  };
  let hidden = false;
  const doc = {
    get hidden() { return hidden; },
    set hidden(v) { hidden = !!v; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
    fire(t) { (listeners[t] || []).slice().forEach((fn) => fn()); },
  };
  const ctx = {
    console, Date, Math, Promise, Number, String, Object, Array, JSON, Set, Map,
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { const id = nextRaf++; rafs.set(id, fn); return id; },
    cancelAnimationFrame(id) { rafs.delete(id); },
    window: { addEventListener() { } },
    document: doc,
    navigator: {},
    post() { return Promise.resolve(); },
    readerState: state,
    readerEl(id) {
      if (o.els && Object.prototype.hasOwnProperty.call(o.els, id)) return o.els[id];
      if (id === 'readerBody') return body;
      if (id === 'readerLayer') return layer;
      return null;
    },
    readerIsVertical() { return state.mode === 'vertical'; },
    readerIsDouble() { return false; },
    readerIsReverse() { return state.mode === 'rtl' || state.mode === 'dbl-rtl'; },
    readerClampZoom(v) { return v; },
    readerRightDir() { return 1; },
    readerLeftDir() { return -1; },
    readerAtLastScreen() { return o.atLast ? !!o.atLast() : false; },
    readerTurn(dir) {
      calls.turn.push(dir);
      if (typeof o.turn === 'function') o.turn(dir, state);
    },
    readerSyncVolUI() { calls.syncVol++; },
    readerSetCtx: o.setCtx || null,
    readerVolHas() { return !!(o.volHas && o.volHas(1)); },
    toast(msg) { calls.toast.push(String(msg)); },
    readerAutoMenuSync() { calls.menuSync++; },
    readerWheelAt: 0,
    READER_WHEEL_LOCK_MS: 300,
    READER_TAP_SIDE: 0.25,
    READER_TAP_DBL_MS: 240,
    readerTapTimer: null,
    readerTapAt: null,
    readerMenuOpen: false,
    readerVolPopOpen: false,
    readerClose() {},
    readerToggleFull() {},
    readerToggleMenu(v) { ctx.readerMenuOpen = v === undefined ? !ctx.readerMenuOpen : !!v; },
    readerVolPopShow(v) { ctx.readerVolPopOpen = !!v; },
    readerGoPage(page) { ctx.readerGoPageAt = page; },
    readerZoomAnimated(z) { ctx.readerZoomTo(z); },
  };
  vm.createContext(ctx);
  vm.runInContext(NAV_SRC, ctx, { filename: 'nav.js' });
  /* nav.js 自己声明了 readerTurn；沙箱里覆盖成记录桩，避免走真实翻页 DOM 链。 */
  ctx.readerTurn = function (dir) {
    calls.turn.push(dir);
    if (typeof o.turn === 'function') o.turn(dir, state);
  };
  if (o.withInput) vm.runInContext(INPUT_SRC, ctx, { filename: 'input.js' });
  return {
    ctx, state, body, layer, document: doc, calls, timers, rafs,
    timerDelays() { return [...timers.values()].map((t) => t.ms); },
    flushTimer() {
      const first = timers.entries().next().value;
      if (!first) return false;
      timers.delete(first[0]);
      first[1].fn();
      return true;
    },
    flushTimerMs(ms) {
      for (const [id, t] of timers.entries()) {
        if (t.ms !== ms) continue;
        timers.delete(id);
        t.fn();
        return true;
      }
      return false;
    },
    flushRaf(ts) {
      const first = rafs.entries().next().value;
      if (!first) return false;
      rafs.delete(first[0]);
      first[1](ts);
      return true;
    },
  };
}

test('速度档映射：翻页间隔与滚动像素都按 慢 < 中 < 快 单调，默认中档', () => {
  const s = sandbox();
  const page = s.ctx.READER_AUTO_PAGE_MS;
  const pps = s.ctx.READER_AUTO_SCROLL_PPS;
  assert.ok(page.slow > page.medium && page.medium > page.fast);
  assert.ok(pps.slow < pps.medium && pps.medium < pps.fast);
  assert.equal(s.ctx.readerAutoCtl.speed, 'medium');
  assert.equal(s.ctx.readerAutoSetSpeed('fast'), 'fast');
  assert.equal(s.ctx.readerAutoCtl.speed, 'fast');
  assert.equal(s.ctx.readerAutoSetSpeed('bogus'), 'fast', '非法档位不改当前档');
});

test('自动翻页：开启按中档排定时器，切档重排，再点关闭即停', () => {
  const s = sandbox();
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  assert.equal(s.ctx.readerAutoCtl.page, true);
  assert.deepEqual(s.timerDelays(), [4000]);
  s.ctx.readerAutoSetSpeed('slow');
  assert.deepEqual(s.timerDelays(), [6000]);
  assert.equal(s.ctx.readerAutoTogglePage(), false);
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0);
});

test('自动翻页：到点翻下一屏；到卷尾停止、提示且不自动跨卷', () => {
  let atLast = false;
  const s = sandbox({
    atLast: () => atLast,
    turn(dir, st) {
      st.cur += 1;
      if (st.cur >= st.pages.length - 1) atLast = true;
    },
  });
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.flushTimer();
  assert.deepEqual(s.calls.turn, [1]);
  assert.equal(s.state.cur, 1);
  assert.equal(s.ctx.readerAutoCtl.page, true, '还没到卷尾继续排下一轮');
  s.flushTimer();
  s.flushTimer();                       /* 翻到最后一页 → 立即停止 */
  assert.equal(s.state.cur, 3);
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0, '停止后不留 timer');
  assert.equal(s.calls.syncVol >= 1, true, '刷新现有卷尾 UI');
  assert.equal(s.calls.toast.length, 1, '无下一卷时给末页提示');
});

test('自动翻页：起始已在卷尾时不启动、不调用翻页（绝不跨卷）', () => {
  const s = sandbox({ atLast: () => true });
  assert.equal(s.ctx.readerAutoStartPage(), false);
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.calls.turn.length, 0);
  assert.equal(s.timers.size, 0);
  assert.equal(s.calls.toast.length, 1);
});

test('hidden 暂停、可见恢复（自动翻页 timer 与自动滚动 rAF 都遵守）', () => {
  const s = sandbox({ state: { open: true, pages: [{}, {}, {}], cur: 0, mode: 'vertical', zoom: 1 } });
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  assert.equal(s.timers.size, 1);
  s.document.hidden = true;
  s.document.fire('visibilitychange');
  assert.equal(s.timers.size, 0, 'hidden 清掉定时器');
  assert.equal(s.ctx.readerAutoCtl.page, true, '仍处于开启态，等待恢复');
  s.document.hidden = false;
  s.document.fire('visibilitychange');
  assert.equal(s.timers.size, 1, '可见后重新排期');

  s.ctx.readerAutoStop('test');
  assert.equal(s.ctx.readerAutoToggleScroll(), true);
  assert.equal(s.rafs.size, 1);
  s.document.hidden = true;
  s.document.fire('visibilitychange');
  assert.equal(s.rafs.size, 0, 'hidden 取消 rAF');
  assert.equal(s.ctx.readerAutoCtl.scroll, true);
  s.document.hidden = false;
  s.document.fire('visibilitychange');
  assert.equal(s.rafs.size, 1, '可见后续帧');
});

test('自动滚动：仅条漫可用；按速度档匀速推进 scrollTop', () => {
  const s = sandbox({
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'ltr', zoom: 1 },
    body: { scrollTop: 0, clientHeight: 500, scrollHeight: 3000 },
  });
  assert.equal(s.ctx.readerAutoStartScroll(), false, '单页模式不支持自动滚动');
  assert.equal(s.ctx.readerAutoCtl.scroll, false);
  s.state.mode = 'vertical';
  assert.equal(s.ctx.readerAutoToggleScroll(), true);
  assert.equal(s.rafs.size, 1);
  s.flushRaf(100);                      /* 首帧只记基准时间 */
  s.flushRaf(200);                      /* 100ms × 90px/s = 9px（单帧 dt 上限 100ms） */
  assert.equal(s.body.scrollTop, 9);
  s.ctx.readerAutoSetSpeed('fast');
  s.flushRaf(300);                      /* 100ms × 150px/s = 15px */
  assert.equal(s.body.scrollTop, 24);
  assert.equal(s.rafs.size, 1);
});

test('自动滚动：到卷尾停止并提示；用户输入/缩放/退出都能收掉', () => {
  let atLast = false;
  const s = sandbox({
    withInput: true,
    atLast: () => atLast,
    body: { scrollTop: 0, clientHeight: 500, scrollHeight: 3000 },
  });
  s.state.mode = 'vertical';
  assert.equal(s.ctx.readerAutoToggleScroll(), true);
  atLast = true;
  s.flushRaf(100);
  assert.equal(s.ctx.readerAutoCtl.scroll, false);
  assert.equal(s.rafs.size, 0);
  assert.equal(s.calls.toast.length, 1);
  assert.equal(s.calls.syncVol >= 1, true);

  /* 键盘操作即停（input.js readerKeys） */
  atLast = false;
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.ctx.readerKeys({ key: 'ArrowRight', target: null, preventDefault() { } });
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0);

  /* 缩放即停（input.js readerZoomTo，同倍率提前返回前已先停） */
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.ctx.readerZoomTo(1);
  assert.equal(s.ctx.readerAutoCtl.page, false);

  /* 退出阅读器：readerClose 置 open=false 后调 readerScrollCancel → 清理 */
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.ctx.readerScrollCancel();           /* 阅读中翻页补间的取消不能停自动翻页 */
  assert.equal(s.ctx.readerAutoCtl.page, true);
  s.state.open = false;
  s.ctx.readerScrollCancel();
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0);
});

test('菜单状态同步：开关 .on/aria-pressed、非条漫禁用自动滚动、速度档高亮', () => {
  function btn(extra) {
    const cls = new Set();
    const b = {
      disabled: false, attrs: {}, _on: {},
      classList: {
        toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
        contains(c) { return cls.has(c); },
      },
      setAttribute(k, v) { b.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(b.attrs, k) ? b.attrs[k] : null; },
      get on() { return cls.has('on'); },
    };
    return Object.assign(b, extra || {});
  }
  const pageBtn = btn();
  const scrollBtn = btn();
  const speeds = [btn({ speed: 'slow' }), btn({ speed: 'medium' }), btn({ speed: 'fast' })];
  speeds.forEach((b) => { b.getAttribute = (k) => (k === 'data-autospeed' ? b.speed : null); });
  const menu = { querySelectorAll: (sel) => (sel === '[data-autospeed]' ? speeds : []) };
  const els = { readerAutoPageToggle: pageBtn, readerAutoScrollToggle: scrollBtn, readerMenu: menu };
  let vertical = true;
  const ctl = { page: false, scroll: false, speed: 'medium' };
  const ctx = {
    console, Math, Date, Object, Array, String, Number, JSON, Set, Map,
    readerEl: (id) => els[id] || null,
    readerIsVertical: () => vertical,
    readerAutoCtl: ctl,
  };
  vm.createContext(ctx);
  vm.runInContext(CHROME_SRC, ctx, { filename: 'chrome.js' });

  ctx.readerAutoMenuSync();
  assert.equal(pageBtn.on, false);
  assert.equal(scrollBtn.on, false);
  assert.equal(scrollBtn.disabled, false);
  assert.equal(speeds[1].on, true);
  assert.equal(pageBtn.getAttribute('aria-pressed'), 'false');

  ctl.page = true;
  ctl.speed = 'fast';
  ctx.readerAutoMenuSync();
  assert.equal(pageBtn.on, true);
  assert.equal(pageBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(speeds[2].on, true);
  assert.equal(speeds[1].on, false);

  vertical = false;
  ctx.readerAutoMenuSync();
  assert.equal(scrollBtn.disabled, true, '非条漫模式禁用自动滚动入口');
});

test('持久开关：菜单开着时点画面关菜单不停止自动翻页，点菜单/按钮/关菜单不停，显式关开关才停', () => {
  const s = sandbox({
    withInput: true,
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'ltr', zoom: 1 },
  });
  s.ctx.readerBindInput();
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  const readTarget = { closest: () => null };
  const chromeTarget = { closest: (sel) => sel.includes('#readerMenu') ? {} : null };

  s.ctx.readerMenuOpen = true;
  s.layer.fire('pointerdown', { target: readTarget, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
  assert.equal(s.ctx.readerAutoCtl.page, true, 'pointerdown 落在阅读层不停止自动翻页');
  assert.equal(s.ctx.readerMenuOpen, true, 'pointerdown 本身不关菜单');
  s.layer.fire('click', { target: readTarget, clientX: 100, clientY: 100, preventDefault() {} });
  assert.equal(s.ctx.readerMenuOpen, false, '点击画面关闭菜单');
  assert.equal(s.ctx.readerAutoCtl.page, true, '关菜单不停止自动翻页');
  assert.equal(s.timers.size, 1, '自动翻页 timer 保持');

  /* 点菜单/按钮（事件目标在 chrome 内）不停止 */
  s.layer.fire('pointerdown', { target: chromeTarget, clientX: 600, clientY: 600, button: 0, preventDefault() {} });
  s.layer.fire('click', { target: chromeTarget, clientX: 600, clientY: 600, preventDefault() {} });
  assert.equal(s.ctx.readerAutoCtl.page, true, '点菜单/按钮不停止自动翻页');
  assert.equal(s.timers.size, 1);

  /* Esc 关菜单不算阅读操作 */
  s.ctx.readerMenuOpen = true;
  s.ctx.readerKeys({ key: 'Escape', target: null, preventDefault() {} });
  assert.equal(s.ctx.readerMenuOpen, false, 'Esc 关闭菜单');
  assert.equal(s.ctx.readerAutoCtl.page, true, 'Esc 关菜单不停止自动翻页');

  /* 再次点开关才关闭 */
  assert.equal(s.ctx.readerAutoTogglePage(), false);
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0, '显式关闭后清 timer');
});

test('持久开关：自动滚动关菜单不停止，再次点开关才停并清 rAF', () => {
  const s = sandbox({
    withInput: true,
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'vertical', zoom: 1 },
    body: { scrollTop: 0, clientHeight: 500, scrollHeight: 3000 },
  });
  s.ctx.readerBindInput();
  assert.equal(s.ctx.readerAutoToggleScroll(), true);
  assert.equal(s.rafs.size, 1);
  const readTarget = { closest: () => null };
  s.ctx.readerMenuOpen = true;
  s.layer.fire('pointerdown', { target: readTarget, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
  s.layer.fire('click', { target: readTarget, clientX: 100, clientY: 100, preventDefault() {} });
  assert.equal(s.ctx.readerMenuOpen, false);
  assert.equal(s.ctx.readerAutoCtl.scroll, true, '关菜单后自动滚动继续');
  assert.equal(s.rafs.size, 1, 'rAF 未清');
  assert.equal(s.ctx.readerAutoToggleScroll(), false);
  assert.equal(s.ctx.readerAutoCtl.scroll, false);
  assert.equal(s.rafs.size, 0);
});

test('真实阅读输入即停：滚轮、触摸滚动、滑动翻页、键盘翻页', () => {
  const s = sandbox({
    withInput: true,
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'vertical', zoom: 1 },
    body: { scrollTop: 0, clientHeight: 500, scrollHeight: 3000 },
  });
  s.ctx.readerBindInput();
  const readTarget = { closest: () => null };

  /* 真实滚轮：停止自动滚动 */
  assert.equal(s.ctx.readerAutoToggleScroll(), true);
  s.layer.fire('wheel', {
    target: readTarget, deltaY: 120, deltaX: 0, clientX: 0, clientY: 0,
    ctrlKey: false, metaKey: false, preventDefault() {},
  });
  assert.equal(s.ctx.readerAutoCtl.scroll, false);
  assert.equal(s.rafs.size, 0);

  /* 触摸按下不停止；真实触摸滚动（位移超阈值）停止 */
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.layer.fire('touchstart', { target: readTarget, touches: [{ clientX: 100, clientY: 100 }], preventDefault() {} });
  assert.equal(s.ctx.readerAutoCtl.page, true, 'touchstart 本身不停止');
  s.layer.fire('touchmove', { target: readTarget, touches: [{ clientX: 100, clientY: 130 }], preventDefault() {} });
  assert.equal(s.ctx.readerAutoCtl.page, false, '触摸滚动停止自动翻页');
  assert.equal(s.timers.size, 0);

  /* 横滑翻页：触摸按下不停止，滑动翻页停止 */
  s.state.mode = 'ltr';
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.layer.fire('touchstart', { target: readTarget, touches: [{ clientX: 500, clientY: 300 }], preventDefault() {} });
  assert.equal(s.ctx.readerAutoCtl.page, true, '触摸按下不停止');
  s.calls.turn.length = 0;
  s.layer.fire('touchend', { target: readTarget, touches: [], changedTouches: [{ clientX: 380, clientY: 305 }] });
  assert.equal(s.ctx.readerAutoCtl.page, false, '滑动翻页停止自动翻页');
  assert.equal(s.calls.turn.length, 1, '滑动真的触发翻页');

  /* 键盘翻页停止 */
  assert.equal(s.ctx.readerAutoTogglePage(), true);
  s.ctx.readerKeys({ key: ' ', target: null, preventDefault() {} });
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0);
});

test('点击画面：仅实际触发翻页的侧边点击才停，中间点击与关菜单不停', () => {
  const s = sandbox({
    withInput: true,
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'ltr', zoom: 1 },
  });
  s.ctx.readerBindInput();
  const readTarget = { closest: () => null };
  assert.equal(s.ctx.readerAutoTogglePage(), true);

  /* 中间点击：不翻页、不停止 */
  s.layer.fire('pointerdown', { target: readTarget, clientX: 500, clientY: 400, button: 0, preventDefault() {} });
  s.layer.fire('click', { target: readTarget, clientX: 500, clientY: 400, preventDefault() {} });
  assert.equal(s.flushTimerMs(240), true, '单击计时器到点');
  assert.equal(s.ctx.readerAutoCtl.page, true, '中间点击不停止');
  assert.equal(s.calls.turn.length, 0);

  /* 左侧点击：实际触发翻页才停止自动 */
  s.layer.fire('pointerdown', { target: readTarget, clientX: 50, clientY: 400, button: 0, preventDefault() {} });
  s.layer.fire('click', { target: readTarget, clientX: 50, clientY: 400, preventDefault() {} });
  assert.equal(s.flushTimerMs(240), true, '单击计时器到点');
  assert.equal(s.ctx.readerAutoCtl.page, false, '实际翻页的点击停止自动');
  assert.equal(s.calls.turn.length, 1);
  assert.equal(s.timers.size, 0);
});

test('自动阅读状态胶囊：显示模式/速度/暂停，aria-pressed 与菜单按钮提示同步', () => {
  function fake(extra) {
    const cls = new Set();
    const b = Object.assign({
      hidden: false, innerHTML: '', attrs: {},
      classList: {
        toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
        add(c) { cls.add(c); }, remove(c) { cls.delete(c); }, contains(c) { return cls.has(c); },
      },
      setAttribute(k, v) { b.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(b.attrs, k) ? b.attrs[k] : null; },
      removeAttribute(k) { delete b.attrs[k]; },
      get on() { return cls.has('on'); },
      get hasAuto() { return cls.has('has-auto'); },
    }, extra || {});
    return b;
  }
  const cap = fake(), menuBtn = fake();
  let vertical = true;
  const ctl = { page: false, scroll: false, speed: 'medium' };
  const ctx = {
    console, Math, Date, Object, Array, String, Number, JSON, Set, Map, isFinite,
    readerEl: (id) => ({ readerAutoStatus: cap, readerMenuBtn: menuBtn }[id] || null),
    readerIsVertical: () => vertical,
    readerAutoCtl: ctl,
    document: { hidden: false },
  };
  vm.createContext(ctx);
  vm.runInContext(CHROME_SRC, ctx, { filename: 'chrome.js' });

  ctx.readerAutoMenuSync();
  assert.equal(cap.hidden, true);
  assert.equal(cap.getAttribute('aria-pressed'), 'false');
  assert.equal(menuBtn.hasAuto, false);
  assert.equal(menuBtn.getAttribute('aria-label'), '阅读设置');

  ctl.page = true; ctl.speed = 'fast';
  ctx.readerAutoMenuSync();
  assert.equal(cap.hidden, false);
  assert.equal(cap.getAttribute('aria-pressed'), 'true');
  assert.equal(cap.getAttribute('data-auto-mode'), 'page');
  assert.equal(cap.getAttribute('data-auto-speed'), 'fast');
  assert.ok(cap.innerHTML.includes('自动翻页 · 快'), '胶囊文案要显示模式与速度档：' + cap.innerHTML);
  assert.ok(cap.getAttribute('aria-label').includes('自动翻页 · 快'));
  assert.equal(menuBtn.hasAuto, true);
  assert.ok(menuBtn.getAttribute('aria-label').includes('自动阅读中'));

  ctx.document.hidden = true;
  ctx.readerAutoMenuSync();
  assert.ok(cap.innerHTML.includes('已暂停'), 'hidden 时胶囊显示暂停态：' + cap.innerHTML);

  ctx.document.hidden = false;
  vertical = true; ctl.page = false; ctl.scroll = true; ctl.speed = 'slow';
  ctx.readerAutoMenuSync();
  assert.equal(cap.getAttribute('data-auto-mode'), 'scroll');
  assert.ok(cap.innerHTML.includes('自动滚动 · 慢'));
  assert.ok(cap.getAttribute('aria-label').includes('自动滚动 · 慢'));

  ctl.scroll = false; vertical = false;
  ctx.readerAutoMenuSync();
  assert.equal(cap.hidden, true);
  assert.equal(cap.getAttribute('aria-pressed'), 'false');
  assert.equal(menuBtn.hasAuto, false);
});

test('自动阅读快捷键 F2：单页模式切自动翻页、条漫切自动滚动，再按停止', () => {
  const s = sandbox({
    withInput: true,
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'ltr', zoom: 1 },
  });
  const ev = () => ({ key: 'F2', target: null, preventDefault() {} });
  s.ctx.readerKeys(ev());
  assert.equal(s.ctx.readerAutoCtl.page, true);
  assert.equal(s.timers.size, 1);
  s.ctx.readerKeys(ev());
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.timers.size, 0);
  s.state.mode = 'vertical';
  s.ctx.readerKeys(ev());
  assert.equal(s.ctx.readerAutoCtl.scroll, true);
  assert.equal(s.ctx.readerAutoCtl.page, false);
  assert.equal(s.rafs.size, 1);
  s.ctx.readerKeys(ev());
  assert.equal(s.ctx.readerAutoCtl.scroll, false);
  assert.equal(s.rafs.size, 0);
});

test('滑块键盘可达：role/aria-valuenow/valuetext 同步，方向键/Home/End 改页且不触发全局翻页', () => {
  function slider() {
    const cls = new Set(['rslider']);
    const b = {
      dataset: {}, attrs: {}, _p: '0',
      style: {
        setProperty(k, v) { if (k === '--p') b._p = String(v); },
        getPropertyValue(k) { return k === '--p' ? b._p : ''; },
      },
      classList: {
        add(c) { cls.add(c); }, remove(c) { cls.delete(c); }, contains(c) { return cls.has(c); },
      },
      setAttribute(k, v) { b.attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(b.attrs, k) ? b.attrs[k] : null; },
      addEventListener() {},
      querySelector(sel) {
        return sel === '.rslider-track'
          ? { getBoundingClientRect() { return { left: 0, width: 200 }; } } : null;
      },
    };
    return b;
  }
  const seek = slider();
  const info = { textContent: '' };
  const s = sandbox({
    withInput: true,
    state: { open: true, pages: [{}, {}, {}, {}], cur: 0, mode: 'ltr', zoom: 1, total: 4 },
    els: { readerSeek: seek, readerBottomInfo: info },
  });
  s.ctx.readerBindSeek();
  s.ctx.readerGoPage = function (page) { s.ctx.readerGoPageAt = page; };
  s.ctx.readerUpdatePos();
  assert.equal(seek.attrs.role, 'slider');
  assert.equal(seek.attrs['aria-valuemin'], '1');
  assert.equal(seek.attrs['aria-valuemax'], '4');
  assert.equal(seek.attrs['aria-valuenow'], '1');
  assert.equal(seek.attrs['aria-valuetext'], '1 / 4');

  const key = (k) => s.ctx.readerKeys({ key: k, target: seek, preventDefault() {}, stopPropagation() {} });
  key('ArrowRight');
  assert.equal(s.ctx.readerGoPageAt, 1);
  assert.equal(info.textContent, '2 / 4');
  assert.equal(seek.attrs['aria-valuenow'], '2');
  assert.equal(seek.attrs['aria-valuetext'], '2 / 4');
  key('End');
  assert.equal(s.ctx.readerGoPageAt, 3);
  assert.equal(seek.attrs['aria-valuenow'], '4');
  key('Home');
  assert.equal(s.ctx.readerGoPageAt, 0);
  assert.equal(seek.attrs['aria-valuenow'], '1');
  assert.equal(s.calls.turn.length, 0, '滑块方向键只改滑块，不走全局翻页');
});

test('阅读器会话：body.reader-open 随打开挂上、关闭 done 阶段移除', () => {
  const cls = new Set();
  const body = {
    classList: {
      toggle(c, on) { if (on) cls.add(c); else cls.delete(c); },
      contains(c) { return cls.has(c); },
    },
    dataset: {},
  };
  let removed = false;
  const layer = { parentNode: { removeChild() { removed = true; } }, dataset: {}, style: {} };
  const state = { open: true, bookId: '', pages: [], total: 0, cur: 0, zoom: 1, sizes: {} };
  const ctx = {
    console, Math, Date, Object, Array, String, Number, JSON, Set, Map, isFinite, parseInt,
    window: { addEventListener() {}, matchMedia: () => ({ matches: false }) },
    document: { body, addEventListener() {}, querySelectorAll: () => [], visibilityState: 'visible' },
    localStorage: { getItem() { return null; }, setItem() {} },
    readerState: state,
    readerEl: (id) => (id === 'readerLayer' ? layer : null),
    post() { return Promise.resolve(); },
    readerLeaseStop() {},
    readerVolTipHide() {},
    readerVolPopShow() {},
    readerScrollCancel() {},
    readerPrefetchStop() {},
    readerLazyStop() {},
    readerLoadRemove() {},
    readerByteClear() {},
    readerSaveProgress() { return undefined; },
    readerProgressTimer: null, readerPreloadTimer: null, readerTapTimer: null, readerChromeTimer: null,
    readerSetCtx: null, readerVolPending: null, readerForcePage: null,
    readerAutoFull: false, readerFullOn: false,
  };
  vm.createContext(ctx);
  vm.runInContext(SESSION_SRC, ctx, { filename: 'session.js' });

  ctx.readerSetBodyOpen(true);
  assert.equal(cls.has('reader-open'), true);
  ctx.readerSetBodyOpen(false);
  assert.equal(cls.has('reader-open'), false);

  /* readerOpen 一进入即挂类（后续接口未回也要已挂）；这里让第一段 await 永远挂起。 */
  ctx.readerCloudBook = () => null;
  ctx.readerSetMembership = () => null;
  ctx.readerHintFromMeta = () => false;
  ctx.readerHintRemote = () => false;
  ctx.readerSizeCache = {};
  ctx.readerByteClear = () => {};
  ctx.resetReaderState = (x) => { Object.assign(state, x); };
  ctx.readerModeFor = () => 'ltr';
  ctx.readerNormMode = (m) => m;
  ctx.readerRender = () => {};
  ctx.readerApplyBg = () => {};
  ctx.readerPref = { bg: 'black', full: false };
  ctx.readerLeaseStart = () => {};
  ctx.readerLocalBook = () => new Promise(() => {});
  ctx.readerOpen(9, {});
  assert.equal(cls.has('reader-open'), true);

  ctx.readerClose();
  assert.equal(cls.has('reader-open'), false);
  assert.equal(removed, true);
  assert.equal(state.open, false);
});
