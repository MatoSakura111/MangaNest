'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const RAIL_PATH = path.join(__dirname, 'rail-resume.js');
const RAIL_SRC = fs.readFileSync(RAIL_PATH, 'utf8');

function makeClassList() {
  const s = new Set();
  return {
    add(c) { s.add(c); },
    remove(c) { s.delete(c); },
    contains(c) { return s.has(c); },
    toggle(c, on) { if (on === undefined ? !s.has(c) : on) s.add(c); else s.delete(c); },
  };
}

function matchSel(el, sel) {
  sel = String(sel).trim();
  if (!sel) return false;
  if (sel.charAt(0) === '#') return el.id === sel.slice(1);
  const m = sel.match(/^([a-z]*)(\.[\w-]+)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/i);
  if (!m) return false;
  if (m[1] && el.tagName.toLowerCase() !== m[1].toLowerCase()) return false;
  if (m[2] && !el.classList.contains(m[2].slice(1))) return false;
  if (m[3]) {
    const v = el.getAttribute(m[3]);
    if (v === null) return false;
    if (m[4] !== undefined && v !== m[4]) return false;
  }
  return true;
}

function makeEl(tag, id) {
  const listeners = {};
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    hidden: false,
    children: [],
    parentNode: null,
    attrs: {},
    _html: '',
    textContent: '',
    disabled: false,
    scrollLeft: 0,
    scrollWidth: 1000,
    clientWidth: 300,
    offsetWidth: 210,
    offsetHeight: 320,
    style: {
      _props: {},
      setProperty(k, v) { this._props[k] = v; },
    },
    classList: makeClassList(),
    _listeners: listeners,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const arr = listeners[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, ev) {
      (listeners[type] || []).slice().forEach((fn) => fn(ev || {}));
    },
    appendChild(c) {
      if (c.parentNode && c.parentNode.removeChild) c.parentNode.removeChild(c);
      c.parentNode = el;
      el.children.push(c);
      return c;
    },
    removeChild(c) {
      const i = el.children.indexOf(c);
      if (i >= 0) el.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    contains(t) {
      if (t === el) return true;
      return el.children.some((c) => c.contains && c.contains(t));
    },
    querySelector(sel) {
      const all = el.querySelectorAll(sel);
      return all.length ? all[0] : null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (matchSel(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null;
    },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (matchSel(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    getBoundingClientRect() { return { left: 12, top: 10, right: 112, bottom: 42 }; },
    focus() {},
    select() {},
    click() {},
  };
  Object.defineProperty(el, 'className', {
    get() { return el._className || ''; },
    set(v) {
      el._className = String(v || '');
      el.classList = makeClassList();
      el._className.split(/\s+/).filter(Boolean).forEach((c) => el.classList.add(c));
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) {
      el._html = String(v);
      el.children = [];
      if (el._html.indexOf('rrscroll') !== -1) {
        const sc = makeEl('div');
        sc.className = 'rrscroll';
        sc.parentNode = el;
        el.children.push(sc);
      }
      if (el._html.indexOf('rrerr-msg') !== -1) {
        const sp = makeEl('span');
        sp.className = 'rrerr-msg';
        sp.parentNode = el;
        el.children.push(sp);
      }
      const btnRe = /<button[^>]*data-rract="([^"]+)"[^>]*>/g;
      let m;
      while ((m = btnRe.exec(el._html))) {
        const b = makeEl('button');
        b.setAttribute('data-rract', m[1]);
        b.parentNode = el;
        el.children.push(b);
      }
    },
  });
  return el;
}

async function flush(n) {
  for (let i = 0; i < (n || 10); i += 1) await Promise.resolve();
}

function createEnv() {
  const libBox = makeEl('div', 'railResume');
  const aniBox = makeEl('div', 'aniResume');
  const body = makeEl('body');
  body.appendChild(libBox);
  body.appendChild(aniBox);

  const winListeners = {};
  const docListeners = {};
  const apiCalls = [];
  const postCalls = [];
  const toastCalls = [];
  const events = [];
  const resumeOnlineCalls = [];
  let mhReloadCalls = 0;

  const state = {
    apiImpl: null,
    postImpl: null,
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    body,
    getElementById(id) {
      if (id === 'railResume') return libBox;
      if (id === 'aniResume') return aniBox;
      const hit = body.querySelector('#' + id);
      return hit;
    },
    createElement(tag) { return makeEl(tag); },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    _listeners: docListeners,
  };

  const sandbox = {
    document: doc,
    console,
    Promise,
    Object,
    Array,
    String,
    Number,
    Math,
    Date,
    JSON,
    Error,
    WeakMap,
    WeakSet,
    setTimeout() { return 0; },
    clearTimeout() {},
    esc(s) { return String(s == null ? '' : s); },
    escAttr(s) { return String(s == null ? '' : s); },
    coverImgHtml(src) { return '<img src="' + src + '">'; },
    mhAnimeCoverSrc(c) { return String(c || ''); },
    CustomEvent: function CustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
    toast(msg) { toastCalls.push(String(msg)); },
    MHUNDO: {
      entries: [],
      push(e) { this.entries.push(e); },
    },
    MHANIME: {
      resumeOnline(item, opts) { resumeOnlineCalls.push({ item, opts }); },
      reload() { mhReloadCalls += 1; },
      findSeries() { return null; },
      openSeries() {},
      checkAndFill() {},
      revealDir() {},
      openBangumi() {},
    },
  };

  sandbox.api = function api(url, opts) {
    apiCalls.push({ url, opts });
    if (state.apiImpl) return state.apiImpl(url, opts);
    return Promise.resolve({ ok: true, items: [] });
  };
  sandbox.post = function post(url, body) {
    postCalls.push({ url, body });
    if (state.postImpl) return state.postImpl(url, body);
    return Promise.resolve({ ok: true });
  };
  sandbox.addEventListener = function addEventListener(type, fn) {
    (winListeners[type] = winListeners[type] || []).push(fn);
  };
  sandbox.dispatchEvent = function dispatchEvent(ev) {
    (winListeners[ev && ev.type] || []).slice().forEach((fn) => fn(ev));
    if (ev && ev.type === 'mh:anime-progress') events.push(ev);
    return true;
  };
  sandbox.innerWidth = 1200;
  sandbox.innerHeight = 800;
  sandbox._winListeners = winListeners;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(RAIL_SRC, ctx, { filename: RAIL_PATH });

  return {
    sandbox,
    state,
    libBox,
    aniBox,
    apiCalls,
    postCalls,
    toastCalls,
    events,
    resumeOnlineCalls,
    get mhReloadCalls() { return mhReloadCalls; },
  };
}

function cardFromHtml(env, key) {
  const card = makeEl('button');
  card.className = 'rrcard anircard';
  card.setAttribute('data-key', key);
  const origClosest = card.closest;
  card.closest = function (sel) {
    if (sel === '.anircard' || sel === '.rrcard') return card;
    return origClosest.call(card, sel);
  };
  return card;
}

function rightClickCard(env, key) {
  const card = cardFromHtml(env, key);
  env.aniBox.dispatch('contextmenu', {
    target: card,
    clientX: 100,
    clientY: 100,
    preventDefault() {},
    stopPropagation() {},
  });
  return card;
}

function clickCard(env, key) {
  const card = cardFromHtml(env, key);
  env.aniBox.dispatch('click', {
    target: card,
    preventDefault() {},
    stopPropagation() {},
  });
  return card;
}

function clickSourceBtn(env, key) {
  const card = cardFromHtml(env, key);
  const srcBtn = makeEl('span');
  srcBtn.className = 'rr-srcbtn';
  srcBtn.closest = function (sel) {
    if (sel === '.rr-srcbtn') return srcBtn;
    if (sel === '.anircard' || sel === '.rrcard') return card;
    return null;
  };
  env.aniBox.dispatch('click', {
    target: srcBtn,
    preventDefault() {},
    stopPropagation() {},
  });
}

function clickMenu(env, act) {
  const rrCtx = env.sandbox.document.getElementById('rrCtx');
  assert.ok(rrCtx, 'context menu should exist');
  const btn = rrCtx.querySelectorAll('button[data-rract]').find((b) => b.getAttribute('data-rract') === act);
  assert.ok(btn, 'menu action missing: ' + act);
  rrCtx.dispatch('click', {
    target: {
      closest(sel) { return sel === 'button[data-rract]' ? btn : null; },
    },
  });
}

function onlineTarget() {
  return {
    sourceKind: 'online', online: true, source: 'girigiri', sid: '27119',
    name: '无职转生Ⅲ 到了异世界就拿出真本事', subject: '无职转生 第三季',
    ep: 3, onlineEp: 3, label: '第 3 集', count: 14, pos: 6, duration: 100,
    done: false, nextUp: false, at: '2026-01-02T00:00:00', cover: '', dir: '',
    bgmSid: 501963,
  };
}

function localTarget() {
  return {
    sourceKind: 'local', online: false, dir: 'F:\\无职转生 第三季',
    path: 'F:\\无职转生 第三季\\S03E14.mkv', name: '无职转生 第三季',
    ep: 14, s: 3, label: 'S03E14', count: 14, pos: 120, duration: 1440,
    done: false, nextUp: false, at: '2026-01-01T00:00:00', bgmSid: 501963,
  };
}

function mergedCard() {
  const on = onlineTarget();
  const loc = localTarget();
  return {
    key: 'bgm:501963', displayTitle: '无职转生 第三季',
    name: on.name, dir: on.dir, path: '', cover: '', sid: on.sid, source: on.source,
    online: true, pinned: false, ep: 3, label: '第 3 集', count: 14, pos: 6,
    duration: 100, done: false, nextUp: false, at: on.at,
    targets: [on, loc], primaryTarget: on, alternates: [loc],
  };
}

function simpleCard(key, name, extra) {
  const t = Object.assign({
    sourceKind: 'local', online: false, dir: 'D:\\lib\\' + name, path: 'D:\\lib\\' + name + '\\e1.mkv',
    name: name, ep: 1, s: 1, label: 'S01E01', count: 12, pos: 30, duration: 1000,
    done: false, nextUp: false, at: '2026-01-01T00:00:00',
  }, extra || {});
  return Object.assign({
    key: key, displayTitle: name, name: name, dir: t.dir, path: t.path, online: false,
    pinned: false, ep: t.ep, label: t.label, count: t.count, pos: t.pos, duration: t.duration,
    done: t.done, nextUp: t.nextUp, at: t.at, targets: [t], primaryTarget: t, alternates: [],
  }, extra && extra.card || {});
}

test('FE-09: hide/pin undo calls manageProgress with correct action and no ReferenceError', async () => {
  const env = createEnv();
  const item = simpleCard('bgm:501963', '无职转生 第三季');
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items: [item] } : { ok: true, items: [] });
  env.state.postImpl = () => Promise.resolve({ ok: true, pinned: false });
  env.sandbox.MHRESUME.reload();
  await flush();

  rightClickCard(env, 'bgm:501963');
  clickMenu(env, 'hide');
  await flush();
  assert.equal(env.postCalls.length, 1);
  assert.equal(env.postCalls[0].url, '/api/anime/progress/manage');
  assert.equal(env.postCalls[0].body.action, 'hide');
  assert.equal(env.postCalls[0].body.name, '无职转生 第三季');
  assert.equal(env.sandbox.MHUNDO.entries.length, 1);
  assert.equal(typeof env.sandbox.MHUNDO.entries[0].undo, 'function');

  await env.sandbox.MHUNDO.entries[0].undo();
  await flush();
  assert.equal(env.postCalls.length, 2);
  assert.equal(env.postCalls[1].url, '/api/anime/progress/manage');
  assert.equal(env.postCalls[1].body.action, 'unhide');
  assert.equal(env.postCalls[1].body.name, '无职转生 第三季');

  rightClickCard(env, 'bgm:501963');
  clickMenu(env, 'pin');
  await flush();
  const pinEntry = env.sandbox.MHUNDO.entries[env.sandbox.MHUNDO.entries.length - 1];
  await pinEntry.undo();
  await flush();
  const last = env.postCalls[env.postCalls.length - 1];
  assert.equal(last.url, '/api/anime/progress/manage');
  assert.equal(last.body.action, 'pin');
});

