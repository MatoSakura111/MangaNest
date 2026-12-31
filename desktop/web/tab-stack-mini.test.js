'use strict';
/* 标签页栈隔离（PAGES/MHESC 按当前标签归属）与切标签小窗（tab-stack mini）回归。
   1/2 用 vm 加载真实 overlay.js / core/base.js，3/4 静态契约，5 用 vm 驱动真实 player-dock.js。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* ---------------- 1) PAGES 标签归属与跨标签隐藏 ---------------- */
function makePage(classes) {
  const set = new Set(String(classes || '').split(/\s+/).filter(Boolean));
  const attrs = Object.create(null);
  return {
    nodeType: 1,
    hidden: false,
    isConnected: true,
    __pgObs: null,
    classList: {
      add(...cs) { cs.forEach((c) => set.add(c)); },
      remove(...cs) { cs.forEach((c) => set.delete(c)); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c);
          return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
      toString() { return Array.from(set).join(' '); },
    },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n); },
    setAttribute(n, v) { attrs[n] = String(v); },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null; },
  };
}

test('1) PAGES: page 按 data-mh-tab 归属当前标签，跨标签页 page-under，pd-split 页 layered 不隐藏', () => {
  const pages = [];
  let bodyObserverCb = null;
  let bodyClassName = new Set();
  const body = {
    dataset: { tab: 'anime' },
    classList: {
      toggle(c, force) {
        if (force === undefined) {
          if (bodyClassName.has(c)) { bodyClassName.delete(c); return false; }
          bodyClassName.add(c);
          return true;
        }
        if (force) bodyClassName.add(c); else bodyClassName.delete(c);
        return !!force;
      },
      contains(c) { return bodyClassName.has(c); },
    },
  };
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe(target) {
      if (target === body) bodyObserverCb = this.cb;
    }
    disconnect() {}
  }
  const sandbox = {
    console, Object, Array, String, Number, Math, Date, JSON, Set, Promise,
    MutationObserver: FakeMutationObserver,
    setTimeout() { return 0; },
    clearTimeout() {},
    document: {
      readyState: 'complete',
      body,
      addEventListener() {},
      querySelectorAll(sel) {
        if (sel !== '.modal.page') return [];
        return pages.filter((p) => p.classList.contains('modal') && p.classList.contains('page'));
      },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('overlay.js'), sandbox);
  const PAGES = sandbox.PAGES;
  assert.equal(typeof PAGES.rescan, 'function', 'overlay.js 应导出 PAGES.rescan');
  assert.equal(typeof bodyObserverCb, 'function', 'watch() 应在 body 上挂 MutationObserver');

  function appendPage(node) {
    pages.push(node);
    bodyObserverCb([{ addedNodes: [node], removedNodes: [] }]);
  }

  /* anime 标签下打开 pageA */
  const pageA = makePage('modal page');
  appendPage(pageA);
  PAGES.rescan();
  assert.equal(pageA.getAttribute('data-mh-tab'), 'anime', 'pageA 应归属 anime');
  assert.equal(pageA.classList.contains('page-top'), true, 'pageA 应为 page-top');
  assert.equal(pageA.classList.contains('page-under'), false, 'pageA 不应 page-under');
  assert.equal(body.classList.contains('has-page'), true, 'body.has-page 应为 true');

  /* 切到 lib，打开 pageB */
  body.dataset.tab = 'lib';
  const pageB = makePage('modal page');
  appendPage(pageB);
  PAGES.rescan();
  assert.equal(pageB.getAttribute('data-mh-tab'), 'lib', 'pageB 应归属 lib');
  assert.equal(pageA.classList.contains('page-under'), true, '跨标签的 pageA 应被隐藏 (page-under)');
  assert.equal(pageA.classList.contains('page-top'), false, 'pageA 不应 page-top');
  assert.equal(pageB.classList.contains('page-top'), true, 'pageB 应为 page-top');
  assert.equal(pageB.classList.contains('page-under'), false, 'pageB 不应 page-under');
  assert.equal(body.classList.contains('has-page'), true, 'body.has-page 应为 true');

  /* 切回 anime */
  body.dataset.tab = 'anime';
  PAGES.rescan();
  assert.equal(pageA.classList.contains('page-top'), true, '回到 anime 后 pageA 应 page-top');
  assert.equal(pageA.classList.contains('page-under'), false, '回到 anime 后 pageA 不应 page-under');
  assert.equal(pageB.classList.contains('page-under'), true, 'pageB 应被隐藏 (page-under)');

  /* 当前标签有 pd-split 页面：layered 不计 page-under 且 has-page true */
  body.dataset.tab = 'lib';
  pageA.hidden = true;
  pageB.hidden = true;
  const pageC = makePage('modal page pd-split');
  appendPage(pageC);
  PAGES.rescan();
  assert.equal(pageC.getAttribute('data-mh-tab'), 'lib', 'pageC 应归属 lib');
  assert.equal(pageC.classList.contains('pd-split'), true, 'pageC 应有 pd-split');
  assert.equal(pageC.classList.contains('page-under'), false, 'pd-split layered 页不应 page-under');
  assert.equal(pageC.classList.contains('page-top'), false, 'pd-split 页不参与栈顶');
  assert.equal(body.classList.contains('has-page'), true, '仅 layered 页时 body.has-page 仍应为 true');
});

