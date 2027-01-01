/* 播放器空格键契约单测：空格只切换播放/暂停，不触发/关闭侧边栏或焦点按钮
   跑法：node --test desktop/web/player/keys-space.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeHarness(opts) {
  opts = opts || {};
  const hostCalls = [];
  const toggleCalls = [];
  const fullCalls = [];
  const S = {
    open: true,
    st: { duration: 100, volume: 60, mute: false },
    queue: { index: 0, items: [{}, {}] },
    dragSeek: false,
    volDragging: false,
    menu: opts.menu || '',
    nextCard: opts.nextCard || 'hidden'
  };
  const listeners = {};
  const win = {
    console,
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter(x => x !== f); },
    MHInput: {
      dirOf() { return 0; },
      create() {
        return {
          reset() { return []; },
          tick() { return []; },
          snapshot() { return { state: 'idle' }; },
          keydown() { return []; },
          keyup() { return []; },
          setPaused() {},
          setBlocked() { return []; },
          setDuration() {}
        };
      }
    }
  };
  const doc = { activeElement: null, hidden: false, querySelector() { return null; }, querySelectorAll() { return []; } };
  const ctx = {
    window: win, document: doc, console,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    Promise, Date, Math, Number, JSON,
    performance: { now: () => 0 }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'keys.js'), 'utf8'), ctx);
  let ctxOpen = !!opts.ctxOpen;
  const C = {
    S,
    ICON: { play: 'play', pause: 'pause' },
    $() { return null; },
    VOL_SCALE: 2,
    host(name, cmd, arg) {
      hostCalls.push([name, cmd, arg]);
      if (cmd === 'toggle') toggleCalls.push(arg);
      return Promise.resolve({});
    },
    isPaused() { return false; },
    osd() {}, say() {}, tick() {}, fmt(x) { return String(x); }, fill() {},
    volUI() {}, pushVol() {}, cancelVol() {},
    nextCardPlayNow() {}, setFull(v) { fullCalls.push(v); },
    queueHas() { return true; },
    ctxOpen() { return ctxOpen; }
  };
  const keys = ctx.window.MHPD_KEYS(C);
  keys.bindKeys();

  function makeEvent(key, extra) {
    const code = extra && extra.code !== undefined ? extra.code : (key === ' ' ? 'Space' : key);
    return Object.assign({
      key, code, target: { tagName: 'BUTTON' },
      ctrlKey: false, metaKey: false, altKey: false,
      repeat: false, isComposing: false,
      defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; }
    }, extra || {});
  }
  function fire(type, key, extra) {
    const e = makeEvent(key, extra);
    for (const fn of (listeners[type] || [])) fn(e);
    return e;
  }
  return {
    S, keys, hostCalls, toggleCalls, fullCalls,
    setCtxOpen(v) { ctxOpen = v; },
    fire,
    cleanup() { keys.unbindKeys(); }
  };
}

test('侧边栏打开 + 焦点按钮按空格：只 toggle 一次、preventDefault、侧边栏不变、按钮不点击', () => {
  const h = makeHarness({ menu: 'dm' });
  try {
    let clicks = 0;
    const button = { tagName: 'BUTTON', click() { clicks++; } };
    const down = h.fire('keydown', ' ', { target: button, code: 'Space' });
    if (!down.defaultPrevented) button.click();
    assert.strictEqual(down.defaultPrevented, true, '空格 keydown 必须 preventDefault');
    assert.strictEqual(down.stopped, true, '空格 keydown 必须 stopImmediatePropagation');
    assert.strictEqual(h.toggleCalls.length, 1, '空格只触发一次 toggle');
    assert.strictEqual(h.hostCalls.filter(c => c[1] === 'toggle').length, 1);
    assert.strictEqual(h.S.menu, 'dm', '侧边栏必须保持打开');

    const up = h.fire('keyup', ' ', { target: button, code: 'Space' });
    if (!up.defaultPrevented) button.click();
    assert.strictEqual(up.defaultPrevented, true, '空格 keyup 也必须 preventDefault 防按钮激活');
    assert.strictEqual(up.stopped, true, '空格 keyup 必须 stopImmediatePropagation');
    assert.strictEqual(clicks, 0, '焦点按钮不得被空格触发 click');
    assert.strictEqual(h.S.menu, 'dm', 'keyup 后侧边栏仍保持打开');
    assert.strictEqual(h.toggleCalls.length, 1, 'keyup 不重复 toggle');
  } finally { h.cleanup(); }
});

test('输入框聚焦按空格不拦截、不 toggle（保留输入豁免）', () => {
  const h = makeHarness({ menu: 'dm' });
  try {
    const input = { tagName: 'INPUT' };
    const down = h.fire('keydown', ' ', { target: input, code: 'Space' });
    const up = h.fire('keyup', ' ', { target: input, code: 'Space' });
    assert.strictEqual(down.defaultPrevented, false);
    assert.strictEqual(down.stopped, false);
    assert.strictEqual(up.defaultPrevented, false);
    assert.strictEqual(up.stopped, false);
    assert.strictEqual(h.toggleCalls.length, 0);
  } finally { h.cleanup(); }
});

test('重复 keydown（repeat=true）仍拦截但不重复 toggle', () => {
  const h = makeHarness({ menu: 'sub' });
  try {
    const first = h.fire('keydown', ' ', { code: 'Space' });
    const rep = h.fire('keydown', 'Spacebar', { code: 'Space', repeat: true });
    assert.strictEqual(first.defaultPrevented, true);
    assert.strictEqual(rep.defaultPrevented, true, 'repeat keydown 也必须吞掉默认行为');
    assert.strictEqual(rep.stopped, true);
    assert.strictEqual(h.toggleCalls.length, 1, 'repeat 不得重复 toggle');
  } finally { h.cleanup(); }
});

test('右键菜单打开时空格仍 toggle 且 preventDefault', () => {
  const h = makeHarness({ ctxOpen: true });
  try {
    const ev = h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(ev.defaultPrevented, true);
    assert.strictEqual(ev.stopped, true);
    assert.strictEqual(h.toggleCalls.length, 1);
  } finally { h.cleanup(); }
});

test('连播卡显示 + 侧边栏打开时空格仍 toggle 且不改变侧边栏', () => {
  const h = makeHarness({ menu: 'queue', nextCard: 'showing' });
  try {
    const ev = h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(ev.defaultPrevented, true);
    assert.strictEqual(h.toggleCalls.length, 1);
    assert.strictEqual(h.S.menu, 'queue');
  } finally { h.cleanup(); }
});

test('侧边栏打开时其它快捷键仍保持原有屏蔽行为', () => {
  const h = makeHarness({ menu: 'dm' });
  try {
    const f = h.fire('keydown', 'f');
    const k = h.fire('keydown', 'k');
    assert.strictEqual(f.defaultPrevented, false);
    assert.strictEqual(f.stopped, false);
    assert.strictEqual(k.defaultPrevented, false);
    assert.strictEqual(h.fullCalls.length, 0);
    assert.strictEqual(h.toggleCalls.length, 0);
  } finally { h.cleanup(); }
});
