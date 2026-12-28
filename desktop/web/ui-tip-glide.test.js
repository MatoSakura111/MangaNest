'use strict';

/* ui-tip-glide.test.js — 浮签「意图驱动 + 页面移动不打断」行为契约
   真加载并运行 ui-tip.js 源码（node:vm），用虚拟时钟（定时器与 rAF 统一推进）、
   模拟命中测试（elementFromPoint 随布局位移与 DOM 替换实时更新）与模拟 WAAPI 驱动真实交互。
   断言重点：点击不重弹、相邻掠过不闪、滚动不收且贴合/停滚续接、布局位移与重绘换节点无损接管、
   裁剪与层级治理、右抽屉卡片左侧落点不遮下一行、disabled 命中兜底、键盘 :focus-visible 与 Esc。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'ui-tip.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(__dirname, 'css', '07c-anime-panels.css'), 'utf8');

function matchesSel(el, sel) {
  return sel.split(',').some((raw) => {
    const part = raw.trim();
    if (!part || !el) return false;
    let m = /^\[([\w-]+)\]$/.exec(part);
    if (m) return el.hasAttribute(m[1]);
    m = /^\.([\w-]+)$/.exec(part);
    if (m) return el.classList.contains(m[1]);
    return el.tagName === part.toUpperCase();
  });
}

function setup(opts) {
  opts = opts || {};
  let now = 100000;
  let seq = 1;
  let timers = [];
  let rafs = [];
  let nextFrameAt = 100016;
  const animations = [];
  const docListeners = {};
  const winListeners = {};
  const allEls = [];
  let lastMoveTarget = null;
  let lastPointer = { x: -1, y: -1 };

  const document = {
    body: null,
    documentElement: null,
    hidden: false,
    activeElement: null,
    createElement(tag) { return makeEl(tag, {}); },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    querySelector() { return null; },
    elementFromPoint(x, y) {
      for (let i = allEls.length - 1; i >= 0; i--) {
        const e = allEls[i];
        if (!e.isConnected || e._displayNone || e.classList.contains('mhtip')) continue;
        const r = e.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return e;
      }
      return document.body;
    },
  };
  document.documentElement = makeEl('html', {});
  document.body = makeEl('body', {});
  document.body.parentNode = document.documentElement;

  function makeEl(tag, o) {
    o = o || {};
    const children = [];
    const classes = new Set();
    const attrs = Object.assign({}, o.attrs || {});
    const r0 = o.rect || { left: 0, top: 0, width: 0, height: 0 };
    const self = {
      tagName: String(tag).toUpperCase(),
      parentNode: null,
      _text: '',
      _removed: [],
      _rect: { left: r0.left || 0, top: r0.top || 0, width: r0.width || 0, height: r0.height || 0 },
      _ow: o.offsetWidth || 0,
      _oh: o.offsetHeight || 0,
      _overflow: o.overflow || 'visible',
      _overflowX: o.overflowX || '',
      _overflowY: o.overflowY || '',
      _hover: false,
      _focusVisible: false,
      _displayNone: false,
      _waa: null,
      _bWrites: [],
      style: {},
      children,
    };
    allEls.push(self);

    Object.defineProperty(self, 'isConnected', {
      get() {
        let p = self;
        while (p) {
          if (p === document.body || p === document.documentElement) return true;
          p = p.parentNode;
        }
        return false;
      },
    });
    Object.defineProperty(self, 'className', {
      get() { return [...classes].join(' '); },
      set(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
    });
    Object.defineProperty(self, 'textContent', {
      configurable: true,
      get() { return self._text + children.map((c) => c.textContent).join(''); },
      set(v) { self._text = String(v); self._bWrites.push(String(v)); children.length = 0; },
    });
    Object.defineProperty(self, 'firstChild', { get() { return children[0] || null; } });
    Object.defineProperty(self, 'offsetWidth', {
      get() {
        if (self.classList.contains('mhtip')) {
          const b = self.querySelector('b'), i = self.querySelector('i');
          const len = Math.max(b ? b.textContent.length : 0, i ? i.textContent.length : 0);
          return Math.min(280, Math.max(44, len * 11 + 20));
        }
        return self._ow || 0;
      },
    });
    Object.defineProperty(self, 'offsetHeight', {
      get() {
        if (self.classList.contains('mhtip')) return self.querySelector('i') ? 46 : 28;
        return self._oh || 0;
      },
    });

    self.classList = {
      contains: (c) => classes.has(c),
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => { classes.delete(c); self._removed.push(c); }),
      toggle: (c, force) => { const want = force == null ? !classes.has(c) : !!force; if (want) classes.add(c); else classes.delete(c); return want; },
    };
    self.setAttribute = (k, v) => { attrs[k] = v == null ? '' : String(v); };
    self.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null);
    self.removeAttribute = (k) => { delete attrs[k]; };
    self.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(attrs, k);
    self.appendChild = (c) => {
      if (c.parentNode) c.parentNode.removeChild(c);
      children.push(c); c.parentNode = self; return c;
    };
    self.insertBefore = (c, ref) => {
      if (c.parentNode) c.parentNode.removeChild(c);
      const idx = ref ? children.indexOf(ref) : children.length;
      if (idx < 0) children.push(c); else children.splice(idx, 0, c);
      c.parentNode = self; return c;
    };
    self.removeChild = (c) => {
      const idx = children.indexOf(c);
      if (idx >= 0) children.splice(idx, 1);
      c.parentNode = null;
      if (lastMoveTarget && (c === lastMoveTarget || (c.contains && c.contains(lastMoveTarget)))) lastMoveTarget = null;
      return c;
    };
    self.querySelector = (sel) => {
      const tg = sel.toUpperCase();
      for (const c of children) {
        if (c.tagName === tg) return c;
        const deep = c.querySelector && c.querySelector(sel);
        if (deep) return deep;
      }
      return null;
    };
    self.contains = (n) => { let p = n; while (p) { if (p === self) return true; p = p.parentNode; } return false; };
    self.getBoundingClientRect = () => {
      const isTip = self.classList.contains('mhtip');
      const r = isTip ? {
        left: parseFloat(self.style.left) || 0,
        top: parseFloat(self.style.top) || 0,
        width: self.offsetWidth,
        height: self.offsetHeight,
      } : self._rect;
      let ox = 0, oy = 0;
      if (self._waa && !self._waa.handle.cancelled) {
        const p = Math.max(0, Math.min(1, 1 - (now - self._waa.start) / self._waa.duration));
        ox = self._waa.dx * p; oy = self._waa.dy * p;
      }
      return { left: r.left + ox, top: r.top + oy, width: r.width, height: r.height, right: r.left + ox + r.width, bottom: r.top + oy + r.height };
    };
    self.getClientRects = () => (self._displayNone ? [] : [self.getBoundingClientRect()]);
    self.matches = (sel) => {
      if (sel === ':hover') return self._hover;
      if (sel === ':focus-visible') return self._focusVisible;
      return matchesSel(self, sel);
    };
    self.closest = (sel) => { let p = self; while (p) { if (p.tagName && matchesSel(p, sel)) return p; p = p.parentNode; } return null; };
    self.animate = (keyframes, aopts) => {
      const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(keyframes[0].transform);
      const rec = { el: self, keyframes, opts: aopts, start: now, cancelled: false, done: false, handle: null };
      const handle = { onfinish: null, cancel() { rec.cancelled = true; } };
      rec.handle = handle;
      animations.push(rec);
      if (m) self._waa = { dx: Number(m[1]), dy: Number(m[2]), start: now, duration: aopts.duration, handle };
      return handle;
    };
    return self;
  }

  const window = {
    innerWidth: opts.vw || 1000,
    innerHeight: opts.vh || 800,
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    matchMedia(q) { return { matches: /reduce/.test(q) ? !!opts.reduced : false }; },
    getComputedStyle(el) {
      return {
        overflow: el._overflow || 'visible',
        overflowX: el._overflowX || el._overflow || 'visible',
        overflowY: el._overflowY || el._overflow || 'visible',
        getPropertyValue(k) {
          if (k === '--t-mid') return '180ms';
          if (k === '--ease-out') return 'cubic-bezier(.22,1,.36,1)';
          return '';
        },
      };
    },
    requestAnimationFrame(fn) { const id = seq++; rafs.push({ id, fn }); return id; },
    cancelAnimationFrame(id) { rafs = rafs.filter((r) => r.id !== id); },
  };

  function setTimeoutMock(fn, ms) { const id = seq++; timers.push({ id, time: now + (ms || 0), fn }); return id; }
  function clearTimeoutMock(id) { timers = timers.filter((t) => t.id !== id); }

  function finishDueAnimations() {
    for (const a of animations) {
      if (!a.done && !a.cancelled && a.start + a.opts.duration <= now) {
        a.done = true;
        if (a.el._waa && a.el._waa.handle === a.handle) a.el._waa = null;
        if (typeof a.handle.onfinish === 'function') a.handle.onfinish();
      }
    }
  }

  function advance(ms) {
    const target = now + ms;
    for (let guard = 0; guard < 10000; guard++) {
      let nextTimer = null;
      for (const t of timers) if (!nextTimer || t.time < nextTimer.time || (t.time === nextTimer.time && t.id < nextTimer.id)) nextTimer = t;
      const hasRaf = rafs.length > 0;
      const nextFrame = hasRaf ? nextFrameAt : Infinity;
      const nextAt = Math.min(nextTimer ? nextTimer.time : Infinity, nextFrame);
      if (nextAt > target) break;
      now = nextAt;
      finishDueAnimations();
      if (nextFrame <= (nextTimer ? nextTimer.time : Infinity)) {
        nextFrameAt = now + 16;
        const batch = rafs;
        rafs = [];
        batch.forEach((r) => r.fn(now));
      } else if (nextTimer) {
        timers = timers.filter((t) => t !== nextTimer);
        nextTimer.fn();
      }
    }
    now = target;
    finishDueAnimations();
  }

  const fire = (type, ev) => (docListeners[type] || []).slice().forEach((fn) => fn(ev || {}));
  const fireWin = (type, ev) => (winListeners[type] || []).slice().forEach((fn) => fn(ev || {}));

  function markHoverChain(target) {
    allEls.forEach((e) => { e._hover = false; });
    let p = target;
    while (p) { p._hover = true; p = p.parentNode; }
  }

  /** 模拟真实指针移动：只在进入新元素时发 mouseout/mouseover，每次移动发 mousemove。 */
  function movePointerTo(target, opts) {
    opts = opts || {};
    const r = target.getBoundingClientRect();
    const x = opts.x != null ? opts.x : r.left + r.width / 2;
    const y = opts.y != null ? opts.y : r.top + r.height / 2;
    lastPointer = { x, y };
    const prev = lastMoveTarget;
    if (prev && prev !== target && prev.isConnected) {
      markHoverChain(target);
      fire('mouseout', { target: prev, relatedTarget: target, clientX: x, clientY: y });
    }
    markHoverChain(target);
    if (prev !== target) fire('mouseover', { target, relatedTarget: prev, clientX: x, clientY: y });
    fire('mousemove', { target, clientX: x, clientY: y });
    lastMoveTarget = target;
  }

  /** 无鼠标事件的纯坐标/悬停状态更新（用于测试布局位移、DOM 替换后的地面真值审计）。 */
  function setPointerSilent(x, y) {
    lastPointer = { x, y };
    const hit = document.elementFromPoint(x, y);
    markHoverChain(hit === document.body ? null : hit);
    lastMoveTarget = hit === document.body ? null : hit;
    fire('mousemove', { target: hit || document.body, clientX: x, clientY: y });
  }

  function scrollDescendants(container, dy) {
    for (const e of allEls) {
      if (e !== container && container.contains(e)) e._rect.top += dy;
    }
    fire('scroll', { target: container });
  }

  const getTip = () => allEls.find((c) => c.classList && c.classList.contains('mhtip')) || null;
  const tipOn = () => { const t = getTip(); return !!(t && t.classList.contains('on')); };
  const bText = () => { const t = getTip(); const b = t && t.querySelector('b'); return b ? b.textContent : ''; };
  const iText = () => { const t = getTip(); const i = t && t.querySelector('i'); return i ? i.textContent : ''; };

  const context = {
    document, window, setTimeout: setTimeoutMock, clearTimeout: clearTimeoutMock,
    Date: { now: () => now }, Math, console, isFinite, parseFloat, parseInt,
  };
  vm.createContext(context);
  vm.runInContext(source, context);

  function button(attrs, rect, text) {
    const el = makeEl('button', { attrs: attrs || {}, rect });
    if (text) el.textContent = text;
    document.body.appendChild(el);
    return el;
  }

  return {
    context, MHTIP: context.MHTIP, fire, fireWin, advance, movePointerTo, setPointerSilent, scrollDescendants,
    getTip, tipOn, bText, iText, button, makeEl, document, window, animations, now: () => now,
    rafPending: () => rafs.length,
    append: (el) => { document.body.appendChild(el); return el; },
  };
}

