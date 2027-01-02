'use strict';
/* 设置页 / 外观页顶部标签切换：纯 translateX 滑入（无 opacity 写入/无白光），
   曲线 cubic-bezier(.16,1,.3,1) + 240ms，方向按页签次序，首次/同 tab 不播，
   reduced-motion 直接落位，滑块 SEG.sync 即时同步。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const EASE = 'cubic-bezier(.16,1,.3,1)';

function mkClassList() {
  const set = new Set();
  return {
    _set: set,
    add(...cs) { cs.forEach((c) => { if (c) set.add(c); }); },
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
  };
}

function makePane(tag, attr, key, on, anims) {
  const p = {
    tagName: String(tag || 'div').toUpperCase(),
    style: {},
    classList: mkClassList(),
    hidden: !on,
    _attrs: Object.create(null),
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    animate(frames, opts) {
      const rec = { el: this, frames, opts, cancelled: false };
      anims.push(rec);
      return { cancel() { rec.cancelled = true; } };
    },
  };
  p.setAttribute(attr, key);
  if (on) p.classList.add('on');
  return p;
}

function makeTabBtn(tag, attr, key, on) {
  const b = {
    tagName: String(tag || 'button').toUpperCase(),
    classList: mkClassList(),
    _attrs: Object.create(null),
    onclick: null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
  };
  b.setAttribute(attr, key);
  b.setAttribute('aria-selected', on ? 'true' : 'false');
  if (on) b.classList.add('on');
  return b;
}

/* ---------------- 1) 设置页 activateTab ---------------- */
function settingsHarness(opts) {
  const o = opts || {};
  const anims = [];
  const segSync = [];
  let paneInCalls = 0;
  const keys = o.keys || ['general', 'anime', 'remote', 'cloud', 'backup', 'maint'];
  const initialKey = o.initialKey || null;
  const nav = { tagName: 'NAV' };
  const panes = keys.map((k) => makePane('div', 'data-ws-pane', k, k === initialKey, anims));
  const btns = keys.map((k) => makeTabBtn('button', 'data-ws-tab', k, k === initialKey));
  const clickHandler = {};
  const tabSet = {
    dataset: {},
    _attrs: Object.create(null),
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    classList: mkClassList(),
    querySelector(sel) {
      if (sel === '.ws-nav') return nav;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.ws-tab[data-ws-tab]') return btns;
      if (sel === '.ws-pane[data-ws-pane]') return panes;
      return [];
    },
    addEventListener(type, fn) { if (type === 'click') clickHandler.click = fn; },
    contains: () => true,
  };
  const sandbox = {
    console,
    document: {
      body: { classList: { contains: () => false } },
      getElementById: (id) => (id === 'tab-set' ? tabSet : null),
      querySelector: () => null,
    },
    matchMedia: () => ({ matches: !!o.reduced }),
    getComputedStyle: () => ({ paddingTop: '0px', paddingBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' }),
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    openExternal: () => {},
    SEG: { sync(el) { segSync.push(el); } },
    ANIM: { paneIn() { paneInCalls += 1; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('settings-redesign.js'), sandbox, { filename: 'settings-redesign.js' });
  sandbox.MHSET_REDESIGN();
  const click = (key) => {
    const b = btns.find((x) => x.getAttribute('data-ws-tab') === key);
    assert.ok(b && typeof b.onclick === 'function', '按钮应已绑定点击：' + key);
    b.onclick();
  };
  return { anims, segSync, panes, btns, nav, click, paneInCalls: () => paneInCalls };
}

test('设置页：跨 tab 纯 transform 滑入（240ms / cubic-bezier(.16,1,.3,1)），无 opacity，方向正确且滑块即时 sync', () => {
  const h = settingsHarness();
  h.click('general');
  assert.equal(h.anims.length, 0, '首次激活不播动画');
  assert.equal(h.segSync.length, 1, '点击即同步滑块');
  assert.equal(h.segSync[0], h.nav);

  h.click('cloud');
  assert.equal(h.anims.length, 1, '向后切 tab 播一次纯位移动画');
  const a1 = h.anims[0];
  assert.equal(a1.el, h.panes[3], '动画应作用在新显示的 pane 上');
  assert.equal(a1.frames.length, 2);
  assert.equal(JSON.stringify(Array.from(a1.frames, (f) => Object.keys(f))), '[["transform"],["transform"]]', '关键帧只含 transform，不得写 opacity');
  assert.equal(a1.frames[0].transform, 'translateX(24px)', '向右切内容从右侧轻入');
  assert.equal(a1.frames[1].transform, 'translateX(0px)');
  assert.equal(a1.opts.duration, 240, '中档时长 240ms');
  assert.equal(a1.opts.easing, EASE, '曲线对齐 --ease-out');
  assert.equal(a1.opts.fill, 'none');
  assert.equal('opacity' in a1.el.style, false, '不得写 style.opacity');
  assert.equal(h.panes[3].hidden, false, '新 pane 显示');
  assert.equal(h.panes[0].hidden, true, '旧 pane 直接隐藏，不叠残影');
  assert.equal(h.btns[3].classList.contains('on'), true);
  assert.equal(h.btns[3].getAttribute('aria-selected'), 'true');
  assert.equal(h.segSync.length, 2, '滑块同步不延迟');
  assert.equal(h.segSync[1], h.nav);

  h.click('anime');
  assert.equal(h.anims.length, 2);
  const a2 = h.anims[1];
  assert.equal(a2.frames[0].transform, 'translateX(-24px)', '向左切内容从左侧轻入');
  assert.equal(a2.opts.duration, 240);
  assert.equal(a2.opts.easing, EASE);
  assert.equal(h.btns[1].getAttribute('aria-selected'), 'true');
  assert.equal(h.segSync.length, 3);

  // 同 tab 点击不重播，但滑块仍即时同步
  h.click('anime');
  assert.equal(h.anims.length, 2, '同 tab 不播');
  assert.equal(h.segSync.length, 4, '同 tab 仍同步滑块');

  // 回到同一 pane 时取消该 pane 上仍在跑的旧动画
  h.click('cloud');
  const cloudAnims = h.anims.filter((a) => a.el === h.panes[3]);
  assert.equal(cloudAnims.length, 2);
  assert.equal(cloudAnims[0].cancelled, true, '重入同一 pane 应先取消旧动画');
  assert.equal(cloudAnims[1].cancelled, false);
  assert.equal(h.paneInCalls(), 0, '旧 paneIn 路径不得再被调用');
  for (const p of h.panes) assert.equal('opacity' in p.style, false, '全过程无 style.opacity 写入');
});

test('设置页：reduced-motion 下不播动画但状态与滑块照常即时切换', () => {
  const h = settingsHarness({ reduced: true });
  h.click('general');
  h.click('cloud');
  assert.equal(h.anims.length, 0, 'reduced-motion 不跑 WAAPI');
  assert.equal(h.panes[3].hidden, false);
  assert.equal(h.panes[0].hidden, true);
  assert.equal(h.btns[3].classList.contains('on'), true);
  assert.equal(h.btns[3].getAttribute('aria-selected'), 'true');
  assert.equal(h.segSync.length, 2);
  assert.equal(h.paneInCalls(), 0);
});

/* ---------------- 2) 外观页 switchLookPane ---------------- */
function matchesSel(el, sel) {
  sel = sel.trim();
  const attr = /^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]$/.exec(sel);
  if (attr) {
    const name = attr[1];
    const val = attr[2] !== undefined ? attr[2] : attr[3];
    const cur = el.getAttribute(name);
    if (val === undefined) return cur !== null;
    return cur === val;
  }
  if (sel[0] === '.') return el.classList.contains(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

function makeLookEl(tag, anims) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    nodeType: 1,
    children: [],
    parentNode: null,
    dataset: {},
    _attrs: Object.create(null),
    classList: mkClassList(),
    style: {},
  };
  Object.defineProperty(node, 'className', {
    get() { return Array.from(node.classList._set).join(' '); },
    set(v) { node.classList._set.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => node.classList._set.add(c)); },
  });
  node.setAttribute = (k, v) => { node._attrs[k] = String(v); };
  node.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(node._attrs, k) ? node._attrs[k] : null);
  node.appendChild = (c) => { node.children.push(c); c.parentNode = node; return c; };
  node.querySelectorAll = (sel) => {
    const sels = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
    const out = [];
    (function walk(n) {
      for (const ch of n.children) {
        if (sels.some((s) => matchesSel(ch, s))) out.push(ch);
        walk(ch);
      }
    })(node);
    return out;
  };
  node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
  node.animate = function (frames, opts) {
    const rec = { el: node, frames, opts, cancelled: false };
    anims.push(rec);
    return { cancel() { rec.cancelled = true; } };
  };
  return node;
}

function lookHarness(opts) {
  const o = opts || {};
  const anims = [];
  const byId = new Map();
  const document = {
    createElement: (t) => makeLookEl(t, anims),
    createElementNS: (ns, t) => makeLookEl(t, anims),
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    body: makeLookEl('body', anims),
  };
  const seg = { sync: [], all: 0 };
  const sandbox = {
    console, Object, Array, String, Number, Math, JSON, Set, Map, Date, Promise,
    document,
    $: (id) => byId.get(id) || null,
    look: {},
    bgImage: '',
    matchMedia: () => ({ matches: !!o.reduced }),
    SEG: { sync(el) { seg.sync.push(el); }, all() { seg.all += 1; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('look-core.js') + '\n' + read('appearance/look-ui.js'), sandbox);

  const KEYS = ['theme', 'wall', 'media'];
  const initial = o.initialKey !== undefined ? o.initialKey : 'theme';
  const tabLook = document.createElement('section');
  tabLook.id = 'tab-look';
  byId.set('tab-look', tabLook);
  const nav = document.createElement('div');
  nav.id = 'lookNav';
  nav.setAttribute('role', 'tablist');
  byId.set('lookNav', nav);
  tabLook.appendChild(nav);
  const btns = KEYS.map((k) => {
    const b = document.createElement('button');
    b.className = 'ws-tab' + (k === initial ? ' on' : '');
    b.setAttribute('data-lk-tab', k);
    b.setAttribute('aria-selected', k === initial ? 'true' : 'false');
    nav.appendChild(b);
    return b;
  });
  const panes = KEYS.map((k) => {
    const p = document.createElement('div');
    p.className = 'ws-pane lk-pane' + (k === initial ? ' on' : '');
    p.setAttribute('data-lk-pane', k);
    p.hidden = k !== initial;
    tabLook.appendChild(p);
    return p;
  });
  sandbox.bindLookNav();
  return { sandbox, anims, seg, nav, btns, panes };
}

test('外观页：切不同 pane 纯 transform 滑入、无 opacity、方向正确、滑块即时 sync、首次/同 pane 不播', () => {
  const h = lookHarness();
  h.btns[1].onclick(); // theme -> wall（向右）
  assert.equal(h.anims.length, 1, '向后面板播一次滑入');
  const a1 = h.anims[0];
  assert.equal(a1.el, h.panes[1]);
  assert.equal(JSON.stringify(Array.from(a1.frames, (f) => Object.keys(f))), '[["transform"],["transform"]]', '关键帧只含 transform，不得写 opacity');
  assert.equal(a1.frames[0].transform, 'translateX(24px)');
  assert.equal(a1.frames[1].transform, 'translateX(0px)');
  assert.equal(a1.opts.duration, 240);
  assert.equal(a1.opts.easing, EASE);
  assert.equal(a1.opts.fill, 'none');
  assert.equal('opacity' in a1.el.style, false);
  assert.equal(h.panes[1].hidden, false);
  assert.equal(h.panes[0].hidden, true, '旧 pane 直接隐藏，不叠残影');
  assert.equal(h.btns[1].classList.contains('on'), true);
  assert.equal(h.btns[1].getAttribute('aria-selected'), 'true');
  assert.equal(h.seg.sync.length, 1, '滑块同步不延迟');
  assert.equal(h.seg.sync[0], h.nav);
  assert.ok(h.seg.all >= 1, '仍重排新 pane 内 seg');

  h.btns[0].onclick(); // wall -> theme（向左）
  assert.equal(h.anims.length, 2);
  const a2 = h.anims[1];
  assert.equal(a2.el, h.panes[0]);
  assert.equal(a2.frames[0].transform, 'translateX(-24px)');
  assert.equal(a2.opts.duration, 240);
  assert.equal(a2.opts.easing, EASE);
  assert.equal(h.panes[0].hidden, false);
  assert.equal(h.panes[1].hidden, true);
  assert.equal(h.seg.sync.length, 2);
  assert.equal(h.seg.sync[1], h.nav);

  // 同 pane 点击不重播
  h.btns[0].onclick();
  assert.equal(h.anims.length, 2, '同 pane 不播');
  assert.equal(h.seg.sync.length, 3, '同 pane 仍即时 sync');

  // 重入同一 pane 先取消旧动画
  h.btns[1].onclick();
  h.btns[0].onclick();
  h.btns[1].onclick();
  const wallAnims = h.anims.filter((a) => a.el === h.panes[1]);
  assert.equal(wallAnims.length, 3);
  assert.equal(wallAnims[1].cancelled, true, '重入同一 pane 应先取消旧动画');
  assert.equal(wallAnims[2].cancelled, false);
  for (const p of h.panes) assert.equal('opacity' in p.style, false, '全过程无 style.opacity 写入');
});

test('外观页：无初始 .on 的首次切换不播；reduced-motion 不播但状态与滑块即时同步', () => {
  const first = lookHarness({ initialKey: null });
  first.btns[2].onclick();
  assert.equal(first.anims.length, 0, '首次切换不播');
  assert.equal(first.panes[2].hidden, false);
  assert.equal(first.seg.sync.length, 1);

  const h = lookHarness({ reduced: true });
  h.btns[1].onclick();
  assert.equal(h.anims.length, 0, 'reduced-motion 不跑 WAAPI');
  assert.equal(h.panes[1].hidden, false);
  assert.equal(h.panes[0].hidden, true);
  assert.equal(h.btns[1].classList.contains('on'), true);
  assert.equal(h.btns[1].getAttribute('aria-selected'), 'true');
  assert.equal(h.seg.sync.length, 1);
  assert.ok(h.seg.all >= 1);
});
