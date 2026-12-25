import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.children = [];
    this.parentNode = null;
    this._className = '';
    this._cls = new Set();
    this.dataset = {};
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this.textContent = '';
    this.scrollLeft = 0;
    this.clientWidth = 0;
    this.hidden = false;
    this.disabled = false;
    this.type = '';
  }
  get className() { return this._className; }
  set className(v) {
    this._className = String(v || '');
    this._cls = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get classList() {
    const self = this;
    const sync = () => { self._className = Array.from(self._cls).join(' '); };
    return {
      add(...cs) { cs.forEach((c) => self._cls.add(c)); sync(); },
      remove(...cs) { cs.forEach((c) => self._cls.delete(c)); sync(); },
      contains(c) { return self._cls.has(c); },
      toggle(c, force) {
        if (force === undefined) { if (self._cls.has(c)) self._cls.delete(c); else self._cls.add(c); }
        else if (force) self._cls.add(c); else self._cls.delete(c);
        sync();
      },
    };
  }
  appendChild(child) {
    if (child.parentNode) {
      const oi = child.parentNode.children.indexOf(child);
      if (oi >= 0) child.parentNode.children.splice(oi, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) {
      const oi = child.parentNode.children.indexOf(child);
      if (oi >= 0) child.parentNode.children.splice(oi, 1);
    }
    child.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parentNode === this) child.parentNode = null;
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.children.indexOf(this);
    return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  matches(sel) {
    if (sel.startsWith('.')) return sel.slice(1).split('.').every((c) => this._cls.has(c));
    const m = sel.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (m) {
      if (!Object.prototype.hasOwnProperty.call(this.attrs, m[1])) return false;
      return m[2] === undefined ? true : this.attrs[m[1]] === m[2];
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentNode; }
    return null;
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

function buildFixture() {
  const docRoot = new El('div');
  const modal = new El('div');
  modal.className = 'modal anifinder';
  const block = new El('div');
  block.className = 'shelfblock';
  const head = new El('div');
  head.className = 'srowhead';
  const strip = new El('div');
  strip.className = 'srowstrip';
  strip.clientWidth = 300;
  const scrollCalls = [];
  strip.scrollTo = (opts) => { scrollCalls.push(opts); };
  block.appendChild(head);
  block.appendChild(strip);
  modal.appendChild(block);
  docRoot.appendChild(modal);
  const cells = [];
  for (let i = 0; i < 10; i += 1) {
    const c = new El('div');
    c.className = 'stripcell';
    strip.appendChild(c);
    cells.push(c);
  }
  return { docRoot, modal, block, strip, cells, scrollCalls };
}

function loadAdjuster(document) {
  const code = fs.readFileSync(path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'adjuster.js'), 'utf8');
  const sandbox = { document, console };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx);
  const M = sandbox.MHWEB._m;
  M.state = { device: { phone: true } };
  M.isMobileNow = () => true;
  return M;
}

test('paginateStripItems splits 10 items into 3,3,3,1', () => {
  const { docRoot } = buildFixture();
  const document = { createElement: (t) => new El(t), querySelector: (s) => docRoot.querySelector(s) };
  const M = loadAdjuster(document);
  const items = Array.from({ length: 10 }, (_, i) => i);
  const pages = M.paginateStripItems(items, 3);
  assert.deepEqual(Array.from(pages, (p) => Array.from(p).length), [3, 3, 3, 1]);
  assert.deepEqual(Array.from(pages).flatMap((p) => Array.from(p)), items);
});

test('enhanceAnimeFinderStrips keeps direct horizontal scroll and cleans legacy pager shells', () => {
  const fx = buildFixture();
  const document = { createElement: (t) => new El(t), querySelector: (s) => fx.docRoot.querySelector(s) };
  const M = loadAdjuster(document);
  const { strip, cells } = fx;

  // 1) Clean initial state: native cells stay untouched and in order, no pager DOM.
  M.enhanceAnimeFinderStrips();
  assert.equal(strip.querySelectorAll('.mh-strip-page').length, 0);
  assert.equal(strip.classList.contains('mh-paged'), false);
  assert.equal(strip.parentNode.querySelectorAll('.mh-strip-ctrl').length, 0);
  assert.equal(strip.children.length, cells.length);
  for (let i = 0; i < cells.length; i += 1) assert.equal(strip.children[i], cells[i]);

  // 2) Idempotent: repeated calls do not rebuild or reorder children.
  const snapshot = strip.children.slice();
  M.enhanceAnimeFinderStrips();
  M.enhanceAnimeFinderStrips();
  assert.deepEqual(strip.children, snapshot);

  // 3) Cleanup of legacy pager structure (page shells + mh-paged + adjacent ctrl).
  const p1 = new El('div');
  p1.className = 'mh-strip-page';
  const p2 = new El('div');
  p2.className = 'mh-strip-page';
  while (strip.children.length) strip.removeChild(strip.children[0]);
  for (let i = 0; i < 5; i += 1) p1.appendChild(cells[i]);
  for (let i = 5; i < 10; i += 1) p2.appendChild(cells[i]);
  strip.appendChild(p1);
  strip.appendChild(p2);
  strip.classList.add('mh-paged');
  const ctrl = new El('div');
  ctrl.className = 'mh-strip-ctrl';
  fx.block.appendChild(ctrl);
  M.enhanceAnimeFinderStrips();
  assert.equal(strip.querySelectorAll('.mh-strip-page').length, 0);
  assert.equal(strip.classList.contains('mh-paged'), false);
  assert.equal(fx.block.querySelectorAll('.mh-strip-ctrl').length, 0);
  assert.equal(strip.children.length, cells.length);
  for (let i = 0; i < cells.length; i += 1) assert.equal(strip.children[i], cells[i]);
});

test('04-pages.css static constraints', () => {
  const css = fs.readFileSync(
    path.join(repoRoot, 'webapp', 'web-shim', 'mobile', 'css', '04-pages.css'),
    'utf8'
  );
  assert.equal(css.includes('!important'), false);
  assert.equal(css.includes('background-color: transparent'), false);
  assert.equal(css.includes('.mh-strip-dot'), false);
  assert.equal(css.includes('.mh-strip-dots'), false);
  assert.equal(/body\.mh-web\.mh-mobile[^{]*\.mh-strip-ctrl\s*\{/.test(css), false);
  const stripcapBlocks = css.match(/[^{}]*\.stripcap[^{]*\{[^}]*\}/g) || [];
  assert.equal(stripcapBlocks.length > 0, true);
  for (const blk of stripcapBlocks) {
    assert.equal(/display\s*:\s*none/.test(blk), false, 'stripcap must not be hidden');
  }
});