const RECT_A = { left: 100, top: 100, width: 80, height: 30 };
const RECT_B = { left: 300, top: 100, width: 80, height: 30 };

test('冷启动 280ms 停稳才亮，锚定下方 8px、水平居中，原生 title 转存并补 aria-label', () => {
  const s = setup();
  const a = s.button({ title: '刷新按钮' }, RECT_A);
  s.movePointerTo(a);
  assert.equal(s.tipOn(), false);
  assert.equal(a.getAttribute('title'), null, 'mouseover 当场应摘除原生 title 防系统浮签并存');
  assert.equal(a.getAttribute('data-tiptitle'), '刷新按钮');
  assert.equal(a.getAttribute('aria-label'), '刷新按钮');
  s.advance(279);
  assert.equal(s.tipOn(), false, '279ms 未到 280ms 不应显示');
  s.advance(1);
  assert.equal(s.tipOn(), true, '280ms 应亮');
  const tip = s.getTip();
  assert.equal(s.bText(), '刷新按钮');
  assert.equal(tip.querySelector('i'), null, '无副文案不建 <i>');
  const tr = tip.getBoundingClientRect();
  assert.equal(Math.round(tr.top), 130 + 8, 'top = target.bottom + 8');
  assert.equal(Math.round(tr.left + tr.width / 2), 100 + 40, '水平中心对准目标中心');
});