test('FE-13: repeated paint/reload binds window resize once and reports once per current rail', async () => {
  const env = createEnv();
  const item = simpleCard('bgm:1', '番 A');
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items: [item] } : { ok: true, items: [] });
  env.sandbox.MHRESUME.reload();
  await flush();
  for (let i = 0; i < 3; i += 1) {
    env.sandbox.MHRESUME.reload();
    await flush();
  }
  const resizeListeners = env.sandbox._winListeners.resize || [];
  assert.equal(resizeListeners.length, 1, 'window resize listener must stay single');
  assert.equal(env.aniBox.innerHTML.indexOf('data-ridx') === -1, true, 'no index-based card id');

  const sc = env.aniBox.querySelector('.rrscroll');
  assert.ok(sc, 'current scroll rail exists');
  let propWrites = 0;
  const origSet = sc.style.setProperty.bind(sc.style);
  sc.style.setProperty = function (k, v) { propWrites += 1; return origSet(k, v); };
  resizeListeners[0]({ type: 'resize' });
  assert.equal(propWrites, 4, 'one resize reports current rail exactly once');
});

test('FE-20: loadManga/loadAnime reject preserves rendered cards, only true empty clears', async () => {
  const env = createEnv();
  const item = simpleCard('bgm:7', '保住卡片');
  const book = { id: 'b1', title: '保住漫画', page: 5, total: 10 };
  env.state.apiImpl = (url) => Promise.resolve(
    url === '/api/anime/resume' ? { ok: true, items: [item] } : { ok: true, items: [book] }
  );
  env.sandbox.MHRESUME.reload();
  await flush();

  assert.equal(env.aniBox.hidden, false);
  assert.equal(env.libBox.hidden, false);
  const aniHtml = env.aniBox.innerHTML;
  const libHtml = env.libBox.innerHTML;
  assert.ok(aniHtml.indexOf('data-key="bgm:7"') !== -1);
  assert.ok(libHtml.indexOf('data-id="b1"') !== -1);

  env.state.apiImpl = () => Promise.reject(new Error('network down'));
  env.sandbox.MHRESUME.reload();
  await flush();
  assert.equal(env.aniBox.innerHTML, aniHtml, 'anime DOM preserved on failure');
  assert.equal(env.libBox.innerHTML, libHtml, 'manga DOM preserved on failure');
  assert.equal(env.aniBox.hidden, false);
  assert.equal(env.libBox.hidden, false);
  const aniErr = env.aniBox.querySelector('.rrerr');
  const libErr = env.libBox.querySelector('.rrerr');
  assert.ok(aniErr, 'anime error bar shown');
  assert.ok(libErr, 'manga error bar shown');
  assert.ok(aniErr.querySelector('.rrerr-msg').textContent.indexOf('network down') !== -1);

  env.state.apiImpl = () => Promise.resolve({ ok: true, items: [] });
  env.sandbox.MHRESUME.reload();
  await flush();
  assert.equal(env.aniBox.hidden, true);
  assert.equal(env.aniBox.innerHTML, '');
  assert.equal(env.libBox.hidden, true);
  assert.equal(env.libBox.innerHTML, '');
  assert.equal(env.aniBox.querySelector('.rrerr'), null);
});

