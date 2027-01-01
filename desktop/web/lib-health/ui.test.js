'use strict';

/* 库体检弹窗 UI 行为：范围切换复用全站 .seg 分段控件、两范围固定布局不跳、
   切换范围不重建外框、默认范围随入口参数（漫画 / 动画）落位。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    _set: set,
    add(c) { set.add(c); },
    remove(c) { set.delete(c); },
    toggle(c, v) { const on = v === undefined ? !set.has(c) : !!v; if (on) set.add(c); else set.delete(c); return on; },
    contains(c) { return set.has(c); },
  };
}

function makeEl(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [],
    parentNode: null,
    dataset: {},
    _attrs: Object.create(null),
    _handlers: Object.create(null),
    classList: makeClassList(),
  };
  Object.defineProperty(node, 'className', {
    get() { return Array.from(node.classList._set).join(' '); },
    set(v) { node.classList._set.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => node.classList._set.add(c)); },
  });
  Object.defineProperty(node, 'textContent', {
    get() { return node._text || ''; },
    set(v) { node._text = String(v); },
  });
  node.setAttribute = (k, v) => {
    node._attrs[k] = String(v);
    if (k === 'class') { node.className = v; }
  };
  node.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(node._attrs, k) ? node._attrs[k] : null);
  node.appendChild = (c) => { node.children.push(c); if (c) c.parentNode = node; return c; };
  node.removeChild = (c) => { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); if (c && c.parentNode === node) c.parentNode = null; return c; };
  node.addEventListener = (t, fn) => { (node._handlers[t] = node._handlers[t] || []).push(fn); };
  node.__fire = (t, ev) => { (node._handlers[t] || []).forEach((fn) => fn(ev || {})); };
  return node;
}

function matches(node, sel) {
  const s = String(sel).trim();
  if (!s) return false;
  if (s[0] === '.') return node.classList.contains(s.slice(1));
  return node.tagName === s.toUpperCase();
}
function descend(node, out) {
  for (const ch of node.children) { out.push(ch); descend(ch, out); }
  return out;
}
function attachQuery(node) {
  node.querySelectorAll = (sel) => {
    const sels = String(sel).split(',').map((x) => x.trim()).filter(Boolean);
    return descend(node, []).filter((el) => sels.some((s) => matches(el, s)));
  };
  node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
}

function scopeButtons(scopeSeg) {
  return scopeSeg.children.filter((c) => c.tagName === 'BUTTON');
}
function activeText(scopeSeg) {
  const on = scopeButtons(scopeSeg).filter((b) => b.classList.contains('on'));
  assert.equal(on.length, 1, '范围 .seg 内应恰好一个按钮带 .on');
  return on[0].textContent;
}

function loadUi() {
  const window = {};
  const segCalls = [];
  const sandbox = {
    window,
    console,
    performance: { now: () => 0 },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Promise, Math, JSON, Date, Array, Object, String, Number, Set, Map,
    normPath: (s) => String(s == null ? '' : s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
    DedupD2: {
      bookKeyOf: (b, norm, isArch) => {
        const p = norm(b.path || b.folder || '');
        return p ? ((isArch(b) ? 'p:' : 'f:') + p) : '';
      },
    },
  };
  window.normPath = sandbox.normPath;
  window.DedupD2 = sandbox.DedupD2;

  const document = {
    createElement: (t) => { const n = makeEl(t); attachQuery(n); return n; },
  };
  sandbox.document = document;

  // 最小 MHUI.modalShell：只造 box/wrap，供 ui.js 往里 appendChild
  const MHUI = {
    modalShell() {
      const wrap = makeEl('div'); attachQuery(wrap);
      const box = makeEl('div'); attachQuery(box);
      wrap.appendChild(box);
      return { wrap, box, close() {}, promise: Promise.resolve() };
    },
  };
  sandbox.MHUI = MHUI;
  window.MHUI = MHUI;
  sandbox.SEG = { sync(el) { segCalls.push(el); } };
  window.SEG = sandbox.SEG;
  window.LIB = { books: [] };

  vm.createContext(sandbox);
  vm.runInContext(read('ui-empty.js'), sandbox, { filename: 'ui-empty.js' });
  vm.runInContext(read('lib-health/audit.js'), sandbox, { filename: 'audit.js' });
  vm.runInContext(read('lib-health/export.js'), sandbox, { filename: 'export.js' });
  vm.runInContext(read('lib-health/ui.js'), sandbox, { filename: 'ui.js' });
  return { window, sandbox, segCalls };
}

function openScope(window, scope) {
  window.openLibHealth(scope);
  // modalShell 每次新建；取最近一次 append 到 body 的 box：
  // 这里通过 activeShell 暴露的 window 拿不到，改为在 modalShell 里记录。
  return window.__lastBox;
}

/* 让 loadUi 记录最近一次 box，便于断言（重写 modalShell 引用）。 */
function loadUiTracked() {
  const ctx = loadUi();
  // 重新包一层：替换 sandbox.MHUI.modalShell 记录 box
  const real = ctx.sandbox.MHUI.modalShell;
  ctx.sandbox.MHUI.modalShell = function (opts) {
    const shell = real.apply(this, arguments);
    ctx.window.__lastBox = shell.box;
    return shell;
  };
  return ctx;
}

