/*
 * 手机端详情 DOM 归一（webapp/web-shim/mobile/detail.js）单元测试 — 新契约：
 *  1. 只给外层详情根加 .mh-dpage；绝不创建 .mh-d-flow/.mh-d-hero/.mh-d-acts/
 *     .mh-d-eps/.mh-d-desc/.mh-d-meta，绝不搬动布局节点（parentNode 与引用 100% 不变）；
 *  2. .mhead 主返回钮（button[data-a="close"]）加 mh-d-mainback/mh-d-backbtn，
 *     aria-label='返回'，innerHTML 换成左箭头 SVG；节点引用与 data-a="close" 保留；
 *     其它 mhead 子元素加 mh-d-subhide；
 *  3. 幂等：重复 normalize 不重复加 class / 不嵌套 SVG / 不重置用户滚动位置；
 *  4. 在线漫画 .ondetail-dlg 内嵌 .anosrchost>.anosrcp 不重复加 mh-dpage；
 *  5. 切回非手机（桌面）移除全部标记并恢复返回钮原 innerHTML / aria-label。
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

function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

function parseCompound(part) {
  const res = { tag: null, id: null, classes: [], attrs: [] };
  let s = part;
  const tm = /^[a-zA-Z][\w-]*/.exec(s);
  if (tm) { res.tag = tm[0].toLowerCase(); s = s.slice(tm[0].length); }
  const re = /#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[1]) res.id = m[1];
    else if (m[2]) res.classes.push(m[2]);
    else if (m[3]) res.attrs.push({ name: m[3], val: m[4] });
  }
  return res;
}

function attrVal(el, name) {
  if (name === 'id') return el.id || (hasOwn(el.attrs, 'id') ? el.attrs.id : null);
  if (name === 'class') return el.className || (hasOwn(el.attrs, 'class') ? el.attrs.class : null);
  if (hasOwn(el.attrs, name)) return el.attrs[name];
  if (name === 'title' && el.title) return el.title;
  return null;
}

function matchesCompound(el, c) {
  if (!el || el.nodeType !== 1) return false;
  if (c.tag && el.tag !== c.tag) return false;
  if (c.id && el.id !== c.id) return false;
  for (const cls of c.classes) if (!el._cls.has(cls)) return false;
  for (const a of c.attrs) {
    const v = attrVal(el, a.name);
    if (a.val === undefined) { if (v === null || v === undefined) return false; }
    else if (String(v) !== a.val) return false;
  }
  return true;
}

function matchesComplex(el, sel) {
  const tokens = sel.replace(/\s*>\s*/g, ' > ').trim().split(/\s+/);
  const seq = [];
  let comb = ' ';
  for (const tok of tokens) {
    if (tok === '>') { comb = '>'; continue; }
    seq.push({ c: parseCompound(tok), comb });
    comb = ' ';
  }
  function matchIdx(node, i) {
    if (!node || node.nodeType !== 1) return false;
    if (!matchesCompound(node, seq[i].c)) return false;
    if (i === 0) return true;
    if (seq[i].comb === '>') return matchIdx(node.parentNode, i - 1);
    let p = node.parentNode;
    while (p && p.nodeType === 1) {
      if (matchIdx(p, i - 1)) return true;
      p = p.parentNode;
    }
    return false;
  }
  return matchIdx(el, seq.length - 1);
}

function matchesSelector(el, sel) {
  for (const part of String(sel).split(',')) {
    if (matchesComplex(el, part.trim())) return true;
  }
  return false;
}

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
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this._listeners = {};
    this.id = '';
    this.title = '';
    this.hidden = false;
    this.disabled = false;
    this.type = '';
    this.onclick = null;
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
    const inner = this.innerHTML;
    return '<' + this.tag + (attrs.length ? ' ' + attrs.join(' ') : '') + '>'
      + inner + '</' + this.tag + '>';
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    this._rawHtml = null;
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
    this._rawHtml = null;
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parentNode === this) child.parentNode = null;
    this._rawHtml = null;
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return !!(n._docRoot || n._isBody);
  }
  contains(el) {
    let n = el;
    while (n) {
      if (n === this) return true;
      n = n.parentNode;
    }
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
    if (k === 'id') return this.id || null;
    if (k === 'title' && !hasOwn(this.attrs, 'title')) return this.title || null;
    if (hasOwn(this.attrs, k)) return this.attrs[k];
    return null;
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
  matches(sel) { return matchesSelector(this, sel); }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  descendants() {
    const out = [];
    const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) {
    for (const n of this.descendants()) if (matchesSelector(n, sel)) return n;
    return null;
  }
  querySelectorAll(sel) {
    return this.descendants().filter((n) => matchesSelector(n, sel));
  }
}