/* ---------------- 2) MHESC 按当前标签隔离 ---------------- */
function loadMhEsc() {
  const base = read('core/base.js');
  const start = base.indexOf('window.MHESC = (function () {');
  assert.ok(start >= 0, 'core/base.js 应包含 window.MHESC IIFE');
  const end = base.indexOf('var _shortcutEscPop', start);
  assert.ok(end > start, '应能定位 MHESC IIFE 末尾');
  const code = base.slice(start, end);
  assert.ok(/\}\)\(\);\s*$/.test(code), '截取必须完整结束在 })();');

  const listeners = [];
  const body = { dataset: { tab: 'anime' } };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    document: { body, getElementById() { return null; }, addEventListener() {} },
    MHMOTION: { hide() {}, hideMenu() {} },
    addEventListener(type, fn, capture) { listeners.push({ type, fn, capture }); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, listeners, body, MHESC: sandbox.window.MHESC };
}

function fireEscape(listeners) {
  const ev = {
    key: 'Escape',
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  };
  for (const l of listeners) if (l.type === 'keydown') l.fn(ev);
  return ev;
}

test('2) MHESC: Esc 只触发当前标签栈顶，切标签后互不串层', () => {
  const { listeners, body, MHESC } = loadMhEsc();
  const log = [];
  let popAnime, popLib;
  popAnime = MHESC.push(() => { log.push('anime'); popAnime(); }, { page: true });
  body.dataset.tab = 'lib';
  popLib = MHESC.push(() => { log.push('lib'); popLib(); }, { page: true });
  assert.equal(MHESC.size(), 2, '两个标签各压一层');

  fireEscape(listeners);
  assert.deepEqual(log, ['lib'], 'lib 标签下 Esc 只调 fnLib，不调 fnAnime');
  assert.equal(MHESC.size(), 1, 'fnLib pop 后栈剩 1 层');

  body.dataset.tab = 'anime';
  fireEscape(listeners);
  assert.deepEqual(log, ['lib', 'anime'], '切回 anime 后 Esc 调 fnAnime');
  assert.equal(MHESC.size(), 0, 'fnAnime pop 后栈空');
});

