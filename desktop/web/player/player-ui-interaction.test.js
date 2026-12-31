'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = __dirname;

function fakeEl(tag) {
  const el = {
    tagName: (tag || 'DIV').toUpperCase(),
    children: [],
    listeners: {},
    attrs: {},
    style: {},
    classList: { _s: new Set(), add() {}, remove() {}, toggle() {}, contains() { return false; } },
    hidden: false,
    value: '',
    textContent: '',
    innerHTML: '',
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { for (const c of cs) this.children.push(c); },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter(f => f !== fn); },
    dispatch(t, ev) { for (const fn of (this.listeners[t] || [])) fn(ev); },
    click() { if (typeof this.onclick === 'function') this.onclick(); for (const fn of (this.listeners.click || [])) fn(); }
  };
  return el;
}

function loadFactory(file, ctxExtra) {
  const code = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const window = Object.assign({ console }, ctxExtra && ctxExtra.window);
  const document = ctxExtra && ctxExtra.document;
  const ctx = Object.assign({
    window, document, console,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, Promise, Date, Math, Number, JSON
  }, ctxExtra && ctxExtra.globals);
  vm.createContext(ctx);
  if (ctxExtra && ctxExtra.withD1) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, '..', 'dedup-d1.js'), 'utf8'), ctx);
  }
  vm.runInContext(code, ctx);
  return { window };
}

function proxyC(base) {
  return new Proxy(base, {
    get(t, k) {
      if (k in t) return t[k];
      return () => undefined;
    }
  });
}

function makeKeys(opts) {
  opts = opts || {};
  const hostCalls = [];
  const uiCalls = [];
  const pushCalls = [];
  const S = Object.assign({
    open: true,
    st: opts.st || { duration: 100, volume: 60, mute: false },
    queue: { index: 0, items: [{}, {}] },
    dragSeek: false,
    volDragging: false,
    menu: '',
    nextCard: opts.nextCard || 'hidden',
    lastVol: opts.lastVol
  }, opts.S || {});
  let modalEl = opts.modal || null;
  const listeners = {};
  const win = {
    console,
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter(x => x !== f); },
    MHInput: {
      dirOf(k) { return ({ ArrowLeft: -1, ArrowRight: 1 })[k] || 0; },
      create() {
        return {
          reset() { return []; }, tick() { return []; },
          snapshot() { return { state: 'idle' }; }, keydown() { return []; },
          keyup() { return []; }, setPaused() { return []; },
          setBlocked(v) { return []; }, setDuration() { return []; }
        };
      }
    }
  };
  let docActive = opts.activeElement || null;
  const doc = {
    get activeElement() { return docActive; },
    querySelector(sel) {
      if (sel.indexOf('.modal:not') >= 0) return modalEl;
      return null;
    },
    querySelectorAll() { return []; }
  };
  const env = loadFactory('keys.js', { window: win, document: doc, globals: { performance: { now: () => 0 } } });
  let playNowCalls = 0;
  const C = proxyC({
    S,
    $: () => null,
    VOL_SCALE: 2,
    host(name, cmd, arg) { hostCalls.push([name, cmd, arg]); return Promise.resolve({}); },
    isPaused: () => false,
    osd() {},
    say() {},
    tick() {},
    fmt: (x) => String(x),
    fill() {},
    volUI(v) { uiCalls.push(v); },
    pushVol(v) { pushCalls.push(v); },
    cancelVol() {},
    nextCardPlayNow() { playNowCalls++; },
    setFull() {},
    queueHas: () => true
  });
  const keys = env.window.MHPD_KEYS(C);
  keys.bindKeys();
  function fire(key, extra) {
    const ev = Object.assign({
      key, code: key, target: { tagName: 'DIV' }, ctrlKey: false, metaKey: false, altKey: false,
      repeat: false, isComposing: false, defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; }
    }, extra || {});
    for (const fn of (listeners.keydown || [])) fn(ev);
    return ev;
  }
  return {
    S, C, keys, fire, listeners, hostCalls, uiCalls, pushCalls,
    get playNowCalls() { return playNowCalls; },
    setModal(v) { modalEl = v; },
    setActive(el) { docActive = el; }
  };
}

test('快捷键不被详情/普通 modal 屏蔽：Space 在 modal 存在时仍切换并 preventDefault', () => {
  const k = makeKeys({ modal: {} });
  try {
    const ev = k.fire(' ', { target: { tagName: 'BUTTON' } });
    assert.strictEqual(ev.defaultPrevented, true, 'Space 必须 preventDefault（防按钮被默认点击/页面滚动）');
    assert.strictEqual(k.hostCalls.length, 1);
    assert.strictEqual(k.hostCalls[0][1], 'toggle', '详情/modal 打开时空格照样暂停/播放');
  } finally { k.keys.unbindKeys(); }
});

