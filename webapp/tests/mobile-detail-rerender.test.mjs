/*
 * 手机端详情归一模块（webapp/web-shim/mobile/detail.js → M.normalizeDetailDom）
 * 「重绘与交互边界」测试 — 新契约（原生 DOM + CSS Grid，不再创建 .mh-d-flow 等人工容器）：
 *
 *  1. 整段替换重绘（模拟 renderDetail() 重建 .modalbox）后再归一：新骨架正确
 *     标记 mh-dpage/返回箭头，全文档只有外层 1 个 .mh-dpage，无 .mh-d-flow；
 *  2. onsrcHoist 把 .osname 搬进 [data-slot-name] 后再归一：detail.js 不搬标题、
 *     不隐藏标题（hidden 与 parentNode 原值不变，去重交给 CSS）；
 *  3. 滚动钉住与尊重用户交互：首次归一保护窗内外部改 scrollTop 被归零；触发
 *     touchstart 后不再归零；重复 normalize 不重置用户滚动位置；
 *  4. 切回桌面完整还原：移除所有 mh-d-* 标记，返回钮 innerHTML 与 aria-label 恢复。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const SRC = path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'detail.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/* ---------------- 最小 DOM 桩 ---------------- */

const docState = { activeElement: null };

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this._cls = new Set();
    this._text = '';
    this._rawHtml = null;
    this._docRoot = false;
    this.attrs = {};
    this.listeners = {};
    this._listeners = {};
    this.style = {};
    this.hidden = false;
    this.id = '';
    this.title = '';
    this.scrollTop = 0;
  }
  get className() { return Array.from(this._cls).join(' '); }
  set className(v) {
    this._cls = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }
  get classList() {
    const self = this;
    return {
      add(...cs) { cs.forEach((c) => self._cls.add(c)); },
      remove(...cs) { cs.forEach((c) => self._cls.delete(c)); },
      contains(c) { return self._cls.has(c); },
      toggle(c, force) {
        if (force === undefined) { if (self._cls.has(c)) self._cls.delete(c); else self._cls.add(c); }
        else if (force) self._cls.add(c); else self._cls.delete(c);
      },
    };
  }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join('');
    return this._text;
  }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = String(v == null ? '' : v);
    this._rawHtml = null;
  }
  get innerHTML() {
    if (this._rawHtml !== null) return this._rawHtml;
    return this._text + this.children.map((c) => c._outerHtml()).join('');
  }
  set innerHTML(v) {
    const s = String(v == null ? '' : v);
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._text = '';
    this._rawHtml = null;
    if (s) {
      const tokenRe = /<\/?([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
      const stack = [this];
      let m;
      while ((m = tokenRe.exec(s))) {
        if (m[4] !== undefined) {
          stack[stack.length - 1]._text += m[4];
          continue;
        }
        const full = m[0];
        const tag = m[1].toLowerCase();
        const closing = full.startsWith('</');
        if (closing) { if (stack.length > 1) stack.pop(); continue; }
        const el = new El(tag);
        const attrStr = m[2] || '';
        const are = /([\w:-]+)(?:\s*=\s*"([^"]*)")?/g;
        let am;
        while ((am = are.exec(attrStr))) {
          if (am[1]) el.setAttribute(am[1], am[2] === undefined ? '' : am[2]);
        }
        const selfClose = m[3] === '/' || /^(img|input|br|path|circle|rect|line|use)$/.test(tag);
        stack[stack.length - 1].appendChild(el);
        if (!selfClose) stack.push(el);
      }
    }
    this._rawHtml = s;
  }
  _outerHtml() {
    const attrs = [];
    const cls = this.className;
    if (cls) attrs.push('class="' + cls + '"');
    for (const k of Object.keys(this.attrs)) {
      if (k === 'class') continue;
      attrs.push(k + '="' + this.attrs[k] + '"');
    }
    if (this.id && !hasOwn(this.attrs, 'id')) attrs.push('id="' + this.id + '"');
    return '<' + this.tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>'
      + this.innerHTML + '</' + this.tag + '>';
  }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return !!(n._docRoot);
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    this._rawHtml = null;
    return child;
  }
  insertBefore(node, ref) {
    if (node.parentNode) node.parentNode.removeChild(node);
    const i = ref ? this.children.indexOf(ref) : -1;
    node.parentNode = this;
    if (i >= 0) this.children.splice(i, 0, node); else this.children.push(node);
    this._rawHtml = null;
    return node;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parentNode === this) child.parentNode = null;
    this._rawHtml = null;
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(node) {
    let n = node;
    while (n) { if (n === this) return true; n = n.parentNode; }
    return false;
  }
  setAttribute(k, v) {
    const s = String(v);
    this.attrs[k] = s;
    if (k === 'id') this.id = s;
    if (k === 'title') this.title = s;
    if (k === 'class') this.className = s;
  }
  getAttribute(k) {
    if (k === 'id') return this.id || (hasOwn(this.attrs, 'id') ? this.attrs.id : null);
    if (k === 'title' && !hasOwn(this.attrs, 'title')) return this.title || null;
    return hasOwn(this.attrs, k) ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    if (k === 'id') return !!this.id;
    if (k === 'title') return hasOwn(this.attrs, 'title') || !!this.title;
    return hasOwn(this.attrs, k);
  }
  removeAttribute(k) {
    delete this.attrs[k];
    if (k === 'id') this.id = '';
    if (k === 'title') this.title = '';
    if (k === 'class') this._cls = new Set();
  }
  addEventListener(type, fn) {
    if (typeof fn !== 'function') return;
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners[type];
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatch(type, extra) {
    const ev = Object.assign({
      type, target: this, currentTarget: this,
      preventDefault() {}, stopPropagation() {},
    }, extra || {});
    const arr = (this._listeners[type] || []).slice();
    for (const fn of arr) fn(ev);
    return arr.length;
  }
  matches(sel) {
    const s = String(sel).trim();
    if (s.startsWith('#')) return this.id === s.slice(1);
    if (s.startsWith('.') && !s.includes('[')) {
      return s.slice(1).split('.').every((c) => this._cls.has(c));
    }
    const am = /^([a-zA-Z][\w-]*)?((?:\.[\w-]+)*)((?:\[[\w-]+(?:="[^"]*")?\])*)$/.exec(s);
    if (am) {
      if (am[1] && this.tag !== am[1].toLowerCase()) return false;
      for (const c of (am[2] || '').split('.').filter(Boolean)) if (!this._cls.has(c)) return false;
      const attrRe = /\[([\w-]+)(?:="([^"]*)")?\]/g;
      let m;
      while ((m = attrRe.exec(am[3] || ''))) {
        const v = this.getAttribute(m[1]);
        if (m[2] === undefined) { if (v === null) return false; }
        else if (v !== m[2]) return false;
      }
      return true;
    }
    return this.tag === s.toLowerCase();
  }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) { if (cur.matches(sel)) return cur; cur = cur.parentNode; }
    return null;
  }
  descendants() {
    const out = [];
    const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) {
    for (const part of String(sel).split(',')) {
      const hit = this.descendants().find((n) => n.matches(part.trim()));
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel) {
    const seen = new Set();
    const out = [];
    for (const part of String(sel).split(',')) {
      const p = part.trim();
      for (const n of this.descendants()) {
        if (seen.has(n)) continue;
        if (n.matches(p)) { seen.add(n); out.push(n); }
      }
    }
    return out;
  }
}

/* ---------------- 模块加载（vm 沙箱；isMobileNow 可切换） ---------------- */

function loadDetail({ mobile }) {
  const state = { mobile: !!mobile };
  const body = new El('body');
  body._docRoot = true;
  docState.activeElement = body;
  const document = {
    body,
    nodeType: 9,
    get activeElement() { return docState.activeElement; },
    createElement: (t) => new El(t),
    createElementNS: (ns, t) => new El(t),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
  };
  const M = { isMobileNow: () => state.mobile, icon: () => null };
  const sandbox = {
    document,
    Element: El,
    setTimeout,
    clearTimeout,
    console,
    queueMicrotask: (fn) => { Promise.resolve().then(fn); },
    requestAnimationFrame: (fn) => { fn(); return 0; },
    addEventListener() {},
    MutationObserver: undefined,
  };
  sandbox.window = sandbox;
  sandbox.MHWEB = { _m: M };
  sandbox.window.MHWEB = sandbox.MHWEB;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);
  return { M, document, body, state };
}

/* ---------------- 在线番剧详情骨架（模拟 online-src/detail.js renderDetail 产物） ---------------- */

const CLOSE_HTML = '<svg class="ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const ARROW_A = 'M19 12H5';
const ARROW_B = 'M11 18l-6-6 6-6';

function buildOnlineDetail(doc) {
  const el = (tag) => doc.createElement(tag);
  const modal = el('div');
  modal.className = 'modal anidetail dl-c ondetail-dlg';
  const box = el('div');
  box.className = 'modalbox';
  modal.appendChild(box);
  const mhead = el('div');
  mhead.className = 'mhead';
  const closeBtn = el('button');
  closeBtn.className = 'ghost small iconbtn';
  closeBtn.setAttribute('data-a', 'close');
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.innerHTML = CLOSE_HTML;
  const headTitle = el('b');
  headTitle.className = 'mhead-title';
  headTitle.textContent = '详情';
  mhead.appendChild(closeBtn);
  mhead.appendChild(headTitle);
  box.appendChild(mhead);
  const mbody = el('div');
  mbody.className = 'mbody';
  box.appendChild(mbody);

  const left = el('aside');
  left.className = 'dlleft';
  const cov = el('div');
  cov.className = 'andetcov';
  left.appendChild(cov);
  const src = el('div');
  src.className = 'cardosrc';
  left.appendChild(src);
  const il = el('div');
  il.className = 'infolist';
  il.textContent = '首播：2026 / 话数：12';
  left.appendChild(il);
  mbody.appendChild(left);

  const right = el('div');
  right.className = 'dlright';
  const main = el('div');
  main.className = 'cardmain';
  const nameRow = el('div');
  nameRow.className = 'osnamerow';
  const slot = el('span');
  slot.className = 'cardosname';
  slot.setAttribute('data-slot-name', '');
  nameRow.appendChild(slot);
  const osname = el('h3');
  osname.className = 'osname';
  osname.textContent = '初始标题';
  nameRow.appendChild(osname);
  main.appendChild(nameRow);
  const acts = el('div');
  acts.className = 'ondacts';
  const readOne = el('button');
  readOne.id = 'onReadOne';
  readOne.textContent = '立即阅读';
  acts.appendChild(readOne);
  const dfav = el('button');
  dfav.id = 'onDFav';
  dfav.textContent = '收藏';
  acts.appendChild(dfav);
  main.appendChild(acts);
  const desc = el('div');
  desc.className = 'carddesc';
  desc.textContent = '简介文本……';
  main.appendChild(desc);
  right.appendChild(main);
  const rnav = el('div');
  rnav.className = 'dlrightnav';
  const dlrnav = el('div');
  dlrnav.className = 'dlrnav';
  const find = el('input');
  find.id = 'onChFind';
  find.className = 'onchfind';
  find.setAttribute('type', 'search');
  find.setAttribute('value', 'ab');
  dlrnav.appendChild(find);
  rnav.appendChild(dlrnav);
  right.appendChild(rnav);
  const chs = el('div');
  chs.className = 'ondet-chs';
  for (const e of ['1', '2']) {
    const ch = el('button');
    ch.className = 'onch';
    ch.setAttribute('data-e', e);
    ch.textContent = '第 ' + e + ' 话';
    chs.appendChild(ch);
  }
  right.appendChild(chs);
  mbody.appendChild(right);
  const foot = el('div');
  foot.className = 'mfoot';
  const play = el('button');
  play.className = 'primary';
  play.setAttribute('data-a', 'play');
  play.textContent = '播放第一集';
  foot.appendChild(play);
  box.appendChild(foot);

  return { modal, box, mhead, closeBtn, headTitle, mbody, left, cov, right, main, nameRow, slot, osname, acts, readOne, dfav, desc, rnav, find, chs, foot, play };
}

function assertNoLegacyFlow(root) {
  for (const cls of ['mh-d-flow', 'mh-d-hero', 'mh-d-acts', 'mh-d-eps', 'mh-d-desc', 'mh-d-meta']) {
    assert.equal(root.querySelector('.' + cls), null, `不应存在旧容器 .${cls}`);
  }
}

function countDpageIn(modal) {
  let n = modal.classList.contains('mh-dpage') ? 1 : 0;
  n += modal.querySelectorAll('.mh-dpage').length;
  return n;
}

function assertBackArrow(btn) {
  assert.equal(btn.getAttribute('data-a'), 'close', 'data-a="close" 应保留');
  assert.equal(btn.classList.contains('mh-d-mainback'), true, '返回钮应有 mh-d-mainback');
  assert.equal(btn.classList.contains('mh-d-backbtn'), true, '返回钮应有 mh-d-backbtn');
  assert.equal(btn.getAttribute('aria-label'), '返回');
  assert.ok(btn.innerHTML.includes('<svg'), '返回钮 innerHTML 应含 <svg');
  assert.ok(
    btn.innerHTML.includes(ARROW_A) || btn.innerHTML.includes(ARROW_B),
    '返回钮 innerHTML 应含左箭头 path'
  );
  assert.equal((btn.innerHTML.match(/<svg/g) || []).length, 1, '返回钮只应有 1 个 svg');
}

/* ---------------- 4 个核心用例 ---------------- */

test('1. 整段替换重绘后再归一：新骨架被标记、单份外层 .mh-dpage、无 .mh-d-flow', () => {
  const { M, document, body } = loadDetail({ mobile: true });
  const built = buildOnlineDetail(document);
  const modal = built.modal;
  body.appendChild(modal);

  M.normalizeDetailDom(document);
  const oldClose = built.closeBtn;
  const oldBtn = built.readOne;
  assert.equal(modal.classList.contains('mh-dpage'), true, '首次归一外层应有 mh-dpage');
  assertNoLegacyFlow(modal);
  assert.equal(countDpageIn(modal), 1, '首次归一只应有 1 个 .mh-dpage');
  assertBackArrow(oldClose);

  // 模拟 renderDetail()：把 .modalbox 整段换成全新未归一骨架（全新节点引用）
  const fresh = document.createElement('div');
  fresh.className = 'modalbox';
  const rebuilt = buildOnlineDetail(document);
  while (rebuilt.modal.children.length) fresh.appendChild(rebuilt.modal.children[0]);
  modal.removeChild(modal.children[0]);
  modal.appendChild(fresh);

  const newCloseBefore = modal.querySelector('.mh-d-mainback');
  assert.equal(newCloseBefore, null, '重绘后的新骨架尚未归一');
  const newClose = rebuilt.closeBtn;
  assert.notEqual(newClose, oldClose, '重绘后返回钮应是全新节点实例');
  const newRead = rebuilt.readOne;
  assert.notEqual(newRead, oldBtn, '重绘后主按钮应是全新节点实例');
  assert.equal(newClose.getAttribute('aria-label'), '关闭');

  M.normalizeDetailDom(document);

  assert.equal(modal.classList.contains('mh-dpage'), true, '重绘再归一后外层仍应有 mh-dpage');
  assert.equal(countDpageIn(modal), 1, '重绘再归一后全树仍只有 1 个 .mh-dpage');
  assert.equal(document.querySelectorAll('.mh-dpage').length, 1, '文档级只有 1 个 .mh-dpage（外层）');
  assertNoLegacyFlow(modal);
  assertBackArrow(newClose);
  assert.equal(modal.querySelector('#onReadOne'), newRead, '归一不应重建节点');
  assert.equal(newRead.parentNode, rebuilt.acts, '新骨架按钮 parentNode 不变');
  assert.equal(rebuilt.cov.parentNode, rebuilt.left, '新骨架封面 parentNode 不变');
  assert.equal(rebuilt.main.parentNode, rebuilt.right);
  assert.equal(rebuilt.desc.parentNode, rebuilt.main);
  assert.equal(rebuilt.chs.parentNode, rebuilt.right);
  assert.equal(rebuilt.foot.parentNode, rebuilt.box);
  assert.equal(rebuilt.headTitle.classList.contains('mh-d-subhide'), true, '.mhead 其它子元素应加 mh-d-subhide');
});

test('2. onsrcHoist 后重绘/再归一：不搬标题、不 hidden 任何标题节点（去重全交给 CSS）', () => {
  const { M, document, body } = loadDetail({ mobile: true });
  const built = buildOnlineDetail(document);
  const modal = built.modal;
  body.appendChild(modal);
  M.normalizeDetailDom(document);

  const slot = built.slot;
  const osname = built.osname;
  const nameRow = built.nameRow;
  const main = built.main;
  assert.equal(osname.parentNode, nameRow, '首次归一不应搬动 .osname');
  assert.equal(osname.hidden, false, '首次归一不应隐藏 .osname');
  assert.equal(slot.hidden, false, '首次归一不应隐藏 [data-slot-name]');

  // 模拟 onsrcHoist：把 .osname 挪进 [data-slot-name] 槽位并改名
  slot.appendChild(osname);
  osname.textContent = '新源标题';
  const parentsBefore = {
    osname: osname.parentNode, slot: slot.parentNode, nameRow: nameRow.parentNode, main: main.parentNode,
  };
  const hiddenBefore = { osname: osname.hidden, slot: slot.hidden, nameRow: nameRow.hidden };

  M.normalizeDetailDom(document);

  assert.equal(osname.parentNode, parentsBefore.osname, 'hoist 后 .osname parentNode 不应改变');
  assert.equal(osname.parentNode, slot);
  assert.equal(slot.parentNode, parentsBefore.slot, '槽位 parentNode 不应改变');
  assert.equal(slot.parentNode, nameRow);
  assert.equal(nameRow.parentNode, parentsBefore.nameRow);
  assert.equal(main.parentNode, parentsBefore.main);
  assert.equal(osname.hidden, hiddenBefore.osname, '.osname hidden 应保持原值');
  assert.equal(slot.hidden, hiddenBefore.slot, '槽位 hidden 应保持原值');
  assert.equal(nameRow.hidden, hiddenBefore.nameRow, '.osnamerow hidden 应保持原值');
  assert.equal(osname.hidden, false);
  assert.equal(slot.hidden, false);
  assert.notEqual(osname.style.display, 'none', '.osname 不应被内联 display:none');
  assert.notEqual(slot.style.display, 'none', '槽位不应被内联 display:none');
  assert.equal(osname.textContent, '新源标题');
  assert.equal(modal.classList.contains('mh-dpage'), true);
  assertNoLegacyFlow(modal);
  assert.equal(countDpageIn(modal), 1);

  // 再次归一仍保持原状
  M.normalizeDetailDom(document);
  assert.equal(osname.parentNode, slot);
  assert.equal(slot.parentNode, nameRow);
  assert.equal(osname.hidden, false);
  assert.equal(slot.hidden, false);
  assert.equal(osname.textContent, '新源标题');
});

test('3. 滚动钉住与尊重用户交互：保护窗内归零、touchstart 后不抢、重复归一不重置', async () => {
  const { M, document, body } = loadDetail({ mobile: true });
  const built = buildOnlineDetail(document);
  const modal = built.modal;
  const mbody = built.mbody;
  body.appendChild(modal);

  M.normalizeDetailDom(document);
  assert.equal(modal.classList.contains('mh-dpage'), true);

  // 外部脚本模拟 onsrcScrollToHost 把 .mbody 滚到 450：保护窗内应被钉回 0
  mbody.scrollTop = 450;
  await sleep(180);
  assert.equal(mbody.scrollTop, 0, '首次归一保护窗内自动滚动应被强制归零');

  // 用户在弹层上触发 touchstart 后，外部滚动不再被强制归零
  modal.dispatch('touchstart');
  mbody.scrollTop = 450;
  await sleep(180);
  assert.equal(mbody.scrollTop, 450, '用户触摸后应尊重手动滚动位置');

  // 再次归一不应重置用户滚动位置
  M.normalizeDetailDom(document);
  await sleep(20);
  assert.equal(mbody.scrollTop, 450, '重复归一不应重置用户滚动位置');
  assert.equal(modal.classList.contains('mh-dpage'), true);
  assertNoLegacyFlow(modal);
});

test('4. 切回桌面完整还原：移除 mh-* 标记，恢复返回钮 innerHTML 与 aria-label', () => {
  const { M, document, body, state } = loadDetail({ mobile: true });
  const built = buildOnlineDetail(document);
  const modal = built.modal;
  const closeBtn = built.closeBtn;
  body.appendChild(modal);

  M.normalizeDetailDom(document);
  assert.equal(modal.classList.contains('mh-dpage'), true);
  assertBackArrow(closeBtn);
  assert.equal(built.headTitle.classList.contains('mh-d-subhide'), true);

  state.mobile = false;
  M.normalizeDetailDom(document);

  assert.equal(modal.classList.contains('mh-dpage'), false, '桌面模式应移除 mh-dpage');
  assert.equal(modal.querySelectorAll('.mh-dpage').length, 0);
  assert.equal(modal.classList.contains('mh-d-mainback'), false);
  assert.equal(closeBtn.classList.contains('mh-d-mainback'), false);
  assert.equal(closeBtn.classList.contains('mh-d-backbtn'), false);
  assert.equal(closeBtn.classList.contains('mh-d-subhide'), false);
  assert.equal(built.headTitle.classList.contains('mh-d-subhide'), false);
  assert.equal(modal.querySelectorAll('.mh-d-mainback').length, 0);
  assert.equal(modal.querySelectorAll('.mh-d-subhide').length, 0);
  assert.equal(closeBtn.innerHTML, CLOSE_HTML, '返回钮 innerHTML 应恢复原 × SVG');
  assert.equal(closeBtn.getAttribute('aria-label'), '关闭');
  assert.equal(closeBtn.getAttribute('data-a'), 'close');
  assert.equal(closeBtn.parentNode, built.mhead);
  assert.equal(built.osname.parentNode, built.nameRow, '标题节点 parentNode 不变');
  assert.equal(built.main.parentNode, built.right);
  assert.equal(built.foot.parentNode, built.box);
  assertNoLegacyFlow(modal);
});
