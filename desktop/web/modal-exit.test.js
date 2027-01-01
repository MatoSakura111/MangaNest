'use strict';

/* 全站弹层退出方式统一（×/Esc/遮罩）行为测试：
   1) core/base.js：弹层在最上层时，焦点在输入框内 Esc 也先关弹层（不被输入守卫吞掉）；
      普通页面输入框内 Esc 仍放行（不弹页面栈）。
   2) core/dialog.js 的 MHUI.modalShell：默认右上角 ×、点遮罩、Esc 都能关闭；可关。
   3) dialog.js：confirmBox / colorBox 的 × 关闭（取消语义）真实接线。
   4) gen-guard.js appChoose：委托 modalShell 且不禁用统一退出默认。
   5) init/drop.js：mhCopyDialog 带遮罩、mhRecategorize 的「更改分类」弹层提供可见取消。 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
function read(rel) { return fs.readFileSync(path.join(WEB, rel), 'utf8'); }
function flush() { return new Promise((r) => setTimeout(r, 0)); }

/* ---------------- 通用最小假 DOM（够 modalShell / dialog.js 用） ---------------- */
function fakeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '', textContent: '', innerHTML: '', value: '', dataset: {},
    style: { setProperty() { } },
    classList: { add() { }, remove() { }, toggle() { }, contains() { return false; } },
    children: [], _attrs: {}, _q: {}, parentNode: null, onclick: null,
    appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); return c; },
    insertAdjacentHTML() { },
    setAttribute(k, v) { el._attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(el._attrs, k); },
    addEventListener() { }, removeEventListener() { }, focus() { }, select() { },
    querySelector(sel) {
      for (const c of el.children) {
        const k = String(c.className || '');
        if (sel === '.modalbox' && k.indexOf('modalbox') >= 0) return c;
        if (sel === '.mhead' && k.indexOf('mhead') >= 0) return c;
      }
      if (!el._q[sel]) {
        const child = fakeEl(sel === '.mhead' ? 'div' : 'button');
        child._seed = el._seed || null;
        if (sel === '.mhead' && child._seed) {
          const ex = fakeEl(child._seed.tag || 'button');
          ex.className = child._seed.className || '';
          for (const k of Object.keys(child._seed.attrs || {})) ex.setAttribute(k, child._seed.attrs[k]);
          child.children.push(ex);
          child.querySelectorAll = (s) => {
            if (s.indexOf('.mclose') >= 0 && /\bmclose\b/.test(String(ex.className || ''))) return [ex];
            if (s.indexOf('aria-label') >= 0 && ex.getAttribute('aria-label') === '关闭') return [ex];
            if (s.indexOf('title') >= 0 && /^关闭/.test(String(ex.getAttribute('title') || ''))) return [ex];
            return [];
          };
        }
        el._q[sel] = child;
      }
      return el._q[sel];
    },
    querySelectorAll() { return []; },
  };
  return el;
}

/* 载入 core/dialog.js 到 vm；返回 sandbox 与按 id 取假元素的能力。
   opts.headSeed 可模拟模板 .mhead 里已有关闭控件（用于验证不重复注入）。 */
function loadDialog(opts) {
  opts = opts || {};
  const els = {};
  function get(id) { return els[id] || (els[id] = fakeEl('div')); }
  const escStack = [];
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, JSON, Error, RegExp, Math, Date, isNaN,
    setTimeout, clearTimeout,
    document: {
      activeElement: null,
      getElementById: get,
      createElement: (t) => { const el = fakeEl(t); if (opts.headSeed) el._seed = opts.headSeed; return el; },
      querySelectorAll() { return []; },
      addEventListener() { },
      body: fakeEl('body'),
    },
    $: get,
    esc: (s) => String(s == null ? '' : s),
    hexToRgb: (h) => {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '#ffffff'));
      const n = parseInt(m ? m[1] : 'ffffff', 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    },
    MHMOTION: { enter() { }, leave() { }, hide() { } },
    MHESC: { push(fn) { escStack.push({ fn }); return function () { }; } },
    localStorage: { getItem() { return null; }, setItem() { } },
  };
  sandbox.window = sandbox;
  sandbox.window.ICON = { svg: () => '<svg class="ico"></svg>' };
  vm.createContext(sandbox);
  vm.runInContext(read('core/dialog.js'), sandbox, { filename: 'core/dialog.js' });
  return { sandbox, get, els, escStack };
}