function h(tag, cls, attrs, text) {
  const e = new El(tag);
  if (cls) e.className = cls;
  if (attrs) for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  return e;
}

function appendAll(parent, ...kids) {
  for (const k of kids) parent.appendChild(k);
  return parent;
}

function makeDocument() {
  const body = new El('body');
  body._docRoot = true;
  body._isBody = true;
  const doc = {
    body,
    nodeType: 9,
    activeElement: null,
    createElement: (t) => new El(t),
    createElementNS: (ns, t) => new El(t),
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    addEventListener: () => {},
  };
  return { doc, body };
}

const ICON_STUB = {
  svg(name) {
    if (name === 'check' || name === 'download') {
      return '<svg class="ico" data-icon="' + name + '" viewBox="0 0 24 24"><path d="M4 4"/></svg>';
    }
    return '';
  },
};

function loadDetail(doc, state) {
  const code = fs.readFileSync(SRC, 'utf8');
  const sandbox = {
    document: doc,
    console,
    MHWEB: { _m: {} },
    ICON: ICON_STUB,
    Element: El,
    setTimeout,
    clearTimeout,
    queueMicrotask: (fn) => { Promise.resolve().then(fn); },
    requestAnimationFrame: (fn) => { fn(); return 0; },
    addEventListener() {},
    MutationObserver: undefined,
  };
  const M = sandbox.MHWEB._m;
  M.isMobileNow = () => !!state.mobile;
  M.icon = (name) => {
    if (name === 'folder' || name === 'checkSquare' || name === 'star' || name === 'starFilled') {
      const svg = new El('svg');
      svg.setAttribute('data-icon', name);
      return svg;
    }
    return null;
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx);
  return M;
}

const CLOSE_HTML = '<svg class="ico" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const ARROW_A = 'M19 12H5';
const ARROW_B = 'M11 18l-6-6 6-6';

function buildAnime(opts) {
  opts = opts || {};
  const box = h('div', 'modal anidetail dl-c page' + (opts.pdSplit ? ' pd-split' : ''));
  const modalbox = h('div', 'modalbox');
  const mhead = h('div', 'mhead');
  const closeBtn = h('button', 'ghost small iconbtn', { 'data-a': 'close', 'aria-label': '关闭' });
  closeBtn.innerHTML = CLOSE_HTML;
  const headTitle = h('b', 'mhead-title', null, '详情');
  appendAll(mhead, closeBtn, headTitle);
  const mbody = h('div', 'mbody');

  const dlleft = h('div', 'dlleft');
  const andet = h('div', 'andet');
  const andetcov = h('div', 'andetcov');
  const img = h('img', 'cvimg');
  andetcov.appendChild(img);
  const cardside = h('div', 'cardside');
  const pdTitleEl = h('div', 'pd-hero-title', { title: '测试番' }, '测试番');
  const cardosrc = h('div', 'cardosrc', { 'data-slot-src': '' });
  const infolist = h('dl', 'infolist');
  const cardosfacts = h('div', 'cardosfacts', { 'data-slot-facts': '' });
  const cardostags = h('div', 'cardostags', { 'data-card-tags': '' });
  appendAll(cardside, pdTitleEl, cardosrc, infolist, cardosfacts, cardostags);
  appendAll(andet, andetcov, cardside);
  dlleft.appendChild(andet);

  const dlright = h('div', 'dlright');
  const cardmain = h('div', 'cardmain');
  const osnamerow = h('div', 'osnamerow');
  const osname = h('b', 'osname', { 'data-card-name': '' }, '测试番');
  const cardosname = h('span', 'cardosname', { 'data-slot-name': '' });
  const andetseg = h('div', 'andetseg seg', { 'data-andetseg': '' });
  appendAll(osnamerow, osname, cardosname, andetseg);
  cardmain.appendChild(osnamerow);
  const carddesc = h('div', 'carddesc', { 'data-slot-desc': '' }, '这是简介');

  const dlrightnav = h('div', 'dlrightnav');
  const dlrightbody = h('div', 'dlrightbody');
  const eplist = h('div', 'eplist');
  const eprow = h('button', 'eprow', { type: 'button' }, '第 1 集');
  eplist.appendChild(eprow);
  dlrightbody.appendChild(eplist);
  appendAll(dlright, cardmain, carddesc, dlrightnav, dlrightbody);

  appendAll(mbody, dlleft, dlright);

  const mfoot = h('div', 'mfoot');
  const playBtn = h('button', 'primary', { 'data-a': 'play' }, '播放第一集');
  mfoot.appendChild(playBtn);

  appendAll(modalbox, mhead, mbody, mfoot);
  box.appendChild(modalbox);

  return {
    box, modalbox, mhead, closeBtn, headTitle, mbody, dlleft, andet, andetcov, cardside,
    pdTitleEl, cardosrc, infolist, cardosfacts, cardostags,
    dlright, cardmain, osnamerow, osname, cardosname, andetseg, carddesc,
    dlrightnav, dlrightbody, eplist, eprow, mfoot, playBtn,
  };
}