test('原生 title 文案主副分层：「：」「（长说明）」与换行拆分，短标签与快捷键括号不拆', () => {
  const cases = [
    ['连接自检：机器人 / 网络 / 取图', '连接自检', '机器人 / 网络 / 取图'],
    ['新建分类（在漫画目录下建一个空分类）', '新建分类', '在漫画目录下建一个空分类'],
    ['第一行标题\n第二行补充说明', '第一行标题', '第二行补充说明'],
    ['返回（Esc）', '返回（Esc）', ''],
    ['分类：筛选 / 新建', '分类：筛选 / 新建', ''],
  ];
  for (const [title, wantB, wantI] of cases) {
    const s = setup();
    const a = s.button({ title }, RECT_A);
    s.movePointerTo(a);
    s.advance(300);
    assert.equal(s.bText(), wantB, `title=${title} 主标题`);
    assert.equal(s.iText(), wantI, `title=${title} 副标题`);
  }
});

test('与可见文字完全重复的原生 title 不冗余弹；文字被截断（省略号）时照弹', () => {
  const s = setup();
  const dup = s.button({ title: '取消收藏' }, RECT_A, '取消收藏');
  s.movePointerTo(dup);
  s.advance(400);
  assert.equal(s.tipOn(), false, '可见文字已写明，不再弹重复浮签');

  const clip = s.button({ title: '很长的文件全名.pdf' }, { left: 300, top: 100, width: 60, height: 30 }, '很长的文件…');
  clip._ow = 60; clip.clientWidth = 60; clip.scrollWidth = 220;
  s.movePointerTo(clip);
  s.advance(300);
  assert.equal(s.tipOn(), true, '截断文字需要浮签展示全名');
});

