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
      height: '',
      paddingBottom: '',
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
      const tm = el._html.match(/<button[^>]*class="rrtitle"[^>]*>/);
      if (tm) {
        const tag = tm[0];
        const t = makeEl('button');
        t.className = 'rrtitle';
        const ae = tag.match(/aria-expanded="([^"]*)"/);
        if (ae) t.setAttribute('aria-expanded', ae[1]);
        const ac = tag.match(/aria-controls="([^"]*)"/);
        if (ac) t.setAttribute('aria-controls', ac[1]);
        const ds = tag.match(/data-state="([^"]*)"/);
        if (ds) t.setAttribute('data-state', ds[1]);
        const tt = tag.match(/title="([^"]*)"/);
        if (tt) t.setAttribute('title', tt[1]);
        t.parentNode = el;
        el.children.push(t);
      }
      if (el._html.indexOf('rrscroll') !== -1) {
        const sc = makeEl('div');
        sc.className = 'rrscroll';
        const sid = el._html.match(/class="rrscroll"[^>]*id="([^"]+)"/);
        if (sid) sc.id = sid[1];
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

function createEnv(opts) {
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
  const timers = new Map();
  let timerSeq = 0;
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
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    getComputedStyle(el) {
      const cls = (el && el.className) || '';
      return {
        paddingTop: '0px',
        paddingBottom: /rrscroll/.test(cls) ? '12px' : '0px',
        borderTopWidth: '0px',
        borderBottomWidth: '0px',
      };
    },
    matchMedia() { return { matches: false }; },
    esc(s) { return String(s == null ? '' : s); },
    escAttr(s) { return String(s == null ? '' : s); },
    coverImgHtml(src) { return '<img src="' + src + '">'; },
    mhAnimeCoverSrc(c) { return String(c || ''); },
    libCoverFitWidth(cssW) {
      var dpr = (Number(sandbox.devicePixelRatio) > 0) ? Number(sandbox.devicePixelRatio) : 1;
      var buckets = [72, 96, 120, 180, 240, 300, 360, 480, 560, 720];
      var target = Math.max(1, Number(cssW) || 0) * dpr;
      for (var i = 0; i < buckets.length; i++) if (target <= buckets[i]) return buckets[i];
      return 720;
    },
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
    const raw = state.postImpl ? state.postImpl(url, body) : Promise.resolve({ ok: true });
    if (url === '/api/config' && sandbox.MHCFG && typeof sandbox.MHCFG.notify === 'function') {
      return Promise.resolve(raw).then((res) => {
        sandbox.MHCFG.notify(res);
        return res;
      });
    }
    return raw;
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
  if (opts && typeof opts.mhcfg === 'function') sandbox.MHCFG = opts.mhcfg(sandbox);
  else if (opts && opts.mhcfg) sandbox.MHCFG = opts.mhcfg;

  const ctx = vm.createContext(sandbox);
  const NAV_SRC = fs.readFileSync(path.join(__dirname, 'core', 'nav.js'), 'utf8');
  vm.runInContext(NAV_SRC.slice(NAV_SRC.indexOf('function fmtClock(')), ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dedup-d1.js'), 'utf8'), ctx);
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
    flushTimers() {
      const list = Array.from(timers.values());
      timers.clear();
      list.forEach((t) => { try { t.fn(); } catch (e) { } });
    },
    timerCount() { return timers.size; },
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
  assert.equal(env.aniBox.innerHTML.indexOf('rr-srcbtn'), -1, 'removed source dropdown badge must not render');
  assert.equal(env.aniBox.innerHTML.indexOf('data-rsrc'), -1, 'removed source dropdown badge must not render');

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
  assert.equal(env.resumeOnlineCalls.length, 2, 'local target must route through local detail resume');
  const localCall = env.resumeOnlineCalls[1];
  assert.equal(localCall.item.sourceKind, 'local');
  assert.equal(localCall.item.path, 'F:\\无职转生 第三季\\S03E14.mkv');
  assert.equal(localCall.item.ep, 14);
  assert.equal(localCall.opts.start, 120);
  assert.equal(localCall.opts.ep, 14);
  assert.equal(env.postCalls.filter((c) => c.url === '/api/anime/open').length, 0,
    'local resume must not bypass detail left page with direct open');

  clickCard(env, 'bgm:999');
  await flush();
  assert.equal(env.resumeOnlineCalls.length, 3, 'plain local card also routes through detail resume');
  const localCard = env.resumeOnlineCalls[2];
  assert.equal(localCard.item.path, 'D:\\B\\e2.mkv');
  assert.equal(localCard.opts.start, 30);
  assert.equal(localCard.opts.ep, 2);
  assert.equal(env.postCalls.filter((c) => c.url === '/api/anime/open').length, 0);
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

/* ---------------- 横滑/底部提示条交互行为 ---------------- */
async function paintAnime(env, item) {
  env.state.apiImpl = (url) => Promise.resolve(url === '/api/anime/resume' ? { ok: true, items: [item] } : { ok: true, items: [] });
  env.sandbox.MHRESUME.reload();
  await flush();
}

function installRaf(env) {
  const q = new Map();
  let seq = 0;
  env.sandbox.requestAnimationFrame = (cb) => { const id = ++seq; q.set(id, cb); return id; };
  env.sandbox.cancelAnimationFrame = (id) => { q.delete(id); };
  env.stepFrame = (now) => { const cbs = Array.from(q.values()); q.clear(); cbs.forEach((cb) => cb(now)); };
  env.rafSize = () => q.size;
}

function railSc(env) {
  const sc = env.aniBox.querySelector('.rrscroll');
  assert.ok(sc, '.rrscroll should exist');
  sc.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 });
  sc.captureCalls = [];
  sc.setPointerCapture = function (id) { sc.captureCalls.push(id); };
  sc.releasePointerCapture = function () {};
  return sc;
}