function buildOnline() {
  const box = h('div', 'modal page anidetail dl-c ondetail-dlg');
  const modalbox = h('div', 'modalbox');
  const mhead = h('div', 'mhead');
  const closeBtn = h('button', 'ghost iconbtn', { 'data-a': 'close', 'aria-label': '关闭' });
  closeBtn.innerHTML = CLOSE_HTML;
  mhead.appendChild(closeBtn);
  const mbody = h('div', 'mbody');

  const dlleft = h('div', 'dlleft');
  const andetcov = h('div', 'andetcov');
  const img = h('img', 'cvimg', { id: 'onDCover' });
  andetcov.appendChild(img);
  const cardosrc = h('div', 'cardosrc');
  cardosrc.appendChild(h('em', 'ossrc', null, '源站'));
  const cardosfacts = h('div', 'cardosfacts');
  cardosfacts.innerHTML = '<dl class="osfacts"><div><dt>章节</dt><dd>3 话</dd></div></dl>';
  appendAll(dlleft, andetcov, cardosrc, cardosfacts);

  const dlright = h('div', 'dlright');
  const cardmain = h('div', 'cardmain');
  const osnamerow = h('div', 'osnamerow');
  const osTitle = h('h3', 'osname', { title: '在线漫画名' }, '在线漫画名');
  const slot = h('span', 'cardosname', { 'data-slot-name': '' });
  appendAll(osnamerow, slot, osTitle);
  const ondacts = h('div', 'ondacts');
  const onReadOne = h('button', 'primary', { id: 'onReadOne' }, '开始阅读');
  const onDFav = h('button', 'ghost small ondfav', { id: 'onDFav' }, '☆ 收藏');
  const onDLBtn = h('button', 'ghost small', { id: 'onDLBtn', title: '把选中的话下载成 zip 放进漫画库' }, '下载入库');
  const dlHtmlBefore = onDLBtn.innerHTML;
  appendAll(ondacts, onReadOne, onDFav, onDLBtn);
  const carddesc = h('div', 'carddesc');
  const descP = h('p', 'osdesc onddesc', null, '一段在线漫画简介');
  const onDescTgl = h('button', 'onddesctgl', { id: 'onDescTgl', type: 'button' }, '展开全文');
  appendAll(carddesc, descP, onDescTgl);
  appendAll(cardmain, osnamerow, ondacts, carddesc);

  const dlrightnav = h('div', 'dlrightnav');
  const onChFind = h('input', 'onchfind', { id: 'onChFind', placeholder: '筛选话数 / 标题' });
  dlrightnav.appendChild(onChFind);
  const ondetChs = h('div', 'ondet-chs');
  const ch1 = h('button', 'onch', { 'data-e': 'c1' }, '第 1 话');
  const ch2 = h('button', 'onch', { 'data-e': 'c2' }, '第 2 话');
  appendAll(ondetChs, ch1, ch2);
  appendAll(dlright, cardmain, dlrightnav, ondetChs);
  appendAll(mbody, dlleft, dlright);

  // 内嵌在线源详情卡：外层已是 .mh-dpage（.ondetail-dlg）时不得再给 .anosrcp 加 mh-dpage。
  const anosrchost = h('div', 'anosrchost');
  const anosrcp = h('div', 'anosrcp osslim');
  const osbody = h('div', 'osbody');
  const oscov = h('div', 'oscov');
  const osnameInner = h('b', 'osname', { 'data-osmeta-title': '' }, '内嵌源标题');
  const oscore = h('div', 'osmain');
  appendAll(oscore, osnameInner);
  appendAll(osbody, oscov, oscore);
  anosrcp.appendChild(osbody);
  anosrchost.appendChild(anosrcp);

  appendAll(modalbox, mhead, mbody, mfootless());
  box.appendChild(modalbox);

  function mfootless() { return h('div', 'mfoot'); }

  return {
    box, modalbox, mhead, closeBtn, mbody, dlleft, andetcov, cardosrc, cardosfacts,
    dlright, cardmain, osnamerow, osTitle, slot, ondacts, onReadOne, onDFav, onDLBtn,
    dlHtmlBefore, carddesc, descP, onDescTgl, dlrightnav, onChFind, ondetChs, ch1, ch2,
    anosrchost, anosrcp, osbody, oscov, osnameInner,
  };
}

