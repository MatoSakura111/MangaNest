import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const railResumeSrc = fs.readFileSync(
  path.join(repoRoot, 'desktop/web/rail-resume.js'),
  'utf8',
);

/* ---------------- minimal DOM stub (enough for rail-resume.js) ---------------- */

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
    style: {},
    attrs: Object.create(null),
    listeners: [],
    offsetWidth: 200,
    offsetHeight: 300,
    id: '',
    hidden: false,
    __html: '',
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
    set innerHTML(v) { this.__html = String(v); },
    get innerHTML() { return this.__html; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    appendChild(child) {
      if (child.parentNode && child.parentNode.removeChild) child.parentNode.removeChild(child);
      this.children.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
    dispatch(type, ev) {
      this.listeners.filter((l) => l.type === type).forEach((l) => l.fn(ev));
    },
    closest(sel) {
      const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (parts.some((p) => matchesSimple(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    },
  };
  return el;
}

const ANIME_ITEM = {
  name: '测试番',
  dir: 'D:/anime/test',
  path: 'D:/anime/test/01.mkv',
  label: '第1集',
  ep: 1,
  count: 12,
  pos: 30,
  duration: 1200,
};

function makeEnv({ tab = 'lib', apiItems = [], mangaItems = [] } = {}) {
  const created = [];
  const libCalls = [];
  const bodyEl = makeEl('body');
  bodyEl.setAttribute('data-tab', tab);
  const box = makeEl('div', ['railresume']);
  box.id = 'railResume';
  const aniBox = makeEl('div', ['railresume']);
  aniBox.id = 'aniResume';

  const book = { id: 'b1', title: '漫画B1', pages: 100 };
  const byIdCalls = [];

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    mhAnimeCoverSrc: () => '/api/anime/cover?dir=stub',
    /* desktop/web/lib-cover.js 的真实全局，真页面里先于 rail-resume.js 加载 */
    coverImgHtml: (src, opts) => '<img class="' + ((opts && opts.cls) || '') + '" src="' + String(src) + '" alt="">',
    api: (url) => Promise.resolve({
      items: String(url).includes('/api/anime/resume') ? apiItems : mangaItems,
    }),
    LIB: {
      byId(id) { byIdCalls.push(id); return id === 'b1' ? book : null; },
    },
    showLibCtx(x, y, b) { libCalls.push({ x, y, book: b }); },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    dispatchEvent() {},
  };
  sandbox.window = sandbox;
  sandbox.document = {
    body: bodyEl,
    readyState: 'complete',
    getElementById(id) {
      if (id === 'railResume') return box;
      if (id === 'aniResume') return aniBox;
      return null;
    },
    createElement(tag) {
      const el = makeEl(tag);
      created.push(el);
      return el;
    },
    addEventListener() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(repoRoot, 'desktop/web/dedup-d1.js'), 'utf8'), sandbox, { filename: 'dedup-d1.js' });
  vm.runInContext(railResumeSrc, sandbox, { filename: 'rail-resume.js' });

  const flush = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  return { sandbox, box, aniBox, created, book, libCalls, byIdCalls, flush };
}

function fireContextMenu(box, card, x = 111, y = 222) {
  const ev = {
    target: card,
    clientX: x,
    clientY: y,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
  };
  box.dispatch('contextmenu', ev);
  return ev;
}

/* ---------------- tests ---------------- */

test('manga .rrcard[data-id] contextmenu opens native LIB menu via showLibCtx (not #rrCtx)', async () => {
  const { box, created, book, libCalls, byIdCalls, flush } = makeEnv({ tab: 'lib' });
  await flush();

  const manga = makeEl('button', ['rrcard']);
  manga.setAttribute('data-id', 'b1');
  const ev = fireContextMenu(box, manga, 123, 234);

  assert.equal(byIdCalls.length, 1, 'LIB.byId called once');
  assert.equal(byIdCalls[0], 'b1');
  assert.equal(libCalls.length, 1, 'showLibCtx called once');
  assert.equal(libCalls[0].book, book, 'book passed through from LIB.byId');
  assert.equal(libCalls[0].x, 123);
  assert.equal(libCalls[0].y, 234);
  assert.equal(created.some((el) => el.id === 'rrCtx'), false, 'anime #rrCtx menu must not be built');
  assert.equal(ev.prevented, true);
});

test('anime .anircard contextmenu still opens #rrCtx and never calls showLibCtx', async () => {
  const { aniBox, created, libCalls, flush } = makeEnv({ tab: 'anime', apiItems: [ANIME_ITEM] });
  await flush();

  const anime = makeEl('button', ['rrcard', 'anircard']);
  anime.setAttribute('data-key', 'local:D:/anime/test');
  const ev = fireContextMenu(aniBox, anime, 150, 250);

  const rrCtx = created.find((el) => el.id === 'rrCtx');
  assert.ok(rrCtx, '#rrCtx element created');
  assert.equal(rrCtx.classList.contains('show'), true, '#rrCtx menu shown');
  assert.equal(libCalls.length, 0, 'showLibCtx must not be called for anime card');
  assert.equal(ev.prevented, true);
});

test('contextmenu preventDefault on both manga and anime cards', async () => {
  const libEnv = makeEnv({ tab: 'lib' });
  await libEnv.flush();
  const manga = makeEl('button', ['rrcard']);
  manga.setAttribute('data-id', 'b1');
  const evManga = fireContextMenu(libEnv.box, manga);
  assert.equal(evManga.prevented, true, 'manga card prevents native browser menu');

  const aniEnv = makeEnv({ tab: 'anime', apiItems: [ANIME_ITEM] });
  await aniEnv.flush();
  const anime = makeEl('button', ['rrcard', 'anircard']);
  anime.setAttribute('data-key', 'local:D:/anime/test');
  const evAnime = fireContextMenu(aniEnv.aniBox, anime);
  assert.equal(evAnime.prevented, true, 'anime card prevents native browser menu');
});
