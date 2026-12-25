/*
 * 手机端卡片手势新契约（cards.js + cards-sheet.js）：
 *  - cards.js 不再构建 .mh-rr-entry / .mh-rr-sheet（继续观看改回原生横排列表）；
 *  - M.openCardSheet 只合成 contextmenu（原生轻量菜单），绝不创建 #mhCardSheet；
 *  - 普通卡长按 450ms → suppressClickUntil + 合成 contextmenu（触点坐标），不弹 sheet；
 *  - 卡片本身是 <button class="thumbcell"> 时长按仍有效（只有内部小按钮才跳过）；
 *  - kind==='online' 单击直达详情（triggerAnimeAction 'detail'）；
 *  - 继续观看卡（.rrcard）长按同样合成 contextmenu；
 *  - syncResumeView 幂等：不加 mh-rr-compact、不动 .rrcard 子节点、清历史残留。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const CARDS = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'cards.js');
const SHEET = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'cards-sheet.js');

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
    this.isConnected = true;
    this.children = [];
    this.parentNode = null;
    this._className = '';
    this._cls = new Set();
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.id = '';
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
      toggle(c, force) {
        if (force === undefined) { if (self._cls.has(c)) self._cls.delete(c); else self._cls.add(c); }
        else if (force) self._cls.add(c); else self._cls.delete(c);
        sync();
      },
    };
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parentNode === this) child.parentNode = null;
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  matchesOne(s) {
    if (!s) return false;
    if (s.startsWith('.')) return s.slice(1).split('.').every((c) => this._cls.has(c));
    if (s.startsWith('#')) return this.id === s.slice(1);
    const m = s.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (m) {
      if (!Object.prototype.hasOwnProperty.call(this.attrs, m[1])) return false;
      return m[2] === undefined ? true : this.attrs[m[1]] === m[2];
    }
    return this.tag === s.toLowerCase();
  }
  matches(sel) {
    return String(sel).split(',').some((part) => this.matchesOne(part.trim()));
  }
  closest(sel) {
    let cur = this;
    while (cur) { if (cur.matches && cur.matches(sel)) return cur; cur = cur.parentNode; }
    return null;
  }
  descendants() {
    const out = [];
    const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) {
    for (const part of String(sel).split(',')) {
      const hit = this.descendants().find((n) => n.matches(part.trim()));
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel) {
    const seen = new Set();
    const out = [];
    for (const part of String(sel).split(',')) {
      const p = part.trim();
      for (const n of this.descendants()) {
        if (seen.has(n)) continue;
        if (n.matches(p)) { seen.add(n); out.push(n); }
      }
    }
    return out;
  }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    let cur = this;
    while (cur) {
      const ls = (cur.listeners[ev.type] || []).slice();
      for (const fn of ls) {
        if (ev.propagationStopped) return;
        fn(ev);
      }
      cur = cur.parentNode;
    }
  }
}

function mkTouchEv(target, x, y) {
  return {
    target,
    touches: [{ clientX: x, clientY: y }],
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
}

function mkClick(target) {
  return {
    target,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
}

function makeHarness() {
  const body = new El('body');
  const byId = new Map();
  const docListeners = [];
  const sheetsCreated = [];
  const triggerCalls = [];
  const openBookCalls = [];
  const timers = [];
  const document = {
    body,
    createElement: (t) => new El(t),
    addEventListener(type, fn, opts) {
      docListeners.push({ type, fn, capture: opts === true || !!(opts && opts.capture) });
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: (id) => byId.get(id) || null,
  };
  const state = {};
  const libBooks = new Map();
  const fakeSheet = new El('div');
  const sandbox = {
    document,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
    console,
    MouseEvent: function MouseEvent(type, opts) {
      this.type = type;
      Object.assign(this, opts || {});
    },
    requestAnimationFrame: () => 0,
  };
  sandbox.window = sandbox;
  sandbox.MHWEB = { vfs: null };
  sandbox.LIB = { byId: (id) => libBooks.get(id) || null };
  sandbox.MHCARDS_SHEET = function () {
    return {
      ensureCardSheet() { sheetsCreated.push(1); return fakeSheet; },
      closeCardSheet() {},
      showCardSheet() {},
      iconForName() { return new El('span'); },
      makeQuickTile() { return new El('button'); },
      openBookWithOnDemandAuth(book) { openBookCalls.push(book); },
      triggerAnimeAction(cell, act) { triggerCalls.push({ cell, act }); },
    };
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(CARDS, 'utf8'), sandbox);
  const M = sandbox.MHWEB._m;
  M.state = state;
  M.isMobileNow = () => true;
  M.icon = () => new El('span');
  M.vibrateLight = function () {};
  return {
    M, state, byId, docListeners, sheetsCreated, triggerCalls, openBookCalls, timers, body, libBooks,
    setMobile(v) { M.isMobileNow = () => !!v; },
  };
}

/* ---------- 静态契约 ---------- */