test('入口默认范围：openLibHealth("anime") 落动画，openLibHealth()/("manga") 落漫画', () => {
  const { window } = loadUiTracked();
  window.openLibHealth('anime');
  let box = window.__lastBox;
  let scopeSeg = box.querySelector('.seg');
  assert.ok(scopeSeg, '应存在范围 .seg 控件');
  assert.equal(activeText(scopeSeg), '动画');

  window.openLibHealth();
  box = window.__lastBox;
  scopeSeg = box.querySelector('.seg');
  assert.equal(activeText(scopeSeg), '漫画');

  window.openLibHealth('manga');
  box = window.__lastBox;
  assert.equal(activeText(box.querySelector('.seg')), '漫画');
});

test('范围控件用全站 .seg（含 .seg-thumb + button.on），无自造 .lh-scope-btn 皮肤', () => {
  const { window, segCalls } = loadUiTracked();
  window.openLibHealth('manga');
  const box = window.__lastBox;
  const scopeSeg = box.querySelector('.seg');
  assert.ok(scopeSeg.classList.contains('lh-scope'), '范围控件应带 lh-scope 语义类');
  assert.ok(scopeSeg.classList.contains('seg'), '范围控件应复用 .seg');
  assert.ok(scopeSeg.querySelector('.seg-thumb'), '范围控件应含 .seg-thumb 滑块');
  assert.equal(scopeButtons(scopeSeg).length, 2, '范围控件应为两个分段按钮');
  assert.equal(box.querySelectorAll('.lh-scope-btn').length, 0, '不应再残留自造 .lh-scope-btn');
  assert.ok(segCalls.some((el) => el === scopeSeg), '打开时应 SEG.sync 该 .seg');
});

test('布局固定：范围/搜索在同一固定行，chips 独立成行且不在该行内', () => {
  const { window } = loadUiTracked();
  window.openLibHealth('anime');
  const box = window.__lastBox;
  const toolRow = box.querySelector('.lh-toolrow');
  const chips = box.querySelector('.lh-chips');
  const search = box.querySelector('.lh-search');
  const scopeSeg = box.querySelector('.seg');
  assert.ok(toolRow, '应有固定工具行 .lh-toolrow');
  assert.ok(chips, '应有 chips 行 .lh-chips');
  assert.ok(search, '应有搜索框 .lh-search');
  assert.ok(descend(toolRow, []).includes(scopeSeg), '范围控件应在工具行内');
  assert.ok(descend(toolRow, []).includes(search), '搜索框应在工具行内');
  assert.ok(!descend(toolRow, []).includes(chips), 'chips 应是工具行的独立兄弟行，避免挤动范围/搜索');
  assert.ok(descend(box, []).includes(chips), 'chips 行应在弹窗内');
});

test('切换范围不重建外框：box/toolRow/范围 .seg 节点保持同一份，仅重排 chips 与正文', () => {
  const { window, segCalls } = loadUiTracked();
  window.openLibHealth('anime');
  const box = window.__lastBox;
  const toolRow = box.querySelector('.lh-toolrow');
  const scopeSeg = box.querySelector('.seg');
  const chips = box.querySelector('.lh-chips');
  const before = segCalls.length;

  const mangaBtn = scopeButtons(scopeSeg).find((b) => b.textContent === '漫画');
  assert.ok(mangaBtn, '应找到「漫画」范围按钮');
  mangaBtn.__fire('click');

  assert.equal(window.__lastBox, box, '切换范围后外框 box 不应重建');
  assert.equal(box.querySelector('.seg'), scopeSeg, '范围 .seg 节点不应重建');
  assert.equal(box.querySelector('.lh-toolrow'), toolRow, '工具行节点不应重建');
  assert.equal(box.querySelector('.lh-chips'), chips, 'chips 容器节点不应重建（仅内部重排）');
  assert.equal(activeText(scopeSeg), '漫画', '切换后选中态应移到漫画');
  assert.ok(segCalls.length > before && segCalls[segCalls.length - 1] === scopeSeg, '切换后应 SEG.sync 同一 .seg 滑块');
});

test('空态统一走 MHUI.empty：空库打开体检输出统一组件并保留标题/说明', () => {
  const ctx = loadUiTracked();
  const calls = [];
  const realEmpty = ctx.window.MHUI.empty;
  ctx.window.MHUI.empty = function (opts) {
    calls.push(opts);
    return realEmpty(opts);
  };
  ctx.window.openLibHealth('manga');
  assert.ok(calls.length >= 1, '渲染空态应调用 MHUI.empty');
  assert.equal(calls[0].title, '尚未加载本地书库条目');
  assert.ok(String(calls[0].desc).indexOf('请先进入漫画库') >= 0);
  const box = ctx.window.__lastBox;
  const host = box.querySelectorAll('div').find((n) => typeof n.innerHTML === 'string'
    && n.innerHTML.indexOf('class="mh-empty"') >= 0);
  assert.ok(host, 'body 内应挂入统一组件 HTML');
  assert.ok(host.innerHTML.indexOf('data-state="empty"') >= 0);
  assert.ok(host.innerHTML.indexOf('class="mh-empty-b"') >= 0);
});
