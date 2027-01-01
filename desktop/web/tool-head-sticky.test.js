'use strict';
/* 工具头拼接吸顶契约：
   1) 工具头先正常滚出，滚过 main 顶部内边距 + 自身高度（完全被上栏遮住）后才吸附；
   2) 吸附态与 .rail.scrolled 同材质（--chrome-bg + blur + saturate + 底部 hairline），通栏贴边；
   3) 上栏毛玻璃延后到同一刻（topbar.js 通过 MHToolHead.railPending() 门控），拼接时隐藏上栏底线；
   4) 滚回时在工具头回到原位前保持吸附（滞回），回到原位解除；其它页签/在线模式/子页不生效。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const SRC = read('tool-head-sticky.js');

function makeClassList(initial) {
  const s = new Set((initial || '').split(/\s+/).filter(Boolean));
  return {
    add(c) { s.add(c); },
    remove(c) { s.delete(c); },
    contains(c) { return s.has(c); },
    toggle(c, on) { if (on === undefined ? !s.has(c) : on) s.add(c); else s.delete(c); },
  };
}

function makeEl(opts) {
  opts = opts || {};
  const listeners = {};
  return {
    hidden: !!opts.hidden,
    _h: opts.height == null ? 32 : opts.height,
    _rects: opts.rects == null ? 1 : opts.rects,
    classList: makeClassList(opts.cls || ''),
    style: {
      props: {},
      setProperty(k, v) { this.props[k] = v; },
    },
    offsetHeight: opts.height == null ? 32 : opts.height,
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    dispatch(t) { (listeners[t] || []).slice().forEach((fn) => fn({})); },
    getBoundingClientRect() { return { height: this._h }; },
    getClientRects() { return new Array(this._rects).fill({}); },
  };
}

function boot(initialTab) {
  const body = {
    dataset: { tab: initialTab || 'lib' },
    classList: makeClassList(''),
    getAttribute(k) { return k === 'data-tab' ? this.dataset.tab : null; },
  };
  const main = { scrollTop: 0, addEventListener(t, fn) { (this._l = this._l || {})[t] = fn; } };
  const libHead = makeEl();
  const aniHead = makeEl();
  const winListeners = {};
  const win = {
    addEventListener(t, fn) { (winListeners[t] = winListeners[t] || []).push(fn); },
    dispatchEvent(ev) { (winListeners[ev.type] || []).slice().forEach((fn) => fn(ev)); },
    CustomEvent: function (type) { this.type = type; },
    getComputedStyle() { return { paddingTop: '20px', paddingLeft: '24px', paddingRight: '24px' }; },
    scrollY: 0,
  };
  const doc = {
    readyState: 'complete',
    body,
    querySelector(sel) {
      if (sel === 'main') return main;
      if (sel === '#tab-lib .libhead') return libHead;
      if (sel === '#tab-anime .anihead') return aniHead;
      return null;
    },
    getElementById() { return null; },
    addEventListener() {},
  };
  const ctx = { window: win, document: doc, console };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  function scrollTo(v) {
    main.scrollTop = v;
    if (main._l && main._l.scroll) main._l.scroll({});
    else win.MHToolHead.sync();
  }
  function setTab(tab) {
    body.dataset.tab = tab;
    (winListeners['mh:tabchange'] || []).slice().forEach((fn) => fn({ detail: tab }));
  }
  return { win, body, main, libHead, aniHead, scrollTo, setTab, api: win.MHToolHead };
}

test('滚到完全遮住（padding + 高度）才吸附，滚回原位才解除（滞回）', () => {
  const t = boot('lib');
  assert.equal(t.api.railPending(), true, '初始工具头存在且未吸附，上栏玻璃应延后');
  assert.equal(t.libHead.classList.contains('is-pinned'), false);
  assert.equal(t.libHead.style.props['--tool-head-h'], '32px');
  assert.equal(t.libHead.style.props['--tool-head-pl'], '24px');
  assert.equal(t.libHead.style.props['--tool-head-pr'], '24px');

  t.scrollTo(40); // < 20 + 32 = 52，还没被完全遮住
  assert.equal(t.libHead.classList.contains('is-pinned'), false, '未完全遮住不吸附');
  assert.equal(t.body.classList.contains('tool-head-pinned'), false);

  let events = 0;
  t.win.addEventListener('mh:toolsticky', () => { events += 1; });
  t.scrollTo(52);
  assert.equal(t.libHead.classList.contains('is-pinned'), true, '完全遮住后吸附');
  assert.equal(t.body.classList.contains('tool-head-pinned'), true);
  assert.equal(t.api.railPending(), false, '吸附后允许上栏一起变毛玻璃');
  assert.ok(events >= 1, '应通知 topbar 同步上栏');

  t.scrollTo(30); // 回到原位（20）之前保持吸附
  assert.equal(t.libHead.classList.contains('is-pinned'), true, '滞回区间保持吸附');
  t.scrollTo(20);
  assert.equal(t.libHead.classList.contains('is-pinned'), false, '回到原位解除');
  assert.equal(t.body.classList.contains('tool-head-pinned'), false);
  assert.equal(t.api.railPending(), true);
});

test('页签切换：动画页独立生效，切到其它页/在线模式/子页不生效', () => {
  const t = boot('lib');
  t.scrollTo(60);
  assert.equal(t.libHead.classList.contains('is-pinned'), true);
  t.setTab('anime');
  t.main.scrollTop = 0;
  t.api.sync();
  assert.equal(t.libHead.classList.contains('is-pinned'), false, '切走应清掉旧工具头吸附');
  assert.equal(t.body.classList.contains('tool-head-pinned'), false);
  assert.equal(t.api.railPending(), true);
  t.scrollTo(60);
  assert.equal(t.aniHead.classList.contains('is-pinned'), true, '动画页工具头吸附');
  assert.equal(t.libHead.classList.contains('is-pinned'), false);
  assert.equal(t.aniHead.style.props['--tool-head-h'], '32px');

  t.setTab('look');
  t.api.sync();
  assert.equal(t.aniHead.classList.contains('is-pinned'), false);
  assert.equal(t.body.classList.contains('tool-head-pinned'), false);
  assert.equal(t.api.railPending(), false, '其它页回到原有上栏 >8px 逻辑');

  t.setTab('lib');
  t.scrollTo(60);
  assert.equal(t.libHead.classList.contains('is-pinned'), true);
  t.body.classList.add('online-mode-on');
  t.api.sync();
  assert.equal(t.libHead.classList.contains('is-pinned'), false, '在线模式不吸附');
  assert.equal(t.api.railPending(), false);
  t.body.classList.remove('online-mode-on');
  t.body.classList.add('page-sub');
  t.api.sync();
  assert.equal(t.api.railPending(), false, '子页不吸附');
});

test('CSS 与上栏同材质、通栏贴边、只留最底 hairline', () => {
  const controls = read('css/05c-controls.css');
  const anime = read('css/07c-anime-panels.css');
  const shell = read('css/10-shell.css');
  for (const [name, css, sel] of [['libhead', controls, '#tab-lib .libhead'], ['anihead', anime, '#tab-anime .anihead']]) {
    assert.ok(css.includes(sel + '.is-pinned'), name + ' 缺少 is-pinned 规则');
    const start = css.indexOf(sel + '.is-pinned');
    const block = css.slice(start, css.indexOf('}', start));
    assert.ok(/background:var\(--chrome-bg\)/.test(block), name + ' 背景应同 .rail.scrolled');
    assert.ok(/backdrop-filter:blur\(var\(--glass-blur,0px\)\) saturate\(1\.4\)/.test(block), name + ' 模糊应同上栏');
    assert.ok(/box-shadow:inset 0 -1px 0 var\(--hair\)/.test(block), name + ' 底部单条 hairline');
    assert.ok(/margin-left:calc\(-1 \* var\(--tool-head-pl/.test(block), name + ' 左侧通栏');
    assert.ok(/padding-left:var\(--tool-head-pl/.test(block), name + ' 内容对齐');
  }
  assert.ok(shell.includes('body.tool-head-pinned .rail.scrolled{box-shadow:none;}'),
    '拼接时应隐藏上栏底线，只在工具头下沿留线');
});

test('topbar 延后上栏玻璃并由 mh:toolsticky 同步；脚本在 topbar 之前注册', () => {
  const topbar = read('topbar.js');
  assert.ok(topbar.includes('MHToolHead.railPending'), 'topbar 应询问工具头状态');
  assert.ok(topbar.includes("addEventListener('mh:toolsticky'"), 'topbar 应监听拼接事件');
  const html = read('index.html');
  const a = html.indexOf('<script src="/tool-head-sticky.js"></script>');
  const b = html.indexOf('<script src="/topbar.js"></script>');
  assert.ok(a >= 0 && b >= 0 && a < b, 'tool-head-sticky.js 应在 topbar.js 之前加载');
  assert.equal(html.split('src="/tool-head-sticky.js"').length - 1, 1, '脚本只注册一次');
});