/* ---------------- 1) base.js：Esc 优先级（真实 MHESC 分发） ---------------- */
function loadMhEsc() {
  const base = read('core/base.js');
  const start = base.indexOf('window.MHESC = (function () {');
  const end = base.indexOf('var _shortcutEscPop', start);
  assert.ok(start >= 0 && end > start, '应能定位 core/base.js 的 MHESC IIFE');
  const code = base.slice(start, end);
  const listeners = [];
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document: { getElementById() { return null; }, addEventListener() { } },
    MHMOTION: { hide() { }, hideMenu() { } },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, listeners, MHESC: sandbox.window.MHESC };
}
function fireEscape(listeners) {
  const ev = {
    key: 'Escape', defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  };
  for (const l of listeners) if (l.type === 'keydown') l.fn(ev);
  return ev;
}

test('base.js：弹层在最上层时，焦点在输入框内 Esc 也先关弹层', () => {
  const { sandbox, listeners, MHESC } = loadMhEsc();
  let closed = 0;
  const pop = MHESC.push(() => { closed++; pop(); }, { modal: true });
  sandbox.document.activeElement = { tagName: 'INPUT' };
  const ev = fireEscape(listeners);
  assert.equal(closed, 1, '输入框内 Esc 关闭最上层真弹层');
  assert.equal(ev.defaultPrevented, true, '拦截原生 Esc');
  assert.equal(MHESC.size(), 0, '弹层已弹出');
});

test('base.js：普通页面输入框内 Esc 仍放行（不弹页面栈、不 preventDefault）', () => {
  const { sandbox, listeners, MHESC } = loadMhEsc();
  let popped = 0;
  MHESC.push(() => { popped++; }, { page: true });
  sandbox.document.activeElement = { tagName: 'INPUT' };
  const ev = fireEscape(listeners);
  assert.equal(popped, 0, '页面输入框内 Esc 不弹栈');
  assert.equal(ev.defaultPrevented, false, '放行原生处理');
  assert.equal(MHESC.size(), 1);
});

/* ---------------- 2) modalShell 统一退出 ---------------- */
test('modalShell：默认注入右上角 ×，点击关闭返回 escValue', async () => {
  const { sandbox } = loadDialog();
  const shell = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>标题</b></div><div class="mbody"><input id="x"></div>',
    escValue: { mode: 'skip' },
  });
  const head = shell.box.querySelector('.mhead');
  const xb = head.children.find((c) => /mclose/.test(c.className || ''));
  assert.ok(xb, '默认注入 × 关闭按钮（.mclose）');
  assert.ok(/\biconbtn\b/.test(xb.className), '关闭按钮复用 .iconbtn 皮肤');
  assert.equal(xb.getAttribute('aria-label'), '关闭', '统一 aria-label');
  assert.equal(xb.getAttribute('title'), '关闭（Esc）', '统一 title');
  let resolved = 'pending';
  shell.promise.then((v) => { resolved = v; });
  xb.onclick();
  await flush();
  assert.deepEqual(resolved, { mode: 'skip' }, '× 关闭返回 escValue');
});

