'use strict';
/* 自绘下拉（ui-select.js）行为契约测试：
   1) 禁用项不可被点击 / Enter 选中，也不派发 change/input；
   2) 方向键 / Home / End 跳过 disabled 项，全禁用时不移动；
   3) 读屏语义：每个 .csel-opt 有唯一 id，face 维护 aria-activedescendant（关闭清除），
      aria-selected 随选中态动态更新；
   4) 首字符 type-ahead 跳到下一个匹配的可用项。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'ui-select.js'), 'utf8');

function unesc(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function createEnv() {
  let timerSeq = 0;
  const doc = {
    readyState: 'complete',
    _listeners: {},
    activeElement: null,
    addEventListener(type, fn) {
      (doc._listeners[type] = doc._listeners[type] || []).push(fn);
    },
    removeEventListener() { },
  };

  function makeEl(tag) {
    const el = {
      nodeType: 1,
      tagName: String(tag || 'div').toUpperCase(),
      parentNode: null,
      children: [],
      _attrs: {},
      _listeners: {},
      dataset: {},
      style: {},
      className: '',
      textContent: '',
      selectedIndex: -1,
      disabled: false,
      title: '',
      offsetLeft: 0,
      offsetTop: 0,
      offsetWidth: 100,
      offsetHeight: 20,
      clientHeight: 120,
      scrollTop: 0,
      offsetParent: null,
    };
    Object.defineProperty(el, 'id', {
      configurable: true,
      get() { return el._attrs.id || ''; },
      set(v) { el._attrs.id = String(v); },
    });
    function classNames() {
      return el.className ? el.className.split(/\s+/).filter(Boolean) : [];
    }
    function writeClasses(arr) { el.className = arr.join(' '); }
    Object.defineProperty(el, 'classList', {
      value: {
        contains(n) { return classNames().indexOf(n) >= 0; },
        add() {
          const cur = classNames();
          for (const n of arguments) if (n && cur.indexOf(n) < 0) cur.push(n);
          writeClasses(cur);
        },
        remove() {
          writeClasses(classNames().filter((x) => Array.prototype.indexOf.call(arguments, x) < 0));
        },
        toggle(n, force) {
          const has = classNames().indexOf(n) >= 0;
          const want = force === undefined ? !has : !!force;
          const cur = classNames();
          if (want && !has) cur.push(n);
          writeClasses(want ? cur : cur.filter((x) => x !== n));
          return want;
        },
      },
    });
    Object.defineProperty(el, 'innerHTML', {
      configurable: true,
      get() { return el._html || ''; },
      set(html) {
        el._html = String(html);
        for (const c of el.children) c.parentNode = null;
        el.children = [];
        parseHTMLInto(el, el._html);
      },
    });
    if (el.tagName === 'SELECT') {
      Object.defineProperty(el, 'options', {
        configurable: true,
        get() {
          const out = [];
          (function walk(n) {
            for (const c of n.children) {
              if (c.tagName === 'OPTION') out.push(c);
              else if (c.tagName === 'OPTGROUP') walk(c);
            }
          })(el);
          return out;
        },
      });
    }
    el.setAttribute = function (k, v) {
      el._attrs[k] = String(v);
      if (k === 'class') el.className = String(v);
      else if (k.indexOf('data-') === 0) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        el.dataset[key] = String(v);
      }
    };
    el.getAttribute = function (k) {
      return Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null;
    };
    el.hasAttribute = function (k) {
      return Object.prototype.hasOwnProperty.call(el._attrs, k);
    };
    el.removeAttribute = function (k) { delete el._attrs[k]; };
    el.appendChild = function (child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = el;
      el.children.push(child);
      return child;
    };
    el.insertBefore = function (child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = ref ? el.children.indexOf(ref) : -1;
      if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child);
      child.parentNode = el;
      return child;
    };
    el.removeChild = function (child) {
      const i = el.children.indexOf(child);
      if (i >= 0) el.children.splice(i, 1);
      child.parentNode = null;
      return child;
    };
    el.remove = function () { if (el.parentNode) el.parentNode.removeChild(el); };
    el.contains = function (node) {
      let cur = node;
      while (cur) { if (cur === el) return true; cur = cur.parentNode; }
      return false;
    };
    el.matches = function (sel) { return matchesEl(el, sel); };
    el.closest = function (sel) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (matchesEl(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    };
    el.querySelectorAll = function (sel) {
      const out = [];
      (function walk(n) {
        for (const c of n.children) {
          if (matchesEl(c, sel)) out.push(c);
          walk(c);
        }
      })(el);
      return out;
    };
    el.querySelector = function (sel) {
      const all = el.querySelectorAll(sel);
      return all.length ? all[0] : null;
    };
    el.addEventListener = function (type, fn) {
      (el._listeners[type] = el._listeners[type] || []).push(fn);
    };
    el.removeEventListener = function () { };
    el.dispatchEvent = function (ev) {
      if (!ev.target) ev.target = el;
      let cur = el;
      while (cur) {
        const list = cur._listeners && cur._listeners[ev.type];
        if (list) for (const fn of list.slice()) fn.call(cur, ev);
        if (ev._stop || !ev.bubbles) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    };
    el.focus = function () { doc.activeElement = el; };
    el.blur = function () { };
    el.getBoundingClientRect = function () {
      return { left: 20, top: 30, right: 120, bottom: 50, width: 100, height: 20 };
    };
    return el;
  }

  function matchesEl(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    let s = String(sel).trim();
    let m;
    const notRe = /:not\(\[([^\]]+)\]\)/g;
    while ((m = notRe.exec(s))) {
      if (el.hasAttribute(m[1])) return false;
    }
    s = s.replace(/:not\(\[[^\]]+\]\)/g, '');
    const tagM = /^([a-zA-Z][\w-]*)/.exec(s);
    if (tagM) {
      if (el.tagName !== tagM[1].toUpperCase()) return false;
      s = s.slice(tagM[0].length);
    }
    const classRe = /\.([\w-]+)/g;
    while ((m = classRe.exec(s))) {
      if (!el.classList.contains(m[1])) return false;
    }
    s = s.replace(/\.[\w-]+/g, '');
    const attrRe = /\[([^\]]+)\]/g;
    while ((m = attrRe.exec(s))) {
      const inner = m[1];
      const eq = inner.indexOf('=');
      if (eq >= 0) {
        const name = inner.slice(0, eq).trim();
        const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (el.getAttribute(name) !== val) return false;
      } else if (!el.hasAttribute(inner.trim())) return false;
    }
    return true;
  }

  function parseHTMLInto(root, html) {
    const stack = [root];
    const re = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      if (m[4] !== undefined) {
        const txt = unesc(m[4]);
        if (txt) {
          const p = stack[stack.length - 1];
          p.textContent = (p.textContent || '') + txt;
        }
        continue;
      }
      const closing = m[1] === '/';
      const tag = m[2];
      const rawAttrs = m[3] || '';
      if (closing) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
        }
        continue;
      }
      const child = makeEl(tag);
      const selfClose = /\/\s*$/.test(rawAttrs) || /^(input|br|img|meta|link|path)$/i.test(tag);
      const attrs = rawAttrs.replace(/\/\s*$/, '');
      const are = /([^\s=]+)(?:\s*=\s*"([^"]*)")?/g;
      let am;
      while ((am = are.exec(attrs))) {
        if (!am[1]) continue;
        child.setAttribute(am[1], am[2] === undefined ? '' : unesc(am[2]));
      }
      stack[stack.length - 1].appendChild(child);
      if (!selfClose) stack.push(child);
    }
  }

  doc.createElement = makeEl;
  doc.body = makeEl('body');
  doc.documentElement = makeEl('html');
  doc.documentElement.appendChild(doc.body);
  doc.documentElement.parentNode = doc;
  doc.querySelectorAll = function (sel) { return doc.body.querySelectorAll(sel); };
  doc.querySelector = function (sel) { return doc.body.querySelector(sel); };
  doc.getElementById = function (id) {
    return doc.body.querySelectorAll('*').find((x) => x.id === id) || null;
  };

  function HTMLSelectElement() { }
  Object.defineProperty(HTMLSelectElement.prototype, 'value', {
    configurable: true,
    get() {
      const o = this.options[this.selectedIndex];
      return o ? String(o.value) : '';
    },
    set(v) {
      const opts = this.options;
      for (let i = 0; i < opts.length; i++) {
        if (String(opts[i].value) === String(v)) { this.selectedIndex = i; return; }
      }
      this.selectedIndex = -1;
    },
  });

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function FakeEvent(type, opts) {
    this.type = type;
    this.bubbles = !!(opts && opts.bubbles);
    this.defaultPrevented = false;
    this._stop = false;
  }
  FakeEvent.prototype.preventDefault = function () { this.defaultPrevented = true; };
  FakeEvent.prototype.stopPropagation = function () { this._stop = true; };

  let rafSeq = 0;
  const sandbox = {
    console,
    document: doc,
    HTMLSelectElement,
    Event: FakeEvent,
    esc,
    setTimeout() { return ++timerSeq; },
    clearTimeout() { },
    setInterval() { return ++timerSeq; },
    clearInterval() { },
    requestAnimationFrame(fn) { fn && fn(); return ++rafSeq; },
    cancelAnimationFrame() { },
  };
  sandbox.window = sandbox;
  sandbox.innerWidth = 1024;
  sandbox.innerHeight = 768;
  sandbox.matchMedia = () => ({ matches: true });
  sandbox.addEventListener = function () { };
  sandbox.removeEventListener = function () { };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'ui-select.js' });

  function makeSelect(spec) {
    const sel = makeEl('select');
    if (spec.id) sel.id = spec.id;
    if (spec.label) sel.setAttribute('aria-label', spec.label);
    sel.selectedIndex = spec.selectedIndex || 0;
    for (const raw of spec.options) {
      const o = typeof raw === 'string' ? { text: raw, value: raw } : raw;
      const opt = makeEl('option');
      opt.textContent = o.text;
      opt.value = o.value !== undefined ? o.value : o.text;
      opt.disabled = !!o.disabled;
      if (o.hint != null) opt.setAttribute('data-hint', String(o.hint));
      sel.appendChild(opt);
    }
    const host = makeEl('div');
    doc.body.appendChild(host);
    host.appendChild(sel);
    sandbox.CSELECT.enhance(host);
    return sel;
  }

  function fire(el, type, extra) {
    const ev = {
      type,
      bubbles: !!(extra && extra.bubbles),
      target: el,
      defaultPrevented: false,
      _stop: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._stop = true; },
    };
    if (extra) Object.assign(ev, extra);
    return el.dispatchEvent(ev);
  }

  function openPop(sel) {
    fire(sel.__csel.face, 'mousedown', { bubbles: true, preventDefault() { } });
  }

  function currentPop() {
    const list = doc.body.querySelectorAll('.csel-pop');
    return list.length ? list[list.length - 1] : null;
  }

  return { sandbox, doc, body: doc.body, makeSelect, fire, openPop, currentPop };
}

test('禁用项：点击与 Enter 都不选中、不派发 change/input', () => {
  const env = createEnv();
  const sel = env.makeSelect({
    id: 'fmt',
    options: ['A', { text: 'B', disabled: true }, 'C', 'D'],
    selectedIndex: 0,
  });
  let changes = 0, inputs = 0;
  sel.addEventListener('change', () => { changes++; });
  sel.addEventListener('input', () => { inputs++; });
  const face = sel.__csel.face;

  env.openPop(sel);
  assert.equal(face.getAttribute('aria-expanded'), 'true');
  const pop = env.currentPop();
  assert.ok(pop, '浮层应已打开');
  const items = pop.querySelectorAll('.csel-opt');
  assert.equal(items.length, 4);

  env.fire(items[1], 'click', { bubbles: true });
  assert.equal(sel.selectedIndex, 0, '点击禁用项不得改变 selectedIndex');
  assert.equal(changes, 0, '点击禁用项不得派发 change');
  assert.equal(inputs, 0, '点击禁用项不得派发 input');
  assert.equal(face.getAttribute('aria-expanded'), 'true', '点击禁用项不关闭下拉');

  env.fire(items[2], 'click', { bubbles: true });
  assert.equal(sel.selectedIndex, 2, '点击可用项正常选中');
  assert.equal(changes, 1);
  assert.equal(inputs, 1);
  assert.equal(face.getAttribute('aria-expanded'), 'false');

  /* 初始选中项本身是禁用项时，Enter 也不能确认它 */
  const sel2 = env.makeSelect({
    id: 'fmt2',
    options: ['A', { text: 'B', disabled: true }, 'C'],
    selectedIndex: 1,
  });
  let changes2 = 0;
  sel2.addEventListener('change', () => { changes2++; });
  const face2 = sel2.__csel.face;
  env.fire(face2, 'keydown', { key: 'Enter', bubbles: true });
  assert.equal(face2.getAttribute('aria-expanded'), 'true');
  env.fire(face2, 'keydown', { key: 'Enter', bubbles: true });
  assert.equal(sel2.selectedIndex, 1, 'Enter 激活禁用项不得选中');
  assert.equal(changes2, 0);
  assert.equal(face2.getAttribute('aria-expanded'), 'true');
});

