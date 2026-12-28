'use strict';
/* 外观页工作台回归：
   1) 直接解析真实 index.html 的 #tab-look 静态结构：11 组主滑条 + pdBarAlpha 的 id/min/max/step、
      val 文本 id、按钮 id、4 个开关 checkbox、两处 seg 的 data-tone、glassPresets /
      readerBgPick，且新面板内无 .hint / .ws-row-d / title 属性；预览条 #lookWallPrev/#bgState 已删除。
   2) 用 vm + 轻量 DOM stub 跑真实 bindLookNav / switchLookPane：点 3 个 tab 切 .on /
      aria-selected / hidden，并调用 SEG.sync(nav) 与 SEG.all；绑定幂等。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* ---------------- 1) 静态结构契约 ---------------- */
test('1) index.html #tab-look 静态结构：控件契约齐全、无 hint/ws-row-d/title', () => {
  const index = read('index.html');
  const start = index.indexOf('<section id="tab-look"');
  assert.ok(start > 0, 'index.html 应保留 <section id="tab-look">');
  const end = index.indexOf('<section id="tab-set"', start);
  assert.ok(end > start, '#tab-look 应有闭合');
  const seg = index.slice(start, end);

  assert.ok(seg.includes('data-lk-redesigned="1"'), '#tab-look 应标记 data-lk-redesigned');
  assert.ok(seg.includes('id="lookNav"'), '应有 #lookNav 胶囊页签');
  assert.equal((seg.match(/data-lk-tab="/g) || []).length, 3, '应有 3 个外观页签');
  assert.equal((seg.match(/data-lk-pane="/g) || []).length, 3, '应有 3 个外观 pane');

  // 11 组主滑条（SLIDERS）+ 播放器 pdBarAlpha，min/max/step 与原值一致
  const sliders = [
    ['sldBgZoom', 100, 200, 5], ['sldBgPosX', 0, 100, 1], ['sldBgPosY', 0, 100, 1],
    ['sldSat', 0, 200, 5], ['sldBri', 40, 160, 5], ['sldCont', 40, 200, 5],
    ['sldMask', 0, 100, 1], ['sldScrimBlur', 0, 40, 1],
    ['sldCardAlpha', 0, 90, 1], ['sldGlassDim', 0, 65, 1], ['sldRadius', 0, 28, 1],
    ['pdBarAlpha', 0, 100, 1],
  ];
  sliders.forEach(([id, min, max, step]) => {
    const re = new RegExp('id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '"');
    assert.ok(re.test(seg), '滑块 id/min/max/step 契约缺失：' + id);
  });
  ['valBgZoom', 'valBgPosX', 'valBgPosY', 'valSat', 'valBri', 'valCont', 'valMask', 'valScrimBlur',
    'valCardAlpha', 'valGlassDim', 'valRadius', 'valPdBarAlpha'].forEach((vid) => {
    assert.ok(seg.includes('id="' + vid + '"'), '数值文本 id 缺失：' + vid);
  });

  ['pickBgColor', 'removeBg', 'pickGlassColor', 'pickAccent', 'resetLook', 'bgFile'].forEach((id) => {
    assert.ok(seg.includes('id="' + id + '"'), '按钮/输入 id 缺失：' + id);
  });

  ['autoAccent', 'pdNextCard', 'pdMiniSw', 'pdPeekSw'].forEach((id) => {
    assert.ok(new RegExp('<input type="checkbox" id="' + id + '" checked>').test(seg), '开关 checkbox 缺失：' + id);
  });
  assert.equal((seg.match(/class="check ws-row lk-checkrow"/g) || []).length, 4, '应有 4 个原生开关行');

  // 字色 / 栏底色 seg 的 data-tone 各 3 档
  assert.equal((seg.match(/data-tone="auto"/g) || []).length, 2, '两处 seg 的 auto');
  assert.equal((seg.match(/data-tone="dark"/g) || []).length, 2, '两处 seg 的 dark');
  assert.equal((seg.match(/data-tone="light"/g) || []).length, 2, '两处 seg 的 light');

  // 关键容器
  assert.ok(seg.includes('id="glassPresets"'), '#glassPresets 存在');
  // 预览条已彻底删除：#lookWallPrev / #bgState 不得再出现
  assert.equal(seg.includes('lookWallPrev'), false, '#lookWallPrev 预览条应彻底删除');
  assert.equal(seg.includes('id="bgState"'), false, '#bgState 应彻底删除');
  assert.ok(seg.includes('id="readerBgPick"'), '#readerBgPick 存在');
  assert.equal((seg.match(/data-rbgpick="/g) || []).length, 6, '6 个阅读底色圆点');
  assert.ok(seg.includes('id="pdNextCard" checked'), '#pdNextCard 复选框仍在 #tab-look 内');

  // 紧凑布局结构：两处 .lk-duo 并排容器（主题 / 阅读与播放）、组标题改为简洁中文
  assert.equal((seg.match(/class="lk-duo"/g) || []).length, 2, '应有 2 个 .lk-duo 两列并排容器');
  ['玻璃预设', '玻璃', '配色与字色', '壁纸与画面', '阅读底色', '播放器'].forEach((t) => {
    assert.ok(seg.includes('>' + t + '</span>'), '组标题缺失：' + t);
  });
  assert.equal(seg.includes('阅读底色（阅读器内按 M 同步）'), false, '阅读底色组标题不得带括号说明小字');
  // 壁纸操作按钮组落在组头 .lk-ghead-split 内（紧邻 #removeBg）
  assert.ok(seg.includes('class="ws-ghead lk-ghead-split"'), '壁纸组头应带 .lk-ghead-split');
  assert.ok(/class="ws-ghead lk-ghead-split"[\s\S]{0,420}?id="removeBg"/.test(seg), '壁纸操作按钮应在组头 .lk-ghead-split 内');
  assert.ok(seg.includes('class="ws-group lk-slgrid"'), '壁纸 8 滑条应在 .lk-slgrid 组内');

  // 禁止项：不产生 hint / 行下灰字 / 原生 title 浮签
  assert.equal(/class="hint"/.test(seg), false, '新面板不得有 .hint');
  assert.equal(seg.includes('ws-row-d'), false, '新面板不得有 .ws-row-d');
  assert.equal(/\stitle="/.test(seg), false, '新面板不得有 title 属性');
});

/* ---------------- 轻量 DOM stub ---------------- */
function makeClassList() {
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

function makeEl(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    nodeType: 1,
    children: [],
    parentNode: null,
    dataset: {},
    _attrs: Object.create(null),
    _style: Object.create(null),
    _html: '',
    classList: makeClassList(),
  };
  node.style = {
    setProperty(k, v) { node._style[k] = String(v); },
    removeProperty(k) { delete node._style[k]; },
    getPropertyValue(k) { return node._style[k] || ''; },
  };
  Object.defineProperty(node, 'className', {
    get() { return Array.from(node.classList._set).join(' '); },
    set(v) {
      node.classList._set.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((c) => node.classList._set.add(c));
    },
  });
  Object.defineProperty(node, 'innerHTML', {
    get() { return node._html; },
    set(v) { node._html = String(v); node.children.length = 0; },
  });
  Object.defineProperty(node, 'textContent', {
    get() { return node._text || ''; },
    set(v) { node._text = String(v); },
  });
  node.setAttribute = (k, v) => {
    node._attrs[k] = String(v);
    if (k === 'class') {
      node.classList._set.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((c) => node.classList._set.add(c));
    }
  };
  node.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(node._attrs, k) ? node._attrs[k] : null);
  node.appendChild = (c) => {
    if (c && c.parentNode && c.parentNode !== node && typeof c.parentNode.removeChild === 'function') {
      c.parentNode.removeChild(c);
    }
    node.children.push(c);
    if (c) c.parentNode = node;
    return c;
  };
  node.append = (...ns) => { ns.forEach((n) => node.appendChild(n)); };
  node.removeChild = (c) => {
    const i = node.children.indexOf(c);
    if (i >= 0) node.children.splice(i, 1);
    if (c && c.parentNode === node) c.parentNode = null;
    return c;
  };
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
  return node;
}

/* ---------------- 2) bindLookNav / switchLookPane 行为 ---------------- */
test('2) bindLookNav：点击 3 个 tab 切 .on/aria-selected/hidden 并调 SEG.sync(nav)/SEG.all', () => {
  const byId = new Map();
  const document = {
    createElement: (t) => makeEl(t),
    createElementNS: (ns, t) => { const n = makeEl(t); n.namespaceURI = ns; return n; },
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    body: makeEl('body'),
  };
  const segCalls = { sync: [], all: 0 };
  const sandbox = {
    console, Object, Array, String, Number, Math, JSON, Set, Map, Date, Promise,
    document,
    $: (id) => byId.get(id) || null,
    look: {},
    bgImage: '',
    SEG: { sync(el) { segCalls.sync.push(el); }, all() { segCalls.all += 1; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('look-core.js') + '\n' + read('appearance/look-ui.js'), sandbox);

  // 构造真实静态缩略：section#tab-look > nav#lookNav(3 tab) + 3 pane
  const tabLook = document.createElement('section');
  tabLook.id = 'tab-look';
  byId.set('tab-look', tabLook);
  const nav = document.createElement('div');
  nav.id = 'lookNav';
  nav.setAttribute('role', 'tablist');
  byId.set('lookNav', nav);
  tabLook.appendChild(nav);
  nav.appendChild((() => { const t = document.createElement('span'); t.className = 'seg-thumb'; return t; })());
  const KEYS = ['theme', 'wall', 'media'];
  KEYS.forEach((k, i) => {
    const b = document.createElement('button');
    b.className = 'ws-tab' + (i === 0 ? ' on' : '');
    b.setAttribute('data-lk-tab', k);
    b.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
    nav.appendChild(b);
  });
  const panes = KEYS.map((k, i) => {
    const p = document.createElement('div');
    p.className = 'ws-pane lk-pane' + (i === 0 ? ' on' : '');
    p.setAttribute('data-lk-pane', k);
    p.hidden = i !== 0;
    tabLook.appendChild(p);
    return p;
  });

  sandbox.bindLookNav();
  assert.equal(nav.getAttribute('data-nav-bound'), '1', 'bindLookNav 应打幂等标记');
  const btns = nav.querySelectorAll('[data-lk-tab]');
  assert.equal(btns.length, 3, '应有 3 个可点 tab');

  // 切到「壁纸」
  btns[1].onclick();
  assert.equal(btns[1].classList.contains('on'), true, '壁纸 tab 应 .on');
  assert.equal(btns[0].classList.contains('on'), false, '主题 tab 应去 .on');
  assert.equal(btns[1].getAttribute('aria-selected'), 'true');
  assert.equal(btns[0].getAttribute('aria-selected'), 'false');
  assert.equal(panes[1].hidden, false, '壁纸 pane 显示');
  assert.equal(panes[0].hidden, true, '主题 pane 隐藏');
  assert.ok(segCalls.sync.length >= 1 && segCalls.sync[0] === nav, '应 SEG.sync(#lookNav)');
  assert.ok(segCalls.all >= 1, '应 SEG.all() 重排新显示 pane 的 seg');

  // 再切到「阅读与播放」
  btns[2].onclick();
  assert.equal(btns[2].getAttribute('aria-selected'), 'true');
  assert.equal(panes[2].hidden, false);
  assert.equal(panes[0].hidden, true);
  assert.equal(panes[1].hidden, true);

  // 重复绑定不重复挂载
  const before = btns[0].onclick;
  sandbox.bindLookNav();
  assert.equal(btns[0].onclick, before, '重复 bindLookNav 不应重绑');
});

/* ---------------- 3) 色板去骨架条 + 8 滑条 grid 类契约 + pickdot 无文字/无 title ---------------- */
test('3) 色板无 .gp-sheen、壁纸 8 滑条 class 契约、取色钮只剩色点且无文字/title', () => {
  const index = read('index.html');
  const start = index.indexOf('<section id="tab-look"');
  const end = index.indexOf('<section id="tab-set"', start);
  const seg = index.slice(start, end);

  // 8 个壁纸滑条单元：class 恰为 slider-row lk-slcell（不带 ws-row，避免 05 ws-row 的 padding/border 命中）
  assert.equal((seg.match(/class="slider-row lk-slcell"/g) || []).length, 8, '应有 8 个 .lk-slcell 滑条单元');
  assert.equal(/lk-slcell ws-row|ws-row lk-slcell/.test(seg), false, '.lk-slcell 不得再带 ws-row 类');

  // 取色钮：只保留色点、无文字节点、无 title、带 aria-label
  const innerOf = (id) => {
    const i = seg.indexOf('id="' + id + '"');
    assert.ok(i > 0, '找不到按钮 ' + id);
    const gt = seg.indexOf('>', i);
    const close = seg.indexOf('</button>', gt);
    return seg.slice(gt + 1, close);
  };
  assert.equal(innerOf('pickGlassColor'), '<i class="dot" id="glassSwatch"></i>', '玻璃底色钮只剩色点');
  assert.equal(innerOf('pickAccent'), '<i class="dot" id="accentSwatch"></i>', '强调色钮只剩色点');
  assert.ok(/id="pickGlassColor"[^>]*aria-label="选择玻璃底色"/.test(seg), '玻璃底色钮应有 aria-label');
  assert.ok(/id="pickAccent"[^>]*aria-label="选择强调色"/.test(seg), '强调色钮应有 aria-label');

  // 07-flows：.gp-sheen 规则删净，色板保留双色 + 底带 + 右侧 accent 竖块；轨道满格宽契约
  const flows = read('css/07-flows.css');
  assert.equal(flows.includes('gp-sheen'), false, '07-flows 不得再有 .gp-sheen 规则');
  assert.ok(flows.includes('#tab-look .gp-plate{'), '.gp-plate 色板规则仍在');
  assert.ok(flows.includes('#tab-look .gp-plate::after'), '.gp-plate 应有右侧 accent 竖块');
  assert.ok(/#tab-look \.lk-slcell>input\[type=range\]\{grid-column:1 \/ -1/.test(flows), '滑轨应整行满格宽');
  assert.ok(/#tab-look \.lk-sliderrow>input\[type=range\]\{flex:0 0 180px;width:180px;min-width:120px;margin:0 0 0 auto/.test(flows), '单滑条应固定 180px 宽并靠右对齐');
  assert.ok(/#tab-look \.lk-sliderrow>\.val\{flex:0 0 44px;width:44px;min-width:44px/.test(flows), '滑条值列应固定 44px 宽不受基础 min-width 影响');

  // 紧凑布局：玻璃预设默认 8 列、壁纸滑条 4 列、两列并排容器规则在位
  assert.ok(/#tab-look \.glass-presets\{display:grid;grid-template-columns:repeat\(8,minmax\(0,1fr\)\);gap:8px;\}/.test(flows), '玻璃预设应默认一排 8 列');
  assert.ok(/#tab-look \.lk-slgrid\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/.test(flows), '壁纸滑条应 4 列 2 行');
  assert.ok(flows.includes('#tab-look .lk-duo{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))'), '应有 .lk-duo 两列并排规则');

  // 旧预览条彻底删除（07-flows 无相关规则；两个 JS 无 syncLookPreview 残留）
  ['lk-wallprev', 'lk-wallimg', 'lk-wallscrim', 'bgState'].forEach((dead) => {
    assert.equal(flows.includes(dead), false, '07-flows 不得再有 ' + dead + ' 规则');
  });
  assert.equal(read('appearance/look-ui.js').includes('syncLookPreview'), false, 'look-ui.js 不得再有 syncLookPreview');
  assert.equal(read('ui-appearance.js').includes('syncLookPreview'), false, 'ui-appearance.js 不得再调 syncLookPreview');
});