test('modalShell：模板已有同源 .mclose 关闭按钮时不重复注入', () => {
  const { sandbox } = loadDialog({
    headSeed: { tag: 'button', className: 'iconbtn mclose', attrs: { 'aria-label': '关闭', title: '关闭（Esc）' } },
  });
  const shell = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>标题</b></div><div class="mbody"></div>',
  });
  const head = shell.box.querySelector('.mhead');
  const xs = head.children.filter((c) => /(^|\s)mclose(\s|$)/.test(c.className || ''));
  assert.equal(xs.length, 1, '已有 .mclose 时只保留一个关闭按钮');
  assert.equal(head.children.length, 1, '不再追加第二个关闭控件');
});

test('modalShell：已有带 aria-label=关闭 的关闭图标按钮时不重复注入', () => {
  const { sandbox } = loadDialog({
    headSeed: { tag: 'button', className: 'iconbtn', attrs: { 'aria-label': '关闭' } },
  });
  const shell = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>标题</b></div><div class="mbody"></div>',
  });
  const head = shell.box.querySelector('.mhead');
  assert.equal(head.children.length, 1, '已有 aria-label=关闭 按钮时不追加默认 ×');
  assert.equal(head.children.some((c) => /mclose/.test(c.className || '')), false, '不注入第二个 .mclose');
});

test('modalShell：点遮罩与 Esc 均可关闭', async () => {
  const { sandbox, escStack } = loadDialog();
  const shell = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>标题</b></div><div class="mbody"></div>',
    escValue: 'cancel',
  });
  let resolved = 'pending';
  shell.promise.then((v) => { resolved = v; });
  assert.equal(typeof shell.wrap.onclick, 'function', '默认绑定遮罩点击');
  shell.wrap.onclick({ target: shell.wrap });
  await flush();
  assert.equal(resolved, 'cancel', '点遮罩关闭返回 escValue');

  const shell2 = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>标题2</b></div><div class="mbody"></div>',
    escValue: 'esc',
  });
  let r2 = 'pending';
  shell2.promise.then((v) => { r2 = v; });
  escStack[escStack.length - 1].fn(); // 模拟 MHESC 派发 Esc 到最上层
  await flush();
  assert.equal(r2, 'esc', 'Esc 关闭返回 escValue');
});

test('modalShell：closeButton:false / backdrop:false 可去掉 × 与遮罩关闭', () => {
  const { sandbox } = loadDialog();
  const shell = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>标题</b></div><div class="mbody"></div>',
    closeButton: false,
    backdrop: false,
  });
  const head = shell.box.querySelector('.mhead');
  assert.equal(head.children.some((c) => /mclose/.test(c.className || '')), false, 'closeButton:false 不注入 ×');
  assert.equal(shell.wrap.onclick, null, 'backdrop:false 不绑定遮罩点击');
});

/* ---------------- 3) confirmBox / colorBox 的 × 真实接线 ---------------- */
test('confirmBox × 关闭 = 取消（resolve false）；colorBox × 关闭 = 空串', async () => {
  const { sandbox, get } = loadDialog();

  const p = sandbox.appConfirm('确认？');
  const cc = get('confirmClose');
  assert.equal(typeof cc.onclick, 'function', 'confirmBox 有 × 关闭入口');
  cc.onclick();
  assert.equal(await p, false, '× 关闭确认框 = 取消');

  const cp = sandbox.appPickColor('#ff0000');
  const colClose = get('colorClose');
  assert.equal(typeof colClose.onclick, 'function', 'colorBox 有 × 关闭入口');
  colClose.onclick();
  assert.equal(await cp, '', '× 关闭取色器 = 空串');
});

/* ---------------- 4) gen-guard appChoose 委托 modalShell 默认退出 ---------------- */
test('appChoose：委托 modalShell 且不禁用 ×/遮罩、escValue=cancel', () => {
  const sandbox = { console, Promise, Object, Array, String, Number, Math, Date, JSON };
  sandbox.window = sandbox;
  let captured = null;
  sandbox.MHUI = {
    modalShell(opts) {
      captured = opts;
      return { box: fakeEl('div'), close() { }, promise: Promise.resolve('cancel') };
    },
  };
  sandbox.esc = (s) => String(s == null ? '' : s);
  vm.createContext(sandbox);
  vm.runInContext(read('gen-guard.js'), sandbox, { filename: 'gen-guard.js' });
  sandbox.appChoose('标题', '正文', [{ label: '确定', value: 'ok', primary: true }]);
  assert.ok(captured, 'appChoose 走了 modalShell');
  assert.equal(captured.escValue, 'cancel', 'Esc/× 语义为取消');
  assert.equal('closeButton' in captured, false, '未禁用 ×（走默认）');
  assert.equal('backdrop' in captured, false, '未禁用遮罩（走默认）');
});

