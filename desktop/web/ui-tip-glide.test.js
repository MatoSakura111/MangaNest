'use strict';

/* ui-tip-glide.test.js — #3「浮签滑行跟随」行为契约
   真加载并运行 ui-tip.js 源码（node:vm），用 mock document/window/可控计时器模拟真实事件，
   断言锚定定位、首延迟、相邻滑行无闪隐、90ms 宽容收起、data-notip 抑制、reduced-motion。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'ui-tip.js'), 'utf8');

function matchesSel(el, sel) {
  return sel.split(',').some((part) => {
    part = part.trim();
    const m = /^\[([\w-]+)\]$/.exec(part);
    return m ? el.hasAttribute(m[1]) : false;
  });
}

function makeEl(tag, opts) {
  opts = opts || {};
  const children = [];
  const self = {
    tagName: String(tag).toUpperCase(),
    parentNode: null,
    _text: '',
    _removed: [],
    offsetWidth: opts.offsetWidth || 0,
    offsetHeight: opts.offsetHeight || 0,
    style: {},
    _rect: opts.rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 },
    children,
  };
  const classes = new Set();
  const attrs = Object.assign({}, opts.attrs || {});
  self._attrs = attrs;
  self._classes = classes;
  Object.defineProperty(self, 'className', {
    get() { return [...classes].join(' '); },
    set(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
  });
  Object.defineProperty(self, 'textContent', {
    get() { return self._text; },
    set(v) { self._text = String(v); },
  });
  Object.defineProperty(self, 'firstChild', { get() { return children[0] || null; } });
  self.classList = {
    contains: (c) => classes.has(c),
    add: (...cs) => cs.forEach((c) => classes.add(c)),
    remove: (...cs) => cs.forEach((c) => { classes.delete(c); self._removed.push(c); }),
  };
  self.setAttribute = (k, v) => { attrs[k] = v == null ? '' : String(v); };
  self.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null);
  self.removeAttribute = (k) => { delete attrs[k]; };
  self.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(attrs, k);
  self.appendChild = (c) => { children.push(c); c.parentNode = self; return c; };
  self.insertBefore = (c, ref) => {
    const idx = ref ? children.indexOf(ref) : children.length;
    if (idx < 0) children.push(c); else children.splice(idx, 0, c);
    c.parentNode = self; return c;
  };
  self.removeChild = (c) => { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); c.parentNode = null; return c; };
  self.querySelector = (sel) => { const tg = sel.toUpperCase(); for (const c of children) if (c.tagName === tg) return c; return null; };
  self.contains = (n) => { let p = n; while (p) { if (p === self) return true; p = p.parentNode; } return false; };
  self.getBoundingClientRect = () => self._rect;
  self.closest = (sel) => { let p = self; while (p) { if (matchesSel(p, sel)) return p; p = p.parentNode; } return null; };
  return self;
}

function setup(opts) {
  opts = opts || {};
  let now = 0;
  let seq = 1;
  let timers = [];
  const listeners = {};
  const docChildren = [];
  const body = { _tag: 'body', appendChild(n) { docChildren.push(n); n.parentNode = body; return n; } };

  const document = {
    body,
    createElement(tag) {
      const el = makeEl(tag);
      el.offsetWidth = 120;
      el.offsetHeight = 40;
      return el;
    },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    querySelector() { return null; },
  };

  const winListeners = {};
  const window = {
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    matchMedia(q) { return { matches: /reduce/.test(q) ? !!opts.reduced : false }; },
  };

  function setTimeout(fn, ms) { const id = seq++; timers.push({ id, time: now + (ms || 0), fn }); return id; }
  function clearTimeout(id) { timers = timers.filter((t) => t.id !== id); }
  function advance(ms) {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const t of timers) {
        if (t.time <= target && (!next || t.time < next.time || (t.time === next.time && t.id < next.id))) next = t;
      }
      if (!next) break;
      timers = timers.filter((t) => t !== next);
      now = next.time;
      next.fn();
    }
    now = target;
  }

  const context = {
    document, window, setTimeout, clearTimeout,
    Date: { now: () => now },
    Math, console,
  };
  vm.createContext(context);
  vm.runInContext(source, context);

  const fire = (type, ev) => (listeners[type] || []).slice().forEach((fn) => fn(ev));
  const getTip = () => docChildren.find((c) => String(c.className).split(/\s+/).includes('mhtip')) || docChildren[0] || null;
  const tipOn = () => { const t = getTip(); return !!(t && t.classList.contains('on')); };

  return { context, MHTIP: context.MHTIP, fire, advance, getTip, tipOn, document, now: () => now };
}

const RECT_A = { left: 100, top: 100, width: 80, height: 30, right: 180, bottom: 130 };
const RECT_B = { left: 400, top: 100, width: 60, height: 30, right: 460, bottom: 130 };

function tipTarget(attrs, rect) {
  return makeEl('button', { attrs, rect });
}

test('首次悬停不立刻 .on；约 250ms 后落到目标下方锚点且无 glide', () => {
  const s = setup();
  const a = tipTarget({ 'data-tip': 'Alpha', 'data-tipsub': 'a-sub' }, RECT_A);
  s.fire('mouseover', { target: a, relatedTarget: null });
  assert.equal(s.tipOn(), false, '悬停当下不应立刻显示');
  s.advance(249);
  assert.equal(s.tipOn(), false, '249ms 时仍不应显示');
  s.advance(1);
  assert.equal(s.tipOn(), true, '250ms 后应 .on');
  const tip = s.getTip();
  assert.equal(tip.classList.contains('mhtip-glide'), false, '冷启动首帧不应带 glide');
  assert.equal(tip.style.left, '80px', 'left = 100 + 80/2 - 120/2 = 80');
  assert.equal(tip.style.top, '138px', 'top = bottom(130) + 8 = 138');
  assert.equal(tip.querySelector('b').textContent, 'Alpha');
  assert.equal(tip.querySelector('i').textContent, 'a-sub');
});

test('已 .on 时移到相邻目标 B：全程不移除 .on，加 glide、文案与锚点即时切换、不等 250ms', () => {
  const s = setup();
  const a = tipTarget({ 'data-tip': 'Alpha', 'data-tipsub': 'a-sub' }, RECT_A);
  const b = tipTarget({ 'data-tip': 'Beta', 'data-tipsub': 'b-sub' }, RECT_B);
  s.fire('mouseover', { target: a, relatedTarget: null });
  s.advance(250);
  assert.equal(s.tipOn(), true);
  const tip = s.getTip();
  assert.equal(tip.querySelector('b').textContent, 'Alpha');
  const removedBefore = tip._removed.slice();

  s.fire('mouseover', { target: b, relatedTarget: a });   // 直接划到相邻 B
  // 0ms：无需再等 250ms
  assert.equal(s.tipOn(), true, '切换过程 .on 从未移除');
  assert.equal(tip.classList.contains('mhtip-glide'), true, '相邻切换应加 mhtip-glide');
  assert.equal(tip.querySelector('b').textContent, 'Beta', '文案立即切到 B');
  assert.equal(tip.style.left, '370px', 'left = 400 + 60/2 - 120/2 = 370');
  assert.equal(tip.style.top, '138px');
  const removedAfter = tip._removed.slice(removedBefore.length);
  assert.ok(!removedAfter.includes('on'), '整个切换过程绝不能 remove("on")');
});

test('离开到非提示区：90ms 内进入另一目标不收起；空处停留 >90ms 才移除 .on 与 glide', () => {
  const s = setup();
  const a = tipTarget({ 'data-tip': 'Alpha', 'data-tipsub': 'a-sub' }, RECT_A);
  const b = tipTarget({ 'data-tip': 'Beta', 'data-tipsub': 'b-sub' }, RECT_B);
  const empty = makeEl('div', { rect: { left: 800, top: 700, width: 10, height: 10, right: 810, bottom: 710 } });
  s.fire('mouseover', { target: a, relatedTarget: null });
  s.advance(250);
  assert.equal(s.tipOn(), true);

  // 穿过间隙离开 A（还未到 B）
  s.fire('mouseout', { target: a, relatedTarget: empty });
  s.advance(30);
  assert.equal(s.tipOn(), true, '90ms 宽容期内不应收起');
  // 进入相邻 B：取消收起、无闪隐滑行
  s.fire('mouseover', { target: b, relatedTarget: a });
  s.advance(0);
  assert.equal(s.tipOn(), true);
  const tip = s.getTip();
  assert.equal(tip.classList.contains('mhtip-glide'), true);
  assert.equal(tip.querySelector('b').textContent, 'Beta');

  // 真的停在空处 > 90ms
  s.fire('mouseover', { target: empty, relatedTarget: b });
  s.advance(89);
  assert.equal(s.tipOn(), true, '未满 90ms 仍显示');
  s.advance(2);
  assert.equal(s.tipOn(), false, '>90ms 后移除 .on');
  assert.equal(tip.classList.contains('mhtip-glide'), false, '收起时一并移除 glide');
  assert.ok(tip._removed.includes('on'), '真正收起时移除过 on');
});

test('data-notip 元素（含子元素冒泡）不弹浮签', () => {
  const s = setup();
  const notip = makeEl('div', { attrs: { 'data-notip': '' } });
  const child = tipTarget({ 'data-tip': 'X', 'data-tipsub': 'x-sub' }, RECT_A);
  notip.appendChild(child);
  s.fire('mouseover', { target: child, relatedTarget: null });
  s.advance(300);
  assert.equal(s.tipOn(), false, 'data-notip 祖先命中时不得弹出');
  assert.equal(s.getTip(), null, '不应创建任何浮签节点');
});

test('prefers-reduced-motion: reduce 下仍正确锚定，且相邻切换位置不残留', () => {
  const s = setup({ reduced: true });
  const a = tipTarget({ 'data-tip': 'Alpha', 'data-tipsub': 'a-sub' }, RECT_A);
  const b = tipTarget({ 'data-tip': 'Beta', 'data-tipsub': 'b-sub' }, RECT_B);
  s.fire('mouseover', { target: a, relatedTarget: null });
  s.advance(250);
  const tip = s.getTip();
  assert.equal(s.tipOn(), true, 'reduced 下仍显示');
  assert.equal(tip.style.left, '80px');
  assert.equal(tip.style.top, '138px');
  s.fire('mouseover', { target: b, relatedTarget: a });
  assert.equal(tip.style.left, '370px', 'reduced 下相邻切换立即落位不残留旧位置');
  assert.equal(tip.style.top, '138px');
});

test('下方放不下且上方放得下时翻到上方', () => {
  const s = setup();
  // 目标贴近视口底部：bottom=780，翻到上方
  const low = { left: 100, top: 740, width: 80, height: 40, right: 180, bottom: 780 };
  const a = tipTarget({ 'data-tip': 'Low', 'data-tipsub': '' }, low);
  s.fire('mouseover', { target: a, relatedTarget: null });
  s.advance(250);
  const tip = s.getTip();
  // top = r.top(740) - th(40) - 8 = 692
  assert.equal(tip.style.top, '692px', '下方放不下应翻到上方');
});