test('相邻切换：前 110ms 维持旧文案与位置；停稳后换文案并以 transform WAAPI 滑行，全程不摘 .on', () => {
  const s = setup();
  const a = s.button({ title: 'Alpha 标题' }, RECT_A);
  const b = s.button({ title: 'Beta 标题' }, RECT_B);
  s.movePointerTo(a);
  s.advance(300);
  assert.equal(s.tipOn(), true);
  const tip = s.getTip();
  const leftA = tip.style.left;
  const removedBefore = tip._removed.length;

  s.movePointerTo(b);
  s.advance(60);
  assert.equal(s.bText(), 'Alpha 标题', '110ms 内不停稳就不切文案');
  assert.equal(tip.style.left, leftA, '110ms 内不在半路乱跑');
  s.advance(49); // 109ms
  assert.equal(s.bText(), 'Alpha 标题');
  s.advance(1); // 110ms
  assert.equal(s.bText(), 'Beta 标题', '停稳 110ms 后切到新文案');
  assert.ok(s.animations.length >= 1, '相邻切换调用 WAAPI');
  const lastA = s.animations[s.animations.length - 1];
  assert.match(lastA.keyframes[0].transform, /^translate\(/, '滑行只动 transform');
  assert.equal(lastA.keyframes[1].transform, 'translate(0px,0px)');
  assert.equal(lastA.opts.duration, 180, '时长取 --t-mid 令牌值');
  assert.equal(lastA.opts.easing, 'cubic-bezier(.22,1,.36,1)', '曲线取 --ease-out');
  assert.ok(!tip._removed.slice(removedBefore).includes('on'), '整个切换绝不 remove("on")');

  // 滑行中观察位置随 transform 连续靠近新锚点
  const posAtStart = tip.getBoundingClientRect().left;
  s.advance(60);
  const posMid = tip.getBoundingClientRect().left;
  assert.ok(posMid > posAtStart, '滑行位置平滑向新目标移动');
});

test('已亮时快速掠过 B、C 去空白处：不闪 B/C 文案、最终干净收起；从 B 退回 A 也不闪断', () => {
  const s = setup();
  const a = s.button({ 'data-tip': '甲按钮' }, RECT_A);
  const b = s.button({ 'data-tip': '乙按钮' }, { left: 220, top: 100, width: 60, height: 30 });
  const c = s.button({ 'data-tip': '丙按钮' }, { left: 320, top: 100, width: 60, height: 30 });
  const empty = s.makeEl('div', { rect: { left: 700, top: 600, width: 100, height: 100 } });
  s.append(empty);

  s.movePointerTo(a);
  s.advance(300);
  const tip = s.getTip();
  const bBefore = tip.querySelector('b');
  const writesBefore = bBefore._bWrites.length;
  const textsSet = bBefore._bWrites;

  s.movePointerTo(b); s.advance(40);
  s.movePointerTo(c); s.advance(40);
  const newWrites = textsSet.slice(writesBefore);
  assert.ok(!newWrites.includes('乙按钮') && !newWrites.includes('丙按钮'), '掠过未停稳绝不写 B/C 文案: ' + JSON.stringify(newWrites));

  // 回到 A：直接保住 A 并取消切换
  s.movePointerTo(a);
  s.advance(300);
  assert.equal(s.tipOn(), true);
  assert.equal(s.bText(), '甲按钮');

  // 真正离开到空处超过 160ms → 收起
  s.movePointerTo(empty);
  s.advance(159);
  assert.equal(s.tipOn(), true, '宽限 160ms 内仍亮');
  s.advance(1);
  assert.equal(s.tipOn(), false, '满 160ms 收起');
});

test('假 mouseout 地面真值兜底：指针其实还在目标矩形/命中内时不误收', () => {
  const s = setup();
  const a = s.button({ title: '悬浮按钮' }, RECT_A);
  s.movePointerTo(a);
  s.advance(300);
  assert.equal(s.tipOn(), true);

  // 模拟浏览器在子树重排时发出的假 mouseout（relatedTarget 是外物，但指针坐标没动、命中仍在 A）
  s.fire('mouseout', { target: a, relatedTarget: s.document.body, clientX: 140, clientY: 115 });
  s.advance(200);
  assert.equal(s.tipOn(), true, '指针仍在目标上，收起计时到点也不应误收');
});

test('预热窗口改为 110ms 停稳而非 0ms 秒弹；从未亮过的冷悬停取消不赠送预热', () => {
  const s = setup();
  const a = s.button({ 'data-tip': 'A' }, RECT_A);
  const b = s.button({ 'data-tip': 'B' }, RECT_B);
  const c = s.button({ 'data-tip': 'C' }, { left: 500, top: 100, width: 80, height: 30 });
  const empty = s.makeEl('div', { rect: { left: 800, top: 600, width: 50, height: 50 } });
  s.append(empty);

  // 未亮过的悬停取消后再去 B：必须重新等完整 280ms
  s.movePointerTo(a);
  s.advance(120);
  s.movePointerTo(empty);
  s.advance(30);
  s.movePointerTo(b);
  s.advance(120);
  assert.equal(s.tipOn(), false, '从未亮过的冷悬停取消后不得触发预热立即显示');
  s.advance(160); // 累计 B 上 280ms
  assert.equal(s.tipOn(), true);

  // 真正亮过并收起后进入预热：110ms 内不亮，111ms 亮
  s.movePointerTo(empty);
  s.advance(170);
  assert.equal(s.tipOn(), false);
  s.movePointerTo(c);
  s.advance(109);
  assert.equal(s.tipOn(), false, '预热窗口也不许 0ms/毫秒级秒弹');
  s.advance(1);
  assert.equal(s.tipOn(), true, '预热停稳 110ms 后显示');
});

test('内部滚动完全不打断已亮浮签且 1:1 贴合目标；滚动中掠过不弹新签，停滚后鼠标不动自动续接正确目标', () => {
  const s = setup();
  const box = s.makeEl('div', { rect: { left: 100, top: 100, width: 400, height: 240 }, overflow: 'auto' });
  s.append(box);
  const items = [];
  for (let i = 0; i < 6; i++) {
    const it = s.button({ title: '项目' + i + '说明' }, { left: 120, top: 120 + i * 56, width: 300, height: 36 });
    box.appendChild(it);
    items.push(it);
  }

  s.movePointerTo(items[1]); // center (270, 176)
  s.advance(300);
  assert.equal(s.tipOn(), true);
  assert.equal(s.bText(), '项目1说明');
  const tip = s.getTip();
  const beforeTipTop = tip.getBoundingClientRect().top;

  // 向下滚 60px：按钮 1 上移 60px 到 top=116（仍部分在鼠标 y=176 上方外，鼠标此时落在按钮 2 上）
  s.scrollDescendants(box, -60);
  s.advance(32);
  assert.equal(s.tipOn(), true, '滚动绝不能把已亮浮签打断');
  // 指针还在 items[1] 原坐标时，按钮 1 已滚离鼠标，跟随位置更新；滚动停稳后切到鼠标下的 items[2]
  s.scrollDescendants(box, -56); // 再滚 56px：按钮 1 top=60 bottom=96 已完全滚出容器(顶100)被裁剪
  s.advance(32);
  assert.equal(s.tipOn(), false, '目标完全滚出滚动容器裁剪区后收起（不悬空飘在容器外）');

  // 滚完停稳后鼠标不动：经过 SCROLL_QUIET(160ms) + 预热停稳(110ms) + 帧开销自动亮指针下 item3
  const it3 = items[3];
  const r3 = it3.getBoundingClientRect();
  s.setPointerSilent(270, r3.top + r3.height / 2);
  assert.equal(s.document.elementFromPoint(270, r3.top + r3.height / 2), it3, '鼠标停在新落点目标上');
  s.fire('wheel', { target: box });
  s.fire('scroll', { target: box });
  s.advance(230);
  assert.equal(s.tipOn(), false, '滚动停稳宽限与停稳延迟未完成前不提前弹');
  s.advance(110);
  assert.equal(s.tipOn(), true, '滚动停稳后无需动鼠标自动恢复浮签');
  const onRect = s.getTip().getBoundingClientRect();
  assert.equal(s.bText(), '项目3说明', '恢复的是鼠标当前所指目标的文案');
  assert.equal(Math.round(onRect.top), Math.round(it3.getBoundingClientRect().bottom) + 8, '恢复后位置精确贴住当前目标');

  // 目标仍可见且指针跟着目标时：位置逐帧 1:1 跟随滚动（零惯性滞后）
  const curAnchor = it3;
  s.movePointerTo(curAnchor);
  s.advance(200);
  assert.equal(s.tipOn(), true);
  const r1 = curAnchor.getBoundingClientRect();
  const t1 = s.getTip().getBoundingClientRect();
  s.scrollDescendants(box, -20);
  s.advance(16);
  const t2 = s.getTip().getBoundingClientRect();
  assert.equal(Math.round(t2.top - t1.top), Math.round(curAnchor.getBoundingClientRect().top - r1.top), '滚多少浮签跟多少');
});

test('部分被滚动容器底部裁剪的目标锚定在可见交集边缘；完全滚出容器视口立即收起不悬空', () => {
  const s = setup();
  const box = s.makeEl('div', { rect: { left: 100, top: 200, width: 400, height: 200 }, overflow: 'auto' });
  s.append(box);
  const a = s.button({ title: '底部被裁按钮说明' }, { left: 140, top: 370, width: 100, height: 80 }); // raw bottom=450，容器底 400，可见底=400
  box.appendChild(a);
  s.movePointerTo(a, { x: 190, y: 385 });
  s.advance(300);
  assert.equal(s.tipOn(), true);
  assert.equal(Math.round(s.getTip().getBoundingClientRect().top), 400 + 8, '锚点取可见交集底 400 而非被裁掉的 raw bottom 450');

  s.scrollDescendants(box, 50); // a 移到 420..500，完全低于容器底 400
  s.advance(32);
  assert.equal(s.tipOn(), false, '完全滚出 overflow 容器后浮签不得残留在页面上');
});

test('布局位移（目标位移动画）全程贴合不打断；页面自己移动把另一目标移到静止鼠标下也能平滑换绑', () => {
  const s = setup();
  const a = s.button({ 'data-tip': '目标A' }, RECT_A);
  const b = s.button({ 'data-tip': '目标B' }, { left: 500, top: 400, width: 80, height: 30 });
  s.movePointerTo(a);
  s.advance(300);
  assert.equal(s.tipOn(), true);
  const tip = s.getTip();

  // 模拟目标做 240ms 位移动画右移 160px，鼠标同步跟着目标走
  for (let step = 1; step <= 10; step++) {
    a._rect.left = 100 + step * 16;
    const r = a.getBoundingClientRect();
    s.movePointerTo(a, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
    s.advance(24);
    assert.equal(s.tipOn(), true, '位移动画全程不闪隐');
    const tr = tip.getBoundingClientRect();
    assert.ok(Math.abs((tr.left + tr.width / 2) - (r.left + r.width / 2)) <= 1, '每一步水平中心都贴合目标');
    assert.equal(Math.round(tr.top), Math.round(r.bottom) + 8);
  }

  // 鼠标不动在 (180, 115)，让 A 移走、B 移到鼠标下（页面重排导致目标换了）
  a._rect.left = 700;
  b._rect.left = 140; b._rect.top = 100;
  s.setPointerSilent(180, 115);
  s.advance(32); // 下一帧即发现指针已不在 A
  s.advance(200); // 宽限/切换计时与审计完成
  assert.equal(s.tipOn(), true);
  assert.equal(s.bText(), '目标B', '布局移动使新目标来到鼠标下后切到新目标');
});

test('局部重绘 replaceChild（无 mouseout）与 innerHTML 重绘（无任何鼠标事件）均无损接管且不再打断', () => {
  const s = setup();
  const host = s.makeEl('div', { rect: { left: 100, top: 100, width: 80, height: 30 } });
  s.append(host);
  const mk = () => {
    const b = s.makeEl('button', { attrs: { title: '重绘目标' }, rect: RECT_A });
    return b;
  };
  const a1 = mk();
  host.appendChild(a1);
  s.movePointerTo(a1);
  s.advance(300);
  assert.equal(s.tipOn(), true);
  const tip = s.getTip();
  const removedBefore = tip._removed.length;

  // 1) replaceChild + 浏览器只发新节点 mouseover（rel=host）
  const a2 = mk();
  host.removeChild(a1);
  host.appendChild(a2);
  s.fire('mouseover', { target: a2, relatedTarget: host, clientX: 140, clientY: 115 });
  s.advance(32);
  assert.equal(s.tipOn(), true, '旧节点被替换后浮签必须继续亮');
  assert.ok(!tip._removed.slice(removedBefore).includes('on'), '无损接管全程不摘 .on');

  // 证明锚点已经迁移到新节点 a2：移动 a2，浮签跟着 a2 走
  a2._rect.left = 260;
  s.advance(32);
  assert.equal(Math.round(s.getTip().getBoundingClientRect().left + s.getTip().getBoundingClientRect().width / 2), 260 + 40);

  // 2) 纯 DOM 替换，完全不发任何鼠标事件
  const a3 = mk();
  host.removeChild(a2);
  host.appendChild(a3);
  s.advance(64);
  assert.equal(s.tipOn(), true, '没有任何 mouseover 的纯重绘也应经审计无损续接');
  assert.ok(!tip._removed.slice(removedBefore).includes('on'));
});

test('点击立即收起且抑制自动重弹直到鼠标真移动 >=8px；键盘 :focus-visible 才立即显示', () => {
  const s = setup();
  const a = s.button({ title: '视图切换按钮' }, RECT_A);
  s.movePointerTo(a);
  s.advance(300);
  assert.equal(s.tipOn(), true);

  // 鼠标点击：mousedown + focusin（非 :focus-visible）
  s.fire('mousedown', { target: a, clientX: 140, clientY: 115, button: 0 });
  assert.equal(s.tipOn(), false, '按下即收');
  s.fire('focusin', { target: a });
  s.advance(20);
  s.fire('mouseup', { target: a, clientX: 140, clientY: 115 });
  // 手抖 2px 移动不应解除抑制
  s.movePointerTo(a, { x: 142, y: 116 });
  s.advance(400);
  assert.equal(s.tipOn(), false, '点击后浮签不得自己又弹出来赖着');

  // 刻意移动 >=8px 后恢复提示能力，但仍不 0ms 秒弹（经停稳延迟才亮）
  s.movePointerTo(a, { x: 152, y: 115 });
  assert.equal(s.tipOn(), false, '解除抑制当下也不立即秒弹');
  s.advance(115);
  assert.equal(s.tipOn(), true, '停稳后经短延迟正常恢复');

  // 键盘 focus-visible：立即显示，不需 280ms
  s.MHTIP.hide();
  s.setPointerSilent(700, 600);
  s.advance(200);
  const kb = s.button({ title: '键盘可达按钮' }, { left: 400, top: 300, width: 80, height: 30 });
  kb._focusVisible = true;
  s.fire('focusin', { target: kb });
  assert.equal(s.tipOn(), true, '键盘 :focus-visible 立即亮');
  assert.equal(s.bText(), '键盘可达按钮');
});

test('data-notip 抑制、菜单内原生 title 抑制但显式 data-tip 允许、Escape 锁定与切页/窗口隐藏收起并停 rAF', () => {
  const s = setup();
  const notip = s.makeEl('div', { attrs: { 'data-notip': '1' } });
  const inner = s.makeEl('button', { attrs: { title: '不该弹' }, rect: RECT_A });
  notip.appendChild(inner);
  s.append(notip);
  s.movePointerTo(inner);
  s.advance(400);
  assert.equal(s.getTip(), null, 'data-notip 内不创建浮签节点');

  const menu = s.makeEl('div', { attrs: {}, className: '' });
  menu.className = 'ctxmenu';
  s.append(menu);
  const menuItem = s.makeEl('div', { attrs: { title: '菜单项原生title' }, rect: { left: 200, top: 200, width: 150, height: 30 } });
  menu.appendChild(menuItem);
  s.movePointerTo(menuItem);
  s.advance(400);
  assert.equal(s.tipOn(), false, '菜单项不弹原生 title 浮签盖相邻菜单');

  const explicit = s.makeEl('div', { attrs: { 'data-tip': '显式提示' }, rect: { left: 400, top: 200, width: 100, height: 30 } });
  menu.appendChild(explicit);
  s.movePointerTo(explicit);
  s.advance(300);
  assert.equal(s.tipOn(), true, '菜单内显式 data-tip 仍可用');

  // Esc 收起并按目标锁定：焦点不动不弹同目标、不妨碍其他目标、离开后回来恢复
  s.fire('keydown', { key: 'Escape' });
  assert.equal(s.tipOn(), false);
  explicit._focusVisible = true;
  s.fire('focusin', { target: explicit });
  s.advance(400);
  assert.equal(s.tipOn(), false, 'Esc 后焦点未离开不得立刻重弹同一目标');

  const other = s.button({ title: '别的提示目标' }, { left: 500, top: 300, width: 80, height: 30 });
  other._focusVisible = true;
  s.fire('focusin', { target: other });
  assert.equal(s.tipOn(), true, 'Esc 锁定只针对被关的那个目标，不妨碍其他目标');
  s.fire('keydown', { key: 'Escape' });
  assert.equal(s.tipOn(), false);
  s.fire('focusout', { target: other, relatedTarget: null });
  other._focusVisible = true;
  s.fire('focusin', { target: other });
  assert.equal(s.tipOn(), true, '焦点离开再回来应恢复正常提示');

  // 切页与 document.hidden 收起
  s.MHTIP.show(explicit, '切页测试');
  assert.equal(s.tipOn(), true);
  s.fireWin('mh:tabchange');
  assert.equal(s.tipOn(), false);

  s.MHTIP.show(explicit, '隐藏测试');
  assert.equal(s.tipOn(), true);
  s.document.hidden = true;
  s.fire('visibilitychange');
  assert.equal(s.tipOn(), false);
  s.advance(500);
  assert.equal(s.rafPending(), 0, '页面隐藏收起后无任何残留 rAF');

  // 未亮悬停即滚动离开并停在非提示空白处：停稳后既不弹浮签也不残留 rAF
  s.document.hidden = false;
  const pend = s.button({ title: '待定按钮' }, { left: 600, top: 500, width: 80, height: 30 });
  const blank = s.makeEl('div', { rect: { left: 780, top: 600, width: 50, height: 50 } });
  s.append(blank);
  s.movePointerTo(pend);
  s.advance(100); // 尚在 280ms 冷延迟内
  s.fire('scroll', { target: s.document.body });
  // 模拟指针随滚动落到非提示区
  s.fire('mouseout', { target: pend, relatedTarget: blank, clientX: 800, clientY: 620 });
  s.fire('mouseover', { target: blank, relatedTarget: pend, clientX: 800, clientY: 620 });
  s.advance(800); // 跨过 SCROLL_QUIET + 停稳检查
  assert.equal(s.tipOn(), false, '滚动离开未亮目标后不应再弹出');
  assert.equal(s.rafPending(), 0, '无目标无浮签时 rAF 循环彻底停止');
});

test('右抽屉 .spitem 浮签放目标左侧不遮下一行；disabled 项鼠标事件落父容器也能经坐标命中弹说明', () => {
  const s = setup({ vw: 1440, vh: 900 });
  const drawer = s.makeEl('div', { rect: { left: 1080, top: 16, width: 348, height: 800 } });
  drawer.classList.add('spdrawer');
  s.append(drawer);
  const mkItem = (id, title, sub, top) => {
    const b = s.makeEl('button', { attrs: { 'data-tipsub': '', id }, rect: { left: 1092, top, width: 324, height: 52 } });
    const bb = s.makeEl('b'); bb.textContent = title;
    const sp = s.makeEl('span'); sp.textContent = sub;
    b.appendChild(bb); b.appendChild(sp);
    drawer.appendChild(b);
    return b;
  };
  const it1 = mkItem('i1', '批量添加…', '文件夹 · 压缩包（zip / rar / tar）· PDF', 120);
  const it2 = mkItem('i2', '从云端删除', '删云端已传图片，本地文件不动', 180);

  s.movePointerTo(it1);
  s.advance(300);
  assert.equal(s.tipOn(), true);
  assert.equal(s.bText(), '批量添加…');
  assert.equal(s.iText(), '文件夹 · 压缩包（zip / rar / tar）· PDF');
  const tr = s.getTip().getBoundingClientRect();
  assert.ok(tr.right <= 1092, `浮签右缘 ${tr.right} 应在目标左缘 1092 左侧`);
  const overlapIt2 = !(tr.right <= it2.getBoundingClientRect().left || tr.left >= it2.getBoundingClientRect().right || tr.bottom <= it2.getBoundingClientRect().top || tr.top >= it2.getBoundingClientRect().bottom);
  assert.equal(overlapIt2, false, '绝不与下一行菜单卡片重叠');

  // disabled 按钮：浏览器把 mouseover 发给父容器 drawer，坐标仍指向 disabled 按钮
  it2.setAttribute('disabled', '');
  s.setPointerSilent(1200, 206);
  s.fire('mouseover', { target: drawer, clientX: 1200, clientY: 206, relatedTarget: null });
  s.advance(120); // 原已亮 A → 切到 disabled B 需 SWITCH_DELAY 110ms
  assert.equal(s.tipOn(), true);
  assert.equal(s.bText(), '从云端删除', 'disabled 卡片说明通过坐标命中兜底弹出');
});

test('真实 Chromium 滚动瞬态序列（假 mouseout 到父 DIV → 30ms 外漂后回按钮 → 连续滚轮）全程不中断', () => {
  const s = setup();
  const box = s.makeEl('div', { rect: { left: 300, top: 160, width: 480, height: 360 }, overflow: 'auto' });
  s.append(box);
  const inner = s.makeEl('div', { rect: { left: 300, top: 190, width: 480, height: 1800 } });
  box.appendChild(inner);
  const items = [];
  for (let i = 0; i < 8; i++) {
    const b = s.button({ title: '操作说明' + i }, { left: 330, top: 190 + 30 + i * 64, width: 380, height: 40 });
    inner.appendChild(b);
    items.push(b);
  }

  // 悬停 item4 至显示
  const p0 = items[4].getBoundingClientRect();
  s.movePointerTo(items[4], { x: p0.left + 60, y: p0.top + 20 });
  s.advance(320);
  assert.equal(s.tipOn(), true);

  // 精确复刻 CDP 实测事件流：wheel → mouseout 到 inner → mouseover 到 inner → scroll → ~30ms 后回 items[4]
  for (let f = 0; f < 12; f++) {
    s.fire('wheel', { target: inner });
    s.fire('mouseout', { target: items[4], relatedTarget: inner, clientX: 390, clientY: 446 - f * 20 });
    s.fire('mouseover', { target: inner, relatedTarget: items[4], clientX: 390, clientY: 446 - f * 20 });
    s.scrollDescendants(box, -20); // 内含 scroll 事件，子元素整体上移 20px
    s.advance(28);
    // 30ms 后浏览器把 mouseover 派回 items[4]
    s.fire('mouseout', { target: inner, relatedTarget: items[4], clientX: 390, clientY: items[4].getBoundingClientRect().top + 20 });
    s.fire('mouseover', { target: items[4], relatedTarget: inner, clientX: 390, clientY: items[4].getBoundingClientRect().top + 20 });
    s.advance(10);
    assert.equal(s.tipOn(), true, `第 ${f} 次滚轮外漂序列中浮签不得掉线`);
    const tr = s.getTip().getBoundingClientRect();
    const r = items[4].getBoundingClientRect();
    assert.ok(Math.abs(tr.top - (r.bottom + 8)) <= 1, `第 ${f} 帧位置始终贴住 items[4]`);
  }
});

test('reduced-motion 下锚定与切换照常工作但不播放 WAAPI 滑行；CSS 基类只过渡 opacity/transform 且用 --z-popover', () => {
  const s = setup({ reduced: true });
  const a = s.button({ title: '甲标题' }, RECT_A);
  const b = s.button({ title: '乙标题' }, RECT_B);
  s.movePointerTo(a);
  s.advance(300);
  s.movePointerTo(b);
  s.advance(120);
  assert.equal(s.tipOn(), true);
  assert.equal(s.bText(), '乙标题');
  assert.equal(s.animations.length, 0, 'reduced-motion 下不跑 WAAPI 滑行');

  // CSS 基类规则契约
  const m = /\.mhtip\s*\{([^}]+)\}/.exec(cssSource);
  assert.ok(m, '找到 .mhtip 基类');
  const body = m[1];
  assert.ok(!/transition\s*:[^;]*(left|top|\ball\b)/.test(body), '基类 transition 绝不含 left/top/all，保证跟随零过渡滞后');
  assert.match(body, /transition:[^;]*var\(--t-fast\)\s+var\(--ease-out\)/);
  assert.match(body, /z-index\s*:\s*var\(--z-popover\)/, '层级走 popover 令牌，不再用 drag-over 压过一切');
  assert.ok(!/mhtip-glide/.test(cssSource), '旧的 left/top 滑行过渡规则已删除');
});