/* 高保真 stub：scrollLeft 走 round+clamp、附真实子卡 rect，仅新回归用例使用，避免影响旧断言 */
function railScHQ(env) {
  const sc = env.aniBox.querySelector('.rrscroll');
  assert.ok(sc, '.rrscroll should exist');
  sc.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 });
  sc.captureCalls = [];
  sc.setPointerCapture = function (id) { sc.captureCalls.push(id); };
  sc.releasePointerCapture = function () {};
  let _sl = 0;
  Object.defineProperty(sc, 'scrollLeft', {
    configurable: true,
    enumerable: true,
    get() { return _sl; },
    set(v) {
      const max = Math.max(0, (Number(sc.scrollWidth) || 0) - (Number(sc.clientWidth) || 0));
      _sl = Math.min(max, Math.max(0, Math.round(Number(v) || 0)));
    },
  });
  sc.scrollLeft = 0;
  const card = makeEl('button');
  card.className = 'rrcard';
  card.getBoundingClientRect = () => ({ left: 0, top: 0, right: 300, bottom: 28, width: 300, height: 28 });
  sc.appendChild(card);
  return sc;
}

function pdown(sc, o) {
  const ev = Object.assign({ button: 0, pointerId: 1, clientX: 0, clientY: 0, preventDefault() { ev._pd = true; }, target: sc }, o || {});
  sc.dispatch('pointerdown', ev);
  return ev;
}
function pmove(sc, o) {
  const ev = Object.assign({ pointerId: 1, clientX: 0, clientY: 0, preventDefault() {} }, o || {});
  sc.dispatch('pointermove', ev);
  return ev;
}
function pup(sc, o) {
  const ev = Object.assign({ pointerId: 1 }, o || {});
  sc.dispatch('pointerup', ev);
  return ev;
}

test('底部提示条 thumb 命中即 capture 并按比例映射 scrollLeft', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:T1', 'thumb'));
  const sc = railSc(env);
  // clientWidth=300, scrollWidth=1000 => max=700, frac=0.3, thumbW=90, range=210, ratio=0, thumbLeft=0
  assert.equal(sc.scrollLeft, 0);
  pdown(sc, { clientX: 10, clientY: 38 }); // 命中 thumb（0..90）
  assert.equal(sc.captureCalls.length, 1, 'thumb 按下立即 setPointerCapture');
  assert.equal(sc.captureCalls[0], 1);
  pmove(sc, { clientX: 31, clientY: 38 }); // dx=21 => 21/210*700 = 70
  assert.ok(Math.abs(sc.scrollLeft - 70) < 0.001, 'thumb 拖动按比例映射 scrollLeft，实际=' + sc.scrollLeft);
  pup(sc, {});
});

test('底部提示条 track 空白点击平滑滚到对应比例', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:T2', 'track'));
  const sc = railSc(env);
  pdown(sc, { clientX: 200, clientY: 39 }); // localX=200 不在 thumb(0..90) => track
  assert.equal(sc.captureCalls.length, 1);
  for (let i = 0; i < 90; i += 1) env.stepFrame(16 * (i + 1));
  assert.ok(Math.abs(sc.scrollLeft - (200 / 300) * 700) < 2, 'track 点击平滑收敛到目标，实际=' + sc.scrollLeft);
  pup(sc, {});
});

test('滚轮边界不 preventDefault，非边界 preventDefault', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:T3', 'wheel'));
  const sc = railSc(env);
  sc.scrollLeft = 0;
  let prevented = false;
  sc.dispatch('wheel', { deltaY: -120, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, '左边界继续左滚不拦截竖滚');

  prevented = false;
  sc.dispatch('wheel', { deltaY: 100, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, '非边界滚轮 preventDefault');
  for (let i = 0; i < 60; i += 1) env.stepFrame(16 * (i + 1));
  assert.ok(sc.scrollLeft > 0, '向右滚动生效');

  sc.scrollLeft = 700;
  prevented = false;
  sc.dispatch('wheel', { deltaY: 120, deltaX: 0, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, '右边界继续右滚不拦截');
});

test('拖拽甩动松手产生惯性滑行并最终落在 [0,maxScroll] 内且不过冲', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:T4', 'momentum'));
  const sc = railSc(env);
  pdown(sc, { clientX: 10, clientY: 38 }); // thumb
  pmove(sc, { clientX: 40, clientY: 38 }); // dx=30 => 100
  assert.ok(Math.abs(sc.scrollLeft - 100) < 0.001);
  pup(sc, {});
  assert.ok(env.rafSize() >= 1, '松手后启动惯性 rAF');
  let maxSeen = sc.scrollLeft;
  for (let i = 0; i < 240; i += 1) {
    env.stepFrame(16 * (i + 1));
    assert.ok(sc.scrollLeft >= 0 && sc.scrollLeft <= 700 + 1e-6, '每帧不越界/不过冲，实际=' + sc.scrollLeft);
    if (sc.scrollLeft > maxSeen) maxSeen = sc.scrollLeft;
  }
  assert.ok(maxSeen <= 700 + 1e-6, '惯性全程不过冲右边界');
  assert.ok(sc.scrollLeft >= 100 && sc.scrollLeft <= 700 + 1e-6, '最终停在区间内，实际=' + sc.scrollLeft);
});

test('内容拖拽后 120ms 内不触发卡片 click', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, mergedCard());
  const sc = railSc(env);
  const dragTarget = { closest(sel) { return sel === '.rrcard' ? { classList: { contains() { return true; } } } : null; } };
  // 内容区拖拽（clientY=5 在底部热区之外）
  pdown(sc, { clientX: 100, clientY: 5, target: dragTarget });
  pmove(sc, { clientX: 60, clientY: 5 }); // dx=-40 => moved>6 进入拖拽
  pup(sc, {});
  assert.equal(env.resumeOnlineCalls.length, 0);

  // 覆盖 aniBox.dispatch 尊重 stopImmediatePropagation，模拟真实捕获阶段拦截
  env.aniBox.dispatch = function (type, ev) {
    const arr = (this._listeners[type] || []).slice();
    for (const fn of arr) { if (ev && ev.__stopImmediate) break; fn(ev || {}); }
  };
  const card = cardFromHtml(env, 'bgm:501963');
  env.aniBox.dispatch('click', {
    target: card,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() { this.__stopImmediate = true; },
  });
  assert.equal(env.resumeOnlineCalls.length, 0, '拖动后 click 被守卫拦截，未打开卡片');
});

