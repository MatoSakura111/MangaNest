'use strict';
/* 工具头拼接吸顶契约：
   1) tool-head-sticky.js 在 VM mock DOM 下的状态机、滞回、页签隔离与 CSS 变量量测；
   2) 05c/07c/10-shell 的固定定位、毛玻璃、纯透明度关键帧与 main/tab 补偿；
   3) topbar.js 接线与 index.html 脚本注册顺序。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = __dirname;
const stickyJs = fs.readFileSync(path.join(root, 'tool-head-sticky.js'), 'utf8');
const topbarJs = fs.readFileSync(path.join(root, 'topbar.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const cssDir = path.join(root, 'css');
const controlsCss = fs.readFileSync(path.join(cssDir, '05c-controls.css'), 'utf8');
const animeCss = fs.readFileSync(path.join(cssDir, '07c-anime-panels.css'), 'utf8');
const shellCss = fs.readFileSync(path.join(cssDir, '10-shell.css'), 'utf8');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cs) { cs.forEach((c) => set.add(c)); },
    remove(...cs) { cs.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      const on = force === undefined ? !set.has(c) : !!force;
      if (on) set.add(c); else set.delete(c);
      return on;
    },
  };
}

function makeStyle() {
  const map = {};
  return {
    map,
    setProperty(k, v) { map[k] = String(v); },
    getPropertyValue(k) { return map[k] || ''; },
  };
}

function makeElement(initialClasses = []) {
  const listeners = {};
  return {
    classList: makeClassList(initialClasses),
    style: {},
    hidden: false,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatch(type, ev) { (listeners[type] || []).slice().forEach((fn) => fn(ev || { type })); },
  };
}

function createEnv(opts = {}) {
  const cfg = {
    P: opts.P ?? 20,
    pr: opts.pr ?? 30,
    pl: opts.pl ?? '24px',
    gutter: opts.gutter ?? 15,
    libH: opts.libH ?? 40,
    libM: opts.libM ?? 12,
    animeH: opts.animeH ?? 44,
    animeM: opts.animeM ?? 8,
    railBottom: opts.railBottom ?? 50,
  };

  const body = makeElement(opts.bodyClasses || []);
  const attrs = { 'data-tab': opts.tab || 'lib' };
  body.getAttribute = (n) => (n in attrs ? attrs[n] : null);
  body.setAttribute = (n, v) => { attrs[n] = String(v); };
  body.dataset = {
    get tab() { return attrs['data-tab']; },
    set tab(v) { attrs['data-tab'] = String(v); },
  };

  const main = makeElement();
  main.scrollTop = 0;
  Object.defineProperty(main, 'offsetWidth', { get: () => 1200 });
  Object.defineProperty(main, 'clientWidth', { get: () => 1200 - cfg.gutter });

  const libHead = makeElement();
  libHead.getBoundingClientRect = () => ({ height: cfg.libH });
  libHead.offsetHeight = cfg.libH;

  const animeHead = makeElement();
  animeHead.getBoundingClientRect = () => ({ height: cfg.animeH });
  animeHead.offsetHeight = cfg.animeH;

  const rail = makeElement();
  rail.getBoundingClientRect = () => ({ bottom: cfg.railBottom });

  const els = new Map([
    ['main', main],
    ['#tab-lib .libhead', libHead],
    ['#tab-anime .anihead', animeHead],
    ['.rail', rail],
  ]);

  const events = [];
  const winListeners = {};
  const win = {
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    dispatchEvent(ev) {
      events.push(ev && ev.type);
      (winListeners[ev.type] || []).slice().forEach((fn) => fn(ev));
      return true;
    },
    CustomEvent: function CustomEvent(type) { this.type = type; },
    getComputedStyle(el) {
      if (el === main) {
        return { paddingTop: cfg.P + 'px', paddingLeft: cfg.pl, paddingRight: cfg.pr + 'px' };
      }
      if (el === libHead) return { marginBottom: cfg.libM + 'px' };
      if (el === animeHead) return { marginBottom: cfg.animeM + 'px' };
      return {};
    },
    requestAnimationFrame(fn) { fn(0); return 0; },
  };

  const rootStyle = makeStyle();
  const doc = {
    readyState: 'complete',
    body,
    documentElement: { style: rootStyle },
    querySelector(sel) { return els.get(sel) || null; },
    getElementById() { return null; },
    addEventListener() {},
  };

  const ctx = { window: win, document: doc, console };
  vm.createContext(ctx);
  vm.runInContext(stickyJs, ctx, { filename: 'tool-head-sticky.js' });

  return {
    win, doc, body, main, libHead, animeHead, rail, cfg, events,
    vars: rootStyle.map,
    scrollTo(y) { main.scrollTop = y; main.dispatch('scroll'); },
    setTab(tab) { body.setAttribute('data-tab', tab); win.dispatchEvent({ type: 'mh:tabchange' }); },
    resize() { win.dispatchEvent({ type: 'resize' }); },
    stickyEvents() { return events.filter((t) => t === 'mh:toolsticky').length; },
  };
}

test('初始未吸附、railPending 为 true，并量测写入全部 CSS 变量', () => {
  const env = createEnv();
  assert.equal(typeof env.win.MHToolHead.sync, 'function');
  assert.equal(typeof env.win.MHToolHead.railPending, 'function');
  assert.equal(env.body.classList.contains('tool-head-pinned'), false);
  assert.equal(env.libHead.classList.contains('is-pinned'), false);
  assert.equal(env.win.MHToolHead.railPending(), true);
  assert.equal(env.stickyEvents(), 0);

  assert.equal(env.vars['--tool-head-h'], '40px');
  assert.equal(env.vars['--tool-head-space'], '52px', 'space 应为高 40 + margin-bottom 12');
  assert.equal(env.vars['--tool-head-top'], '50px', 'top 应为 rail 底边');
  assert.equal(env.vars['--tool-head-pl'], '24px');
  assert.equal(env.vars['--tool-head-pr'], '45px', 'pr 应含 paddingRight 30 + 滚动条槽宽 15');
});

test('scrollTop < paddingTop + 高度不吸附，>= 后吸附并派发 mh:toolsticky', () => {
  const env = createEnv();
  env.scrollTo(59);
  assert.equal(env.libHead.classList.contains('is-pinned'), false);
  assert.equal(env.body.classList.contains('tool-head-pinned'), false);
  assert.equal(env.win.MHToolHead.railPending(), true);
  assert.equal(env.stickyEvents(), 0);

  env.scrollTo(60);
  assert.equal(env.libHead.classList.contains('is-pinned'), true);
  assert.equal(env.animeHead.classList.contains('is-pinned'), false);
  assert.equal(env.body.classList.contains('tool-head-pinned'), true);
  assert.equal(env.win.MHToolHead.railPending(), false);
  assert.equal(env.stickyEvents(), 1);
});

test('滚回时滞回：scrollTop > paddingTop 保持吸附，<= paddingTop 才解除', () => {
  const env = createEnv();
  env.scrollTo(60);
  assert.equal(env.libHead.classList.contains('is-pinned'), true);
  assert.equal(env.stickyEvents(), 1);

  env.scrollTo(25);
  assert.equal(env.libHead.classList.contains('is-pinned'), true, '> paddingTop 应保持吸附');
  assert.equal(env.body.classList.contains('tool-head-pinned'), true);
  assert.equal(env.win.MHToolHead.railPending(), false);
  assert.equal(env.stickyEvents(), 1);

  env.scrollTo(21);
  assert.equal(env.libHead.classList.contains('is-pinned'), true);
  assert.equal(env.stickyEvents(), 1);

  env.scrollTo(20);
  assert.equal(env.libHead.classList.contains('is-pinned'), false, '<= paddingTop 应解除吸附');
  assert.equal(env.body.classList.contains('tool-head-pinned'), false);
  assert.equal(env.win.MHToolHead.railPending(), true);
  assert.equal(env.stickyEvents(), 2, '解除时也应派发 mh:toolsticky');
});

test('动画页独立生效：切页重测高度、各自阈值与类互斥', () => {
  const env = createEnv();
  env.scrollTo(60);
  assert.equal(env.libHead.classList.contains('is-pinned'), true);

  env.setTab('anime');
  assert.equal(env.libHead.classList.contains('is-pinned'), false, '切页应清掉漫画工具头吸附');
  assert.equal(env.animeHead.classList.contains('is-pinned'), false, '60 < 20 + 44 动画页尚未吸附');
  assert.equal(env.body.classList.contains('tool-head-pinned'), false);
  assert.equal(env.win.MHToolHead.railPending(), true);
  assert.equal(env.vars['--tool-head-h'], '44px');
  assert.equal(env.vars['--tool-head-space'], '52px', 'space 应为高 44 + margin-bottom 8');
  assert.equal(env.vars['--tool-head-top'], '50px');

  env.scrollTo(63);
  assert.equal(env.animeHead.classList.contains('is-pinned'), false);
  env.scrollTo(64);
  assert.equal(env.animeHead.classList.contains('is-pinned'), true);
  assert.equal(env.libHead.classList.contains('is-pinned'), false);
  assert.equal(env.body.classList.contains('tool-head-pinned'), true);
  assert.equal(env.win.MHToolHead.railPending(), false);

  env.scrollTo(20);
  assert.equal(env.animeHead.classList.contains('is-pinned'), false);
  assert.equal(env.body.classList.contains('tool-head-pinned'), false);
  assert.equal(env.win.MHToolHead.railPending(), true);
});

test('其它页签、online-mode-on、page-sub 不吸附且 railPending 为 false', () => {
  const dl = createEnv({ tab: 'dl' });
  dl.scrollTo(120);
  assert.equal(dl.libHead.classList.contains('is-pinned'), false);
  assert.equal(dl.body.classList.contains('tool-head-pinned'), false);
  assert.equal(dl.win.MHToolHead.railPending(), false);

  const settings = createEnv({ tab: 'settings' });
  settings.scrollTo(120);
  assert.equal(settings.libHead.classList.contains('is-pinned'), false);
  assert.equal(settings.win.MHToolHead.railPending(), false);

  const online = createEnv({ bodyClasses: ['online-mode-on'] });
  online.scrollTo(120);
  assert.equal(online.libHead.classList.contains('is-pinned'), false);
  assert.equal(online.body.classList.contains('tool-head-pinned'), false);
  assert.equal(online.win.MHToolHead.railPending(), false);

  const sub = createEnv({ bodyClasses: ['page-sub'] });
  sub.scrollTo(120);
  assert.equal(sub.libHead.classList.contains('is-pinned'), false);
  assert.equal(sub.body.classList.contains('tool-head-pinned'), false);
  assert.equal(sub.win.MHToolHead.railPending(), false);

  const fromPinned = createEnv();
  fromPinned.scrollTo(60);
  assert.equal(fromPinned.libHead.classList.contains('is-pinned'), true);
  fromPinned.setTab('dl');
  assert.equal(fromPinned.libHead.classList.contains('is-pinned'), false, '从吸附态切到其它页签应解除');
  assert.equal(fromPinned.body.classList.contains('tool-head-pinned'), false);
  assert.equal(fromPinned.win.MHToolHead.railPending(), false);
});

test('resize 重新量测：rail 底边与滚动条槽宽变化会刷新 CSS 变量', () => {
  const env = createEnv();
  env.cfg.railBottom = 56;
  env.cfg.gutter = 0;
  env.cfg.pr = 18;
  env.resize();
  assert.equal(env.vars['--tool-head-top'], '56px');
  assert.equal(env.vars['--tool-head-pr'], '18px');
  assert.equal(env.vars['--tool-head-h'], '40px');
  assert.equal(env.vars['--tool-head-space'], '52px');
});

function ruleBlock(css, selector) {
  const idx = css.indexOf(selector);
  assert.ok(idx >= 0, '缺少选择器: ' + selector);
  const open = css.indexOf('{', idx);
  assert.ok(open >= 0, '选择器缺少规则块: ' + selector);
  let depth = 0;
  let end = -1;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > open, '规则块未闭合: ' + selector);
  const prevEnd = Math.max(css.lastIndexOf('}', idx), css.lastIndexOf(';', idx));
  return {
    header: css.slice(prevEnd + 1, open),
    body: css.slice(open + 1, end),
  };
}

test('CSS 契约：漫画库与动画页吸顶态固定定位、同背景带毛玻璃与底线', () => {
  for (const [file, selector] of [
    ['05c-controls.css', '#tab-lib .libhead.is-pinned'],
    ['07c-anime-panels.css', '#tab-anime .anihead.is-pinned'],
  ]) {
    const css = file === '05c-controls.css' ? controlsCss : animeCss;
    const { body } = ruleBlock(css, selector);
    assert.match(body, /position\s*:\s*fixed/, file + ' 缺少 position:fixed');
    assert.match(body, /top\s*:\s*var\(--tool-head-top/, file + ' 缺少 top:var(--tool-head-top');
    assert.match(body, /background\s*:\s*var\(--chrome-bg\)/, file + ' 缺少 background:var(--chrome-bg)');
    assert.match(body, /(?:^|[;\s])backdrop-filter\s*:\s*blur\(var\(--glass-blur,0px\)\)\s*saturate\(1\.4\)/,
      file + ' 缺少 backdrop-filter:blur(var(--glass-blur,0px)) saturate(1.4)');
    assert.match(body, /box-shadow\s*:\s*inset\s+0\s+-1px\s+0\s+var\(--hair\)/,
      file + ' 缺少 box-shadow:inset 0 -1px 0 var(--hair)');
    assert.match(body, /animation\s*:\s*toolHeadPin\b/, file + ' 吸附动画应使用 toolHeadPin');
    assert.doesNotMatch(body, /translate|transform/i, file + ' 吸顶态不应有位移/变换');
  }
});

test('CSS 契约：toolHeadPin 关键帧只含透明度，不含位移', () => {
  const { body } = ruleBlock(shellCss, '@keyframes toolHeadPin');
  assert.doesNotMatch(body, /translate|transform/i, '关键帧不得含 translate/transform');
  const frames = [];
  const frameRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = frameRe.exec(body))) frames.push({ sel: m[1].trim(), decl: m[2] });
  assert.ok(frames.length >= 2, '关键帧应至少有起止两帧');
  let all = '';
  for (const f of frames) {
    const decls = f.decl.split(';').map((s) => s.trim()).filter(Boolean);
    assert.ok(decls.length > 0, '关键帧不得为空: ' + f.sel);
    for (const d of decls) {
      assert.match(d, /^opacity\s*:\s*[\d.]+\s*$/, '关键帧只能声明 opacity，发现: ' + d);
    }
    all += decls.join(';') + ';';
  }
  assert.match(all, /opacity\s*:\s*0/);
  assert.match(all, /opacity\s*:\s*1/);
  assert.equal(body.replace(frameRe, '').trim(), '', '关键帧外层不应有其它声明');
});

test('CSS 契约：10-shell 的 rail 底线隐藏、main 与 tab 补偿', () => {
  const railRule = ruleBlock(shellCss, 'body.tool-head-pinned .rail.scrolled');
  assert.match(railRule.body, /box-shadow\s*:\s*none/);

  const mainRule = ruleBlock(shellCss, 'body.tool-head-pinned main');
  assert.match(mainRule.body, /margin-top\s*:\s*var\(--tool-head-h/);

  const tabRule = ruleBlock(shellCss, 'body.tool-head-pinned #tab-lib.active');
  assert.match(tabRule.header, /body\.tool-head-pinned\s+#tab-lib\.active/);
  assert.match(tabRule.header, /body\.tool-head-pinned\s+#tab-anime\.active/,
    '同一规则应同时覆盖漫画库与动画页');
  assert.match(tabRule.body, /margin-top\s*:\s*calc\(\s*-1\s*\*\s*var\(--tool-head-h/,
    'tab 应有负 margin-top 抵消 main 的 margin');
  assert.match(tabRule.body, /padding-top\s*:\s*var\(--tool-head-space/,
    'tab 应有 padding-top 还原占位');
});

test('接线契约：topbar.js 监听 railPending 与 mh:toolsticky，index.html 按序注册一次', () => {
  assert.match(topbarJs, /MHToolHead\.railPending/, 'topbar.js 应查询 MHToolHead.railPending');
  assert.match(topbarJs, /addEventListener\(\s*['"]mh:toolsticky['"]/, 'topbar.js 应监听 mh:toolsticky');

  const scripts = [];
  const re = /<script\b[^>]*\bsrc=["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(indexHtml))) scripts.push(m[1]);
  const stickyIdx = scripts.indexOf('/tool-head-sticky.js');
  const topbarIdx = scripts.indexOf('/topbar.js');
  assert.equal(scripts.filter((s) => s === '/tool-head-sticky.js').length, 1,
    '/tool-head-sticky.js 只能注册一次');
  assert.equal(scripts.filter((s) => s === '/topbar.js').length, 1, '/topbar.js 只能注册一次');
  assert.ok(stickyIdx >= 0 && topbarIdx >= 0, 'index.html 缺少工具头或顶栏脚本');
  assert.ok(stickyIdx < topbarIdx, '/tool-head-sticky.js 必须在 /topbar.js 之前');
});
