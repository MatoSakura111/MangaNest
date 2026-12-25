/*
 * 手机端「推荐卡（.stripcell）单击直达详情、不弹底部卡片下栏」的单元测试。
 *
 * 关注 webapp/web-shim/mobile/cards-sheet.js：
 *  - 卡片底部下栏（openLib/Anime/OnlineCardSheet、buildHero、buildEpisodeSection、
 *    probeEpisodeCount）已删除，仅保留 chrome 共享下栏容器与直达工具函数；
 *  - document 捕获阶段的 stripcell 单击走原生直达点击
 *    （__mhCsBypass + 原生 click → 桌面 anime-finder.js 的 startSearch('os')）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const SRC = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'cards-sheet.js');
const HARNESS = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'cards.js');

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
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
  matches(sel) {
    const s = String(sel).trim();
    if (s.startsWith('.')) return s.slice(1).split('.').every((c) => this._cls.has(c));
    const m = s.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (m) {
      if (!Object.prototype.hasOwnProperty.call(this.attrs, m[1])) return false;
      return m[2] === undefined ? true : this.attrs[m[1]] === m[2];
    }
    return false;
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
}

function loadCardsSheet() {
  const body = new El('body');
  const docListeners = [];
  const document = {
    body,
    createElement: (t) => new El(t),
    addEventListener(type, fn, opts) {
      docListeners.push({ type, fn, capture: opts === true || !!(opts && opts.capture) });
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const state = { sheetOpen: false };
  const M = {
    state,
    isMobileNow: () => true,
    icon: () => new El('span'),
    attachSwipeDismiss() {},
    syncBodySheetLock() {},
  };
  const sandbox = {
    window: {},
    document,
    setTimeout,
    clearTimeout,
    console,
    MouseEvent: function MouseEvent() {},
    requestAnimationFrame: (fn) => { try { fn(); } catch (e) { /* stub */ } },
  };
  sandbox.window.MHWEB = { _m: M };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);
  const api = sandbox.window.MHCARDS_SHEET({
    M,
    MHWEB: sandbox.window.MHWEB,
    decorateContainer() {},
    root: {},
  });
  return { api, M, document, docListeners, body };
}

function stripCell(attrs) {
  const cell = new El('span');
  cell.className = 'stripcell';
  const cap = new El('span');
  cap.className = 'stripcap';
  cap.textContent = (attrs && attrs.name) || '某番';
  cell.appendChild(cap);
  Object.keys(attrs || {}).forEach((k) => {
    if (k === 'name') return;
    cell.setAttribute(k, attrs[k]);
  });
  return cell;
}

test('cards-sheet.js 卡片下栏运行期停用：共享容器与直达工具仍在，未知集数不臆造集按钮', () => {
  const { api } = loadCardsSheet();
  assert.equal(typeof api.ensureCardSheet, 'function');
  assert.equal(typeof api.triggerAnimeAction, 'function');
  assert.equal(typeof api.openBookWithOnDemandAuth, 'function');
  // 未知集数返回 0 且不生成 12 集按钮
  const unknown = stripCell({});
  assert.equal(api.probeEpisodeCount(unknown), 0);
  const eps0 = api.buildEpisodeSection(unknown);
  assert.equal(eps0.querySelectorAll('.mh-cs-epcell').length, 0);
  assert.equal(eps0.hidden, true);
  // 真实 24 集返回 24 并生成 24 个集按钮
  const known = stripCell({ 'data-eps': '24' });
  assert.equal(api.probeEpisodeCount(known), 24);
  const eps24 = api.buildEpisodeSection(known);
  assert.equal(eps24.querySelectorAll('.mh-cs-epcell').length, 24);
});

test('卡片手势已收敛到原生 contextmenu（详见 mobile-card-gestures.test.mjs）', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  // cards.js 的 openCardSheet / 长按统一派发 contextmenu（原生轻量管理菜单）
  assert.equal(/contextmenu/.test(fs.readFileSync(HARNESS, 'utf8')), true);
  assert.equal(/function openCardSheet/.test(fs.readFileSync(HARNESS, 'utf8')), true);
  // cards-sheet.js 仍提供 triggerAnimeAction 供单击直达详情
  assert.equal(/function triggerAnimeAction/.test(src), true);
});

test('推荐卡单击不弹底部卡片下栏，而是走原生直达点击（带 bypass）', () => {
  const ctx = loadCardsSheet();
  const captures = ctx.docListeners.filter((l) => l.type === 'click' && l.capture);
  assert.equal(captures.length, 1, 'stripcell 单击应有且仅有一个 capture 阶段处理器');

  const modal = new El('div');
  modal.className = 'modal anifinder';
  const cell = stripCell({ 'data-sname': '葬送的芙莉莲' });
  modal.appendChild(cell);
  const cap = cell.children[0];

  const native = [];
  let bypassDuringClick = null;
  cell.click = function click() {
    native.push(1);
    bypassDuringClick = !!cell.__mhCsBypass;
  };
  cap.closest = function closest(sel) {
    if (sel === '.modal.anifinder .stripcell') return cell;
    if (sel === 'button') return null;
    return El.prototype.closest.call(cap, sel);
  };

  const ev = {
    target: cap,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
  captures[0].fn(ev);

  // 没有弹底部卡片下栏（ensureCardSheet 会把面板挂到 body）
  assert.equal(ctx.M.state.sheetOpen, false);
  assert.equal(ctx.body.children.length, 0);
  // 直达原生点击发生了一次，且当时带 __mhCsBypass（不再被本处理器二次拦截）
  assert.equal(native.length, 1);
  assert.equal(bypassDuringClick, true);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(ev.propagationStopped, true);
  assert.equal(cell.__mhCsBypass, false, 'bypass 标记用完要复位');
});

test('桌面原生推荐卡单击落地是选源搜索入口（startSearch os），非详情弹层', () => {
  // 桌面端唯一处理 .stripcell（[data-sname]）单击的地方：desktop/web/anime-finder.js:195-205
  const src = fs.readFileSync(
    path.join(repoRoot, 'desktop', 'web', 'anime-finder.js'),
    'utf8'
  );
  assert.equal(/closest\('\[data-sname\]'\)/.test(src), true);
  assert.equal(/startSearch\(card\.getAttribute\('data-sname'\), 'os'/.test(src), true);
  // cards-sheet.js 以 __mhCsBypass 放行这个原生 click，不吞掉
  const sheet = fs.readFileSync(SRC, 'utf8');
  assert.equal(/__mhCsBypass/.test(sheet), true);
  assert.equal(fs.existsSync(HARNESS), true);
});