/* ---------------- 3) 左页卡片头静态契约 ---------------- */
test('3) 卡片头契约：无页内返回/关闭键、保留收起展开键、关闭与撤回走统一栈', () => {
  const card = read('detail/card.js');
  assert.ok(!card.includes('data-a="detback"'), 'card.js 不应再含 data-a="detback"');
  assert.ok(!card.includes('返回（Esc）'), 'card.js 不应再含 返回（Esc）');
  assert.ok(!card.includes('data-a="close"'), 'card.js 不再保留页内关闭 ×');
  assert.ok(card.includes('data-a="peektog"'), 'card.js 应有收起/展开键 data-a="peektog"');
  const iconBox = { window: {}, document: { readyState: 'loading', addEventListener() {} } };
  vm.runInNewContext(read('icons.js'), iconBox);
  const peekIconHtml = vm.runInContext('ICON.peekTogHtml', iconBox);
  assert.ok(card.includes('ICON.peekTogHtml') && peekIconHtml.includes('stroke-width="1.75"'), 'card/tagpick 收起展开键引用 1.75 描边图标且图标输出含 1.75');
  assert.ok(!card.includes('pd-cardoff'), 'card.js 不应依赖 pd-cardoff');

  const tagpick = read('detail/tagpick.js');
  assert.ok(!tagpick.includes('data-a="tagback"'), 'tagpick.js 不应再含 data-a="tagback"');
  assert.ok(!tagpick.includes('返回（Esc）'), 'tagpick.js 不应再含 返回（Esc）');
  assert.ok(!tagpick.includes('tagclose'), 'tagpick.js 不应含 tagclose');
  assert.ok(!tagpick.includes('shutAll'), 'tagpick.js 不应含 shutAll');
  assert.ok(!tagpick.includes('data-a="close"'), 'tagpick.js 不再保留页内关闭 ×');
  assert.ok(tagpick.includes('data-a="peektog"'), 'tagpick.js 应有收起/展开键 data-a="peektog"');
  assert.ok(tagpick.includes('MHUNDO.push'), 'tagpick.js 关闭应调用 MHUNDO.push');

  const finder = read('anime-finder.js');
  assert.ok(!finder.includes('data-a="backhome"'), 'anime-finder.js 不应再含 data-a="backhome"');
  assert.ok(!finder.includes('af-backhome'), 'anime-finder.js 不应含 af-backhome');
  assert.ok(!finder.includes('afmhead'), 'anime-finder.js 不应含 afmhead');
  assert.ok(!finder.includes('afheads'), 'anime-finder.js 不应含 afheads');
  assert.ok(!finder.includes('af-exit'), 'anime-finder.js 不应含 af-exit');
  assert.ok(!finder.includes('data-a="close"'), 'anime-finder.js 不再保留页内关闭 ×');
  assert.ok(finder.includes('data-a="peektog"'), 'anime-finder.js 应有收起/展开键 data-a="peektog"');
  assert.ok(finder.includes('MHUNDO.push'), 'anime-finder.js 关闭应调用 MHUNDO.push');
  assert.ok(/escPush\s*\(\s*onBack\s*,\s*\{\s*page:\s*true/.test(finder), '搜索页 onBack 以 MHESC page 条目入栈');

  const detail = read('anime-detail.js');
  assert.ok(detail.includes('MHUNDO.push'), 'anime-detail.js 关闭应调用 MHUNDO.push');
  assert.ok(!detail.includes('pd-cardoff'), 'anime-detail.js 不应依赖 pd-cardoff');
  assert.ok(!detail.includes('detback'), 'anime-detail.js 不应再绑定 detback');

  const peek = read('anime-peek.js');
  assert.ok(!peek.includes('pd-cardoff'), 'anime-peek.js 不应依赖 pd-cardoff');
  assert.ok(peek.includes('watchLayout'), 'anime-peek.js 切换收起应同步 watchLayout');
  assert.ok(peek.includes('defaultPeek'), 'anime-peek.js 应导出 defaultPeek 供新进入详情读取');
  assert.ok(peek.includes('/api/config'), 'anime-peek.js 用户切换应收写 pdPeekDefault 配置');
  assert.ok(!detail.includes('peek: false'), 'anime-detail.js 不得固定 peek:false 强制展开左页');
  assert.ok(detail.includes('var keepPeek ='), 'anime-detail.js 从标签进入停靠应继承当前左页展开态，不自动收回');
  const miniSrc = read('player/mini.js');
  assert.ok(miniSrc.includes('mh-pd-peek'), 'player/mini.js 应同步 peektog 改变的默认态到 S.pdPeekDefault');
});

/* ---------------- 4) 小窗契约静态/真函数 ---------------- */
test('4) 小窗契约：独立小窗页 + player-dock/mini/stage/paint/CSS/index/player-settings/tokens 对齐', () => {
  const dock = read('player-dock.js');
  for (const sym of ['onTabLeave', 'onTabEnter', 'restoreMini', 'MHPD_MINI']) {
    assert.ok(dock.includes(sym), 'player-dock.js 应含 ' + sym);
  }
  assert.ok(/'pd-open',\s*'pd-full',\s*'pd-bars-off',\s*'pd-vid'/.test(dock),
    'close() 应清理 body 的 pd-open/pd-full/pd-bars-off/pd-vid');
  assert.ok(!dock.includes("'pd-mini'"), 'player-dock.js 不再引用 body.pd-mini');
  assert.ok(!dock.includes("$('pdMini')"), 'close() 不再操作 #pdMini DOM');
  assert.ok(dock.includes('C.syncMiniHost()'), 'close() 小窗态应先走 C.syncMiniHost() 串行队列再 detach');

  const mini = read('player/mini.js');
  for (const sym of ['shrinkToMini', 'finishRestoreMini', 'restoreMiniToTab', 'onMiniCfgEvt',
    'syncMiniVisible', 'syncMiniHost', '__mhMiniAction', 'mh_player_mini_enter', 'mh_player_mini_leave',
    'mh_player_mini_visible']) {
    assert.ok(mini.includes(sym), 'player/mini.js 应含 ' + sym);
  }
  assert.ok(mini.includes("$('pdMiniSw')"), 'player/mini.js 应读写 $(\'pdMiniSw\')');
  assert.ok(mini.includes('mh-pd-mini'), 'player/mini.js 应处理/派发 mh-pd-mini 事件');
  for (const old of ['ensureMiniHost', 'placeMini', 'clampMini', 'miniSavedPos', 'pdMiniPlay', 'pdMiniGrip', 'pdMiniRs']) {
    assert.ok(!mini.includes(old), 'player/mini.js 不应再含旧 DOM 小窗实现：' + old);
  }

  const miniPage = read('mini-page.js');
  for (const id of ['pdMiniGrip', 'pdMiniPlay', 'pdMiniAuto', 'pdMiniRestore', 'pdMiniClose', 'pdMiniRs']) {
    assert.ok(miniPage.includes(id), 'mini-page.js 应绑定 #' + id);
  }
  assert.ok(miniPage.includes("classList.contains('miniwin')"), 'mini-page.js 开头守卫 body.miniwin');
  for (const call of ['mh_player_mini_cmd', 'mh_player_mini_drag', 'mh_player_mini_resize', 'mh_player_state']) {
    assert.ok(miniPage.includes(call), 'mini-page.js 应调用宿主 ' + call);
  }
  assert.ok(!miniPage.includes('/api/config') && !miniPage.includes('XMLHttpRequest'), 'mini-page.js 不再私读 /api/config');
  assert.ok(!miniPage.includes('window.onkeydown'), 'mini-page.js 删掉 window.onkeydown');
  assert.ok(miniPage.includes('Escape') && miniPage.includes('projectResize'), '小窗 Esc 走意图转发、缩放有纯投影函数');

  const miniHtml = read('mini.html');
  assert.ok(miniHtml.includes('<body class="miniwin">'), 'mini.html body 应带 miniwin 类');
  assert.ok(miniHtml.includes('href="/css/05g-mini.css"'), 'mini.html 应引 05g-mini.css');
  assert.ok(miniHtml.includes('src="/__mh_shim.js"'), 'mini.html 应引 /__mh_shim.js');
  assert.ok(miniHtml.includes('src="/mini-page.js"'), 'mini.html 应引 /mini-page.js');
  for (const id of ['pdMini', 'pdMiniGrip', 'pdMiniStage', 'pdMiniPlay', 'pdMiniAuto', 'pdMiniRestore', 'pdMiniClose', 'pdMiniRs']) {
    assert.ok(miniHtml.includes('id="' + id + '"'), 'mini.html 应有 id="' + id + '"');
  }

  const stage = read('player/stage.js');
  assert.ok(/classList\.toggle\('pd-vid'/.test(stage), 'stage.js syncLayer 应切 pd-vid');
  assert.ok(!/classList\.toggle\('pd-mini'/.test(stage), 'stage.js syncLayer 不再切 pd-mini');
  assert.ok(/if \(S\.mini\) return false;/.test(stage), 'stage.js layoutOnce 在 mini 态直接返回 false');
  assert.ok(/S\.open && !S\.full && !S\.mini/.test(stage), 'stage.js syncHole 条件应排除 S.mini');
  const full = stage.slice(stage.indexOf('function setFull('));
  assert.ok(full.includes('if (S.mini)'), 'stage.js setFull 应处理 S.mini');
  assert.ok(full.includes('restoreMini'), 'stage.js setFull 在 mini 态应调 restoreMini');

  const paint = read('player/paint.js');
  assert.ok(!paint.includes("$('pdMiniPlay')"), 'paint.js 不再同步主页面 pdMiniPlay（小窗页自己轮询）');
  assert.ok(paint.includes('ICON.play') && paint.includes('ICON.pause'), 'paint.js 仍切主播放器播放/暂停图标');

  const css12 = read('css/12-player-dock.css');
  assert.ok(!css12.includes('body.pd-mini'), '12-player-dock.css 应删除 body.pd-mini 规则');
  assert.ok(!css12.includes('.pdmini'), '12-player-dock.css 应删除 .pdmini 规则（迁入 05g-mini.css）');

  const css05g = read('css/05g-mini.css');
  assert.ok(/body\.miniwin \.pdmini\{[^}]*width:100vw;height:100vh/.test(css05g), '05g-mini.css .pdmini 应铺满视口');
  assert.ok(/body\.miniwin \.pdmini\{[^}]*box-shadow:inset 0 0 0 1px rgba\(255,255,255,\.24\)/.test(css05g),
    '05g-mini.css .pdmini 只保留 inset 描边，无外阴影');
  assert.ok(/body\.miniwin \.pdmini-grip\{[^}]*cursor:move/.test(css05g), '05g-mini.css 应含拖动手柄样式');
  assert.ok(/body\.miniwin \.pdmini-btn\.on\{/.test(css05g), '05g-mini.css 应含小窗开关 on 态');
  assert.ok(/body\.miniwin \.pdmini-rs\{[^}]*cursor:nwse-resize/.test(css05g), '05g-mini.css 应含右下缩放热区');
  assert.ok(!/(^|\n)\s*\.pdmini/.test(css05g), '05g-mini.css 所有 .pdmini 规则必须带 body.miniwin 作用域');
  assert.ok(!/body\.pd-mini/.test(css05g), '05g-mini.css 不应再含 body.pd-mini');

  const styleEntry = read('style.css');
  assert.equal((styleEntry.match(/@import "css\/05g-mini\.css";/g) || []).length, 1,
    'style.css 应导入 05g-mini.css 一次');

  const css12b = read('css/12b-player-menu.css');
  assert.ok(css12b.includes('.pd-vid [data-pagebar]{display:none}'), '12b 应含 .pd-vid [data-pagebar]{display:none}');
  assert.ok(!/\.pd-open\s+\[data-pagebar\]/.test(css12b), '12b 不应再有 .pd-open [data-pagebar]');

  const index = read('index.html');
  assert.ok(index.includes('id="pdMiniSw"'), 'index.html 应有 id="pdMiniSw" 复选框');
  assert.ok(!index.includes('id="pdMini"'), 'index.html 不得静态出现 id="pdMini"（小窗页独立在 mini.html）');
  assert.ok(index.includes('/player/mini.js'), 'index.html 应登记 /player/mini.js');
  assert.equal(index.split('src="/mini-page.js"').length - 1, 0, 'index.html 不再加载小窗脚本（只由 mini.html 加载）');
  assert.equal(miniHtml.split('src="/mini-page.js"').length - 1, 1, 'mini.html 登记 mini-page.js 一次');

  const ps = read('player-settings.js');
  assert.ok(ps.includes("getElementById('pdMiniSw')"), 'player-settings.js 应含 getElementById(\'pdMiniSw\')');
  assert.ok(ps.includes('pdMini'), 'player-settings.js 应含 pdMini 配置键');
  assert.ok(ps.includes('mh-pd-mini'), 'player-settings.js 应含 mh-pd-mini 事件');

  const tokens = read('css/05e-tokens-root.css');
  assert.ok(/--z-player-mini\s*:\s*10065\s*;/.test(tokens), '05e-tokens-root.css 应有 --z-player-mini: 10065;');
});

/* ---------------- 5) player-dock.js 真函数：onTabLeave/onTabEnter 切小窗 ---------------- */
function fakeNode(classes, tag) {
  const set = new Set(String(classes || '').split(/\s+/).filter(Boolean));
  const node = {
    tagName: tag || 'DIV',
    id: '',
    nodeType: 1,
    hidden: false,
    style: {},
    children: [],
    parentNode: null,
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); },
    classList: {
      add(...cs) { cs.forEach((c) => set.add(c)); },
      remove(...cs) { cs.forEach((c) => set.delete(c)); },
      contains(c) { return set.has(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c);
          return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
    },
    appendChild(child) {
      if (child && child.parentNode && child.parentNode !== node) child.parentNode.removeChild(child);
      node.children.push(child);
      if (child) child.parentNode = node;
      return child;
    },
    removeChild(child) {
      const i = node.children.indexOf(child);
      if (i >= 0) node.children.splice(i, 1);
      if (child && child.parentNode === node) child.parentNode = null;
      return child;
    },
    contains(other) { return other === node || node.children.indexOf(other) >= 0; },
    setAttribute(k, v) { node['attr_' + k] = v; },
    getAttribute(k) { return node['attr_' + k] === undefined ? null : node['attr_' + k]; },
    addEventListener() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
  };
  return node;
}

function matchSelector(sel, nodes) {
  const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const n of nodes) {
    for (const p of parts) {
      const cls = p.split('.').filter(Boolean);
      if (cls.length && cls.every((c) => n.classList.contains(c))) { out.push(n); break; }
    }
  }
  return out;
}

test('5) player-dock.js 真函数：onTabLeave 缩成小窗(isMini)，onTabEnter 回原标签还原', async () => {
  const docNodes = [];
  const byId = new Map();
  const created = [];
  const body = fakeNode('', 'BODY');
  const document = {
    body,
    getElementById(id) { return byId.get(id) || created.find((n) => n.id === id) || null; },
    querySelector(sel) { const m = matchSelector(sel, docNodes); return m.length ? m[0] : null; },
    querySelectorAll(sel) { return matchSelector(sel, docNodes).slice(); },
    contains(el) { return el === body || docNodes.indexOf(el) >= 0; },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    createElement(tag) {
      const el = fakeNode('', String(tag || 'DIV').toUpperCase());
      created.push(el);
      const origDesc = Object.getOwnPropertyDescriptor(el, 'innerHTML');
      Object.defineProperty(el, 'innerHTML', {
        get() { return origDesc.get.call(el); },
        set(v) {
          origDesc.set.call(el, v);
          const re = /id="([^"]+)"/g;
          let m;
          while ((m = re.exec(String(v)))) {
            if (!byId.has(m[1])) byId.set(m[1], fakeNode(''));
          }
        },
      });
      return el;
    },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    setTimeout() { return 0; }, clearTimeout() {},
    setInterval() { return 0; }, clearInterval() {},
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    CustomEvent: function CustomEvent(name, init) { this.type = name; this.detail = init && init.detail; },
    document,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    innerWidth: 1280, innerHeight: 720,
    manganest: { api: {} },
    PAGES: { rescan() {} },
  };
  sandbox.window = sandbox;
  sandbox.matchMedia = () => ({ matches: false });
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.MHCFG = { get: () => Promise.resolve({ config: { pdMini: true } }) };
  vm.createContext(sandbox);
  /* Z10：从 core/base.js 源码注入生产 mhVisibleEvery；沙箱 setInterval 仍是 mock 桩。 */
  const baseSrc = read('core/base.js');
  vm.runInContext(baseSrc.slice(baseSrc.indexOf('function mhVisibleEvery(')), sandbox,
    { filename: 'core/base.js#mhVisibleEvery' });

  /* 真实 releaseDock/dom-bind 接口 */
  vm.runInContext(read('player/dom-bind.js'), sandbox);
  const realDom = vm.runInContext(
    'window.MHPD_DOM({ S: {}, ICON: {}, $: function () { return null; }, A: null, ANIM_MS: 0, VOL_SCALE: 2, DOTS: "" })',
    sandbox
  );

  const src = read('player-dock.js');
  const noopNames = new Set();
  const re = /C\.([A-Za-z_$][\w$]*)/g;
  let mm;
  while ((mm = re.exec(src))) noopNames.add(mm[1]);
  const keepOwn = new Set(['S', 'ICON', '$', 'A', 'ANIM_MS', 'BARS_MS', 'EDGE_TOP', 'EDGE_BOT',
    'EDGE_DWELL', 'DOTS', 'VOL_SCALE', 'ensure', 'close', 'floatIn', 'SRC',
    'host', 'mount', 'paintUnder', 'clearUnder', 'releaseDock', 'setQueue',
    'getJSON', 'postJSON', 'syncLayer']);
  noopNames.forEach((n) => { if (keepOwn.has(n)) noopNames.delete(n); });
  const makeNoops = () => {
    const o = {};
    noopNames.forEach((n) => { o[n] = function () {}; });
    o.maybePromptEnhanceOnce = () => Promise.resolve(true);
    o.getJSON = () => Promise.resolve({ config: { pdMini: true } });
    o.postJSON = () => Promise.resolve({ ok: true });
    o.syncLayer = function () {
      const mini = !!(C.S.open && C.S.mini);
      document.body.classList.toggle('pd-vid', !!(C.S.open && !mini));
    };
    return o;
  };
  const C = {};
  const root = fakeNode('pdock');
  const state = { mountHost: null };
  const hostCalls = [];
  const hostStub = (name, arg) => {
    hostCalls.push(arg === undefined ? [name] : [name, arg]);
    return Promise.resolve({ ok: true });
  };
  function mountStub() {
    const S = C.S;
    S.root = root;
    S.wrap = state.mountHost;
    S.hostKind = 'detail';
    if (state.mountHost) {
      state.mountHost.classList.add('pd-split');
      state.mountHost.appendChild(root);
    }
  }
  sandbox.window.MHPD_DOM = (ctx) => {
    C.S = ctx.S;
    C.ICON = ctx.ICON;
    C.$ = ctx.$;
    return Object.assign({}, makeNoops(), {
      host: hostStub,
      mount: mountStub,
      releaseDock: realDom.releaseDock,
      paintUnder: realDom.paintUnder,
      clearUnder: realDom.clearUnder,
    });
  };
  const noopFactory = () => Object.assign({}, makeNoops());
  ['MHPD_STAGE', 'MHPD_MENU_UI', 'MHPD_PAINT', 'MHPD_ENH_PROMPT', 'MHPD_ENH', 'MHPD_CHAPTERS',
    'MHPD_DANMAKU_UI', 'MHPD_LOOK', 'MHPD_KEYS', 'MHPD_CTX'].forEach((k) => {
    sandbox.window[k] = noopFactory;
  });
  sandbox.window.MHPD_ONSRC = () => ({
    setOnsrc() {}, setSrcPending() {}, watchFail() {}, clearFail() {}, paintSrcChip() {},
  });
  /* 小窗实现已拆到 player/mini.js：加载真实模块（MHPD_MINI），不再用空桩 */
  vm.runInContext(read('player/mini.js'), sandbox);

  vm.runInContext(src, sandbox);
  const MHPLAYER = sandbox.window.MHPLAYER;
  assert.ok(MHPLAYER, 'player-dock.js 必须导出 window.MHPLAYER');
  assert.equal(typeof MHPLAYER.onTabLeave, 'function');
  assert.equal(typeof MHPLAYER.onTabEnter, 'function');

  const firstHost = fakeNode('modal anidetail dl-c');
  docNodes.push(firstHost);
  state.mountHost = firstHost;
  const p = MHPLAYER.ensure();
  if (p && typeof p.catch === 'function') p.catch(() => {});
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(MHPLAYER.isOpen(), true, 'ensure() 应已打开播放器');
  assert.equal(MHPLAYER.isMini(), false, '默认不是小窗');

  hostCalls.length = 0;
  MHPLAYER.onTabLeave('anime', 'lib');
  assert.equal(MHPLAYER.isMini(), true, '切标签离开 anime 应缩成小窗');
  assert.equal(C.S.mini, true, 'S.mini 应为 true');
  assert.equal(C.S.miniTab, 'anime', 'S.miniTab 应记录离开的标签');
  await new Promise((r) => setImmediate(r));
  assert.ok(hostCalls.some((c) => c[0] === 'mh_player_mini_enter' && c[1] && c[1].w === 320 && c[1].h === 180),
    '缩成小窗应调宿主 mh_player_mini_enter(320×180)');
  assert.equal(body.classList.contains('pd-mini'), false, '主窗不再切 body.pd-mini');
  assert.equal(body.classList.contains('pd-vid'), false, '小窗态不应有 body.pd-vid');
  assert.equal(document.getElementById('pdMini'), null, '主页面不再创建 #pdMini DOM');
  assert.equal(root.parentNode, firstHost, 'S.root 留在宿主弹层里，不搬进小窗');

  MHPLAYER.onTabEnter('lib');
  assert.equal(MHPLAYER.isMini(), true, '进入其它标签不应还原小窗');
  hostCalls.length = 0;
  MHPLAYER.onTabEnter('anime');
  assert.equal(MHPLAYER.isMini(), false, '回到原标签 anime 应还原');
  assert.equal(C.S.mini, false, 'S.mini 应为 false');
  await new Promise((r) => setImmediate(r));
  assert.ok(hostCalls.some((c) => c[0] === 'mh_player_mini_leave'), '还原应调宿主 mh_player_mini_leave');
  assert.equal(body.classList.contains('pd-mini'), false, '还原后 body 不应有 pd-mini');
  assert.equal(body.classList.contains('pd-vid'), true, '还原后应恢复 body.pd-vid');
});

/* ---------------- 6) 停靠播放器详情 → 源搜索页：画面收小窗 + finder 不透明盖住，返回时收回 ----------------
   用 vm 跑真实 anime-finder.js（含 MHANIFINDER_PIP），player 用行为替身，验证 openFinder / close 的接线。 */
function makeFinderSandbox(playerOn, opts) {
  const dockedInFinder = !!(opts && opts.dockedInFinder);
  function makeEl(tag) {
    const set = new Set();
    const children = [];
    const el = {
      tagName: tag || 'DIV', className: '', innerHTML: '', hidden: false, value: '',
      style: {}, dataset: {}, children, parentNode: null, isConnected: true, firstChild: null,
      onclick: null, _set: set,
      classList: {
        add(...c) { c.forEach((x) => set.add(x)); },
        remove(...c) { c.forEach((x) => set.delete(x)); },
        contains(c) { return set.has(c); },
        toggle(c, f) {
          if (f === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
          if (f) set.add(c); else set.delete(c); return !!f;
        },
      },
      setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
      appendChild(c) { children.push(c); if (c) c.parentNode = el; return c; },
      insertBefore(c) { children.unshift(c); if (c) c.parentNode = el; return c; },
      removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); if (c) c.parentNode = null; return c; },
      querySelector() { return makeEl('DIV'); },
      querySelectorAll() { return []; },
      closest() { return null; }, focus() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
      contains(o) { return o === el; },
    };
    return el;
  }

  const body = makeEl('BODY');
  const detail = makeEl('DIV');
  detail.classList.add('modal', 'anidetail', 'dl-c', 'pd-split');
  body.appendChild(detail);

  const document = {
    body,
    createElement: (t) => makeEl(t),
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; },
    /* PIP.enter 查停靠 host；close 查下方详情（dockedInFinder 时返回 detail）。 */
    querySelectorAll(sel) {
      if (/pd-split/.test(sel)) return [detail];
      if (dockedInFinder && /anidetail/.test(sel)) return [detail];
      return [];
    },
    contains(el) { return el === body || el === detail; },
  };

  const calls = { shrink: [], restore: 0, mini: false, dockTo: [], cardClosed: 0, closeN: 0, escEntries: [] };
  const MHPLAYER = {
    isOpen: () => playerOn,
    isDockedIn: (el) => dockedInFinder ? (!!el && String(el.className || '').includes('anifinder')) : el === detail,
    isMini: () => calls.mini,
    shrinkToMini(tab) { calls.shrink.push(tab); calls.mini = true; return true; },
    restoreMini() { calls.restore++; calls.mini = false; },
    dockTo(el, o) { calls.dockTo.push({ el, opts: o }); return true; },
    close() { calls.closeN++; }, cardClosed() { calls.cardClosed++; }, watchLayout() {},
  };

  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date,
    document, setTimeout() { return 0; }, clearTimeout() {},
    MHPLAYER, MHUNDO: { push() {} }, ANIM: { floatIn() {} },
    ICON: { svg() { return ''; } },
    MHEPLIST: { closePop() {} },
    MHPEEK: { attach() { return function () {}; }, syncTog() {}, toggle() {} },
  };
  sandbox.window = sandbox;
  sandbox.window.MHFINDER_HOME = () => ({
    mount() {
      return {
        showHome() {}, dispose() {}, toggleQuarters() {}, showGroup() {},
        modData() { return { items: [], tip: '' }; }, retryTopic() {},
        modOf() { return { title: '' }; }, repaint() {}, restoreTopicView() { return true; },
        addEventListener() {},
      };
    },
  });
  sandbox.window.MHFINDER_TOPIC = () => ({ showSeason() {}, showGroup() {} });
  sandbox.window.MHFINDER_RESULTS = () => ({});
  sandbox.window.MHFINDER_SEARCH = () => ({ bindEvents() {}, startSearch() {}, osTearDown() {}, setMode() {} });
  sandbox.window.MHFINDER_SUGGEST = () => ({ bind() {} });

  vm.createContext(sandbox);
  vm.runInContext(read('anime-finder.js'), sandbox, { filename: 'anime-finder.js' });

  const ctx = {
    esc: (s) => String(s), escAttr: (s) => String(s),
    api: () => Promise.resolve({ ok: true }), post: () => Promise.resolve({ ok: true }),
    toast() {}, MHMOTION: { leave(el, cb) { if (cb) cb(); } },
    escPush: (fn) => { calls.escEntries.push(fn); return function () {}; }, SITES: [],
    openTorrentPick() {}, openSite() {}, copyText() {}, onsrcByName() {}, setLast() {},
  };
  const openFinder = sandbox.window.MHANIME_FINDER(ctx).openFinder;
  return { body, detail, calls, openFinder };
}

