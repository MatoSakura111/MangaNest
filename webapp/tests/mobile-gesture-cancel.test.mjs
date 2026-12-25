/*
 * 手机端手势中断契约（mobile/gestures.js）：
 *  - touchcancel（系统侧滑返回 / 下拉通知栏 / 来电）只复位、绝不 dismiss；
 *  - 多指触摸落下即复位，先抬起的手指不得误触发关闭；
 *  - toast 飞出动画中再触摸必须还原样式，不留僵尸 toast。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GESTURES = path.resolve(__dirname, '..', 'web-shim', 'mobile', 'gestures.js');

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
    this.parentNode = null;
    this.children = [];
    this._className = '';
    this._cls = new Set();
    this.dataset = {};
    this.style = {};
    this.listeners = {};
  }
  get className() { return this._className; }
  set className(v) {
    this._className = String(v || '');
    this._cls = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get classList() {
    const self = this;
    const sync = () => { self._className = Array.from(self._cls).join(' '); };
    return {
      add(...cs) { cs.forEach((c) => self._cls.add(c)); sync(); },
      remove(...cs) { cs.forEach((c) => self._cls.delete(c)); sync(); },
      contains(c) { return self._cls.has(c); },
    };
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
}

function touchEv(points, extra) {
  return Object.assign({
    target: null,
    touches: points.map(([x, y]) => ({ clientX: x, clientY: y })),
    cancelable: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  }, extra || {});
}

function makeHarness() {
  const timers = [];
  const sandbox = {
    console,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(GESTURES, 'utf8'), sandbox, { filename: 'mobile/gestures.js' });
  const M = sandbox.MHWEB._m;
  M.isMobileNow = () => true;
  return { M, timers };
}

function fire(el, type, ev) {
  ev.type = type;
  for (const fn of (el.listeners[type] || []).slice()) fn(ev);
}

test('底部抽屉拖过阈值后收到 touchcancel：只复位，不调用 onDismiss', () => {
  const { M } = makeHarness();
  const panel = new El('div');
  let dismissed = 0;
  M.attachSwipeDismiss(panel, { isOpen: () => true, onDismiss: () => { dismissed += 1; } });

  fire(panel, 'touchstart', touchEv([[10, 20]], { target: panel }));
  fire(panel, 'touchmove', touchEv([[10, 130]], { target: panel }));
  assert.equal(panel.classList.contains('dragging'), true, '应进入拖动态');
  assert.match(panel.style.transform, /translateY\(/);

  fire(panel, 'touchcancel', touchEv([], { target: panel }));
  assert.equal(dismissed, 0, 'touchcancel 不得关闭抽屉');
  assert.equal(panel.classList.contains('dragging'), false, 'dragging 类应移除');
  assert.equal(panel.style.transform, '', 'transform 应清空');

  fire(panel, 'touchend', touchEv([], { target: panel }));
  assert.equal(dismissed, 0, '取消后迟到的 touchend 也不得关闭');
});

test('底部抽屉拖动中第二指落下：复位，先抬起的手指不触发 onDismiss', () => {
  const { M } = makeHarness();
  const panel = new El('div');
  let dismissed = 0;
  M.attachSwipeDismiss(panel, { isOpen: () => true, onDismiss: () => { dismissed += 1; } });

  fire(panel, 'touchstart', touchEv([[10, 20]], { target: panel }));
  fire(panel, 'touchmove', touchEv([[10, 140]], { target: panel }));
  fire(panel, 'touchstart', touchEv([[10, 140], [60, 200]], { target: panel }));
  fire(panel, 'touchend', touchEv([], { target: panel }));

  assert.equal(dismissed, 0, '多指打断后不得关闭抽屉');
  assert.equal(panel.classList.contains('dragging'), false);
  assert.equal(panel.style.transform, '');
});

test('toast 飞出动画中再次触摸：摘掉 flyout 类并还原 opacity/transform', () => {
  const { M, timers } = makeHarness();
  const toast = new El('div');
  toast.className = 'show';
  const pauses = [];
  const dirs = [];
  M.attachToastSwipeDismiss(toast, {
    centerX: true,
    isOpen: () => true,
    onPause: (p) => pauses.push(p),
    onDismiss: (d) => dirs.push(d),
  });

  fire(toast, 'touchstart', touchEv([[50, 30]], { target: toast }));
  fire(toast, 'touchmove', touchEv([[50, 80]], { target: toast }));
  fire(toast, 'touchend', touchEv([], { target: toast }));
  assert.equal(toast.classList.contains('mh-toast-flyout'), true, '应处于飞出中');
  assert.equal(toast.style.opacity, '0');
  const flyTimerId = timers.findIndex((t) => t.ms === 165);
  assert.equal(flyTimerId >= 0, true, '应挂起 flyTimer');
  assert.equal(timers[flyTimerId].cleared, false);

  fire(toast, 'touchstart', touchEv([[50, 30]], { target: toast }));
  assert.equal(timers[flyTimerId].cleared, true, 'flyTimer 应被清除');
  assert.equal(toast.classList.contains('mh-toast-flyout'), false, 'flyout 类应移除');
  assert.equal(toast.style.opacity, '', 'opacity 应还原');
  assert.equal(toast.style.transform, '', 'transform 应还原');
  assert.deepEqual(dirs, [], '飞出被打断时不得 dismiss');
});