test('快捷键守卫：可编辑控件(contenteditable/role=textbox)不触发，button 聚焦时空格仍切换', () => {
  const k = makeKeys();
  try {
    const editableTargets = [
      { tagName: 'TEXTAREA' },
      { tagName: 'DIV', isContentEditable: true },
      { tagName: 'DIV', getAttribute: (n) => (n === 'role' ? 'textbox' : null) },
    ];
    for (const target of editableTargets) {
      const before = k.hostCalls.length;
      const ev = k.fire(' ', { target });
      assert.strictEqual(k.hostCalls.length, before, '可编辑控件内不打字就不触发播放器');
      assert.strictEqual(ev.defaultPrevented, false);
    }
    const btn = k.fire(' ', { target: { tagName: 'BUTTON' } });
    assert.strictEqual(btn.defaultPrevented, true, '按钮聚焦时空格要 preventDefault 防重复点击按钮');
    assert.strictEqual(k.hostCalls[k.hostCalls.length - 1][1], 'toggle');
  } finally { k.keys.unbindKeys(); }
});

test('UI-01: Enter on .pdnext button does not call nextCardPlayNow', () => {
  const k = makeKeys({
    nextCard: 'showing',
    activeElement: { closest(sel) { return sel === '.pdnext' ? { className: 'pdnext' } : null; } }
  });
  try {
    const ev = k.fire('Enter', { code: 'Enter' });
    assert.strictEqual(k.playNowCalls, 0);
    assert.strictEqual(ev.defaultPrevented, false);
  } finally { k.keys.unbindKeys(); }
});

test('UI-01: dragSeek and input target block shortcuts; normal Space still works', () => {
  const k = makeKeys();
  try {
    k.S.dragSeek = true;
    k.fire(' ');
    k.fire('f');
    assert.strictEqual(k.hostCalls.length, 0);
    k.S.dragSeek = false;
    k.fire(' ', { target: { tagName: 'INPUT' } });
    assert.strictEqual(k.hostCalls.length, 0);
    const ev = k.fire(' ');
    assert.strictEqual(ev.defaultPrevented, true);
    assert.strictEqual(k.hostCalls.length, 1);
    assert.strictEqual(k.hostCalls[0][1], 'toggle');
  } finally { k.keys.unbindKeys(); }
});

test('UI-03: ArrowUp with undefined S.st.volume starts from lastVol; M updates slider', async () => {
  const k = makeKeys({ st: {}, lastVol: 120 });
  try {
    k.fire('ArrowUp');
    assert.deepStrictEqual(k.pushCalls, [130]);
    assert.deepStrictEqual(k.uiCalls, [130]);
    k.S.st = { volume: 60, mute: false };
    k.fire('m');
    await new Promise(r => setTimeout(r, 0));
    assert.strictEqual(k.S.st.mute, true);
    assert.strictEqual(k.uiCalls[k.uiCalls.length - 1], 0);
  } finally { k.keys.unbindKeys(); }
});

test('UI-03: paint-vol records lastVol and sendVolNow sends nothing when closed', async () => {
  const hostCalls = [];
  const volEl = fakeEl('input');
  const S = { open: false, lastVol: 0 };
  const env = loadFactory('paint-vol.js', { window: { console } });
  const C = {
    S, VOL_SCALE: 2,
    $: (id) => (id === 'pdVol' ? volEl : null),
    fill() {},
    host(name, cmd, arg) { hostCalls.push([cmd, arg]); return Promise.resolve({}); }
  };
  const vol = env.window.MHPD_PAINT_VOL(C);
  vol.sendVolNow();
  vol.pushVol(40);
  assert.strictEqual(S.lastVol, 40);
  assert.strictEqual(hostCalls.length, 0);
  await new Promise(r => setTimeout(r, 60));
  assert.strictEqual(hostCalls.length, 0);
  S.open = true;
  vol.cancelVol();
  vol.volUI(50);
  assert.strictEqual(volEl.value, '25');
  assert.strictEqual(volEl.__pdFilled, true);
  vol.cancelVol();
});