test('重绘时取消遗留 rAF（组件销毁清理）', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:T5', 'cleanup'));
  const sc = railSc(env);
  sc.scrollLeft = 0;
  sc.dispatch('wheel', { deltaY: 100, deltaX: 0, preventDefault() {} });
  assert.ok(env.rafSize() >= 1, '滚轮动画已排队');
  await paintAnime(env, simpleCard('bgm:T6', 'cleanup2'));
  assert.equal(env.rafSize(), 0, '重绘后旧 rail 的 rAF 已被取消');
});

test('新热区：卡片底部上方(cardsBottom-8)按下仍走内容拖拽，不误判滑条、不触发 track 跳转', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:N1', 'above'));
  const sc = railSc(env); // bottom=40 => cardsBottom 回退 28
  const dragTarget = { closest(sel) { return sel === '.rrcard' ? { classList: { contains() { return true; } } } : null; } };
  pdown(sc, { clientX: 200, clientY: 20, target: dragTarget }); // 20 < cardsBottom-1=27
  assert.equal(sc.captureCalls.length, 0, '不应进入滑条（不立即 capture）');
  assert.equal(env.rafSize(), 0, '不应启动 track 平滑动画');
  assert.equal(sc.scrollLeft, 0, '落点不触发 track 跳转');
  pmove(sc, { clientX: 197, clientY: 20 }); // dx=3 <=6 不算拖拽
  assert.equal(sc.scrollLeft, 0, '内容区未超阈值不滚动');
  pup(sc, {});
});

test('新热区：卡片下方滑条专属区按下立即 capture 并拦截卡片 click', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, mergedCard());
  const sc = railSc(env);
  pdown(sc, { clientX: 10, clientY: 38, target: sc }); // 38 >= cardsBottom-1 且 <= bottom+6
  assert.equal(sc.captureCalls.length, 1, '滑条热区按下立即 capture');
  pup(sc, {});
  // 拖动/热区操作后 120ms 内 click 被捕获阶段守卫拦截，不打开卡片
  env.aniBox.dispatch = function (type, ev) {
    const arr = (this._listeners[type] || []).slice();
    for (const fn of arr) { if (ev && ev.__stopImmediate) break; fn(ev || {}); }
  };
  const card = cardFromHtml(env, 'bgm:501963');
  env.aniBox.dispatch('click', {
    target: card,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() { this.__stopImmediate = true; },
  });
  assert.equal(env.resumeOnlineCalls.length, 0, '滑条热区操作后 click 被拦截，未打开卡片');
});

test('新热区：thumb ±24px 宽容内抓 thumb（不 track 跳转），超过 24px 走 track 平滑目标', async () => {
  // 落在 thumb 左右 24px 宽容内 => thumb 拖动，起始不突跳、不启 track 动画
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:N3', 'tol'));
  const sc = railSc(env); // clientWidth=300, scrollWidth=1000 => max=700, thumbW=90, range=210
  sc.scrollLeft = 350; // ratio=0.5 => thumbLeft=105, thumbRight=195
  pdown(sc, { clientX: 85, clientY: 38, target: sc }); // 105-20=85 落在左侧宽容内 => thumb
  assert.equal(sc.captureCalls.length, 1);
  assert.equal(sc.scrollLeft, 350, 'thumb 命中不立即 track 跳转');
  assert.equal(env.rafSize(), 0, 'thumb 命中不启动 track 平滑');
  pmove(sc, { clientX: 90, clientY: 38 }); // dx=5 => +5/210*700，整数像素写入
  assert.ok(Math.abs(sc.scrollLeft - Math.round(350 + 5 / 210 * 700)) < 0.001, 'thumb 跟手相对位移（整数像素），实际=' + sc.scrollLeft);
  pup(sc, {});

  // 超过 thumbRight+24 => track 平滑滚到落点比例
  const env2 = createEnv();
  installRaf(env2);
  await paintAnime(env2, simpleCard('bgm:N4', 'tol2'));
  const sc2 = railSc(env2);
  sc2.scrollLeft = 350;
  pdown(sc2, { clientX: 235, clientY: 38, target: sc2 }); // 235 > 195+24 => track
  assert.equal(sc2.captureCalls.length, 1);
  assert.ok(env2.rafSize() >= 1, '超过 24px 走 track 平滑动画');
  for (let i = 0; i < 90; i += 1) env2.stepFrame(16 * (i + 1));
  assert.ok(Math.abs(sc2.scrollLeft - (235 / 300) * 700) < 2, 'track 平滑收敛到落点比例，实际=' + sc2.scrollLeft);
  pup(sc2, {});
});

/* ---------------- 端点吸附 / 高保真回归（sc.scrollLeft 真实 round+clamp） ---------------- */
test('端点吸附：track 左端点击精确归 0（不残留 9px）', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:S1', 'snap-left'));
  const sc = railScHQ(env);
  sc.scrollLeft = 350; // 中间位置，thumb 在 [81,219] 之外
  pdown(sc, { clientX: 4, clientY: 38, target: sc }); // 左端留白区 => 精确 0
  assert.ok(env.rafSize() >= 1, '应启动吸附动画');
  for (let i = 0; i < 160; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 0, '精确等于 0，不为 9');
  pup(sc, {});
});