test('02 §G: DTO targets jump independently (local path vs online sid/onlineEp), keyed cards do not merge by title', async () => {
  const env = createEnv();
  const card1 = mergedCard();
  const card2 = {
    key: 'bgm:999', displayTitle: '无职转生 第三季', name: '同名不同卡', online: false,
    dir: 'D:\\B', path: 'D:\\B\\e2.mkv', ep: 2, label: 'S01E02', count: 12, pos: 30,
    duration: 1000, done: false, nextUp: false, at: '2026-01-03T00:00:00', pinned: false,
    targets: [{
      sourceKind: 'local', online: false, dir: 'D:\\B', path: 'D:\\B\\e2.mkv', name: '同名不同卡',
      ep: 2, s: 1, label: 'S01E02', count: 12, pos: 30, duration: 1000,
      done: false, nextUp: false, at: '2026-01-03T00:00:00',
    }],
  };
  card2.primaryTarget = card2.targets[0];
  card2.alternates = [];
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items: [card1, card2] } : { ok: true, items: [] });
  env.state.postImpl = (url) => Promise.resolve(url === '/api/anime/open' ? { ok: true } : { ok: true });
  env.sandbox.MHRESUME.reload();
  await flush();

  assert.ok(env.aniBox.innerHTML.indexOf('data-key="bgm:501963"') !== -1);
  assert.ok(env.aniBox.innerHTML.indexOf('data-key="bgm:999"') !== -1);

  clickCard(env, 'bgm:501963');
  assert.equal(env.resumeOnlineCalls.length, 1);
  const call = env.resumeOnlineCalls[0];
  assert.equal(call.item.online, true);
  assert.equal(call.item.sourceKind, 'online');
  assert.equal(call.item.sid, '27119');
  assert.equal(call.item.source, 'girigiri');
  assert.equal(call.item.ep, 3);
  assert.equal(call.item.onlineEp, 3);
  assert.equal(call.opts.ep, 3);
  assert.equal(call.opts.start, 6);
  assert.equal(call.item.path, '');

  rightClickCard(env, 'bgm:501963');
  clickMenu(env, 'src:1');
  await flush();
  const opens = env.postCalls.filter((c) => c.url === '/api/anime/open');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].body.path, 'F:\\无职转生 第三季\\S03E14.mkv');
  assert.equal(opens[0].body.start, 120);
  assert.equal(env.resumeOnlineCalls.length, 1, 'local target must not go through online resume');

  clickCard(env, 'bgm:999');
  await flush();
  const opens2 = env.postCalls.filter((c) => c.url === '/api/anime/open');
  assert.equal(opens2.length, 2);
  assert.equal(opens2[1].body.path, 'D:\\B\\e2.mkv');
  assert.equal(opens2[1].body.start, 30);
  assert.equal(env.resumeOnlineCalls.length, 1);
});