test('UI-02: dom-bind pointercancel/lostpointercapture/blur clear dragSeek and INPUT blocked', () => {
  const els = {};
  const winListeners = {};
  const win = {
    console,
    addEventListener(t, f) { (winListeners[t] = winListeners[t] || []).push(f); },
    removeEventListener(t, f) { winListeners[t] = (winListeners[t] || []).filter(x => x !== f); }
  };
  function getEl(id) {
    if (!els[id]) els[id] = fakeEl(id === 'pdSeek' || id === 'pdVol' ? 'input' : 'div');
    return els[id];
  }
  const doc = { querySelectorAll() { return []; }, querySelector() { return null; }, createElement: (t) => fakeEl(t) };
  const env = loadFactory('dom-bind.js', { window: win, document: doc });
  const S = { root: fakeEl('div'), open: true, dragSeek: false, volDragging: false, st: { pos: 12 }, menu: '' };
  const inputEvents = [];
  const paints = [];
  let blocked = false;
  let seekPid = null;
  let releases = 0;
  const seek = getEl('pdSeek');
  seek.setPointerCapture = (id) => { seekPid = id; };
  seek.releasePointerCapture = (id) => { releases++; if (seekPid === id) seekPid = null; };
  const C = proxyC({
    S,
    ICON: new Proxy({}, { get: () => '' }),
    $: getEl,
    VOL_SCALE: 2,
    ANIM_MS: 100,
    DOTS: '',
    INPUT: { setBlocked(v) { blocked = v; return { blocked: v }; } },
    fireInput(x) { inputEvents.push(x); },
    showBars() {},
    updateSeekPreview() {},
    hideSeekPreview() {},
    optimisticSeek() {},
    sendCmd() {},
    paint(s) { paints.push(s); },
    volUI() {},
    pushVol() {}
  });
  const dom = env.window.MHPD_DOM(C);
  try {
    dom.bind();
    seek.dispatch('pointerdown', { pointerId: 7, clientX: 10 });
    assert.strictEqual(S.dragSeek, true);
    assert.strictEqual(blocked, true);
    assert.strictEqual(seekPid, 7);
    seek.dispatch('pointercancel', { pointerId: 7 });
    assert.strictEqual(S.dragSeek, false);
    assert.strictEqual(blocked, false);
    assert.strictEqual(seekPid, null);
    assert.strictEqual(paints.length, 1);
    seek.dispatch('pointerdown', { pointerId: 8, clientX: 20 });
    const v = getEl('pdVol');
    v.dispatch('pointerdown', {});
    assert.strictEqual(S.volDragging, true);
    for (const fn of (winListeners.blur || [])) fn();
    assert.strictEqual(S.dragSeek, false);
    assert.strictEqual(S.volDragging, false);
    assert.strictEqual(blocked, false);
    seek.dispatch('pointerdown', { pointerId: 9, clientX: 20 });
    S.dragSeek = true;
    dom.teardownSession();
    assert.strictEqual(S.dragSeek, false);
    assert.strictEqual(blocked, false);
  } finally {
    dom.teardownSession();
  }
});

test('UI-04: tracks loading state, no-subs only after playing, sid no failure surfaces', async () => {
  const doc = { createElement: (t) => fakeEl(t) };
  const env = loadFactory('menu-ui.js', {
    window: { console },
    document: doc,
    withD1: true,
    globals: { requestAnimationFrame: (fn) => fn(), CSS: { supports: () => false } }
  });
  const S = {
    menu: 'sub', st: { phase: 'opening', sid: null, aid: null },
    tracks: { sub: [], audio: [] }
  };
  const said = [];
  const C = proxyC({
    S,
    ICON: new Proxy({}, { get: () => '' }),
    $: () => null,
    ANIM_MS: 100,
    tracks: (t) => S.tracks[t] || [],
    host() { return Promise.reject(new Error('boom')); },
    tick() { return Promise.resolve(); },
    rememberTrackChoice() {},
    say(msg) { said.push(msg); },
    fill() {}
  });
  const ui = env.window.MHPD_MENU_UI(C);
  function renderText(type) {
    const box = fakeEl('div');
    ui.renderTracks(box, type);
    const texts = [];
    (function walk(n) {
      if (n.textContent) texts.push(n.textContent);
      for (const c of (n.children || [])) walk(c);
    })(box);
    return { box, text: texts.join('\n') };
  }
  const opening = renderText('sub');
  assert.ok(opening.text.includes('轨道加载中'), opening.text);
  assert.ok(!opening.text.includes('没有内嵌字幕'), opening.text);
  S.st.phase = 'playing';
  const playing = renderText('sub');
  assert.ok(playing.text.includes('当前视频没有内嵌字幕'), playing.text);
  assert.ok(!playing.text.includes('加载中'), playing.text);
  const sigOpening = (() => { S.st.phase = 'opening'; return ui.menuSig(); })();
  const sigPlaying = (() => { S.st.phase = 'playing'; return ui.menuSig(); })();
  assert.ok(sigOpening.includes('opening'));
  assert.ok(sigPlaying.includes('playing'));
  assert.notStrictEqual(sigOpening, sigPlaying);

  S.st = { phase: 'playing', sid: '1', aid: null };
  S.tracks.sub = [{ id: '1', title: '中文', lang: 'zh', selected: true }];
  const withTrack = renderText('sub');
  function findBtn(n, label) {
    if (n.tagName === 'BUTTON' && String(n.textContent || '').includes(label)) return n;
    if (n.tagName === 'BUTTON') {
      const t = [];
      (function w(x) { if (x.textContent) t.push(x.textContent); for (const c of (x.children || [])) w(c); })(n);
      if (t.join('').includes(label)) return n;
    }
    for (const c of (n.children || [])) { const r = findBtn(c, label); if (r) return r; }
    return null;
  }
  const noBtn = findBtn(withTrack.box, '不显示字幕');
  assert.ok(noBtn, 'sid no button must render');
  noBtn.click();
  await new Promise(r => setTimeout(r, 0));
  assert.ok(said.some(m => String(m).includes('切换字幕失败')), JSON.stringify(said));
});