test('端点吸附：track 右端点击精确到 maxScroll，往返两端均精确', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:S2', 'snap-right'));
  const sc = railScHQ(env);
  sc.scrollLeft = 0;
  pdown(sc, { clientX: 296, clientY: 38, target: sc });
  for (let i = 0; i < 160; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 700, '精确到右端 700');
  pup(sc, {});

  sc.scrollLeft = 300; // 中段再点右端仍精确
  pdown(sc, { clientX: 298, clientY: 38, target: sc });
  for (let i = 0; i < 160; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 700, '中段再点右端仍精确 700');
  pup(sc, {});

  pdown(sc, { clientX: 3, clientY: 38, target: sc });
  for (let i = 0; i < 160; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 0, '点左端精确回 0');
  pup(sc, {});
});

test('端点吸附：低速拖拽松手离端点 3~6px 精确收敛', async () => {
  const env = createEnv();
  installRaf(env);
  let fakeNow = 1000;
  env.sandbox.performance = { now: () => fakeNow };
  await paintAnime(env, simpleCard('bgm:S3', 'snap-drag'));
  const sc = railScHQ(env);

  // 从 0 拖到约 4px，低速度松手 => 精确回 0
  sc.scrollLeft = 0;
  pdown(sc, { clientX: 10, clientY: 38, target: sc }); // 命中 thumb(0..90)
  fakeNow = 1200;
  pmove(sc, { clientX: 11.2, clientY: 38 }); // dx=1.2 => 1.2/210*700=4
  assert.strictEqual(sc.scrollLeft, 4, '拖动到约 4px');
  pup(sc, {});
  for (let i = 0; i < 160; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 0, '低速松手吸附回 0');

  // 从 max 拖回约 4px 内，低速度松手 => 精确到 700
  sc.scrollLeft = 700;
  pdown(sc, { clientX: 290, clientY: 38, target: sc }); // 右端 thumb
  fakeNow = 1400;
  pmove(sc, { clientX: 288.8, clientY: 38 }); // dx=-1.2 => 700-4=696
  assert.strictEqual(sc.scrollLeft, 696, '拖回到约 696');
  pup(sc, {});
  for (let i = 0; i < 160; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 700, '低速松手吸附到 700');
});

test('原生横向 deltaX 取消在途动画，不被旧 animTarget 拉回', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:S4', 'wheel-x'));
  const sc = railScHQ(env);
  sc.scrollLeft = 100;
  // 启动在途平滑动画（竖直滚轮目标约 210）
  sc.dispatch('wheel', { deltaY: 100, deltaX: 0, preventDefault() {} });
  assert.ok(env.rafSize() >= 1, '竖直滚轮已启动动画');
  // 触控板原生横向滚：应 cancelAnim 丢弃旧 animTarget
  sc.dispatch('wheel', { deltaX: 120, deltaY: 0, preventDefault() {} });
  assert.strictEqual(env.rafSize(), 0, '原生横滑取消在途 rAF');
  // 原生横滑把位置直接改到 260，步进 rAF 不得被拉回
  sc.scrollLeft = 260;
  for (let i = 0; i < 40; i += 1) env.stepFrame(16 * (i + 1));
  assert.strictEqual(sc.scrollLeft, 260, '原生位置保留，未被旧目标拉回');
});

test('整数 scrollLeft：滚动中间帧/末帧与内容拖拽写入均为整数像素，末帧精确等于目标', async () => {
  const env = createEnv();
  installRaf(env);
  await paintAnime(env, simpleCard('bgm:INT1', 'int-scroll'));
  const sc = railSc(env); // clientWidth=300, scrollWidth=1000 => max=700
  sc.scrollLeft = 0;
  sc.dispatch('wheel', { deltaY: 100, deltaX: 0, preventDefault() {} });
  assert.ok(env.rafSize() >= 1, '滚轮已启动 rAF');
  let frames = 0;
  for (let i = 0; i < 240; i += 1) {
    env.stepFrame(16 * (i + 1));
    assert.ok(Number.isInteger(sc.scrollLeft), '中间帧 scrollLeft 必须为整数，实际=' + sc.scrollLeft);
    frames += 1;
    if (env.rafSize() === 0) break;
  }
  assert.ok(frames > 2, '确实经过多个中间帧');
  assert.strictEqual(sc.scrollLeft, 110, '末帧精确收敛到 wheel 目标 110（raw=100>=50 => step 110）');
  pup(sc, {});

  const env2 = createEnv();
  installRaf(env2);
  await paintAnime(env2, simpleCard('bgm:INT2', 'int-drag'));
  const sc2 = railSc(env2);
  sc2.scrollLeft = 0;
  const dragTarget = { closest(sel) { return sel === '.rrcard' ? { classList: { contains() { return true; } } } : null; } };
  pdown(sc2, { clientX: 100, clientY: 5, target: dragTarget });
  pmove(sc2, { clientX: 63.3, clientY: 5 }); // dx=-36.7 => startLeft - dx = 36.7 => round 37
  assert.ok(Number.isInteger(sc2.scrollLeft), '拖拽后 scrollLeft 必须为整数，实际=' + sc2.scrollLeft);
  assert.strictEqual(sc2.scrollLeft, 37, '内容拖拽小数位移按整数像素映射为 37');
  pup(sc2, {});
});

