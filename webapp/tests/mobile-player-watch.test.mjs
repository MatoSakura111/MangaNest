import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const mediaPath = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'media.js');
const mediaCssPath = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'css', '06-media.css');
const backStackPath = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'back-stack.js');

const mediaJs = fs.readFileSync(mediaPath, 'utf8');
const mediaCss = fs.readFileSync(mediaCssPath, 'utf8');
const backStackJs = fs.readFileSync(backStackPath, 'utf8');

/* ------------------------------------------------------------ 静态契约 */

test('media.js：收栏状态归一，私有 mh-pd-bars / setPdBars / 3600ms 定时器全部移除', () => {
  assert.equal(mediaJs.includes('mh-pd-bars'), false, 'media.js 不得再出现 mh-pd-bars');
  assert.equal(mediaJs.includes('setPdBars'), false, 'media.js 不得保留 setPdBars');
  assert.equal(mediaJs.includes('3600'), false, 'media.js 不得保留 3600ms 私有收栏定时器');
  assert.equal(mediaJs.includes('pdBarTimer'), false, 'media.js 不得再用 state.pdBarTimer');
  assert.equal(mediaJs.includes("addEventListener('keydown'"), false, 'media.js 不得新增 keydown 监听');
  assert.equal(/[^A-Za-z_]fetch\(/.test(mediaJs), false, 'media.js 不得出现裸 fetch(');
  assert.match(mediaJs, /\.showBars\b/, '手机亮栏必须走桌面 MHPLAYER.showBars');
  assert.match(mediaJs, /M\.sanitizeMobilePlayerHost\s*=/, '必须导出 sanitizeMobilePlayerHost');
  assert.match(mediaJs, /M\.bindPlayerDockMobile\s*=/, '必须导出 bindPlayerDockMobile');
});

test('media.js：行数 < 800', () => {
  const lines = mediaJs.split(/\r?\n/).length;
  assert.ok(lines < 800, 'media.js 行数必须 < 800，实际 ' + lines);
});

test('06-media.css：无 mh-pd-bars / .mh-strip-dot / !important / 禁用字符串 / 新增数字 z-index', () => {
  assert.equal(mediaCss.includes('mh-pd-bars'), false);
  assert.equal(mediaCss.includes('.mh-strip-dot'), false);
  assert.equal(mediaCss.includes('!important'), false);
  assert.equal(mediaCss.includes('background-color: transparent'), false);
  assert.equal(mediaCss.includes('scrollbar-width: thin'), false);
  assert.equal(mediaCss.includes('z-index: 98'), false);
  assert.equal(mediaCss.includes('z-index: 25'), false);
  assert.equal(mediaCss.includes('z-index: var(--z-player-panel)'), true);
  assert.equal(mediaCss.includes('z-index: var(--z-player-tip)'), true);
});

test('06-media.css：#pdMenu 底部 sheet 横竖屏统一，不再被 :not(.mh-landscape) 限制', () => {
  assert.equal(mediaCss.includes(':not(.mh-landscape) .pdock .pdmenu'), false);
  const base = mediaCss.match(/body\.mh-web\.mh-mobile \.pdock \.pdmenu\s*\{[^}]*\}/);
  assert.ok(base, '必须存在横竖屏通用的 .pdmenu 底部 sheet 基础规则');
  assert.match(base[0], /position: fixed;/);
  assert.match(base[0], /left: 0;/);
  assert.match(base[0], /right: 0;/);
  assert.match(base[0], /bottom: 0;/);
  assert.match(base[0], /max-width: 560px;/);
  assert.match(base[0], /border-radius: 22px 22px 0 0;/);
  assert.match(base[0], /background: var\(--m-drawer-bg\);/);
  assert.equal(/display\s*:/.test(base[0]), false, '基础规则不得写 display（否则会压掉 [hidden]）');
  assert.match(
    mediaCss,
    /body\.mh-web\.mh-mobile \.pdock\.menu-on \.pdmenu\s*\{[^}]*transform: translateY\(0\)/,
    '.menu-on 必须有横竖屏通用的展开规则',
  );
  assert.match(mediaCss, /body\.mh-web\.mh-mobile \.pdock \.pdmenu-resize\s*\{\s*display: none;/);
});

test('06-media.css：顶栏/底栏 icon-only 紧凑排布（.pdchip / .pdbtn / .pdtime）', () => {
  assert.match(mediaCss, /body\.mh-web\.mh-mobile \.pdock \.pdtop \.pdchip\s*\{[^}]*width: 40px;/);
  assert.match(mediaCss, /body\.mh-web\.mh-mobile \.pdock \.pdtop \.pdchip > span\s*\{[^}]*display: none;/);
  assert.match(mediaCss, /body\.mh-web\.mh-mobile \.pdock \.pdslot-tools \.pdchip\s*\{[^}]*width: 40px;/);
  assert.match(mediaCss, /body\.mh-web\.mh-mobile \.pdock \.pdrow \.pdbtn\s*\{[^}]*height: 44px;/);
  assert.match(mediaCss, /body\.mh-web\.mh-mobile \.pdock \.pdrow \.pdtime\s*\{[^}]*font-size: 11px;/);
  assert.equal(mediaCss.includes('body.mh-web.mh-mobile .pdock.bars-off.mh-pd-bars'), false);
  assert.match(mediaCss, /#osSwitchAsk\.osswitchask\s*\{[^}]*width: min\(340px, calc\(100% - 32px\)\);/);
});

/* ------------------------------------------------------------ 最小 VM：back-stack 返回栈 */

function loadBackStack() {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    MHBACK_HISTORY: function () { return {}; },
    document: {
      body: {
        getAttribute: function () { return 'lib'; },
        classList: { contains: function () { return false; } },
      },
      getElementById: function () { return null; },
      querySelector: function () { return null; },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(backStackJs, sandbox, { filename: 'back-stack.js' });
  return sandbox.MHWEB._m;
}

test('back-stack：播放器层优先于播放器本体（playerLayer → player）', () => {
  const M = loadBackStack();
  assert.equal(typeof M.resolveTopBackAction, 'function');
  assert.equal(M.resolveTopBackAction({ playerOpen: true, playerHasLayer: true }), 'playerLayer');
  assert.equal(M.resolveTopBackAction({ playerOpen: true, playerHasLayer: false }), 'player');
  assert.equal(M.resolveTopBackAction({ playerOpen: false, playerHasLayer: false }), '');
  assert.equal(M.resolveTopBackAction({ playerOpen: true, playerHasLayer: true, escPageOpen: true }), 'playerLayer');
  assert.equal(M.resolveTopBackAction({ playerOpen: true, escPageOpen: true }), 'escPage');
});

/* ------------------------------------------------------------ 最小 VM：media.js host 清理 */

function makeStyle(init) {
  const st = {
    _removed: [],
    removeProperty: function (k) {
      this._removed.push(k);
      if (k === 'transform') this.transform = '';
      if (k === 'padding-left') this.paddingLeft = '';
      if (k === 'opacity') this.opacity = '';
    },
  };
  return Object.assign(st, init || {});
}

function makeClassList(initial) {
  const set = new Set(initial || []);
  return {
    _set: set,
    contains: function (c) { return set.has(c); },
    remove: function (c) { set.delete(c); },
    add: function (c) { set.add(c); },
  };
}

function makeHost() {
  const inner = { style: makeStyle({ opacity: '0.2' }) };
  const box = {
    classList: makeClassList(['modalbox']),
    style: makeStyle({ transform: 'translate3d(-320px,0,0)', paddingLeft: '0px' }),
    children: [inner],
  };
  return {
    classList: makeClassList(['modal', 'anidetail', 'pd-split', 'pd-peek']),
    style: makeStyle({ paddingLeft: '34px' }),
    children: [box],
  };
}

function loadMedia(env) {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    MHPEEK: env.peek,
    document: env.document,
    MHWEB: {
      _m: {
        state: { pdSuppressClickUntil: 0 },
        isMobileNow: function () { return !!env.mobile; },
        fmtTime: function (s) { return String(s); },
        vibrateLight: function () {},
        ensureGrabHandle: function () {},
        attachSwipeDismiss: function () {},
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  Object.assign(sandbox.MHWEB, { playerSurface: env.playerSurface || null });
  Object.assign(sandbox, env.globals || {});
  vm.createContext(sandbox);
  vm.runInContext(mediaJs, sandbox, { filename: 'media.js' });
  return sandbox.MHWEB._m;
}

test('sanitizeMobilePlayerHost：手机清掉 .pd-peek 与 peek 拖拽内联样式，并包装 MHPEEK.attach', () => {
  const peekCalls = [];
  const peek = {
    attach: function (wrap) {
      peekCalls.push(wrap);
      return function unbind() {};
    },
  };
  const host = makeHost();
  const doc = {
    body: null,
    querySelectorAll: function (sel) { return sel === '.modal.pd-split' ? [host] : []; },
  };
  const M = loadMedia({ mobile: true, peek: peek, document: doc });
  assert.equal(typeof M.sanitizeMobilePlayerHost, 'function');

  const changed = M.sanitizeMobilePlayerHost();
  assert.ok(changed >= 4, '应清理 pd-peek / padding-left / transform / opacity，实际 ' + changed);
  assert.equal(host.classList.contains('pd-peek'), false);
  assert.equal(host.style.paddingLeft, '');
  assert.equal(host.children[0].style.transform, '');
  assert.equal(host.children[0].children[0].style.opacity, '');

  // 手机上 MHPEEK.attach 不应挂载桌面抽拉抽屉
  assert.equal(peek.attach(host), null);
  assert.equal(peekCalls.length, 0);

  // 幂等：再次清理不会重复套壳
  const wrapped = peek.attach;
  const changedAgain = M.sanitizeMobilePlayerHost();
  assert.equal(changedAgain, 0);
  assert.equal(peek.attach, wrapped);
  assert.equal(peek.__mhMobileWrapped, true);
});

test('sanitizeMobilePlayerHost：桌面端 MHPEEK.attach 原样透传、不改宿主类名', () => {
  const calls = [];
  const peek = {
    attach: function (wrap) {
      calls.push(wrap);
      return 'desktop-unbind';
    },
  };
  const host = makeHost();
  const doc = {
    body: null,
    querySelectorAll: function () { return [host]; },
  };
  const M = loadMedia({ mobile: false, peek: peek, document: doc });
  M.sanitizeMobilePlayerHost();
  assert.equal(peek.attach('wrap'), 'desktop-unbind');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], 'wrap');
  assert.equal(host.classList.contains('pd-peek'), true);
  assert.equal(host.style.paddingLeft, '34px');
});

test('MHPEEK 晚加载（新对象）后 sanitize 会再次包装', () => {
  const doc = { body: null, querySelectorAll: function () { return []; } };
  const sandboxPeek = { attach: function () { return 'late'; } };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: doc,
    MHWEB: {
      _m: {
        state: { pdSuppressClickUntil: 0 },
        isMobileNow: function () { return true; },
        fmtTime: function (s) { return String(s); },
        vibrateLight: function () {},
        ensureGrabHandle: function () {},
        attachSwipeDismiss: function () {},
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(mediaJs, sandbox, { filename: 'media.js' });
  const M = sandbox.MHWEB._m;
  // MHPEEK 尚未加载
  M.sanitizeMobilePlayerHost();
  assert.equal(sandbox.MHPEEK, undefined);
  // anime-peek.js 之后才执行
  sandbox.MHPEEK = sandboxPeek;
  M.sanitizeMobilePlayerHost();
  assert.equal(sandboxPeek.__mhMobileWrapped, true);
  assert.equal(sandboxPeek.attach({}), null);
});

/* ------------------------------------------------------------ 最小 VM：舞台手势被切后台/失焦中断 */

function makePdEl(tag) {
  const classes = new Set();
  const listeners = {};
  const el = {
    tag, id: '', children: [], parentNode: null, style: {}, innerHTML: '', textContent: '',
    classList: {
      contains: function (c) { return classes.has(c); },
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      toggle: function (c, on) { if (on) classes.add(c); else classes.delete(c); },
    },
    addEventListener: function (type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    emit: function (type, ev) { for (const fn of listeners[type] || []) fn(ev || {}); },
    appendChild: function (c) { this.children.push(c); c.parentNode = this; return c; },
    setAttribute: function () {},
    getBoundingClientRect: function () { return { left: 0, top: 0, width: 360, height: 200 }; },
    querySelector: function (sel) {
      const cls = sel.replace(/^\./, '');
      for (const c of this.children) if (c.classList.contains(cls)) return c;
      return null;
    },
  };
  Object.defineProperty(el, 'className', {
    get: function () { return Array.from(classes).join(' '); },
    set: function (v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(function (c) { classes.add(c); }); },
  });
  return el;
}

function makePdTarget() {
  const listeners = {};
  return {
    addEventListener: function (type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    emit: function (type) { for (const fn of listeners[type] || []) fn({ type: type }); },
  };
}

test('bindPlayerDockMobile：切后台/失焦必须结束 hold2x 并取消单击定时器', async () => {
  const doc = Object.assign(makePdTarget(), {
    hidden: false, body: makePdEl('body'), createElement: makePdEl, querySelectorAll: function () { return []; },
  });
  const win = makePdTarget();
  const cmds = [];
  const bars = [];
  const ps = {
    state: { pos: 10, duration: 100, paused: false, alive: true },
    cmd: function () { cmds.push(Array.from(arguments)); },
  };
  const dock = makePdEl('div');
  const stage = makePdEl('div');
  const dockQuery = dock.querySelector;
  dock.querySelector = function (sel) { return sel === '#pdStage' ? stage : dockQuery.call(this, sel); };
  const M = loadMedia({
    mobile: true,
    document: doc,
    playerSurface: ps,
    globals: {
      MHPLAYER: {
        showBars: function () { bars.push('show'); },
        hideBars: function () { bars.push('hide'); },
      },
      addEventListener: win.addEventListener,
    },
  });
  M.bindPlayerDockMobile(dock);
  const barsBefore = bars.length;
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const touch = { touches: [{ clientX: 200, clientY: 100 }] };

  // A. 长按进入 hold2x 后切后台：必须发 hold_end、隐藏 OSD
  stage.emit('touchstart', touch);
  await sleep(480);
  assert.ok(cmds.some(function (c) { return c[0] === 'hold_speed' && c[1] === 2; }), '应已进入 2 倍速');
  const osd = dock.querySelector('.mh-pd-osd');
  assert.ok(osd && osd.classList.contains('on'), 'hold2x 期间 OSD 常驻');
  doc.hidden = true;
  doc.emit('visibilitychange');
  assert.ok(cmds.some(function (c) { return c[0] === 'hold_end'; }), '切后台必须发出 hold_end 结束 2 倍速');
  assert.equal(osd.classList.contains('on'), false, '切后台必须隐藏 OSD');

  // B. 单击后 280ms 收/亮栏定时器挂起时失焦：必须取消，不得自动切换控制栏
  doc.hidden = false;
  stage.emit('touchstart', touch);
  stage.emit('touchend', { changedTouches: [{ clientX: 200, clientY: 100 }] });
  assert.ok(M.state.pdTapTimer, '单击后应挂起 280ms 收/亮栏定时器');
  win.emit('blur');
  assert.equal(M.state.pdTapTimer, 0, '失焦必须取消单击定时器');
  await sleep(320);
  assert.equal(bars.length, barsBefore, '失焦后不得自动切换控制栏');
});

test('bindPlayerDockMobile：控制条上抬手不得触发控制栏显隐', async () => {
  const doc = Object.assign(makePdTarget(), {
    hidden: false, body: makePdEl('body'), createElement: makePdEl, querySelectorAll: function () { return []; },
  });
  const win = makePdTarget();
  const bars = [];
  const cmds = [];
  const ps = {
    state: { pos: 10, duration: 100, paused: false, alive: true },
    cmd: function () { cmds.push(Array.from(arguments)); },
  };
  const dock = makePdEl('div');
  const stage = makePdEl('div');
  const dockQuery = dock.querySelector;
  dock.querySelector = function (sel) { return sel === '#pdStage' ? stage : dockQuery.call(this, sel); };
  const M = loadMedia({
    mobile: true,
    document: doc,
    playerSurface: ps,
    globals: {
      MHPLAYER: {
        showBars: function () { bars.push('show'); },
        hideBars: function () { bars.push('hide'); },
      },
      addEventListener: win.addEventListener,
    },
  });
  M.bindPlayerDockMobile(dock);
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const barsBefore = bars.length;

  // A. 舞台合法单击后立刻立刻在控制条按钮上按下再抬起：不得拿残留起点误判成双击
  const tapStage = function () {
    stage.emit('touchstart', { target: stage, touches: [{ clientX: 200, clientY: 100 }] });
    stage.emit('touchend', { target: stage, changedTouches: [{ clientX: 200, clientY: 100 }] });
  };
  const touchCtl = function () {
    stage.emit('touchstart', { target: ctl, touches: [{ clientX: 200, clientY: 100 }] });
    stage.emit('touchend', { target: ctl, changedTouches: [{ clientX: 200, clientY: 100 }] });
  };
  const ctl = makePdEl('button');
  ctl.classList.add('pdbtn');
  /* 仅本用例的控制条元素补 closest：桩元素默认没有该方法，touchOnControls 依赖它命中。 */
  ctl.closest = function (sel) {
    var self = this;
    return String(sel).split(',').some(function (c) { return self.classList.contains(c.trim().replace(/^\./, '')); }) ? self : null;
  };

  tapStage();
  assert.ok(M.state.pdTapTimer, '舞台单击应挂起 280ms 定时器');
  const cmdsBefore = cmds.length;
  touchCtl();
  assert.equal(cmds.length, cmdsBefore, '控制条上抬手不得被误判成双击暂停');
  assert.equal(M.state.pdLastTap, 0, '控制条上抬手不得记为舞台单击');
  assert.equal(M.state.pdTapTimer, 0, '控制条上抬手不得留下单击定时器');
  await sleep(320);
  assert.equal(bars.length, barsBefore, 'A 段后控制栏次数不变');

  // B. 舞台单击的 280ms 定时器已自然触发后（仍在 400ms 单击窗内）在控制条上抬手：不得再判一次单击
  tapStage();
  await sleep(300);
  const barsSettled = bars.length;
  touchCtl();
  assert.equal(M.state.pdLastTap, 0, '控制条上抬手不得记为舞台单击');
  assert.equal(M.state.pdTapTimer, 0, '控制条上抬手不得留下单击定时器');
  await sleep(320);
  assert.equal(bars.length, barsSettled, '控制条上抬手不得触发控制栏显隐');
});

/* ------------------------------------------------------------ 最小 VM：阅读器控制条自动隐藏重排 */

function makeFakeTimers() {
  let seq = 0;
  const queue = new Map();
  return {
    setTimeout: function (fn) { const id = ++seq; queue.set(id, fn); return id; },
    clearTimeout: function (id) { queue.delete(id); },
    pending: function () { return queue.size; },
    advance: function () {
      const due = Array.from(queue.entries());
      queue.clear();
      for (const entry of due) entry[1]();
    },
  };
}

function makeReaderLayer() {
  const classes = new Set();
  return {
    id: 'readerLayer',
    style: { display: 'flex' },
    classList: {
      contains: function (c) { return classes.has(c); },
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      toggle: function (c, on) { if (on) classes.add(c); else classes.delete(c); },
    },
    addEventListener: function () {},
    getBoundingClientRect: function () { return { left: 0, top: 0, width: 360, height: 640 }; },
  };
}

test('setReaderChrome：抽屉开着时控制条不收，关掉抽屉后仍会自动隐藏', () => {
  const timers = makeFakeTimers();
  const layer = makeReaderLayer();
  const menu = { hidden: false };
  const doc = {
    body: { classList: { toggle: function () {} } },
    getElementById: function (id) {
      if (id === 'readerLayer') return layer;
      if (id === 'readerMenu') return menu;
      return null;
    },
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    createElement: makePdEl,
  };
  /* setReaderChrome 未导出，但其唯一入口 M.syncReaderState 在阅读器打开时会以 2400ms 调用它。 */
  const M = loadMedia({
    mobile: true,
    document: doc,
    globals: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
  });
  M.syncReaderState();
  assert.equal(layer.classList.contains('mh-chrome-on'), true, '打开阅读器应亮控制条');
  assert.equal(timers.pending(), 1, '应挂起 2400ms 收栏定时器');

  timers.advance();
  assert.equal(layer.classList.contains('mh-chrome-on'), true, '菜单抽屉开着不得收控制条');
  assert.equal(timers.pending(), 1, '跳过一次后必须重排定时器，不得永久常驻');

  menu.hidden = true;
  timers.advance();
  assert.equal(layer.classList.contains('mh-chrome-on'), false, '抽屉关掉后控制条应自动隐藏');
  assert.equal(timers.pending(), 0, '收栏后不应留下定时器');
});