/* ---------------- 5) drop.js：入库/更改分类弹层 ---------------- */
function loadDrop() {
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    setTimeout, clearTimeout, setInterval() { return 0; }, clearInterval() { },
    addEventListener() { }, removeEventListener() { },
    document: { getElementById() { return null; }, body: fakeEl('body'), addEventListener() { } },
    localStorage: { getItem() { return null; }, setItem() { } },
    esc: (s) => String(s == null ? '' : s),
    toast() { }, loadLibrary() { }, gotoTab() { },
    MHMOTION: { enter() { }, leave() { }, hide() { } },
    MHESC: { push() { return function () { }; } },
  };
  sandbox.window = sandbox;
  sandbox.window.MHWEB = true;          // 跳过 setInterval 轮询
  sandbox.window.ICON = { svg: () => '<svg></svg>' };
  vm.createContext(sandbox);
  vm.runInContext(read('init/drop.js'), sandbox, { filename: 'init/drop.js' });
  return sandbox;
}

test('mhCopyDialog：接入 modalShell 带遮罩、escValue=skip，并提供可见取消入口', () => {
  const sandbox = loadDrop();
  let captured = null;
  sandbox.MHUI = {
    modalShell(opts) {
      captured = opts;
      const wrap = {
        querySelector(sel) { return sel === '#mhCopyDest' ? fakeEl('span') : fakeEl('input'); },
        querySelectorAll() { return []; },
      };
      return { wrap, box: fakeEl('div'), close() { }, promise: Promise.resolve({ mode: 'skip' }) };
    },
  };
  sandbox.mhCopyDialog('/root', ['分类A'], 2, { secondary: '取消' });
  assert.ok(captured, 'mhCopyDialog 走了 modalShell');
  assert.equal(captured.backdrop, true, '入库弹层点遮罩可关');
  assert.deepEqual(captured.escValue, { mode: 'skip' }, 'Esc/× 语义为 skip');
  assert.ok(/data-v="skip"/.test(captured.html), '提供了可见取消（skip）按钮');
});

test('mhRecategorize「更改分类」弹层保留可见取消按钮（secondary=取消）', async () => {
  const sandbox = loadDrop();
  let captured = null;
  sandbox.ensureLibRootCats = async () => ({ root: '/root', cats: ['分类A'] });
  sandbox.mhCopyDialog = (root, cats, n, opts) => { captured = opts; return Promise.resolve({ mode: 'skip' }); };
  sandbox.window.manganest = { api: { mh_move_book: async () => ({ ok: true }) } };
  await sandbox.mhRecategorize([{ path: '/root/分类A/书' }]);
  assert.ok(captured, 'mhRecategorize 走到了 mhCopyDialog');
  assert.equal(captured.secondary, '取消', '「更改分类」弹层带可见取消入口');
  assert.equal(captured.title.indexOf('更改分类') >= 0, true);
});

