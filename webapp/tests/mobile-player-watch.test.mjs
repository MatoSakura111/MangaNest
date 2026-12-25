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