test('滑条端点精确：scrollLeft 达 max / ratio>0.999 时 --rr-pos 精确满端且 --rr-w 无整数四舍五入误差', async () => {
  const env = createEnv();
  await paintAnime(env, simpleCard('bgm:PB', 'progress'));
  const sc = railSc(env);
  // 构造让 max-1 比例仍 >0.999 的尺寸：clientWidth=300, scrollWidth=1300 => max=1000
  sc.clientWidth = 300;
  sc.scrollWidth = 1300;

  sc.scrollLeft = 1000; // 满端
  sc.dispatch('scroll', {});
  assert.strictEqual(sc.style._props['--rr-pos'], '100.00%', '满端 --rr-pos 必须精确 100.00%');
  assert.strictEqual(sc.style._props['--rr-w'], '23.08%', '300/1300=23.076..% 保留两位小数，不做整数四舍五入成 23%');

  sc.scrollLeft = 999; // ratio=0.999 >= 0.999 => 吸附满端
  sc.dispatch('scroll', {});
  assert.strictEqual(sc.style._props['--rr-pos'], '100.00%', 'ratio>=0.999 时 --rr-pos 吸附精确 100.00%');

  sc.scrollLeft = 0; // 回到原点
  sc.dispatch('scroll', {});
  assert.strictEqual(sc.style._props['--rr-pos'], '0.00%', '原点 --rr-pos 精确 0.00%');
});

/* 设备像素网格：DPR 非整数时 CSS 整数像素非整物理像素，滚轮写入须落 round(v*dpr)/dpr 且端点精确 */
function recordScrollLeft(sc) {
  let _sl = 0;
  const writes = [];
  Object.defineProperty(sc, 'scrollLeft', {
    configurable: true,
    enumerable: true,
    get() { return _sl; },
    set(v) {
      const max = Math.max(0, (Number(sc.scrollWidth) || 0) - (Number(sc.clientWidth) || 0));
      const val = Math.min(max, Math.max(0, Number(v) || 0));
      writes.push(val);
      _sl = val;
    },
  });
  sc._writes = writes;
  return sc;
}

test('设备像素对齐：DPR 1.25/1.5 下滚轮写入均落设备像素网格、两端精确、滑条精确 0%/100%', async () => {
  for (const dpr of [1.25, 1.5]) {
    const env = createEnv();
    installRaf(env);
    await paintAnime(env, simpleCard('bgm:DPR' + String(dpr).replace('.', '_'), 'dpr'));
    env.sandbox.devicePixelRatio = dpr;
    const sc = recordScrollLeft(railSc(env)); // clientWidth=300, scrollWidth=1000 => max=700
    sc.scrollLeft = 0;
    sc.dispatch('wheel', { deltaY: 100, deltaX: 0, preventDefault() {} });
    for (let i = 0; i < 120; i += 1) { env.stepFrame(16 * (i + 1)); if (env.rafSize() === 0 && i > 2) break; }
    for (const v of sc._writes) {
      assert.ok(Math.abs(v * dpr - Math.round(v * dpr)) < 1e-6, `dpr=${dpr} 写入 ${v} 未落设备像素网格`);
    }
    assert.ok(Math.abs(sc.scrollLeft - 110) < 0.75, `dpr=${dpr} 中间目标近 110，实际=${sc.scrollLeft}`);

    sc.scrollLeft = 0;
    for (let k = 0; k < 12; k += 1) sc.dispatch('wheel', { deltaY: 200, deltaX: 0, preventDefault() {} });
    for (let i = 0; i < 240; i += 1) { env.stepFrame(16 * (i + 1)); if (env.rafSize() === 0) break; }
    assert.strictEqual(sc.scrollLeft, 700, `dpr=${dpr} 滚轮右端精确 700`);

    for (let k = 0; k < 12; k += 1) sc.dispatch('wheel', { deltaY: -200, deltaX: 0, preventDefault() {} });
    for (let i = 0; i < 240; i += 1) { env.stepFrame(16 * (i + 1)); if (env.rafSize() === 0) break; }
    assert.strictEqual(sc.scrollLeft, 0, `dpr=${dpr} 滚轮左端精确 0`);

    sc.scrollLeft = 700;
    sc.dispatch('scroll', {});
    env.stepFrame(16); // scroll 进度刷新经单帧 rAF 合并，flush 一帧后落值
    assert.strictEqual(sc.style._props['--rr-pos'], '100.00%', `dpr=${dpr} 滑条满端精确 100%`);
    sc.scrollLeft = 0;
    sc.dispatch('scroll', {});
    env.stepFrame(16);
    assert.strictEqual(sc.style._props['--rr-pos'], '0.00%', `dpr=${dpr} 滑条原点精确 0%`);
  }
});

/* ---------------- 继续阅读/继续观看：可折叠标题条 ---------------- */
function mangaBook(id, title) {
  return { id, title, page: 5, total: 10 };
}

async function paintBoth(env, book, item) {
  env.state.apiImpl = (url) => Promise.resolve(
    url === '/api/anime/resume'
      ? { ok: true, items: item ? [item] : [] }
      : { ok: true, items: book ? [book] : [] }
  );
  env.sandbox.MHRESUME.reload();
  await flush(20);
}

function clickTitle(box) {
  const title = box.querySelector('.rrtitle');
  assert.ok(title, '.rrtitle should exist');
  box.dispatch('click', {
    target: title,
    preventDefault() {},
    stopPropagation() {},
  });
  return title;
}

function finishFold(sc) {
  sc.dispatch('transitionend', { target: sc, propertyName: 'height' });
}

function createCfgEnv(initial, postImpl) {
  const info = { getCalls: 0, cfg: { resumeCollapsed: Object.assign({ lib: false, anime: false }, initial || {}) } };
  const env = createEnv({
    mhcfg: (sandbox) => ({
      get() {
        info.getCalls += 1;
        return Promise.resolve({ config: JSON.parse(JSON.stringify(info.cfg)) });
      },
      invalidate() {},
      notify(res) {
        sandbox.dispatchEvent(new sandbox.CustomEvent('mh:configchange', { detail: res === undefined ? null : res }));
      },
    }),
  });
  env.cfgInfo = info;
  env.state.postImpl = postImpl || ((url, body) => {
    if (url === '/api/config' && body && body.resumeCollapsed) {
      info.cfg.resumeCollapsed = Object.assign({}, body.resumeCollapsed);
    }
    return Promise.resolve({ ok: true });
  });
  return env;
}