/* ---------------- 6) 统一尺寸档 + 焦点进入/返回契约 ---------------- */
test('modalShell：size 四档映射到统一宽度类（sm/md/lg/xl），boxClass/boxStyle 兼容', () => {
  const { sandbox } = loadDialog();
  const mk = (o) => sandbox.window.MHUI.modalShell(Object.assign(
    { html: '<div class="mhead"><b>t</b></div>' }, o)).wrap.innerHTML;
  assert.ok(/class="modalbox modalbox-sm"/.test(mk({ size: 'sm' })), 'sm → modalbox-sm(440)');
  assert.ok(/modalbox-narrow/.test(mk({ size: 'md' })), 'md → modalbox-narrow(520)');
  const lg = mk({ size: 'lg' });
  assert.ok(/class="modalbox"/.test(lg), 'lg → 默认宽度类(680)');
  assert.ok(!/modalbox-sm|modalbox-narrow|modalbox-wide/.test(lg), 'lg 不叠加其它宽度档');
  assert.ok(/modalbox-wide/.test(mk({ size: 'xl' })), 'xl → modalbox-wide(760)');
  assert.ok(/custom-box/.test(mk({ boxClass: 'custom-box' })), 'boxClass 兼容');
  assert.ok(/style="width:min\(500px,96vw\)"/.test(mk({ boxStyle: 'width:min(500px,96vw)' })), 'boxStyle 兼容');
});

test('modalShell：打开调用 MHFOCUS.enter，关闭调用 MHFOCUS.leave（焦点进入/返回契约）', async () => {
  const { sandbox } = loadDialog();
  const calls = [];
  sandbox.window.MHFOCUS = {
    enter(c) { calls.push(['enter', c]); },
    leave(c) { calls.push(['leave', c]); },
  };
  const shell = sandbox.window.MHUI.modalShell({
    html: '<div class="mhead"><b>t</b></div><div class="mbody"><input id="x"></div>',
  });
  const enters = calls.filter((x) => x[0] === 'enter');
  assert.equal(enters.length, 1, '打开时进入焦点一次');
  assert.equal(enters[0][1], shell.wrap, 'enter 传入 wrap');
  shell.close(null);
  await flush();
  assert.equal(calls.filter((x) => x[0] === 'leave').length, 1, '关闭时释放焦点一次');
});

/* MHFOCUS 语义直测：enter 聚焦容器内首个真实控件、leave 回焦触发按钮。
   从 dialog.js 抽出 MHFOCUS IIFE 在独立沙箱里跑。 */
function loadFocus() {
  const src = read('core/dialog.js');
  const start = src.indexOf('window.MHFOCUS = (function () {');
  const end = src.indexOf('let _confirmResolve', start);
  assert.ok(start >= 0 && end > start, '应能定位 dialog.js 的 MHFOCUS IIFE');
  const code = src.slice(start, end);
  const doc = { activeElement: null };
  const sandbox = {
    console, Object, Array, String, Number, Math, Promise,
    document: doc,
    getComputedStyle: () => ({ visibility: 'visible' }),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'dialog-focus' });
  return { MHFOCUS: sandbox.window.MHFOCUS, doc };
}
function makeFocusable(doc, tag) {
  return {
    tagName: String(tag || 'button').toUpperCase(),
    disabled: false,
    isConnected: true,
    getClientRects() { return [{}]; },
    closest() { return null; },
    hasAttribute() { return false; },
    setAttribute() { },
    focus() { doc.activeElement = this; },
  };
}
test('MHFOCUS：enter 聚焦容器内首个真实控件，leave 回焦触发按钮（栈顶）', () => {
  const { MHFOCUS, doc } = loadFocus();
  const b1 = makeFocusable(doc, 'button');
  const b2 = makeFocusable(doc, 'input');
  const opener = makeFocusable(doc, 'button');
  const container = {
    isConnected: true,
    hidden: false,
    style: {},
    contains(n) { return n === b1 || n === b2 || n === container; },
    querySelectorAll() { return [b1, b2]; },
    hasAttribute() { return true; },
    setAttribute() { },
  };
  doc.activeElement = opener;
  MHFOCUS.enter(container);
  assert.equal(doc.activeElement, b1, 'enter 聚焦第一个真实控件');
  MHFOCUS.leave(container);
  assert.equal(doc.activeElement, opener, 'leave 回焦触发按钮');
});