function assertNoLegacyFlow(box) {
  for (const cls of ['mh-d-flow', 'mh-d-hero', 'mh-d-acts', 'mh-d-eps', 'mh-d-desc', 'mh-d-meta']) {
    assert.equal(box.querySelector('.' + cls), null, `旧人工容器 .${cls} 不应存在`);
    assert.equal(box.querySelectorAll('.' + cls).length, 0, `旧人工容器 .${cls} 数量应为 0`);
  }
}

test('case1 anime detail skeleton: no artificial containers, no node moves, main back arrow', () => {
  const { doc, body } = makeDocument();
  const state = { mobile: true };
  const M = loadDetail(doc, state);
  const fx = buildAnime();
  body.appendChild(fx.box);
  const tracked = {
    andetcov: fx.andetcov, cardside: fx.cardside, cardmain: fx.cardmain,
    carddesc: fx.carddesc, dlrightnav: fx.dlrightnav, dlrightbody: fx.dlrightbody,
    eplist: fx.eplist, mfoot: fx.mfoot, osname: fx.osname, cardosname: fx.cardosname,
    andetseg: fx.andetseg, modalbox: fx.modalbox, mhead: fx.mhead,
  };
  const before = {};
  for (const k of Object.keys(tracked)) before[k] = { parent: tracked[k].parentNode, hidden: tracked[k].hidden };

  M.normalizeDetailDom(fx.box);

  // ① 外层 mh-dpage、无旧容器
  assert.equal(fx.box.classList.contains('mh-dpage'), true, '外层详情根应有 mh-dpage');
  assertNoLegacyFlow(fx.box);
  assert.equal(fx.box.querySelectorAll('.mh-dpage').length, 0, '外层根内部不应再有嵌套 mh-dpage');

  // ② 布局节点引用与 parentNode / hidden 全部不变
  for (const k of Object.keys(tracked)) {
    assert.equal(tracked[k].parentNode, before[k].parent, `${k} parentNode 不应被搬动`);
    assert.equal(tracked[k].hidden, before[k].hidden, `${k} hidden 不应改变`);
    assert.equal(tracked[k].hidden, false, `${k} 不应被隐藏`);
  }
  assert.equal(fx.andetcov.parentNode, fx.andet);
  assert.equal(fx.osname.parentNode, fx.osnamerow);
  assert.equal(fx.cardosname.parentNode, fx.osnamerow);
  assert.deepEqual(fx.modalbox.children, [fx.mhead, fx.mbody, fx.mfoot]);
  assert.deepEqual(fx.dlright.children, [fx.cardmain, fx.carddesc, fx.dlrightnav, fx.dlrightbody]);
  assert.equal(fx.eplist.parentNode, fx.dlrightbody);
  assert.equal(fx.playBtn.parentNode, fx.mfoot);

  // ③ 主返回钮：节点引用/属性保留，加 class、改 aria-label、innerHTML 左箭头 SVG
  assert.equal(fx.box.querySelector('.mhead .mh-d-mainback'), fx.closeBtn);
  assert.equal(fx.closeBtn.getAttribute('data-a'), 'close', 'data-a="close" 必须保留以维持关闭事件委托');
  assert.equal(fx.closeBtn.classList.contains('mh-d-mainback'), true);
  assert.equal(fx.closeBtn.classList.contains('mh-d-backbtn'), true);
  assert.equal(fx.closeBtn.getAttribute('aria-label'), '返回');
  assert.ok(fx.closeBtn.innerHTML.includes('<svg'), '返回钮 innerHTML 应含 <svg');
  assert.ok(
    fx.closeBtn.innerHTML.includes(ARROW_A) || fx.closeBtn.innerHTML.includes(ARROW_B),
    '返回钮 innerHTML 应含左箭头 path'
  );
  assert.equal(fx.headTitle.classList.contains('mh-d-subhide'), true, '.mhead 其它子元素应加 mh-d-subhide');
  assert.equal((fx.closeBtn.innerHTML.match(/<svg/g) || []).length, 1, '返回钮内只应有 1 个 svg');

  // ④ 幂等：连续 3 次不重复加 class / 不嵌套 SVG / 不改变用户滚动位置
  const mheadChildrenBefore = fx.mhead.children.slice();
  const htmlBefore = fx.closeBtn.innerHTML;
  fx.mbody.scrollTop = 300;
  fx.box.dispatch('touchstart');
  M.normalizeDetailDom(fx.box);
  M.normalizeDetailDom(fx.box);
  M.normalizeDetailDom(fx.box);
  assert.equal(fx.box.querySelectorAll('.mh-d-mainback').length, 1, 'mh-d-mainback 数量应仍为 1');
  assert.equal(fx.box.querySelectorAll('.mh-d-backbtn').length, 1, 'mh-d-backbtn 数量应仍为 1');
  assert.equal(fx.box.querySelectorAll('.mh-dpage').length, 0);
  assert.equal(fx.box.classList.contains('mh-dpage'), true);
  assert.deepEqual(fx.mhead.children, mheadChildrenBefore, '.mhead 子元素不应重复嵌套');
  assert.equal(fx.closeBtn.innerHTML, htmlBefore, '重复归一不应嵌套/改写返回钮 SVG');
  assert.equal((fx.closeBtn.innerHTML.match(/<svg/g) || []).length, 1);
  assert.equal(fx.closeBtn.parentNode, fx.mhead);
  assert.equal(fx.mbody.scrollTop, 300, '重复归一时不应重置用户滚动位置');
  assertNoLegacyFlow(fx.box);
});