test('键盘导航：方向键 / Home / End 跳过 disabled，全禁用时不移动', () => {
  const env = createEnv();
  const sel = env.makeSelect({
    id: 'nav',
    options: ['A', { text: 'B', disabled: true }, { text: 'C', disabled: true }, 'D'],
    selectedIndex: 0,
  });
  const face = sel.__csel.face;
  env.fire(face, 'keydown', { key: 'Enter', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'nav-opt-0');

  env.fire(face, 'keydown', { key: 'ArrowDown', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'nav-opt-3', 'ArrowDown 跳过 1/2 禁用项');
  env.fire(face, 'keydown', { key: 'ArrowUp', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'nav-opt-0', 'ArrowUp 跳过禁用项');
  env.fire(face, 'keydown', { key: 'End', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'nav-opt-3');
  env.fire(face, 'keydown', { key: 'Home', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'nav-opt-0');
  env.fire(face, 'keydown', { key: 'Escape', bubbles: true });

  const all = env.makeSelect({
    id: 'alloff',
    options: [{ text: 'X', disabled: true }, { text: 'Y', disabled: true }],
    selectedIndex: 0,
  });
  const faceAll = all.__csel.face;
  let changes = 0;
  all.addEventListener('change', () => { changes++; });
  env.fire(faceAll, 'keydown', { key: 'Enter', bubbles: true });
  const first = faceAll.getAttribute('aria-activedescendant');
  assert.equal(first, 'alloff-opt-0');
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
    env.fire(faceAll, 'keydown', { key, bubbles: true });
    assert.equal(faceAll.getAttribute('aria-activedescendant'), first, key + ' 在全禁用时不移动');
  }
  env.fire(faceAll, 'keydown', { key: 'Enter', bubbles: true });
  assert.equal(all.selectedIndex, 0);
  assert.equal(changes, 0, '全禁用时 Enter 不得派发 change');
});

test('读屏语义：唯一 option id、aria-activedescendant 维护与清除、aria-selected 动态更新', () => {
  const env = createEnv();
  const sel = env.makeSelect({ id: 'fmt', options: ['A', 'B', 'C'], selectedIndex: 0 });
  const plain = env.makeSelect({ options: ['X', 'Y'], selectedIndex: 0 });
  const face = sel.__csel.face;
  const facePlain = plain.__csel.face;

  env.openPop(sel);
  const items = env.currentPop().querySelectorAll('.csel-opt');
  assert.deepEqual(items.map((x) => x.id), ['fmt-opt-0', 'fmt-opt-1', 'fmt-opt-2']);
  assert.equal(face.getAttribute('aria-activedescendant'), 'fmt-opt-0');
  env.fire(face, 'keydown', { key: 'ArrowDown', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'fmt-opt-1');
  assert.equal(items[1].classList.contains('active'), true);

  /* aria-selected 动态更新（不只在构建时写一次） */
  assert.equal(items[0].getAttribute('aria-selected'), 'true');
  assert.equal(items[2].getAttribute('aria-selected'), 'false');
  sel.value = 'C';
  assert.equal(items[0].getAttribute('aria-selected'), 'false', '改选后旧项 aria-selected 应变 false');
  assert.equal(items[2].getAttribute('aria-selected'), 'true', '改选后新项 aria-selected 应变 true');
  assert.equal(items[0].classList.contains('sel'), false);
  assert.equal(items[2].classList.contains('sel'), true);
  assert.equal(face.querySelector('.lab').textContent, 'C');

  env.fire(face, 'keydown', { key: 'Escape', bubbles: true });
  assert.equal(face.getAttribute('aria-expanded'), 'false');
  assert.equal(face.getAttribute('aria-activedescendant'), null, '关闭后清除 aria-activedescendant');

  env.openPop(plain);
  const plainItems = env.currentPop().querySelectorAll('.csel-opt');
  assert.equal(plainItems.length, 2);
  for (const it of plainItems) {
    assert.ok(it.id, '无 id 的 select 其选项也应有 id');
    assert.equal(items.some((x) => x.id === it.id), false, '不同 select 的选项 id 不得冲突');
  }
  assert.equal(facePlain.getAttribute('aria-activedescendant'), plainItems[0].id);
  env.fire(facePlain, 'keydown', { key: 'Escape', bubbles: true });
  assert.equal(facePlain.getAttribute('aria-activedescendant'), null);
});

test('选项 hint 与无障碍标签：data-hint 渲染右侧文本、无 hint 不渲染；select aria-label 转给触发面', () => {
  const env = createEnv();
  const sel = env.makeSelect({
    id: 'hinted',
    label: '筛选',
    options: [
      { text: '全部', value: '', hint: '15' },
      { text: '未看完', value: 'todo', hint: '3' },
      '无提示',
    ],
    selectedIndex: 0,
  });
  const face = sel.__csel.face;
  assert.equal(face.getAttribute('aria-label'), '筛选', '触发面继承 select 的 aria-label');
  env.openPop(sel);
  const pop = env.currentPop();
  const items = pop.querySelectorAll('.csel-opt');
  assert.equal(items.length, 3);
  const hints = items.map((it) => {
    const h = it.querySelector('.csel-hint');
    return h ? h.textContent : null;
  });
  assert.deepEqual(hints, ['15', '3', null], '有 data-hint 的项带右侧计数/方向提示，没有的不渲染');
  assert.equal(items[0].querySelector('.t').textContent, '全部');
  assert.ok(items[0].classList.contains('sel'), '当前项带选中态（对勾）');
  env.fire(face, 'keydown', { key: 'Escape', bubbles: true });
});

test('type-ahead：首字符跳到下一个匹配的可用项，Enter 确认', () => {
  const env = createEnv();
  const sel = env.makeSelect({
    id: 'ta',
    options: ['Apple', 'Banana', { text: 'Blueberry', disabled: true }, 'Blackberry', 'Cherry'],
    selectedIndex: 0,
  });
  const face = sel.__csel.face;
  let changes = 0;
  sel.addEventListener('change', () => { changes++; });
  env.openPop(sel);
  env.fire(face, 'keydown', { key: 'b', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'ta-opt-1', '首字符 b 命中 Banana');
  env.fire(face, 'keydown', { key: 'b', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'ta-opt-3', '再次 b 跳过禁用项命中 Blackberry');
  env.fire(face, 'keydown', { key: 'c', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'ta-opt-4', 'c 命中 Cherry');
  env.fire(face, 'keydown', { key: 'b', bubbles: true });
  assert.equal(face.getAttribute('aria-activedescendant'), 'ta-opt-1', '无匹配时循环回到下一个可用匹配项');
  env.fire(face, 'keydown', { key: 'Enter', bubbles: true });
  assert.equal(sel.selectedIndex, 1);
  assert.equal(changes, 1);
});
