'use strict';
/* 撤回条 + Toast 统一「细边玻璃环形胶囊」外观与行为回归：
   1) 05f-undo.css / 02-library.css 的 toast 规则只走主题 token（无写死颜色），含 30px 胶囊、玻璃底/边线/高光/模糊/阴影、has-bg 与 reduced-motion；
   2) #toast 静态骨架含 18px 状态环 + info/ok/bad 线性图标 + 文案 span，不新增动作按钮；
   3) 真实跑 core.js toast 片段：首显 .show/状态类、连发只 replaceChild 新 .mh-toast-msg、保留外框与骨架、重置计时、不读 offsetWidth；
   4) toast.pause/resume 与 document.hidden 自动暂停/恢复隐藏计时。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function stripCssComments(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '');
}

function makeTimers(clock) {
  let nextId = 1;
  const map = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      map.set(id, { fn, at: clock.t + (Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) { map.delete(id); },
    advance(ms) {
      const target = clock.t + ms;
      for (;;) {
        let hit = null;
        for (const [id, t] of map) {
          if (t.at <= target && (!hit || t.at < hit.t.at)) hit = { id, t };
        }
        if (!hit) break;
        map.delete(hit.id);
        clock.t = hit.t.at;
        hit.t.fn();
      }
      clock.t = target;
    }
  };
}

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    style: {},
    attrs: {},
    children: [],
    parentNode: null,
    _replaced: 0,
    removedClasses: [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; },
    appendChild(child) {
      if (child.parentNode && child.parentNode.removeChild) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    replaceChild(node, old) {
      const i = this.children.indexOf(old);
      if (i < 0) return old;
      this.children[i] = node;
      old.parentNode = null;
      node.parentNode = this;
      this._replaced++;
      return old;
    },
    querySelector(sel) {
      if (sel === '.mh-toast-msg') {
        return this.children.find((c) => String(c.className || '').split(/\s+/).indexOf('mh-toast-msg') >= 0) || null;
      }
      return null;
    },
    querySelectorAll() { return []; }
  };
  const removed = el.removedClasses;
  const classList = {
    _arr() { return String(el.className || '').split(/\s+/).filter(Boolean); },
    _set(a) { el.className = a.join(' '); },
    add() { const a = this._arr(); for (const c of arguments) if (a.indexOf(c) < 0) a.push(c); this._set(a); },
    remove() {
      const rm = Array.prototype.slice.call(arguments);
      removed.push(...rm);
      this._set(this._arr().filter((c) => rm.indexOf(c) < 0));
    },
    contains(c) { return this._arr().indexOf(c) >= 0; },
    toggle(c, force) {
      const has = this.contains(c);
      const want = force === undefined ? !has : !!force;
      if (want && !has) this.add(c);
      else if (!want && has) this.remove(c);
      return want;
    }
  };
  el.classList = classList;
  Object.defineProperty(el, 'offsetWidth', {
    configurable: true,
    get() { throw new Error('toast 不得读取 offsetWidth 重播动画'); }
  });
  return el;
}

function makeDoc(toaster) {
  const listeners = {};
  return {
    hidden: false,
    createElement(tag) { return makeEl(tag); },
    getElementById(id) { return id === 'toast' ? toaster : null; },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    emit(type) { (listeners[type] || []).slice().forEach((fn) => fn({ type })); }
  };
}

function loadToast() {
  const clock = { t: 100000 };
  const timers = makeTimers(clock);
  const toaster = makeEl('div');
  const lead = makeEl('span');
  lead.className = 'mh-toast-lead';
  const placeholder = makeEl('span');
  placeholder.className = 'mh-toast-msg';
  toaster.appendChild(lead);
  toaster.appendChild(placeholder);
  const document = makeDoc(toaster);
  const src = read('core.js');
  const start = src.indexOf('function toast(msg, ms, bad) {');
  const end = src.indexOf('/* 通用撤销 Toast');
  assert.ok(start >= 0 && end > start, '应定位 core.js 的 toast 片段');
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, Math, isFinite,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document,
    Date: { now() { return clock.t; } }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext('const $ = id => document.getElementById(id);\n' + src.slice(start, end), sandbox, { filename: 'core.js#toast' });
  return { toast: sandbox.toast, toaster, document, timers, clock };
}

const findMsg = (root) => root.children.find((c) => String(c.className || '').split(/\s+/).indexOf('mh-toast-msg') >= 0);

test('同源视觉：撤回胶囊与 #toast 均为细边玻璃环形胶囊（token 驱动、无写死颜色、reduced-motion 降级）', () => {
  const undoCss = stripCssComments(read('css/05f-undo.css'));
  const libCss = stripCssComments(read('css/02-library.css'));
  const start = libCss.indexOf('#toast{');
  const end = libCss.indexOf('code{', start);
  const toastCss = libCss.slice(start, end);

  for (const [name, css] of [['undo', undoCss], ['toast', toastCss]]) {
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), name + ' 不得写死 hex 颜色');
    assert.ok(!/rgba?\(|hsla?\(/.test(css), name + ' 不得写死 rgb/rgba/hsl 颜色');
    assert.ok(css.includes('var(--surface-3)'), name + ' 应使用 --surface-3 玻璃底');
    assert.ok(css.includes('var(--glass-blur,0px)'), name + ' 模糊应走 --glass-blur token');
    assert.ok(css.includes('var(--glass-rim)'), name + ' 顶部高光应走 --glass-rim');
    assert.ok(css.includes('var(--shadow-float)'), name + ' 浮层阴影应走 --shadow-float');
    assert.ok(css.includes('height:30px'), name + ' 胶囊高 30px');
    assert.ok(css.includes('border-radius:999px'), name + ' 胶囊圆角 999px');
    assert.ok(css.includes('body.has-bg'), name + ' 应有 body.has-bg 壁纸边线规则');
    assert.ok(css.includes('prefers-reduced-motion:reduce'), name + ' 应有 reduced-motion 降级');
    assert.ok(css.includes('text-overflow:ellipsis') && css.includes('white-space:nowrap'), name + ' 长文案单行截断');
  }
  assert.ok(/stroke-dashoffset/.test(undoCss) && undoCss.includes('43.98'), '撤回环应走 stroke-dashoffset 倒计时');
  assert.ok(undoCss.includes('stroke-dasharray:43.98'));
  assert.ok(undoCss.includes('var(--pill-bg)'));
  assert.ok(undoCss.includes('var(--press-bg)'));
  assert.ok(undoCss.includes('transition-duration:0s'));
  assert.ok(undoCss.includes('var(--focus-ring)'));
  assert.ok(toastCss.includes('--toast-state'));
  assert.ok(toastCss.includes('var(--danger)') && toastCss.includes('var(--ok)'));

  const html = read('index.html');
  const hs = html.indexOf('<div id="toast"');
  const he = html.indexOf('</div>', hs);
  const toastHtml = html.slice(hs, he);
  assert.ok(toastHtml.includes('mh-toast-lead') && toastHtml.includes('mh-toast-ring-state'));
  assert.ok(toastHtml.includes('mh-toast-ic-info') && toastHtml.includes('mh-toast-ic-ok') && toastHtml.includes('mh-toast-ic-bad'));
  assert.ok(toastHtml.includes('mh-toast-msg'));
  assert.ok(!/<button/i.test(toastHtml), 'toast 保持无动作语义，不新增按钮');
});

test('toast：首显 .show + bad/ok 状态，连发只 replaceChild 新 .mh-toast-msg、保留外框并重置计时', () => {
  const h = loadToast();
  h.toast('第一条提示', 500);
  assert.equal(h.toaster.classList.contains('show'), true);
  assert.equal(findMsg(h.toaster).textContent, '第一条提示');
  assert.equal(h.toaster.children.length, 2, '保留状态环骨架 + 文案节点');
  assert.equal(h.toaster.children[0].className, 'mh-toast-lead');
  const firstMsg = findMsg(h.toaster);

  h.timers.advance(300);
  const replacedBefore = h.toaster._replaced;
  h.toast('第二条提示', 800, true);
  assert.equal(h.toaster.classList.contains('show'), true, '连发不摘 .show');
  assert.equal(h.toaster.removedClasses.includes('show'), false, '连发不得移除 .show');
  assert.equal(h.toaster._replaced - replacedBefore, 1, '连发只 replaceChild 新文案节点');
  const secondMsg = findMsg(h.toaster);
  assert.notEqual(secondMsg, firstMsg);
  assert.equal(firstMsg.parentNode, null, '旧文案节点已摘除');
  assert.equal(secondMsg.textContent, '第二条提示');
  assert.equal(h.toaster.classList.contains('bad'), true);
  assert.equal(h.toaster.classList.contains('ok'), false);

  h.timers.advance(600);
  assert.equal(h.toaster.classList.contains('show'), true, '连发重置隐藏计时');
  h.timers.advance(200);
  assert.equal(h.toaster.classList.contains('show'), false, '新时长到点隐藏');

  h.toast('成功', 200, 'ok');
  assert.equal(h.toaster.classList.contains('ok'), true);
  assert.equal(h.toaster.classList.contains('bad'), false);
  assert.equal(findMsg(h.toaster).textContent, '成功');
  h.toast.clear();
  assert.equal(h.toaster.classList.contains('show'), false);
});

test('toast：pause/resume 与 document.hidden 自动暂停/恢复隐藏计时', () => {
  const h = loadToast();
  h.toast('暂停测试', 1000);
  h.timers.advance(400);
  h.document.hidden = true;
  h.document.emit('visibilitychange');
  assert.equal(h.toaster._paused, true);
  h.timers.advance(5000);
  assert.equal(h.toaster.classList.contains('show'), true, '隐藏期间不提前隐藏');
  h.document.hidden = false;
  h.document.emit('visibilitychange');
  assert.equal(h.toaster._paused, false);
  h.timers.advance(500);
  assert.equal(h.toaster.classList.contains('show'), true, '剩余 600ms 未到点仍显示');
  h.timers.advance(100);
  assert.equal(h.toaster.classList.contains('show'), false, '剩余时间到点隐藏');
});

test('阅读器/播放器安全区：toast 与撤回条在 reader-open / pd-full / pd-open 下对齐安全变量并同列堆叠不重叠', () => {
  const libCss = stripCssComments(read('css/02-library.css'));
  const undoCss = stripCssComments(read('css/05f-undo.css'));
  const tokens = stripCssComments(read('css/05e-tokens-root.css'));

  const mReader = tokens.match(/--z-reader:\s*(\d+)/);
  const mToast = tokens.match(/--z-reader-toast:\s*(\d+)/);
  assert.ok(mReader && mToast, '应有 --z-reader / --z-reader-toast token');
  assert.ok(Number(mToast[1]) > Number(mReader[1]), '--z-reader-toast 应高于阅读器层 --z-reader');

  // 阅读器：提层到阅读器之上
  assert.ok(/body\.reader-open #toast\{[^}]*z-index:var\(--z-reader-toast\)/.test(libCss), 'toast 阅读器提层');
  assert.ok(/body\.reader-open \.mhundo-host\{[^}]*z-index:var\(--z-reader-toast\)/.test(undoCss), 'MHUNDO 阅读器提层');
  // 播放器：对齐底栏安全区 --pd-safe-b / 停靠左下
  assert.ok(/body\.pd-full \.mhundo-host\{[^}]*var\(--pd-safe-b\)/.test(undoCss), 'MHUNDO 全屏对齐安全区');
  assert.ok(/body\.pd-open:not\(\.pd-full\) \.mhundo-host\{[^}]*left:20px/.test(undoCss), 'MHUNDO 停靠左下');
  // 同列堆叠：mhundo-on 时 toast 上移一档
  assert.ok(/body\.mhundo-on #toast\{[^}]*bottom:90px/.test(libCss), 'toast 与撤回条堆叠上移');
  assert.ok(/body\.pd-full\.mhundo-on #toast\{[^}]*var\(--pd-safe-b\)/.test(libCss), '全屏堆叠引用安全变量');

  // 新增安全区/堆叠规则也不得写死颜色
  const hs = libCss.indexOf('body.reader-open #toast{');
  const he = libCss.indexOf('code{', hs);
  const added = libCss.slice(hs, he);
  assert.ok(hs >= 0 && he > hs, '应能定位新增 toast 安全区规则');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(added) && !/rgba?\(|hsla?\(/.test(added), '安全区/堆叠规则不得写死颜色');
});