test('折叠：默认展开，标题行是按钮且 aria-expanded/aria-controls 指向 .rrscroll id', async () => {
  const env = createEnv();
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  for (const [box, scrollId] of [[env.libBox, 'railResumeScroll'], [env.aniBox, 'aniResumeScroll']]) {
    const title = box.querySelector('.rrtitle');
    assert.ok(title, '.rrtitle exists');
    assert.equal(title.tagName, 'BUTTON');
    assert.equal(title.getAttribute('aria-expanded'), 'true');
    assert.equal(title.getAttribute('aria-controls'), scrollId);
    assert.equal(title.getAttribute('data-state'), 'open');
    assert.ok(!title.getAttribute('title'), '.rrtitle 不使用 title 浮签');
    const sc = box.querySelector('.rrscroll');
    assert.ok(sc, '.rrscroll exists');
    assert.equal(sc.id, scrollId);
    assert.equal(box.classList.contains('is-collapsed'), false);
  }
});

test('折叠：点击标题行切换收起/展开，两栏互不影响，不误触卡片打开，保存两键完整', async () => {
  const env = createEnv();
  let opened = 0;
  env.sandbox.readerOpen = () => { opened += 1; };
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  const libTitle = clickTitle(env.libBox);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(libTitle.getAttribute('aria-expanded'), 'false');
  assert.equal(libTitle.getAttribute('data-state'), 'closed');
  assert.ok(!libTitle.getAttribute('title'));
  assert.equal(env.aniBox.classList.contains('is-collapsed'), false);
  assert.equal(env.aniBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'true');
  assert.equal(opened, 0, '点击标题不得打开漫画阅读器');
  assert.equal(env.resumeOnlineCalls.length, 0, '点击标题不得触发动画播放');
  assert.equal(env.postCalls.length, 1);
  assert.equal(env.postCalls[0].url, '/api/config');
  assert.equal(JSON.stringify(env.postCalls[0].body), JSON.stringify({ resumeCollapsed: { lib: true, anime: false } }));

  const libSc = env.libBox.querySelector('.rrscroll');
  assert.equal(libSc.classList.contains('rrfold-anim'), true, '收起播高度折叠动画');
  finishFold(libSc);
  assert.equal(libSc.classList.contains('rrfold-anim'), false, 'transitionend 清理动画类');
  assert.equal(libSc.style.height, '');
  assert.equal(libSc.style.paddingBottom, '');
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);

  const aniTitle = clickTitle(env.aniBox);
  assert.equal(env.aniBox.classList.contains('is-collapsed'), true);
  assert.equal(aniTitle.getAttribute('aria-expanded'), 'false');
  assert.equal(aniTitle.getAttribute('data-state'), 'closed');
  assert.ok(!aniTitle.getAttribute('title'));
  assert.equal(env.libBox.classList.contains('is-collapsed'), true, '两栏状态独立');
  assert.equal(JSON.stringify(env.postCalls[1].body), JSON.stringify({ resumeCollapsed: { lib: true, anime: true } }));
  const aniSc = env.aniBox.querySelector('.rrscroll');
  env.flushTimers();
  assert.equal(aniSc.classList.contains('rrfold-anim'), false, '320ms 兜底清理动画类');
  assert.equal(aniSc.style.height, '');

  const libTitle2 = clickTitle(env.libBox);
  assert.equal(env.libBox.classList.contains('is-collapsed'), false);
  assert.equal(libTitle2.getAttribute('aria-expanded'), 'true');
  assert.equal(libTitle2.getAttribute('data-state'), 'open');
  assert.ok(!libTitle2.getAttribute('title'));
  assert.equal(env.aniBox.classList.contains('is-collapsed'), true);
  assert.equal(JSON.stringify(env.postCalls[2].body), JSON.stringify({ resumeCollapsed: { lib: false, anime: true } }));
  const libSc2 = env.libBox.querySelector('.rrscroll');
  finishFold(libSc2);
  assert.equal(libSc2.classList.contains('rrfold-anim'), false);
  assert.equal(libSc2.style.height, '');
});

test('折叠：MHCFG.get() 读取 config.resumeCollapsed（漫画收起/动画展开），脏值按 false 容错', async () => {
  const env = createCfgEnv({ lib: true, anime: false });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  assert.ok(env.cfgInfo.getCalls >= 1);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'false');
  assert.equal(env.aniBox.classList.contains('is-collapsed'), false);
  assert.equal(env.aniBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'true');

  const env2 = createCfgEnv({ lib: 'yes', anime: 1 });
  await paintBoth(env2, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  assert.equal(env2.libBox.classList.contains('is-collapsed'), false);
  assert.equal(env2.aniBox.classList.contains('is-collapsed'), false);
});

test('折叠：点击保存写 /api/config 两键完整，广播 detail 缺该键时回读 MHCFG.get() 且同状态无操作不循环', async () => {
  const env = createCfgEnv({ lib: false, anime: false }, (url, body) => {
    if (url === '/api/config' && body && body.resumeCollapsed) {
      env.cfgInfo.cfg.resumeCollapsed = Object.assign({}, body.resumeCollapsed);
    }
    return Promise.resolve({ ok: true });
  });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  const beforeGet = env.cfgInfo.getCalls;
  clickTitle(env.libBox);
  await flush(30);
  const cfgPosts = env.postCalls.filter((c) => c.url === '/api/config');
  assert.equal(cfgPosts.length, 1, '只保存一次，不因广播循环请求');
  assert.equal(JSON.stringify(cfgPosts[0].body), JSON.stringify({ resumeCollapsed: { lib: true, anime: false } }));
  assert.ok(env.cfgInfo.getCalls > beforeGet, 'detail 无 resumeCollapsed 时回读 MHCFG.get()');
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  const sc = env.libBox.querySelector('.rrscroll');
  finishFold(sc);
  assert.equal(sc.classList.contains('rrfold-anim'), false);
  assert.equal(env.postCalls.filter((c) => c.url === '/api/config').length, 1);
});