test('cards.js 不再构建 .mh-rr-entry / .mh-rr-sheet，旧 sheet 函数全部删除', () => {
  const src = fs.readFileSync(CARDS, 'utf8');
  assert.equal(/className\s*=\s*['"]mh-rr-entry/.test(src), false, '不得再创建 mh-rr-entry');
  assert.equal(/className\s*=\s*['"]mh-rr-sheet/.test(src), false, '不得再创建 mh-rr-sheet');
  for (const gone of ['openRrSheet', 'closeRrSheet', 'decorateSheetClone', 'dropResumeEntry', 'resumeCardsOf', '__mhRrCloseSheet =']) {
    assert.equal(src.includes(gone), false, `应删除 ${gone}`);
  }
  assert.equal(src.includes('M.syncResumeView = syncResumeView'), true, 'M.syncResumeView 导出保留');
});

test('cards-sheet.js 保留 chrome 共享下栏容器与直达工具函数', () => {
  const src = fs.readFileSync(SHEET, 'utf8');
  // chrome.js / chrome-sheets.js 的批量操作与筛选面板仍依赖共享下栏容器
  assert.equal(/function ensureCardSheet/.test(src), true);
  assert.equal(/function closeCardSheet/.test(src), true);
  assert.equal(/function showCardSheet/.test(src), true);
  assert.equal(/function triggerAnimeAction/.test(src), true);
  assert.equal(/function openBookWithOnDemandAuth/.test(src), true);
  assert.equal(/function clickStripCell/.test(src), true);
});

/* ---------- openCardSheet：原生菜单契约 ---------- */

test('M.openCardSheet 是函数：只合成 contextmenu（卡片中心坐标），不创建 #mhCardSheet', () => {
  const h = makeHarness();
  assert.equal(typeof h.M.openCardSheet, 'function');
  const cell = new El('div');
  cell.className = 'thumbcell';
  cell.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 50 });
  const cms = [];
  cell.addEventListener('contextmenu', (ev) => cms.push(ev));
  h.M.openCardSheet(cell, 'lib');
  assert.equal(cms.length, 1, '应派发一次 contextmenu');
  assert.equal(cms[0].clientX, 60);
  assert.equal(cms[0].clientY, 45);
  assert.equal(cms[0].bubbles, true);
  assert.equal(cms[0].cancelable, true);
  assert.equal(h.sheetsCreated.length, 0, '不得调用 ensureCardSheet');
  assert.equal(h.body.children.length, 0);
  assert.equal(h.body.querySelectorAll('#mhCardSheet').length, 0);
});

/* ---------- 普通卡长按 ---------- */

test('普通卡长按 450ms：suppressClickUntil + 合成 contextmenu（触点坐标），不弹 sheet（卡片本身是 button 也生效）', () => {
  const h = makeHarness();
  const box = new El('div');
  h.byId.set('libContent', box);
  h.M.bindContainerInteractions('libContent', 'lib');
  const touchStart = box.listeners.touchstart[0];

  const cell = new El('button');
  cell.className = 'thumbcell';
  const inner = new El('span');
  cell.appendChild(inner);
  box.appendChild(cell);
  const cms = [];
  cell.addEventListener('contextmenu', (ev) => cms.push(ev));

  touchStart(mkTouchEv(inner, 12, 34));
  assert.equal(h.timers.length, 1, '应注册长按 timer');
  assert.equal(h.timers[0].ms, 450);
  h.timers[0].fn();

  assert.equal(h.state.suppressClickUntil > Date.now(), true, 'suppressClickUntil 应被设置');
  assert.equal(cms.length, 1, '应对 cell 派发 contextmenu');
  assert.equal(cms[0].clientX, 12);
  assert.equal(cms[0].clientY, 34);
  assert.equal(h.sheetsCreated.length, 0, '长按不得弹 #mhCardSheet');
});

test('内部小按钮上的触摸不触发卡片长按', () => {
  const h = makeHarness();
  const box = new El('div');
  h.byId.set('libContent', box);
  h.M.bindContainerInteractions('libContent', 'lib');
  const touchStart = box.listeners.touchstart[0];

  const cell = new El('div');
  cell.className = 'thumbcell';
  const btn = new El('button');
  cell.appendChild(btn);
  box.appendChild(cell);

  touchStart(mkTouchEv(btn, 1, 2));
  assert.equal(h.timers.length, 0, '内部 button 触点应直接跳过长按');
});

/* ---------- 在线漫画卡单击 ---------- */

test("kind==='online' 单击直达详情（triggerAnimeAction 'detail'），不弹 sheet、不吞多选", () => {
  const h = makeHarness();
  const box = new El('div');
  h.byId.set('onlinePane', box);
  h.M.bindContainerInteractions('onlinePane', 'online');
  const clickLs = box.listeners.click;
  assert.equal(clickLs.length, 1);

  const cell = new El('div');
  cell.className = 'thumbcell oncell';
  const img = new El('img');
  cell.appendChild(img);
  box.appendChild(cell);

  const ev = mkClick(img);
  clickLs[0](ev);
  assert.deepEqual(h.triggerCalls, [{ cell, act: 'detail' }]);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(ev.propagationStopped, true);
  assert.equal(h.sheetsCreated.length, 0);
  assert.equal(cell.__mhTapBypass, false, 'bypass 标记用完要复位');
});

/* ---------- 继续观看卡长按 ---------- */

test('继续观看 .rrcard 长按：合成 contextmenu（触点坐标）+ suppressClickUntil', () => {
  const h = makeHarness();
  const resumeBox = new El('div');
  resumeBox.id = 'railResume';
  const scroll = new El('div');
  scroll.className = 'rrscroll';
  const card = new El('button');
  card.className = 'rrcard';
  scroll.appendChild(card);
  resumeBox.appendChild(scroll);
  h.byId.set('railResume', resumeBox);

  const cms = [];
  card.addEventListener('contextmenu', (ev) => cms.push(ev));
  h.M.bindMobileResumeAndDetailErgonomics();
  const touchStart = resumeBox.listeners.touchstart[0];
  touchStart(mkTouchEv(card, 7, 9));
  h.timers[h.timers.length - 1].fn();

  assert.equal(cms.length, 1, '应对 .rrcard 派发 contextmenu');
  assert.equal(cms[0].clientX, 7);
  assert.equal(cms[0].clientY, 9);
  assert.equal(cms[0].bubbles, true);
  assert.equal(h.state.suppressClickUntil > Date.now(), true);
});

/* ---------- 在线漫画卡 / 推荐卡长按轻菜单 ---------- */

test('.oncell 长按打开 #aniCtx 菜单（详情/阅读/收藏，不含下载），菜单动作走原生 click 放行', () => {
  const h = makeHarness();
  const box = new El('div');
  h.byId.set('onlinePane', box);
  h.M.bindContainerInteractions('onlinePane', 'online');
  const cell = new El('div');
  cell.className = 'thumbcell oncell';
  cell.setAttribute('data-c', 'comic-1');
  const readBtn = new El('button'); readBtn.setAttribute('data-read', '');
  const favBtn = new El('button'); favBtn.setAttribute('data-fav', ''); favBtn.setAttribute('title', '取消收藏');
  const dlBtn = new El('button'); dlBtn.setAttribute('data-dl', '');
  cell.appendChild(readBtn); cell.appendChild(favBtn); cell.appendChild(dlBtn);
  box.appendChild(cell);
  const cms = [];
  cell.addEventListener('contextmenu', (ev) => cms.push(ev));

  box.listeners.touchstart[0](mkTouchEv(cell, 5, 6));
  h.timers[h.timers.length - 1].fn();

  assert.equal(cms.length, 0, '.oncell 不应派发无人接收的 contextmenu');
  const menu = h.body.querySelector('#aniCtx');
  assert.ok(menu, '应创建/复用 #aniCtx 轻菜单');
  assert.equal(menu.classList.contains('show'), true);
  const btns = menu.children;
  const acts = btns.map((b) => b.getAttribute('data-mhon-act'));
  const labels = btns.map((b) => b.textContent);
  assert.deepEqual(acts, ['detail', 'read', 'fav'], '菜单只含详情/阅读/收藏项');
  assert.deepEqual(labels, ['打开详情', '开始阅读', '取消收藏']);
  assert.equal(acts.includes('dl'), false, '网页版不再提供下载入库菜单项');
  assert.equal(labels.some((t) => /下载/.test(t)), false, '菜单文案不含下载');

  const flags = {};
  cell.click = () => { flags.detail = h.M.state.mhMenuNativeClick; };
  readBtn.click = () => { flags.read = h.M.state.mhMenuNativeClick; };
  const ev = () => ({ type: 'click', target: null, preventDefault() {}, stopPropagation() {} });
  const e1 = ev(); e1.target = btns[0];
  menu.dispatchEvent(e1);
  assert.equal(flags.detail, true, '打开详情期间应放行原生 click');
  assert.equal(menu.classList.contains('show'), false, '点击菜单项后关闭菜单');
  h.timers[h.timers.length - 1].fn();
  assert.equal(h.M.state.mhMenuNativeClick, false, '放行标记应复位');

  h.M.openCardSheet(cell);
  const menu2 = h.body.querySelector('#aniCtx');
  assert.equal(menu2.children.length, 3, '重复打开不叠罗汉，重绘菜单项');
  const e2 = ev(); e2.target = menu2.children[1];
  menu2.dispatchEvent(e2);
  assert.equal(flags.read, true, '开始阅读应触发原生 [data-read] click');
});

test('.stripcell 长按打开 #aniCtx 菜单（查看详情/复制番名），详情走 triggerAnimeAction', () => {
  const h = makeHarness();
  h.M.bindMobileResumeAndDetailErgonomics();
  const modal = new El('div');
  modal.className = 'modal anifinder';
  const strip = new El('div');
  strip.className = 'stripcell';
  strip.setAttribute('data-sname', '葬送的芙莉莲');
  const cap = new El('span');
  cap.className = 'stripcap';
  strip.appendChild(cap);
  modal.appendChild(strip);

  const docTouchStart = h.docListeners.filter((l) => l.type === 'touchstart').pop();
  assert.ok(docTouchStart, 'document 级应绑 .stripcell 长按 touchstart');
  docTouchStart.fn(mkTouchEv(cap, 11, 22));
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 450);
  h.timers[0].fn();

  const menu = h.body.querySelector('#aniCtx');
  assert.ok(menu);
  assert.equal(menu.classList.contains('show'), true);
  assert.equal(h.state.suppressClickUntil > Date.now(), true);
  const btns = menu.children;
  assert.deepEqual(btns.map((b) => b.getAttribute('data-mhon-act')), ['detail', 'copy']);
  assert.deepEqual(btns.map((b) => b.textContent), ['查看详情', '复制番名']);

  const e = { type: 'click', target: btns[0], preventDefault() {}, stopPropagation() {} };
  menu.dispatchEvent(e);
  assert.deepEqual(h.triggerCalls, [{ cell: strip, act: 'detail' }]);
  assert.equal(menu.classList.contains('show'), false);
  assert.equal(h.sheetsCreated.length, 0, '长按菜单不得创建 #mhCardSheet');
});

/* ---------- syncResumeView 幂等 ---------- */

function buildResumeBox() {
  const resumeBox = new El('div');
  resumeBox.id = 'railResume';
  resumeBox.classList.add('mh-rr-compact');
  resumeBox.__mhRrCloseSheet = function () {};
  const legacyEntry = new El('div');
  legacyEntry.className = 'mh-rr-entry';
  const scrim = new El('div');
  scrim.className = 'mh-rr-sheet-scrim';
  const scroll = new El('div');
  scroll.className = 'rrscroll';
  const cardA = new El('button');
  cardA.className = 'rrcard';
  cardA.setAttribute('data-ridx', '0');
  const cardB = new El('button');
  cardB.className = 'rrcard';
  cardB.setAttribute('data-ridx', '1');
  scroll.appendChild(cardA);
  scroll.appendChild(cardB);
  resumeBox.appendChild(legacyEntry);
  resumeBox.appendChild(scrim);
  resumeBox.appendChild(scroll);
  return { resumeBox, scroll, cardA, cardB, legacyEntry, scrim };
}

test('syncResumeView 幂等：有卡不加 mh-rr-compact、保留原 .rrcard 在原位、清历史残留', () => {
  const h = makeHarness();
  const rb = buildResumeBox();
  h.byId.set('railResume', rb.resumeBox);

  h.M.syncResumeView();
  assert.equal(rb.resumeBox.classList.contains('mh-rr-compact'), false, '手机有卡也不加 mh-rr-compact');
  assert.equal(rb.resumeBox.querySelector('.mh-rr-entry'), null, '历史 entry 清掉且不重建');
  assert.equal(rb.resumeBox.querySelector('.mh-rr-sheet-scrim'), null, '历史 scrim 清掉且不重建');
  assert.equal(typeof rb.resumeBox.__mhRrCloseSheet, 'undefined', '__mhRrCloseSheet 不残留');
  assert.deepEqual(rb.scroll.children, [rb.cardA, rb.cardB], '.rrcard 原节点原位保留');
  assert.equal(rb.resumeBox.querySelectorAll('.rrcard').length, 2, '不克隆不搬移');

  const before = rb.scroll.children.slice();
  h.M.syncResumeView();
  h.M.syncResumeView();
  assert.deepEqual(rb.scroll.children, before, '重复调用不改动子节点引用');
  assert.equal(rb.resumeBox.classList.contains('mh-rr-compact'), false);
});

test('syncResumeView 非手机模式：清 mh-rr-compact 与残留，.rrcard 不动', () => {
  const h = makeHarness();
  h.setMobile(false);
  const rb = buildResumeBox();
  h.byId.set('railResume', rb.resumeBox);

  h.M.syncResumeView();
  assert.equal(rb.resumeBox.classList.contains('mh-rr-compact'), false);
  assert.equal(rb.resumeBox.querySelector('.mh-rr-entry'), null);
  assert.deepEqual(rb.scroll.children, [rb.cardA, rb.cardB]);
});

/* ---------- 长按后松手 click 吞击契约（§4.8） ---------- */

function setupLongPressGuard() {
  const h = makeHarness();
  const box = new El('div');
  h.byId.set('libContent', box);
  const book = { id: 'book-1' };
  const cell = new El('div');
  cell.className = 'thumbcell';
  cell.setAttribute('data-id', 'book-1');
  const inner = new El('span');
  cell.appendChild(inner);
  box.appendChild(cell);
  h.libBooks.set('book-1', book);
  h.M.bindContainerInteractions('libContent', 'lib');
  const touchStart = box.listeners.touchstart[0];
  touchStart(mkTouchEv(inner, 12, 34));
  h.timers[h.timers.length - 1].fn();
  return { h, box, touchStart, cell, inner, book };
}

test('长按菜单弹出后松手的那次 click 被无条件吞掉（450ms 窗口过期也生效）', () => {
  const { h, box, cell } = setupLongPressGuard();
  const docClickGuards = h.docListeners.filter((l) => l.type === 'click' && l.capture === true);
  assert.equal(docClickGuards.length, 1, '应只绑一次 document 捕获 click 守卫');
  assert.equal(h.state.longPressGuard, true, '长按触发应设置 longPressGuard');

  h.state.suppressClickUntil = 0;
  const ev = mkClick(cell);
  docClickGuards[0].fn(ev);
  assert.equal(ev.defaultPrevented, true, 'document 捕获守卫应 preventDefault 该 click');
  assert.equal(ev.propagationStopped, true, 'document 捕获守卫应阻止该 click 继续传播');
  assert.equal(h.state.longPressGuard, false, '吞击标记用完即复位');

  const clickLs = box.listeners.click;
  /* 真实 DOM 里捕获阶段 stopPropagation 后事件不会再到 box 监听器；桩不自动模拟，按同一语义只在未阻止传播时继续派发。 */
  if (!ev.propagationStopped) clickLs[clickLs.length - 1](ev);
  assert.equal(h.openBookCalls.length, 0, '被吞的 click 不得触发直达打开详情');
});

test('吞掉一次后守卫即失效，下一次普通 click 正常触发', () => {
  const { h, box, cell, inner, book } = setupLongPressGuard();
  const docClickGuards = h.docListeners.filter((l) => l.type === 'click' && l.capture === true);
  h.state.suppressClickUntil = 0;
  const swallowed = mkClick(cell);
  docClickGuards[0].fn(swallowed);

  const normal = mkClick(inner);
  const clickLs = box.listeners.click;
  clickLs[clickLs.length - 1](normal);
  assert.deepEqual(h.openBookCalls, [book], '守卫只吞一次，普通 click 正常直达');
});

test('新的 touchstart 会作废尚未使用的 longPressGuard 旧标记', () => {
  const { h, box, touchStart, cell } = setupLongPressGuard();
  assert.equal(h.state.longPressGuard, true);
  touchStart(mkTouchEv(cell, 1, 2));
  assert.equal(h.state.longPressGuard, false, '新触摸开始应作废旧标记');
});

/* ---------- 安卓原生 contextmenu 守卫（长按 <img> 系统菜单） ---------- */

function setupNativeCtxGuard() {
  const h = makeHarness();
  const box = new El('div');
  h.byId.set('libContent', box);
  h.M.bindContainerInteractions('libContent', 'lib');
  const cell = new El('div');
  cell.className = 'thumbcell';
  const img = new El('img');
  cell.appendChild(img);
  box.appendChild(cell);
  const guards = h.docListeners.filter((l) => l.type === 'contextmenu' && l.capture === true);
  return { h, box, cell, img, guards };
}

function mkCtxEv(target, isTrusted) {
  return {
    type: 'contextmenu',
    target,
    isTrusted,
    pd: false,
    preventDefault() { this.pd = true; },
  };
}

test('安卓真实长按图片：document 捕获 contextmenu 被 preventDefault', () => {
  const { guards, img } = setupNativeCtxGuard();
  assert.equal(guards.length, 1, '应只绑一次 document 捕获 contextmenu 守卫');
  const ev = mkCtxEv(img, true);
  guards[0].fn(ev);
  assert.equal(ev.pd, true, '真实 contextmenu 应被拦截');
});

test('dispatchCardMenu 合成的 contextmenu（isTrusted=false）必须放行', () => {
  const { guards, img } = setupNativeCtxGuard();
  const ev = mkCtxEv(img, false);
  guards[0].fn(ev);
  assert.equal(ev.pd, false, '合成事件不得被拦截');
});

test('卡片外目标与卡片内 <a> 目标不拦截 contextmenu', () => {
  const { h, guards, img } = setupNativeCtxGuard();
  const outside = new El('p');
  h.body.appendChild(outside);
  const evOutside = mkCtxEv(outside, true);
  guards[0].fn(evOutside);
  assert.equal(evOutside.pd, false, '卡片外不拦');

  const link = new El('a');
  img.parentNode.appendChild(link);
  const evLink = mkCtxEv(link, true);
  guards[0].fn(evLink);
  assert.equal(evLink.pd, false, '链接内不拦');
});
