import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const railResumeSrc = read('desktop/web/rail-resume.js');
const libCss = read('webapp/web-shim/mobile/css/03-library.css');
const cardsSrc = read('webapp/web-shim/mobile/cards.js');

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const cleanCss = stripCssComments(libCss);

function parseCssBlocks(css) {
  const clean = stripCssComments(css);
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean))) {
    out.push({
      selector: m[1].trim().replace(/\s+/g, ' '),
      body: m[2].trim().replace(/\s+/g, ' '),
    });
  }
  return out;
}

/* ---------------- minimal DOM stub ---------------- */

function matchesSimple(el, sel) {
  let s = String(sel).trim();
  if (!s || !el || el.nodeType !== 1) return false;
  if (s === '*') return true;
  const classes = [];
  const attrs = [];
  s = s.replace(/\.([A-Za-z0-9_-]+)/g, (_, c) => { classes.push(c); return ''; });
  s = s.replace(/\[([^\]]+)\]/g, (_, a) => { attrs.push(a); return ''; });
  if (s && s !== '*') {
    if (el.tagName !== s.toUpperCase()) return false;
  }
  if (!classes.every((c) => el.classList.contains(c))) return false;
  for (const a of attrs) {
    const m = a.match(/^([^=]+)(?:=(["']?)(.*)\2)?$/);
    if (!m) return false;
    const val = el.getAttribute(m[1].trim());
    if (m[3] !== undefined) {
      if (val !== m[3]) return false;
    } else if (val === null) return false;
  }
  return true;
}

function makeEl(tag, classes) {
  const set = new Set(classes || []);
  const el = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    children: [],
    parentNode: null,
    dataset: {},
    style: {},
    attrs: Object.create(null),
    listeners: [],
    __text: '',
    get className() { return Array.from(set).join(' '); },
    set className(v) {
      set.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((c) => set.add(c));
    },
    classList: {
      add(...c) { c.forEach((x) => set.add(x)); },
      remove(...c) { c.forEach((x) => set.delete(x)); },
      contains(c) { return set.has(c); },
      toggle(c) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; },
    },
    get firstChild() { return this.children[0] || null; },
    get lastChild() { return this.children[this.children.length - 1] || null; },
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    },
    get textContent() { return this.__text; },
    set textContent(v) { this.__text = String(v); },
    set innerHTML(v) { this.__text = String(v); this.children = []; },
    get innerHTML() { return this.__text; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(child) { return this.insertBefore(child, null); },
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode !== this && child.parentNode.removeChild) {
        child.parentNode.removeChild(child);
      }
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (this.parentNode && this.parentNode.removeChild) this.parentNode.removeChild(this);
    },
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    dispatch(type, ev) {
      this.listeners.filter((l) => l.type === type).forEach((l) => l.fn(ev));
    },
    closest(sel) {
      const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (parts.some((p) => p === ':scope' ? cur === this : matchesSimple(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(sel) {
      const groups = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      const descendants = [];
      const walk = (node) => {
        for (const c of node.children) { descendants.push(c); walk(c); }
      };
      walk(this);
      const out = [];
      const seen = new Set();
      const matchStep = (node, step) => step.sel === ':scope' ? node === this : matchesSimple(node, step.sel);
      for (const g of groups) {
        const tokens = g.replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean);
        const steps = [];
        let direct = false;
        for (const t of tokens) {
          if (t === '>') { direct = true; continue; }
          steps.push({ sel: t, direct });
          direct = false;
        }
        if (!steps.length) continue;
        for (const cand of descendants) {
          if (!matchStep(cand, steps[steps.length - 1])) continue;
          let ok = true;
          let cur = cand;
          for (let i = steps.length - 2; i >= 0; i -= 1) {
            if (steps[i + 1].direct) {
              cur = cur.parentNode;
              if (!cur || !matchStep(cur, steps[i])) { ok = false; break; }
            } else {
              let p = cur.parentNode;
              let found = null;
              while (p) {
                if (matchStep(p, steps[i])) { found = p; break; }
                p = p.parentNode;
              }
              if (!found) { ok = false; break; }
              cur = found;
            }
          }
          if (ok && !seen.has(cand)) { seen.add(cand); out.push(cand); }
        }
      }
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    },
    cloneNode(deep) {
      const copy = makeEl(this.tagName, Array.from(set));
      copy.attrs = Object.assign(Object.create(null), this.attrs);
      copy.__text = this.__text;
      copy.dataset = Object.assign({}, this.dataset);
      if (this.id !== undefined) copy.id = this.id;
      if (deep) {
        for (const child of this.children) copy.appendChild(child.cloneNode(true));
      }
      return copy;
    },
    click() {
      this.dispatch('click', {
        target: this,
        preventDefault() {},
        stopPropagation() {},
      });
    },
  };
  return el;
}

function makeResumeBox(cardCount) {
  const main = makeEl('main');
  const box = makeEl('div', ['railresume']);
  box.id = 'railResume';
  const title = makeEl('div', ['railgroup', 'rrtitle']);
  title.textContent = '继续观看';
  box.appendChild(title);
  const scroll = makeEl('div', ['rrscroll']);
  for (let i = 0; i < cardCount; i += 1) {
    const card = makeEl('button', ['rrcard', 'anircard']);
    card.setAttribute('data-ridx', String(i));
    const cov = makeEl('img', ['rrcov']);
    cov.setAttribute('src', '/api/anime/cover?dir=d' + i);
    card.appendChild(cov);
    const body = makeEl('span', ['rrbody']);
    const b = makeEl('b');
    b.textContent = '剧名' + i;
    const iEl = makeEl('i');
    const ep = makeEl('span', ['rr-ep']);
    ep.textContent = '第' + (i + 1) + '集';
    iEl.appendChild(ep);
    body.appendChild(b);
    body.appendChild(iEl);
    card.appendChild(body);
    scroll.appendChild(card);
  }
  box.appendChild(scroll);
  main.appendChild(box);
  return { main, box, title, scroll };
}

function loadCards(box) {
  const bodyEl = makeEl('body');
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    MHCARDS_SHEET() { return {}; },
  };
  sandbox.window = sandbox;
  sandbox.document = {
    body: bodyEl,
    getElementById(id) { return id === 'railResume' ? box : null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(cardsSrc, sandbox, { filename: 'cards.js' });
  const M = sandbox.MHWEB._m;
  M.isMobileNow = () => true;
  M.state = { syncBusy: false };
  return { M, bodyEl };
}

/* ---------------- 1. static assertions ---------------- */

test('static: rail-resume context menu id fixed', () => {
  assert.equal(railResumeSrc.includes('rrCtx'), true);
  assert.equal(railResumeSrc.includes('rr' + 'AniCtx'), false);
  assert.equal(railResumeSrc.includes("rrCtx.id = 'rrCtx'"), true);
});

test('static: mobile resume CSS is a compact horizontal card rail (no compact entry, no sheet)', () => {
  assert.equal(cleanCss.includes('232px'), false);
  assert.equal(libCss.includes('!important'), false);
  assert.equal(libCss.includes('background-color: transparent'), false);
  assert.equal(libCss.includes('body.mh-web.mh-mobile'), true);
  assert.equal(cleanCss.includes('.mh-rr-all'), false);
  assert.equal(cleanCss.includes(':nth-child(n+4)'), false);
  assert.equal(cleanCss.includes('.mh-rr-entry'), false);
  assert.equal(cleanCss.includes('mh-rr-compact'), false);
  assert.equal(cleanCss.includes('mh-rr-in-sheet'), false);
  assert.equal(cleanCss.includes('.mh-rr-sheet-scrim'), false);
  assert.equal(cleanCss.includes('.mh-rr-sheet'), false);
  assert.equal(cleanCss.includes('.mh-rr-sheet-body'), false);
  assert.equal(libCss.includes('.rrepmodal'), true);

  const blocks = parseCssBlocks(libCss);
  const hiddenRailRules = blocks.filter((b) =>
    /#railResume[^,]*\.(?:rrtitle|rrscroll)$/.test(b.selector)
    && /\bdisplay\s*:\s*none/.test(b.body));
  assert.equal(
    hiddenRailRules.length,
    0,
    '#railResume title and horizontal rail must never be hidden',
  );
  const rrScrollBlocks = blocks.filter((b) => /#railResume\s+\.rrscroll$/.test(b.selector));
  assert.ok(rrScrollBlocks.length > 0, '#railResume .rrscroll rule exists');
  const scrollBase = rrScrollBlocks[0];
  assert.match(scrollBase.body, /display\s*:\s*flex/);
  assert.match(scrollBase.body, /flex-direction\s*:\s*row/);
  assert.match(scrollBase.body, /overflow-x\s*:\s*auto/);
  for (const b of rrScrollBlocks) {
    const masks = b.body.match(/(?:-webkit-)?mask-image\s*:\s*[^;]+/g) || [];
    for (const decl of masks) {
      assert.match(decl, /:\s*none\s*$/, 'rrscroll must not fade-mask the horizontal rail');
    }
  }

  const cardBase = blocks.find((b) => /#railResume\s+\.rrcard$/.test(b.selector));
  assert.ok(cardBase, '#railResume .rrcard base rule exists');
  assert.match(
    cardBase.body,
    /flex\s*:\s*0\s+0\s+200px/,
    '.rrcard is a fixed ~200px horizontal resume card',
  );
  assert.match(cardBase.body, /width\s*:\s*200px/, '.rrcard width is 200px');
  assert.match(cardBase.body, /flex-direction\s*:\s*row/, '.rrcard lays cover and text horizontally');
  assert.equal(
    /(?:calc\s*\(\s*\(\s*100%[^)]*\)\s*\/\s*3\s*\)|33(?:\.\d+)?%)/.test(cardBase.body),
    false,
    '.rrcard is no longer a 3-column poster width',
  );

  const covBase = blocks.find((b) => /#railResume\s+\.rrcov$/.test(b.selector));
  assert.ok(covBase, '#railResume .rrcov base rule exists');
  assert.match(covBase.body, /width\s*:\s*46px/, '.rrcov compact width is 46px');
  assert.match(covBase.body, /height\s*:\s*62px/, '.rrcov compact height is 62px');
  assert.match(covBase.body, /aspect-ratio\s*:\s*3\s*\/\s*4/, '.rrcov keeps 3 / 4 poster aspect ratio');

  const rrbarBase = blocks.find((b) => /#railResume\s+\.rrbar$/.test(b.selector));
  assert.ok(rrbarBase, '#railResume .rrbar rule exists');
  assert.match(rrbarBase.body, /height\s*:\s*2px/, '.rrbar is a 2px progress line');
});

test('static: cards.js keeps episode selector and exports helpers', () => {
  assert.equal(cardsSrc.includes("'.modal.anidetail .eplist .eprow'"), true);
  assert.equal(cardsSrc.includes('M.shouldTapPlayEpisode'), true);
  assert.equal(cardsSrc.includes('M.syncResumeView'), true);
  assert.equal(cardsSrc.includes('mh-rr-entry'), false);
  assert.equal(cardsSrc.includes('mh-rr-sheet-scrim'), false);
  assert.equal(cardsSrc.includes('mh-rr-compact'), false);
  assert.equal(cardsSrc.includes("className = 'mh-rr-all'"), false);
});

/* ---------------- 2. shouldTapPlayEpisode branches ---------------- */

test('shouldTapPlayEpisode: four branch outcomes', () => {
  const { box } = makeResumeBox(0);
  const { M } = loadCards(box);
  const row = makeEl('button', ['eprow']);
  const child = makeEl('span', ['epplay']);
  // tap on row body, no selection mode -> play
  assert.equal(M.shouldTapPlayEpisode(row, row, false, false), true);
  // tap on inner interactive child -> not play (child handles itself)
  assert.equal(M.shouldTapPlayEpisode(child, row, false, false), false);
  // list in multi-select mode -> not play
  assert.equal(M.shouldTapPlayEpisode(row, row, true, false), false);
  // a row is already selected -> not play
  assert.equal(M.shouldTapPlayEpisode(row, row, false, true), false);
});

/* ---------------- 3. horizontal poster rail DOM behaviour ---------------- */

function fireClick(el, target) {
  const ev = {
    target,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  el.dispatch('click', ev);
  return ev;
}

test('syncResumeView keeps original horizontal cards in place with no compact fold or cloned sheet', () => {
  const { main, box, title, scroll } = makeResumeBox(3);
  const originals = scroll.querySelectorAll('.rrcard');
  assert.equal(originals.length, 3);
  originals[2].classList.remove('anircard');
  const { M, bodyEl } = loadCards(box);
  const childrenBefore = box.children.slice();

  assert.equal(originals[0].classList.contains('anircard'), true);
  assert.equal(originals[1].classList.contains('anircard'), true);
  assert.equal(originals[2].classList.contains('anircard'), false);

  // syncResumeView works standalone and is idempotent across repeated calls
  M.syncResumeView();
  M.syncResumeView();
  M.bindMobileResumeAndDetailErgonomics();
  M.syncResumeView();

  // no compact fold / entry node / cloned bottom sheet anywhere
  assert.equal(box.classList.contains('mh-rr-compact'), false, '#railResume never gets mh-rr-compact');
  assert.equal(box.classList.contains('mh-rr-in-sheet'), false);
  assert.equal(box.children.some((c) => c.classList.contains('mh-rr-entry')), false, 'no direct .mh-rr-entry child');
  assert.ok(!box.querySelector('.mh-rr-entry'), '#railResume has no .mh-rr-entry node');
  assert.equal(box.querySelectorAll('.mh-rr-entry').length, 0);
  assert.equal(bodyEl.querySelector('.mh-rr-sheet-scrim'), null, 'body gets no sheet scrim');
  assert.equal(bodyEl.querySelector('.mh-rr-sheet'), null, 'body gets no sheet node');
  assert.equal(bodyEl.children.length, 0, 'document.body remains untouched');
  assert.equal(bodyEl.querySelectorAll('.mh-rr-sheet-scrim').length, 0);

  // title and horizontal rail remain visible in place with the same child order
  assert.ok(box.querySelector('.rrtitle') === title, 'title stays the same node');
  assert.ok(box.querySelector('.rrscroll') === scroll, 'scroll stays the same node');
  assert.notEqual(title.style.display, 'none');
  assert.notEqual(scroll.style.display, 'none');
  assert.equal(box.children.length, childrenBefore.length);
  assert.ok(box.children[0] === title);
  assert.ok(box.children[1] === scroll);
  assert.equal(scroll.parentNode, box, '#railResume > .rrscroll stays in place');
  assert.equal(box.parentNode, main, '#railResume never leaves main');

  // cards stay as the exact same DOM node instances, inside .rrscroll
  const after = box.querySelectorAll('.rrcard');
  assert.equal(after.length, 3);
  for (let i = 0; i < originals.length; i += 1) {
    assert.ok(after[i] === originals[i], `card ${i} keeps its original node identity`);
    assert.equal(originals[i].parentNode, scroll, `card ${i} stays inside .rrscroll`);
  }
  assert.equal(scroll.children.length, 3);
  assert.equal(scroll.querySelectorAll('.rrcard')[0].classList.contains('anircard'), true);
  assert.equal(scroll.querySelectorAll('.rrcard')[1].classList.contains('anircard'), true);
  assert.equal(scroll.querySelectorAll('.rrcard')[2].classList.contains('anircard'), false);

  // tapping an original card never opens a sheet or mutates the rail
  fireClick(box, originals[0]);
  assert.equal(bodyEl.querySelector('.mh-rr-sheet-scrim'), null, 'tapping an original card opens no sheet');
  assert.equal(bodyEl.querySelector('.mh-rr-sheet'), null);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(box.classList.contains('mh-rr-compact'), false);
  assert.ok(!box.querySelector('.mh-rr-entry'), '#railResume has no .mh-rr-entry node');
  assert.equal(originals[0].parentNode, scroll);
  assert.equal(box.querySelectorAll('.rrcard').length, 3);
});

test('desktop mode never builds mobile-only nodes and leaves no residue after switching from mobile', () => {
  const { main, box, scroll } = makeResumeBox(5);
  const { M, bodyEl } = loadCards(box);
  const originals = scroll.querySelectorAll('.rrcard');
  assert.equal(originals.length, 5);

  // desktop from the start
  M.isMobileNow = () => false;
  M.bindMobileResumeAndDetailErgonomics();
  M.syncResumeView();
  assert.ok(!box.querySelector('.mh-rr-entry'), '#railResume has no .mh-rr-entry node');
  assert.equal(box.children.some((c) => c.classList.contains('mh-rr-entry')), false);
  assert.equal(box.classList.contains('mh-rr-compact'), false);
  assert.equal(box.classList.contains('mh-rr-in-sheet'), false);
  assert.equal(box.dataset.mhResumeSig || '', '');
  assert.equal(bodyEl.querySelector('.mh-rr-sheet-scrim'), null);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(box.parentNode, main, 'box never left its original parent');
  for (const c of originals) assert.equal(c.parentNode, scroll);

  // switch to mobile: still no compact fold / entry / sheet
  M.isMobileNow = () => true;
  M.bindMobileResumeAndDetailErgonomics();
  M.syncResumeView();
  assert.ok(!box.querySelector('.mh-rr-entry'), '#railResume has no .mh-rr-entry node');
  assert.equal(box.classList.contains('mh-rr-compact'), false);
  assert.equal(bodyEl.querySelector('.mh-rr-sheet-scrim'), null);
  assert.equal(bodyEl.querySelector('.mh-rr-sheet'), null);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(box.querySelectorAll('.rrcard').length, 5);
  for (const c of originals) assert.equal(c.parentNode, scroll);

  // back to desktop: zero residue, cards still intact
  M.isMobileNow = () => false;
  M.syncResumeView();
  assert.ok(!box.querySelector('.mh-rr-entry'), '#railResume has no .mh-rr-entry node');
  assert.equal(box.classList.contains('mh-rr-compact'), false);
  assert.equal(box.classList.contains('mh-rr-in-sheet'), false);
  assert.equal(box.dataset.mhResumeSig || '', '');
  assert.equal(bodyEl.querySelector('.mh-rr-sheet-scrim'), null);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(box.parentNode, main);
  for (const c of originals) assert.equal(c.parentNode, scroll);
  for (let i = 0; i < originals.length; i += 1) {
    assert.ok(box.querySelectorAll('.rrcard')[i] === originals[i]);
  }
});

test('empty resume list leaves no orphan UI nodes', () => {
  const { main, box, scroll } = makeResumeBox(3);
  const { M, bodyEl } = loadCards(box);
  M.bindMobileResumeAndDetailErgonomics();
  while (scroll.children.length) scroll.removeChild(scroll.children[scroll.children.length - 1]);
  M.syncResumeView();
  M.syncResumeView();

  assert.ok(!box.querySelector('.mh-rr-entry'), '#railResume has no .mh-rr-entry node');
  assert.equal(box.querySelectorAll('.mh-rr-entry').length, 0);
  assert.equal(box.querySelectorAll('.rrcard').length, 0);
  assert.equal(box.classList.contains('mh-rr-compact'), false);
  assert.equal(box.classList.contains('mh-rr-in-sheet'), false);
  assert.equal(box.dataset.mhResumeSig || '', '');
  assert.equal(bodyEl.querySelector('.mh-rr-sheet-scrim'), null);
  assert.equal(bodyEl.querySelector('.mh-rr-sheet'), null);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(box.parentNode, main);
  assert.equal(scroll.parentNode, box);
  assert.ok(box.querySelector('.rrtitle'), 'title stays mounted when list is empty');
  assert.equal(box.children.length, 2);
  assert.equal(scroll.children.length, 0);
});