test('FE-12: concurrent manage operations serialize and only latest seq broadcasts/reloads', async () => {
  const env = createEnv();
  const item = simpleCard('bgm:5', '并发番');
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items: [item] } : { ok: true, items: [] });
  const pending = [];
  env.state.postImpl = () => new Promise((resolve) => { pending.push(resolve); });
  env.sandbox.MHRESUME.reload();
  await flush();
  const mangaApiBefore = env.apiCalls.filter((c) => c.url === '/api/reading/resume').length;

  rightClickCard(env, 'bgm:5');
  clickMenu(env, 'hide');
  rightClickCard(env, 'bgm:5');
  clickMenu(env, 'pin');
  await flush();
  assert.equal(env.postCalls.length, 1, 'second manage waits for first');
  assert.equal(env.postCalls[0].body.action, 'hide');

  pending[0]({ ok: true, pinned: false });
  await flush(20);
  assert.equal(env.postCalls.length, 2, 'second manage runs after first');
  assert.equal(env.postCalls[1].body.action, 'pin');
  assert.equal(env.events.length, 0, 'stale first response must not broadcast');
  assert.equal(env.sandbox.MHUNDO.entries.length, 0, 'stale first response must not push undo');
  assert.equal(env.apiCalls.filter((c) => c.url === '/api/reading/resume').length, mangaApiBefore, 'stale first response must not reload');

  pending[1]({ ok: true, pinned: true });
  await flush(20);
  const mangaApiAfter = env.apiCalls.filter((c) => c.url === '/api/reading/resume').length;
  assert.equal(mangaApiAfter, mangaApiBefore + 1, 'reload() happens once for latest response');
  assert.equal(env.events.length, 1);
  assert.equal(env.events[0].detail.action, 'pin');
  assert.equal(env.mhReloadCalls, 1);
});