test('折叠：保存失败不弹错、不回滚本次会话状态', async () => {
  const env = createEnv();
  env.state.postImpl = (url) => (url === '/api/config' ? Promise.reject(new Error('save failed')) : Promise.resolve({ ok: true }));
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  clickTitle(env.libBox);
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(env.toastCalls.length, 0);
});

test('折叠：重绘/切页/进度事件后保持收起且不重播动画，空数据隐藏，错误条不被折叠吞掉', async () => {
  const env = createCfgEnv({ lib: false, anime: false });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  clickTitle(env.libBox);
  await flush(20);
  finishFold(env.libBox.querySelector('.rrscroll'));
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);

  // 新数据重绘：保持收起，无动画类/无残留内联高度
  env.state.apiImpl = (url) => Promise.resolve(
    url === '/api/anime/resume'
      ? { ok: true, items: [simpleCard('bgm:2', '番B')] }
      : { ok: true, items: [mangaBook('b2', '漫画B')] }
  );
  env.sandbox.MHRESUME.reload();
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'false');
  const scNew = env.libBox.querySelector('.rrscroll');
  assert.equal(scNew.classList.contains('rrfold-anim'), false, '重绘不得重播折叠动画');
  assert.equal(scNew.style.height, '');

  // 切页 / 进度事件：同数据早退或新数据重绘都保持收起
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('mh:tabchange', { detail: 'lib' }));
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('mh:anime-progress', { detail: {} }));
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);

  // 收起态加载失败：错误条保持可见，不被折叠吞掉
  env.state.apiImpl = (url) => (url === '/api/reading/resume'
    ? Promise.reject(new Error('network down'))
    : Promise.resolve({ ok: true, items: [] }));
  env.sandbox.MHRESUME.reload();
  await flush(20);
  const err = env.libBox.querySelector('.rrerr');
  assert.ok(err, '错误条仍显示');
  assert.equal(err.hidden, false);
  assert.equal(env.libBox.hidden, false);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);

  // 空数据整栏 hidden（不显示标题行）
  env.state.apiImpl = () => Promise.resolve({ ok: true, items: [] });
  env.sandbox.MHRESUME.reload();
  await flush(20);
  assert.equal(env.libBox.hidden, true);
  assert.equal(env.libBox.innerHTML, '');

  // 数据恢复后仍记住收起
  env.state.apiImpl = (url) => Promise.resolve(
    url === '/api/anime/resume'
      ? { ok: true, items: [simpleCard('bgm:3', '番C')] }
      : { ok: true, items: [mangaBook('b3', '漫画C')] }
  );
  env.sandbox.MHRESUME.reload();
  await flush(20);
  assert.equal(env.libBox.hidden, false);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'false');
  assert.equal(env.libBox.querySelector('.rrscroll').classList.contains('rrfold-anim'), false);
});

test('折叠：mh:configchange 外部同步（detail 空回读 MHCFG.get）无动画，同状态不重绘', async () => {
  const env = createCfgEnv({ lib: false, anime: false });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  env.cfgInfo.cfg.resumeCollapsed = { lib: true, anime: false };
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('mh:configchange', { detail: null }));
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'false');
  const sc = env.libBox.querySelector('.rrscroll');
  assert.equal(sc.classList.contains('rrfold-anim'), false, '配置同步不播动画');
  assert.equal(sc.style.height, '');
  const gets = env.cfgInfo.getCalls;
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('mh:configchange', { detail: {} }));
  await flush(20);
  assert.ok(env.cfgInfo.getCalls > gets);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(sc.classList.contains('rrfold-anim'), false);
});

test('折叠：reduced-motion 直接落位不播高度动画', async () => {
  const env = createEnv();
  env.sandbox.matchMedia = () => ({ matches: true });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  clickTitle(env.libBox);
  const sc = env.libBox.querySelector('.rrscroll');
  assert.equal(env.libBox.classList.contains('is-collapsed'), true);
  assert.equal(sc.classList.contains('rrfold-anim'), false);
  assert.equal(sc.style.height, '');
  assert.equal(env.postCalls[0].url, '/api/config');
});

function deferredResult() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('折叠：连点两次最终等于最后一次点击，首个旧响应/旧 mh:configchange 不翻回 UI', async () => {
  const posts = [];
  const env = createCfgEnv({ lib: false, anime: false }, (url, body) => {
    const d = deferredResult();
    posts.push({ url, body: JSON.parse(JSON.stringify(body)), d });
    return d.promise;
  });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));

  clickTitle(env.libBox);
  clickTitle(env.libBox);
  assert.equal(posts.length, 2, '两次点击各保存一次');
  assert.deepEqual(posts[0].body.resumeCollapsed, { lib: true, anime: false });
  assert.deepEqual(posts[1].body.resumeCollapsed, { lib: false, anime: false });
  assert.equal(env.libBox.classList.contains('is-collapsed'), false);

  // 首个旧响应回来（带旧 resumeCollapsed），不得把 UI 翻回旧值 true
  posts[0].d.resolve({ ok: true, resumeCollapsed: { lib: true, anime: false } });
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), false, '旧响应不得覆盖最后一次点击');
  assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'true');

  // 保存仍挂起期间外部旧 mh:configchange 也必须忽略
  env.sandbox.dispatchEvent(new env.sandbox.CustomEvent('mh:configchange', {
    detail: { resumeCollapsed: { lib: true, anime: false } },
  }));
  await flush(10);
  assert.equal(env.libBox.classList.contains('is-collapsed'), false, '挂起期间忽略旧配置广播');

  posts[1].d.resolve({ ok: true, resumeCollapsed: { lib: false, anime: false } });
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), false, '最终等于最后一次点击');
  assert.equal(env.postCalls.filter((c) => c.url === '/api/config').length, 2, '不因同步循环多发请求');
});