test('6) 停靠播放器的详情进 finder：画面收小窗、finder 加不透明表面；返回时收小窗并移除 finder', () => {
  const fx = makeFinderSandbox(true);
  assert.equal(typeof fx.openFinder, 'function');
  fx.openFinder('某番');
  /* openFinder 已把停靠播放器收成小窗 API，并给 finder 加不透明主表面类 */
  assert.equal(fx.calls.shrink.length, 1, '进入 finder 应调用 MHPLAYER.shrinkToMini 收成小窗');
  const wrap = fx.body.children.find((c) => c !== fx.detail);
  assert.ok(wrap, 'finder 应已挂到 body');
  assert.ok(String(wrap.className).indexOf('anifinder') >= 0, 'finder 页类');
  assert.equal(wrap.classList.contains('finder-over-pd'), true, 'finder 应加不透明主表面类，盖住下方详情');
  /* 详情仍是 pd-split（本就未动），但被不透明 finder 盖住，不再透出叠加 */
  assert.equal(fx.detail.classList.contains('pd-split'), true, '详情原 pd-split 保持');

  /* 模拟点空白关闭 finder（wrap.onclick 触发真实 close） */
  wrap.onclick({ target: wrap });
  assert.equal(fx.calls.restore, 1, 'close() 应调用 MHPLAYER.restoreMini 把小窗收回详情');
  assert.equal(wrap.classList.contains('finder-over-pd'), false, '关闭后不透明类应移除');
  assert.equal(fx.body.children.indexOf(wrap), -1, '关闭后 finder 应从 body 移除，DOM 不残留');
});

