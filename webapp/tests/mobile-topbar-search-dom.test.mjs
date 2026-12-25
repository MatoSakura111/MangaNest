/*
 * 顶栏内嵌搜索 DOM 顺序 + 番剧搜索 .afqbox 左侧清除钮 单元测试。
 *
 *  - 顶栏搜索（chrome.js syncTopBar search-mode 分支）必须先
 *    wrap.appendChild(inp) 再 wrap.insertBefore(clearBtn, inp)：
 *    否则真机点「搜索书库/搜索在线漫画」必抛 NotFoundError（搜索框白屏）。
 *  - ensureFinderClearButtons() 给 .afqbox 注入 .mh-afq-clr 左清除钮，
 *    click 清空 value 并派发 .afqin 原生监听的 input/change 事件。
 *
 * 桩的 insertBefore 做严格校验：ref 不是本节点子节点时必须抛
 * Error("NotFoundError: ...") —— 正是当年漏 appendChild(inp) 的 bug 形态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const SRC = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'chrome.js');
const src = fs.readFileSync(SRC, 'utf8');

/* ---------- 最小 DOM 桩（照 mobile-card-tap.test.mjs 的 El，加严格 insertBefore） ---------- */
class FakeEvent {
  constructor(type, opts) {
    this.type = String(type || '');
    this.bubbles = !!(opts && opts.bubbles);
  }
  preventDefault() { this._pd = true; }
  stopPropagation() { this._sp = true; }
  initEvent(type, bubbles) { this.type = String(type || ''); this.bubbles = !!bubbles; }
}

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this._className = '';
    this.attrs = {};
    this.listeners = {};
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.id = '';
    this.type = '';
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parentNode === this) child.parentNode = null;
    return child;
  }
  /* 严格桩：ref 必须已是本节点子节点，否则抛 NotFoundError（真实 DOM 行为） */
  insertBefore(node, ref) {
    if (!ref || ref === node || this.children.indexOf(ref) === -1) {
      throw new Error("NotFoundError: Failed to execute 'insertBefore' on 'Node': The node before which the new node is to be inserted is not a child of this node.");
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    const i = this.children.indexOf(ref);
    this.children.splice(i, 0, node);
    node.parentNode = this;
    return node;
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  dispatchEvent(evt) {
    (this.listeners[evt.type] || []).slice().forEach((fn) => fn(evt));
    return true;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  focus() { this._focused = true; }
  matches(sel) {
    const s = String(sel).trim();
    if (s.startsWith('.')) return s.slice(1).split('.').every((c) => this._className.split(/\s+/).includes(c));
    if (s.startsWith('#')) return this.id === s.slice(1);
    return false;
  }
  descendants() {
    const out = [];
    const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.descendants().find((n) => n.matches(sel)) || null; }
  querySelectorAll(sel) { return this.descendants().filter((n) => n.matches(sel)); }
}

/* 从 chrome.js 源码抽取完整函数文本（大括号配平），在沙箱里直接执行真实实现 */
function extractFn(name) {
  const start = src.indexOf('function ' + name);
  assert.ok(start >= 0, 'function ' + name + ' must exist in chrome.js');
  let i = src.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  assert.ok(end > start, 'function ' + name + ' braces must balance');
  return src.slice(start, end);
}

function makeBox() {
  const box = new El('span');
  box.className = 'afqbox';
  const inp = new El('input');
  inp.className = 'afqin';
  inp.type = 'search';
  box.appendChild(inp);
  return { box, inp };
}

function runEnsure(box) {
  const doc = {
    body: new El('body'),
    querySelectorAll(sel) { return String(sel) === '.afqbox' ? [box] : []; },
    createElement: (t) => new El(t),
    createEvent: () => new FakeEvent(''),
  };
  const M = { icon: () => null }; /* 桩 icon 返回非 Node → 函数应回退 textContent='×' */
  const sandbox = { document: doc, M, Event: FakeEvent };
  vm.createContext(sandbox);
  vm.runInContext('(' + extractFn('ensureFinderClearButtons') + ')()', sandbox);
}

/* ---------- 用例 1：顶栏搜索先 appendChild(inp) 再 insertBefore，且静态结构齐全 ---------- */
test('顶栏内嵌搜索：inp 先挂入 wrap，clearBtn 再插到 inp 前（NotFoundError 回归）', () => {
  const idxAppend = src.indexOf('wrap.appendChild(inp);');
  const idxInsert = src.indexOf('wrap.insertBefore(clearBtn, inp);');
  assert.ok(idxAppend >= 0, 'must call wrap.appendChild(inp) before insertBefore');
  assert.ok(idxInsert > idxAppend,
    'wrap.insertBefore(clearBtn, inp) must come AFTER wrap.appendChild(inp)');
  /* 番剧清除钮实现与挂载点静态契约 */
  assert.equal(src.includes('function ensureFinderClearButtons'), true);
  assert.equal(src.includes('mh-afq-clr'), true);
  assert.equal(src.includes("box.insertBefore(btn, inp)"), true,
    '清除钮必须插在 .afqin 之前');
  assert.equal(src.includes('M.ensureFinderClearButtons = ensureFinderClearButtons'), true);
  assert.equal(src.includes('try { ensureFinderClearButtons(); } catch (e) { }'), true,
    '必须挂进现有扫描钩子 enhanceSearchInputs');
});

/* ---------- 用例 2：真实函数在桩上注入按钮、位置正确、hidden 联动 ---------- */
test('.afq 左 × 注入：位于 .afqin 之前，input 联动 hidden', () => {
  const { box, inp } = makeBox();
  runEnsure(box);

  const btns = box.querySelectorAll('.mh-afq-clr');
  assert.equal(btns.length, 1, '首次调用应创建 1 个 .mh-afq-clr');
  const btn = btns[0];
  assert.equal(btn.type, 'button');
  assert.equal(btn.getAttribute('aria-label'), '清空');
  assert.equal(box.children.indexOf(btn) < box.children.indexOf(inp), true,
    '按钮必须位于 .afqin 之前');
  assert.equal(btn.hidden, true, '初始 value 为空 → hidden');

  /* 输入 → input 事件 → hidden 变 false */
  inp.value = 'abc';
  inp.dispatchEvent(new FakeEvent('input'));
  assert.equal(btn.hidden, false, 'input 后 hidden 必须联动为 false');

  /* 幂等：再次调用不重建 */
  runEnsure(box);
  assert.equal(box.querySelectorAll('.mh-afq-clr').length, 1);
});

/* ---------- 用例 3：click 清空 + 派发原生 input + 幂等不重建 ---------- */
test('.afq 左 × click：清空 value、派发原生 input 监听、重复调用不重建', () => {
  const { box, inp } = makeBox();
  let nativeInputHits = 0;
  inp.addEventListener('input', () => { nativeInputHits += 1; }); /* 模拟 finder/search.js:467 */
  runEnsure(box);
  const btn = box.querySelector('.mh-afq-clr');

  inp.value = '链锯人';
  inp.dispatchEvent(new FakeEvent('input'));
  assert.equal(btn.hidden, false);
  nativeInputHits = 0; /* 只统计 click 清空触发的一次 */

  btn.dispatchEvent(new FakeEvent('click'));
  assert.equal(inp.value, '', 'click 后必须清空 value');
  assert.equal(btn.hidden, true, 'click 后按钮隐藏');
  assert.equal(nativeInputHits, 1, '清空必须派发一次原生 input 事件');

  /* 再次调用：不重复创建，且 hidden 同步正确 */
  inp.value = 'abc';
  runEnsure(box);
  assert.equal(box.querySelectorAll('.mh-afq-clr').length, 1, '幂等：不得重复创建');
  assert.equal(box.querySelector('.mh-afq-clr').hidden, false, '已有按钮按 value 同步 hidden');
});

/* ---------- syncTopBar 桩环境：复用 chrome.js 真实实现，校验 topbarKey 缓存自愈 ---------- */
function attachClassList(el) {
  const has = (c) => el._className.split(/\s+/).includes(c);
  el.classList = {
    contains: (c) => has(c),
    add: (c) => { if (!has(c)) el._className = (el._className + ' ' + c).trim(); },
    remove: (c) => { el._className = el._className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
    toggle: (c, force) => {
      const on = force === undefined ? !has(c) : !!force;
      if (on && !has(c)) el._className = (el._className + ' ' + c).trim();
      if (!on && has(c)) el._className = el._className.split(/\s+/).filter((x) => x && x !== c).join(' ');
      return on;
    },
  };
  return el;
}

function makeSyncTopBarEnv() {
  const body = attachClassList(new El('body'));
  body.setAttribute('data-tab', 'lib');
  const bar = attachClassList(new El('header'));
  bar.removeAttribute = (k) => { delete bar.attrs[k]; };
  const left = attachClassList(new El('div'));
  left.className = 'mh-top-l';
  const right = attachClassList(new El('div'));
  right.className = 'mh-top-r';
  bar.appendChild(left);
  bar.appendChild(right);
  const state = { topbarKey: '', libSearchOpen: false, lookSub: '', setSub: '', setSubLabel: '', topbarEl: bar };
  const doc = {
    body,
    activeElement: null,
    createElement: (t) => new El(t),
    getElementById: () => null,
    querySelector: () => null,
  };
  const M = {
    state,
    isMobileNow: () => true,
    isSubPageActive: () => false,
    icon: () => new El('svg'),
    syncMobileHistoryStack: () => {},
    LOOK_SUB_META: {},
  };
  const mkBtn = () => new El('button');
  const sandbox = {
    document: doc,
    M,
    root: {},
    ensureTopBar: () => bar,
    makeTopBtn: mkBtn,
    makeTopTextBtn: () => new El('button'),
    makeTopBack: mkBtn,
    closeLibInlineSearch: () => {},
    setLocalLibSearchValue: () => {},
    setOnlineSearchValue: () => {},
    clearOnlineSearch: () => {},
    openStoreSwitch: () => {},
    openLibMoreSheet: () => {},
    openAnimeSortSheet: () => {},
    setTimeout: () => 0,
    Event: FakeEvent,
  };
  vm.createContext(sandbox);
  const syncTopBar = vm.runInContext('(' + extractFn('syncTopBar') + ')', sandbox);
  return { bar, left, right, state, syncTopBar };
}

/* ---------- 用例 4：搜索框被外部清空（构建中断）后，再次 syncTopBar 必须自愈重建 ---------- */
test('顶栏搜索：输入框被清空后再次 syncTopBar 会重建', () => {
  const { bar, left, state, syncTopBar } = makeSyncTopBarEnv();
  state.libSearchOpen = true;
  syncTopBar();
  assert.ok(bar.querySelector('.mh-top-sin'), '首次进入搜索态应存在 .mh-top-sin');
  assert.equal(bar.classList.contains('search-mode'), true);

  /* 模拟构建被中断：左槽搜索盒被移走，但 topbarKey 缓存仍在 */
  const sbox = left.querySelector('.mh-top-sbox');
  assert.ok(sbox, '搜索盒应挂在左槽');
  left.removeChild(sbox);
  assert.equal(bar.querySelector('.mh-top-sin'), null, '输入框已缺失');

  syncTopBar();
  assert.ok(bar.querySelector('.mh-top-sin'), '输入框缺失时命中缓存也必须强制重建');
  assert.equal(bar.classList.contains('search-mode'), true, '重建后仍保持 search-mode');
});

/* ---------- 用例 5：非搜索态左右槽被清空后，再次 syncTopBar 必须自愈重建 ---------- */
test('顶栏非搜索态：左右槽被清空后再次 syncTopBar 会重建', () => {
  const { bar, left, right, syncTopBar } = makeSyncTopBarEnv();
  syncTopBar();
  assert.ok(left.children.length > 0, '首次构建左槽应有内容');
  assert.ok(right.children.length > 0, '首次构建右槽应有内容');

  while (left.children.length) left.removeChild(left.children[0]);
  while (right.children.length) right.removeChild(right.children[0]);
  assert.equal(left.children.length + right.children.length, 0);

  syncTopBar();
  assert.ok(left.children.length > 0, '左槽清空后命中缓存也必须强制重建');
  assert.ok(right.children.length > 0, '右槽清空后命中缓存也必须强制重建');
  assert.ok(bar.querySelector('.mh-top-l'), '结构引用仍有效');
});