test('折叠：乱序响应（先发后回/后发先回）最终状态都等于最后一次点击', async () => {
  for (const order of ['fifo', 'lifo']) {
    const posts = [];
    const env = createCfgEnv({ lib: false, anime: false }, (url, body) => {
      const d = deferredResult();
      posts.push({ url, body: JSON.parse(JSON.stringify(body)), d });
      return d.promise;
    });
    await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));

    clickTitle(env.libBox);
    clickTitle(env.libBox);
    assert.equal(posts.length, 2);
    const oldRes = { ok: true, resumeCollapsed: { lib: true, anime: false } };
    const newRes = { ok: true, resumeCollapsed: { lib: false, anime: false } };
    if (order === 'fifo') {
      posts[0].d.resolve(oldRes);
      await flush(20);
      posts[1].d.resolve(newRes);
    } else {
      posts[1].d.resolve(newRes);
      await flush(20);
      posts[0].d.resolve(oldRes);
    }
    await flush(20);
    assert.equal(env.libBox.classList.contains('is-collapsed'), false, order + ' 最终等于最后一次点击');
    assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'true');
  }
});

test('折叠：启动 MHCFG.get() 晚于首次点击返回时不覆盖本地切换结果', async () => {
  const gets = [];
  const env = createEnv({
    mhcfg: () => ({
      get() {
        const d = deferredResult();
        gets.push(d);
        return d.promise;
      },
      invalidate() {},
      notify() {},
    }),
  });
  env.state.postImpl = (url, body) => Promise.resolve({
    ok: true,
    resumeCollapsed: body && body.resumeCollapsed ? Object.assign({}, body.resumeCollapsed) : undefined,
  });
  await paintBoth(env, mangaBook('b1', '漫画A'), simpleCard('bgm:1', '番A'));
  assert.equal(gets.length, 1, '启动读取一次');

  clickTitle(env.libBox);
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true, '本地切换立即生效');

  // 启动时发出的旧读取此刻才回来（旧配置 lib=false），不得覆盖本地切换
  gets[0].resolve({ config: { resumeCollapsed: { lib: false, anime: false } } });
  await flush(20);
  assert.equal(env.libBox.classList.contains('is-collapsed'), true, '晚到启动读取不得覆盖本地状态');
  assert.equal(env.libBox.querySelector('.rrtitle').getAttribute('aria-expanded'), 'false');
  assert.equal(gets.length, 1, '保存回包含完整配置，不额外回读');
});

test('FIX-MIX: 本地续播统一走详情左页链路（resumeOnline/openDetail），不再直开独立播放器', async () => {
  const env = createEnv();
  await paintAnime(env, simpleCard('k:B', '番B', {
    dir: 'D:\\lib\\番B', path: 'D:\\lib\\番B\\e2.mkv', ep: 2, count: 3,
  }));
  const seriesB = {
    key: 'k:B', name: '番B', dir: 'D:\\lib\\番B',
    eps: [
      { path: 'D:\\lib\\番B\\e1.mkv', ep: 1, name: 'e1.mkv' },
      { path: 'D:\\lib\\番B\\e2.mkv', ep: 2, name: 'e2.mkv' },
      { path: 'D:\\lib\\番B\\e3.mkv', ep: 3, name: 'e3.mkv' },
    ],
  };
  env.sandbox.MHANIME.findSeries = () => seriesB;
  const queueCalls = [];
  env.sandbox.MHPLAYER = {
    ensure() { return Promise.resolve(); },
    isOpen() { return true; },
    kickTick() {},
    setQueue(items, idx, playFn, meta) { queueCalls.push({ items, idx, playFn, meta }); },
  };
  env.state.postImpl = (url) => Promise.resolve(url === '/api/anime/open' ? { ok: true } : { ok: true });

  clickCard(env, 'k:B');
  await flush(20);
  assert.equal(env.resumeOnlineCalls.length, 1, '本地续播必须交给详情左页链路');
  const call = env.resumeOnlineCalls[0];
  assert.equal(call.item.sourceKind, 'local');
  assert.equal(call.item.path, 'D:\\lib\\番B\\e2.mkv');
  assert.equal(call.item.ep, 2);
  assert.equal(call.opts.start, 30, '续播进度透传');
  assert.equal(call.opts.ep, 2);
  assert.equal(queueCalls.length, 0, 'rail 不再绕过详情直接建队/直开');
  assert.equal(env.postCalls.filter((c) => c.url === '/api/anime/open').length, 0,
    '不得绕过详情左页直接 POST 打开');

  // 数据不足/无本地系列时仍安全走详情降级，不崩也不串番
  env.sandbox.MHANIME.resumeOnline = (item, opts) => env.resumeOnlineCalls.push({ item, opts });
  env.sandbox.MHANIME.findSeries = () => ({ key: 'k:B', name: '番B', dir: 'D:\\lib\\番B', eps: [] });
  env.resumeOnlineCalls.length = 0;
  clickCard(env, 'k:B');
  await flush(20);
  assert.equal(env.resumeOnlineCalls.length, 1);
  assert.equal(env.resumeOnlineCalls[0].item.path, 'D:\\lib\\番B\\e2.mkv');
});


