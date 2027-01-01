/* 播放器快捷键阅读器守卫单测（R1-1）：阅读器打开时播放器不再吞键
   跑法：node --test desktop/web/player/keys-reader-guard.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeHarness() {
  const hostCalls = [];
  const toggleCalls = [];
  const fullCalls = [];
  const S = {
    open: true,
    st: { duration: 100, volume: 60, mute: false },
    queue: { index: 0, items: [{}, {}] },
    dragSeek: false,
    volDragging: false,
    menu: '',
    nextCard: 'hidden'
  };
  const listeners = {};
  const bodyClasses = new Set();
  const body = {
    classList: {
      contains(n) { return bodyClasses.has(n); },
      toggle(n, on) { if (on) bodyClasses.add(n); else bodyClasses.delete(n); }
    }
  };
  const win = {
    console,
    addEventListener(t, f) { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter(x => x !== f); },
    MHInput: {
      dirOf(key) {
        if (key === 'ArrowLeft') return -1;
        if (key === 'ArrowRight') return 1;
        return 0;
      },
      create() {
        return {
          reset() { return []; },
          tick() { return []; },
          snapshot() { return { state: 'idle' }; },
          keydown(key) {
            const d = key === 'ArrowLeft' ? -1 : (key === 'ArrowRight' ? 1 : 0);
            return d ? [{ type: 'seek', dir: d, delta: d * 5, count: 1 }] : [];
          },
          keyup() { return []; },
          setPaused() {},
          setBlocked() { return []; },
          setDuration() {}
        };
      }
    }
  };
  const doc = {
    body, activeElement: null, hidden: false,
    querySelector() { return null; }, querySelectorAll() { return []; }
  };
  const ctx = {
    window: win, document: doc, console,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    Promise, Date, Math, Number, JSON,
    performance: { now: () => 0 }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'keys.js'), 'utf8'), ctx);
  const C = {
    S,
    ICON: { play: 'play', pause: 'pause', rew: 'rew', ff: 'ff', vol: 'vol', mute: 'mute', full: 'full', exit: 'exit' },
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
    ctxOpen() { return false; }
  };
  const keys = ctx.window.MHPD_KEYS(C);
  keys.bindKeys();

  function makeEvent(key, extra) {
    const code = extra && extra.code !== undefined ? extra.code : (key === ' ' ? 'Space' : key);
    return Object.assign({
      key, code, target: { tagName: 'DIV' },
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
    S, keys, hostCalls, toggleCalls, fullCalls, fire,
    setReader(open) { body.classList.toggle('reader-open', !!open); },
    setReaderState(open) { win.readerState = { open: !!open }; },
    cleanup() { keys.unbindKeys(); }
  };
}

test('阅读器打开（body.reader-open）时播放器不拦截空格/方向键/F/M', () => {
  const h = makeHarness();
  try {
    h.setReader(true);
    const space = h.fire('keydown', ' ', { code: 'Space' });
    const left = h.fire('keydown', 'ArrowLeft');
    const right = h.fire('keydown', 'ArrowRight');
    const f = h.fire('keydown', 'f');
    const m = h.fire('keydown', 'm');
    for (const ev of [space, left, right, f, m]) {
      assert.strictEqual(ev.defaultPrevented, false, '阅读器打开时不得 preventDefault');
      assert.strictEqual(ev.stopped, false, '阅读器打开时不得 stopImmediatePropagation');
    }
    assert.strictEqual(h.toggleCalls.length, 0, '空格不得触发播放器 toggle');
    assert.strictEqual(h.fullCalls.length, 0, 'F 不得触发播放器全屏');
    assert.strictEqual(h.hostCalls.length, 0, '不得向播放器下发任何命令（含 seek/mute）');
    const up = h.fire('keyup', ' ', { code: 'Space' });
    assert.strictEqual(up.defaultPrevented, false, '阅读器打开时空格 keyup 也不得被吞');
    assert.strictEqual(up.stopped, false);
  } finally { h.cleanup(); }
});

test('阅读器未打开时播放器快捷键保持原行为（空格/F/M/方向键）', () => {
  const h = makeHarness();
  try {
    const space = h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(space.defaultPrevented, true);
    assert.strictEqual(space.stopped, true);
    assert.strictEqual(h.toggleCalls.length, 1, '空格仍 toggle');
    const f = h.fire('keydown', 'f');
    assert.strictEqual(f.defaultPrevented, true);
    assert.strictEqual(h.fullCalls.length, 1, 'F 仍全屏');
    const m = h.fire('keydown', 'm');
    assert.strictEqual(m.defaultPrevented, true);
    assert.strictEqual(h.hostCalls.filter(c => c[1] === 'mute').length, 1, 'M 仍静音');
    const right = h.fire('keydown', 'ArrowRight');
    assert.strictEqual(right.defaultPrevented, true);
    assert.strictEqual(h.hostCalls.filter(c => c[1] === 'seek_rel').length, 1, '方向键仍 seek');
  } finally { h.cleanup(); }
});

test('阅读器关闭（移除 body.reader-open）后播放器快捷键恢复', () => {
  const h = makeHarness();
  try {
    h.setReader(true);
    h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(h.toggleCalls.length, 0);
    h.setReader(false);
    const ev = h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(ev.defaultPrevented, true);
    assert.strictEqual(ev.stopped, true);
    assert.strictEqual(h.toggleCalls.length, 1, '关闭阅读器后空格恢复 toggle');
  } finally { h.cleanup(); }
});

test('body 类缺失时 readerState.open 兜底守卫', () => {
  const h = makeHarness();
  try {
    h.setReaderState(true);
    const ev = h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(ev.defaultPrevented, false);
    assert.strictEqual(ev.stopped, false);
    assert.strictEqual(h.toggleCalls.length, 0);
    h.setReaderState(false);
    const ev2 = h.fire('keydown', ' ', { code: 'Space' });
    assert.strictEqual(ev2.defaultPrevented, true);
    assert.strictEqual(h.toggleCalls.length, 1);
  } finally { h.cleanup(); }
});