test('继续观看副文本完整显示「共170集」不被截断，本地卡封面走 /api/anime/cover?dir=', async () => {
  const env = createEnv();
  const item = simpleCard('bgm:170', '长番', { label: '第 101 集', count: 170, ep: 101, pos: 0 });
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items: [item] } : { ok: true, items: [] });
  env.sandbox.MHRESUME.reload();
  await flush();
  const html = env.aniBox.innerHTML;
  assert.ok(html.includes('第101集'), '短集数标签去空格');
  assert.ok(html.includes('共170集'), '完整显示共170集');
  assert.equal(html.includes('共1…'), false, '不再截断成共1…');
  assert.ok(html.includes('src="/api/anime/cover?dir='), '本地卡封面走本地封面接口');
});

test('FE-19: card/context actions resolve by data-key snapshot, not array index or replaced list', async () => {
  const env = createEnv();
  let items = [simpleCard('k:A', 'A'), simpleCard('k:B', 'B')];
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items } : { ok: true, items: [] });
  env.state.postImpl = () => Promise.resolve({ ok: true });
  env.sandbox.MHRESUME.reload();
  await flush();

  let pendingOpen = null;
  env.sandbox.MHMOTION = {
    menuRequest(m, key, open) { pendingOpen = { open, key }; },
    showMenu() {},
    hideMenu() {},
  };
  rightClickCard(env, 'k:A');
  assert.ok(pendingOpen, 'async menu request captured');
  assert.equal(pendingOpen.key, 'rr:key:k:A');

  items = [simpleCard('k:B', 'B-new'), simpleCard('k:A', 'A-new')];
  env.sandbox.MHRESUME.reload();
  await flush();
  pendingOpen.open();
  clickMenu(env, 'hide');
  await flush();
  assert.equal(env.postCalls[env.postCalls.length - 1].body.name, 'A', 'menu keeps right-click snapshot item');

  env.sandbox.MHMOTION = undefined;
  rightClickCard(env, 'k:A');
  clickMenu(env, 'hide');
  await flush();
  assert.equal(env.postCalls[env.postCalls.length - 1].body.name, 'A-new', 'data-key resolves reordered list item A, not index 0 B');

  const before = env.postCalls.length;
  rightClickCard(env, 'k:missing');
  assert.equal(env.postCalls.length, before);
  assert.equal(env.sandbox.document.getElementById('rrCtx').querySelectorAll('button[data-rract]').length > 0, true);
});