test('case2 online manga .ondetail-dlg with embedded .anosrchost>.anosrcp: no nested mh-dpage, #onDLBtn untouched', () => {
  const { doc, body } = makeDocument();
  const state = { mobile: true };
  const M = loadDetail(doc, state);
  const fx = buildOnline();
  body.appendChild(fx.box);

  const tracked = {
    andetcov: fx.andetcov, cardmain: fx.cardmain, carddesc: fx.carddesc,
    ondacts: fx.ondacts, dlrightnav: fx.dlrightnav, ondetChs: fx.ondetChs,
    onDLBtn: fx.onDLBtn, onReadOne: fx.onReadOne, onDFav: fx.onDFav,
  };
  const before = {};
  for (const k of Object.keys(tracked)) before[k] = tracked[k].parentNode;

  M.normalizeDetailDom(fx.box);

  assert.equal(fx.box.classList.contains('mh-dpage'), true, '外层 .ondetail-dlg 应有 mh-dpage');
  let dpageTotal = fx.box.classList.contains('mh-dpage') ? 1 : 0;
  dpageTotal += fx.box.querySelectorAll('.mh-dpage').length;
  assert.equal(dpageTotal, 1, '整个详情树只应有 1 个 mh-dpage（外层根）');
  assert.equal(fx.anosrcp.classList.contains('mh-dpage'), false, '内嵌 .anosrcp 不得再被加 mh-dpage');
  assert.equal(fx.osbody.classList.contains('mh-dpage'), false);
  assert.equal(body.querySelectorAll('.mh-dpage').length, 1, '文档级只应有 1 个 .mh-dpage');
  assertNoLegacyFlow(fx.box);

  // 节点不被搬动、不被隐藏
  for (const k of Object.keys(tracked)) {
    assert.equal(tracked[k].parentNode, before[k], `${k} parentNode 不应改变`);
  }
  assert.equal(fx.andetcov.parentNode, fx.dlleft);
  assert.equal(fx.ondacts.parentNode, fx.cardmain);
  assert.equal(fx.carddesc.parentNode, fx.cardmain);
  assert.equal(fx.dlrightnav.parentNode, fx.dlright);
  assert.equal(fx.ondetChs.parentNode, fx.dlright);
  assert.equal(fx.anosrcp.parentNode, fx.anosrchost);
  assert.equal(fx.osbody.parentNode, fx.anosrcp);

  // 下载钮不被塞进新容器、不被改 innerHTML 成图标
  assert.equal(fx.onDLBtn.parentNode, fx.ondacts, '#onDLBtn parentNode 不应改变');
  assert.equal(fx.onDLBtn.innerHTML, fx.dlHtmlBefore, '#onDLBtn innerHTML 不应被改成图标');
  assert.equal(fx.onDLBtn.textContent, '下载入库');
  assert.equal(fx.onDLBtn.querySelector('svg'), null);

  // 主返回钮规则对在线详情同样生效
  assert.equal(fx.closeBtn.parentNode, fx.mhead);
  assert.equal(fx.closeBtn.getAttribute('data-a'), 'close');
  assert.equal(fx.closeBtn.classList.contains('mh-d-mainback'), true);
  assert.equal(fx.closeBtn.getAttribute('aria-label'), '返回');
  assert.ok(fx.closeBtn.innerHTML.includes('<svg'));
  assert.ok(
    fx.closeBtn.innerHTML.includes(ARROW_A) || fx.closeBtn.innerHTML.includes(ARROW_B),
    '返回钮 innerHTML 应含左箭头 path'
  );
});