test('7) 未停靠播放器时进 finder：不缩窗、不加不透明类（透明页自然干净呈现）', () => {
  const fx = makeFinderSandbox(false);
  fx.openFinder('');
  assert.equal(fx.calls.shrink.length, 0, '没有停靠播放器不应缩小窗');
  const wrap = fx.body.children.find((c) => c !== fx.detail);
  assert.ok(wrap, 'finder 应已挂到 body');
  assert.equal(wrap.classList.contains('finder-over-pd'), false, '无播放器不应加不透明表面类');
});

test('8) 停靠播放器的 finder 有下层详情页：返回键先退回下层左页并继承展开态，不只关左页', () => {
  const fx = makeFinderSandbox(true, { dockedInFinder: true });
  fx.openFinder('某番');
  const wrap = fx.body.children.find((c) => c !== fx.detail);
  wrap.classList.add('pd-split');
  assert.equal(typeof fx.calls.escEntries[0], 'function', 'finder 应注册 page 级返回回调');
  fx.calls.escEntries[0]();
  assert.equal(fx.calls.cardClosed, 0, '有下层页时不应只关左页');
  assert.equal(fx.calls.dockTo.length, 1, '应把播放器停靠回下层页');
  assert.equal(fx.calls.dockTo[0].el, fx.detail, '应停靠回下层详情页');
  assert.equal(fx.calls.dockTo[0].opts.keepOld, true);
  assert.equal(fx.calls.dockTo[0].opts.peek, false, '应继承当前展开态（无 pd-peek）');
  assert.equal(fx.calls.closeN, 0, '不应直接关闭播放器');
  assert.equal(fx.body.children.indexOf(wrap), -1, 'finder 页应移除');
});
