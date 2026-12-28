'use strict';

/* #13：.page 退场经真实 ANIM.modalOut + MHMOTION.hide + PAGES/MHESC，不硬切隐藏、不置底页 opacity:0 重播。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DIR = __dirname;
const read = (rel) => fs.readFileSync(path.join(DIR, rel), 'utf8');

function mkClassList(initial = []) {
  const set = new Set(initial);
  return {
    contains: (c) => set.has(c),
    add(...cs) { cs.forEach((c) => set.add(c)); },
    remove(...cs) { cs.forEach((c) => set.delete(c)); },
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function createCtx(reduced = false) {
  const listeners = {};
  const winListeners = {};
  const classes = mkClassList(['modal', 'page', 'dlqueue']);
  const box = { style: {}, classList: mkClassList(['modalbox']) };
  const opacityWrites = [];
  let opacityVal = '';
  const bgStyle = {};
  Object.defineProperty(bgStyle, 'opacity', {
    get() { return opacityVal; },
    set(v) { opacityVal = String(v); opacityWrites.push(String(v)); },
  });
  Object.defineProperty(bgStyle, 'transform', {
    get() { return this._t || ''; },
    set(v) { this._t = String(v); },
  });

  const page = {
    hidden: true,
    isConnected: true,
    nodeType: 1,
    __attrs: {},
    style: {},
    classList: classes,
    firstElementChild: box,
    setAttribute(k, v) { this.__attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.__attrs, k) ? this.__attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.__attrs, k); },
    querySelector(sel) { return sel === '.modalbox' ? box : null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    emit(type, ev) { (listeners[type] || []).forEach((fn) => fn(ev)); },
  };
  const topBtn = {
    attrs: {},
    classList: mkClassList(),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener() {},
  };
  const bgSection = { hidden: false, style: bgStyle, classList: mkClassList(['active']) };
  const bodyClasses = mkClassList();
  const body = { dataset: { tab: 'lib' }, classList: bodyClasses };
  let routerSyncs = 0;

  const document = {
    readyState: 'complete',
    body,
    getElementById(id) {
      if (id === 'dlpage') return page;
      if (id === 'topDlBtn') return topBtn;
      return null;
    },
    querySelector(sel) {
      if (sel === 'section.active') return bgSection;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.modal.page') return [page];
      if (sel === '.modal.page:not([hidden])') return page.hidden ? [] : [page];
      return [];
    },
    addEventListener() {},
    createElement() { return { className: '', style: {}, classList: mkClassList(), querySelector() { return null; } }; },
  };

  const ctx = {
    console,
    Promise, Date, JSON, Math, Object, Array, String, Number, Boolean, RegExp,
    setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    document,
    location: { pathname: '/' },
    history: { state: null, pushState() {}, back() {} },
    matchMedia: () => ({ matches: reduced }),
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    MHQ_MIRROR() { return { ensureTick() {} }; },
    pollQueue() {},
    MHROUTER: { sync() { routerSyncs++; } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const rel of ['anim.js', 'core/base.js', 'overlay.js', 'queue-ui.js']) {
    vm.runInContext(read(rel), ctx, { filename: rel });
  }
  return {
    ctx, page, topBtn, bgSection, bodyClasses, opacityWrites,
    routerSyncs: () => routerSyncs,
    finishExit() {
      page.emit('animationend', { target: page, animationName: 'mhModalBgOut' });
    },
  };
}

test('#13 关闭下载页播完退场才置 hidden，底层书架 opacity 从未被写成 0，PAGES/MHROUTER 同步', () => {
  const h = createCtx(false);
  const { ctx, page, topBtn, bodyClasses, opacityWrites } = h;

  ctx.MHDLPAGE.open();
  assert.equal(page.hidden, false);
  assert.equal(bodyClasses.contains('has-page'), true, '打开时 PAGES 投影 has-page');
  assert.equal(ctx.MHESC.hasPage('lib'), true, '打开时进入 MHESC 页面栈');

  const syncBefore = h.routerSyncs();
  ctx.MHDLPAGE.close();
  assert.equal(page.hidden, false, '退场未播完前不得硬切 hidden=true');
  assert.equal(page.classList.contains('mh-modal-out'), true, '退场期挂上 mh-modal-out 过渡类');
  assert.equal(ctx.MHESC.hasPage('lib'), false, '关闭时立即弹出 MHESC 页面栈防连按重入');

  h.finishExit();
  assert.equal(page.hidden, true, '退场完成后才置 hidden');
  assert.equal(page.classList.contains('mh-modal-out'), false, '退场完成后清理过渡类');
  assert.equal(bodyClasses.contains('has-page'), false, '退场完成后 PAGES 投影去掉 has-page');
  assert.equal(bodyClasses.contains('page-sub'), false, '退场完成后 PAGES 投影去掉 page-sub');
  assert.equal(topBtn.attrs['aria-expanded'], 'false', '退场完成后顶栏按钮状态同步');
  assert.ok(h.routerSyncs() > syncBefore, '关闭过程 MHROUTER.sync 被调用');
  assert.deepEqual(opacityWrites, [], '底层 section.active 的 opacity 从未被动画改写');
  assert.equal(h.bgSection.style.transform, '', '底层 section.active 不触发 floatIn 位移');
});

test('#13 Esc 返回路径走 MHESC.back 与统一退场，且动画兜底定时器也能完成关闭', async () => {
  const h = createCtx(false);
  const { ctx, page, opacityWrites } = h;

  ctx.MHDLPAGE.open();
  assert.equal(ctx.MHESC.back('lib'), true, 'Esc 由 MHESC.back 分发到下载页关闭');
  assert.equal(page.hidden, false, 'Esc 关闭同样先播退场而非立即隐藏');
  assert.equal(ctx.MHESC.pageElements('lib').length, 0);

  /* 不触发 animationend，靠 MODAL_OUT_FALLBACK 定时器收尾。 */
  await new Promise((r) => setTimeout(r, 240));
  assert.equal(page.hidden, true, 'animationend 缺失时兜底定时器在退场后隐藏页面');
  assert.equal(h.bodyClasses.contains('has-page'), false);
  assert.deepEqual(opacityWrites, [], 'Esc 退场与兜底关闭全程不碰底层书架 opacity');
});

test('#13 reduced-motion 下 .page 立即收尾且不触发底层 floatIn', () => {
  const h = createCtx(true);
  const { ctx, page, opacityWrites } = h;
  ctx.MHDLPAGE.open();
  ctx.MHDLPAGE.close();
  assert.equal(page.hidden, true);
  assert.deepEqual(opacityWrites, []);
});