test('case3 switch back to desktop restores classes, back arrow innerHTML and aria-label', () => {
  const { doc, body } = makeDocument();
  const state = { mobile: true };
  const M = loadDetail(doc, state);
  const fx = buildAnime();
  body.appendChild(fx.box);
  M.normalizeDetailDom(fx.box);
  assert.equal(fx.box.classList.contains('mh-dpage'), true);
  assert.equal(fx.closeBtn.getAttribute('aria-label'), '返回');

  state.mobile = false;
  M.normalizeDetailDom(fx.box);

  assert.equal(fx.box.classList.contains('mh-dpage'), false, '桌面模式应移除 mh-dpage');
  assert.equal(fx.box.querySelector('.mh-d-flow'), null);
  assert.equal(fx.closeBtn.parentNode, fx.mhead, '返回钮引用/父节点不变');
  assert.equal(fx.closeBtn.getAttribute('data-a'), 'close');
  assert.equal(fx.closeBtn.classList.contains('mh-d-mainback'), false);
  assert.equal(fx.closeBtn.classList.contains('mh-d-backbtn'), false);
  assert.equal(fx.closeBtn.classList.contains('mh-d-subhide'), false);
  assert.equal(fx.headTitle.classList.contains('mh-d-subhide'), false);
  assert.equal(fx.box.querySelectorAll('.mh-d-mainback').length, 0);
  assert.equal(fx.box.querySelectorAll('.mh-d-subhide').length, 0);
  assert.equal(fx.closeBtn.innerHTML, CLOSE_HTML, '返回钮 innerHTML 应恢复原始 × SVG');
  assert.equal(fx.closeBtn.getAttribute('aria-label'), '关闭', 'aria-label 应恢复初始值');
  assert.equal(fx.box.querySelectorAll('.mh-dpage').length, 0);
  // 布局节点仍保持原位置
  assert.equal(fx.andetcov.parentNode, fx.andet);
  assert.equal(fx.mfoot.parentNode, fx.modalbox);
});

test('case4 emptied back button innerHTML is re-filled with the arrow SVG on re-normalize', () => {
  const { doc, body } = makeDocument();
  const state = { mobile: true };
  const M = loadDetail(doc, state);
  const fx = buildAnime();
  body.appendChild(fx.box);
  M.normalizeDetailDom(fx.box);
  assert.equal(fx.closeBtn.classList.contains('mh-d-mainback'), true);
  assert.equal(fx.closeBtn.__mhBackSet, true);
  assert.ok(fx.closeBtn.innerHTML.includes('<svg'));

  // 模拟桌面端重渲染把返回钮 innerHTML 清空，再跑同一次归一入口
  fx.closeBtn.innerHTML = '';
  M.normalizeDetailDom(fx.box);

  assert.ok(fx.closeBtn.innerHTML.includes('<svg'), '被清空后重新归一应恢复 <svg 图标');
  assert.ok(fx.closeBtn.innerHTML.includes(ARROW_A), '恢复的图标应含左箭头 path M19 12H5');
});
