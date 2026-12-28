'use strict';
/* 外观页玻璃预设卡与阅读器色板圆点回归（真函数，不是字符串假断言）。
   1) 用 vm + 轻量 DOM stub 跑真实 renderGlassPresets / markGlassPreset：
      - 8 套顺序与名称与 GLASS_PRESETS 一致；
      - 生成 .glasscard[data-i]，不再生成 .gc-prev / 卡内 <i> 描述 / .gc-dot；
      - desc 只进 aria-label，不写 title / data-tip；
      - 点击卡片触发 applyGlassPreset(i)；
      - markGlassPreset 同步 .on 与 aria-pressed。
   2) 解析真实 index.html：外观页 #readerBgPick 的 .rbgdot[data-rbgpick] 仍是 6 个、data 值不变。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

/* ---------------- 轻量 DOM stub ---------------- */
const ALL_NODES = [];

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
    const classes = String(sel).split(',').map((s) => s.trim().replace(/^\./, '')).filter(Boolean);
    const out = [];
    (function walk(n) {
      for (const ch of n.children) {
        if (classes.some((c) => ch.classList.contains(c))) out.push(ch);
        walk(ch);
      }
    })(node);
    return out;
  };
  node.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
  ALL_NODES.push(node);
  return node;
}

function loadLookUi() {
  ALL_NODES.length = 0;
  const byId = new Map();
  const document = {
    createElement(tag) { return makeEl(tag); },
    createElementNS(ns, tag) { const n = makeEl(tag); n.namespaceURI = ns; return n; },
    getElementById(id) { return byId.get(id) || null; },
    querySelectorAll() { return []; },
    body: makeEl('body'),
  };
  const glassPresets = makeEl('div');
  glassPresets.id = 'glassPresets';
  byId.set('glassPresets', glassPresets);

  const sandbox = {
    console, Object, Array, String, Number, Math, JSON, Set, Map, Date, Promise,
    document,
    $: (id) => byId.get(id) || null,
    look: {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  // 真实模块按浏览器加载顺序串接；core 声明常量/纯函数，look-ui 声明渲染函数。
  const exportTail = '\n;this.__api = { GP: GLASS_PRESETS, render: renderGlassPresets,'
    + ' mark: markGlassPreset, apply: applyGlassPreset, matches: glassPresetMatches };';
  vm.runInContext(read('look-core.js') + '\n' + read('appearance/look-ui.js') + exportTail, sandbox);
  return { sandbox, document, glassPresets, api: sandbox.__api };
}

/* ---------------- 1) 玻璃预设卡结构与交互 ---------------- */
test('1) renderGlassPresets：8 套顺序/名称一致、材质色板卡、无假窗口/无卡内小字、点击与 aria 同步', () => {
  const { sandbox, glassPresets, api } = loadLookUi();
  const EXPECTED = ['深空石墨', '曜石黑', '极光青', '暗夜釉色', '冷雾冰', '白玉', '奶油纸', '青瓷'];
  const childByTag = (node, tag) => node.children.find((c) => c.tagName === tag.toUpperCase());

  assert.equal(api.GP.length, 8, 'GLASS_PRESETS 必须是 8 套');
  assert.deepEqual(Array.from(api.GP, (p) => p.name), EXPECTED, '8 套顺序与名称不得改动');

  api.render();

  const cards = glassPresets.querySelectorAll('.glasscard');
  assert.equal(cards.length, 8, '应生成 8 张 .glasscard');
  assert.deepEqual(Array.from(cards, (c) => c.dataset.i), ['0', '1', '2', '3', '4', '5', '6', '7']);

  cards.forEach((card, i) => {
    const p = api.GP[i];
    assert.equal(card.tagName, 'BUTTON', '预设卡应是 button');
    assert.equal(card.classList.contains('gc-prev'), false, '不得再有 .gc-prev 假窗口');
    // 名称：<b> 一行；desc 只进 aria-label
    const b = childByTag(card, 'b');
    assert.ok(b, '每张卡应有 <b> 名称');
    assert.equal(b.textContent, p.name, '名称文本应为预设名');
    assert.equal(card.getAttribute('aria-label'), p.name + '：' + p.desc, 'desc 只作为 aria-label 补充语义');
    assert.equal(card.getAttribute('title'), null, '不得使用 title（避免悬停浮签）');
    assert.equal(card.getAttribute('data-tip'), null, '不得使用 data-tip');
    assert.equal(card.getAttribute('aria-pressed'), 'false', '默认 aria-pressed=false');
    // 色板：.gp-plate + 强调色带；--gc-* 内联变量挂卡片根（手机 shim 亦可读）
    const plate = card.querySelectorAll('.gp-plate')[0];
    assert.ok(plate, '每张卡应有 .gp-plate 色板');
    assert.ok(card.querySelectorAll('.gp-accbar')[0], '色板应有强调色带 .gp-accbar');
    assert.equal(card.querySelectorAll('.gp-sheen').length, 0, '色板不得再有骨架高光条 .gp-sheen');
    assert.equal(card.style.getPropertyValue('--gc-bg'), p.look.bg);
    assert.equal(card.style.getPropertyValue('--gc-tint'), p.look.glassTint);
    assert.equal(card.style.getPropertyValue('--gc-acc'), p.look.accent);
    // 选中徽标：SVG check path
    const tick = card.querySelectorAll('.gp-tick')[0];
    assert.ok(tick, '每张卡应有 .gp-tick 对勾徽标');
    const svg = childByTag(tick, 'svg');
    assert.ok(svg, '对勾应有 svg');
    const cp = svg.children[0];
    assert.equal(cp.tagName, 'PATH');
    assert.equal(cp.getAttribute('d'), 'M20 6 9 17l-5-5', '勾应使用 check 图标几何');
  });

  // 旧假窗口/卡内描述/旧圆点等类名彻底消失
  const createdClasses = ALL_NODES.map((n) => n.className).join(' ');
  for (const dead of ['gc-prev', 'gc-bar', 'gc-grid', 'gc-dot', 'gc-swatch', 'gc-check', 'gc-label', 'gp-sheen']) {
    assert.equal(createdClasses.includes(dead), false, '不得再生成 .' + dead);
  }
  assert.equal(ALL_NODES.some((n) => n.innerHTML.includes('gc-bar')), false, '不得再用 innerHTML 拼假窗口');

  // 点击走 applyGlassPreset(i)
  const calls = [];
  sandbox.applyGlassPreset = (i) => calls.push(i);
  cards[2].onclick();
  cards[7].onclick();
  assert.deepEqual(calls, [2, 7], '点击卡片应调用 applyGlassPreset 对应下标');

  // markGlassPreset 同步 .on 与 aria-pressed（look 命中第 5 套白玉）
  sandbox.look = Object.assign({}, api.GP[5].look);
  api.mark();
  cards.forEach((card, i) => {
    assert.equal(card.classList.contains('on'), i === 5, '只有命中套为 .on：' + i);
    assert.equal(card.getAttribute('aria-pressed'), i === 5 ? 'true' : 'false', 'aria-pressed 同步：' + i);
  });
});

/* ---------------- 2) 阅读器色板圆点契约 ---------------- */
test('2) index.html：#readerBgPick 仍为 6 个 .rbgdot[data-rbgpick]，data 值不变', () => {
  const index = read('index.html');
  const start = index.indexOf('id="readerBgPick"');
  assert.ok(start > 0, 'index.html 应保留 #readerBgPick');
  const seg = index.slice(start, index.indexOf('</div>', start));

  const values = [];
  const re = /data-rbgpick="([^"]+)"/g;
  let m;
  while ((m = re.exec(seg)) !== null) values.push(m[1]);
  assert.deepEqual(values, ['ink', 'pine', 'navy', 'clay', 'xuan', 'snow'],
    '6 个阅读器底色圆点的 data 值/顺序不得改动');
  assert.equal((seg.match(/class="rbgdot"/g) || []).length, 6, '应有 6 个 class="rbgdot" 圆点');
  assert.equal((seg.match(/<i><\/i>/g) || []).length, 6, '每个圆点保留 <i> 可见色块子节点');
});
