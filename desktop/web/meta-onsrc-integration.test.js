'use strict';
/* 跨模块联调：真实加载 anime-detail.js 得到真实 window.MHANIMEMETA（模块级单例），
   再在同一沙盒里加载真实 onsrc/dom.js + onsrc/run.js，验证未打开任何详情 create 时，
   在线看面板走的就是 window.MHANIMEMETA.loadSubject / loadAired（同一份缓存），
   且 Bangumi 集标题先在面板里秒填、在线 detail 回来后正确切换。
   断言只看真实 DOM 输出与真实发出的请求，不做源码字符串匹配。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function deferred() {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

/* 极简可控 DOM：满足 onsrc/dom.js + onsrc/run.js 用到的接口。 */
function mkEl(tag) {
  const listeners = {};
  const cl = new Set();
  const el = {
    tagName: (tag || 'DIV').toUpperCase(), className: '', textContent: '', innerHTML: '',
    hidden: false, isConnected: true, style: {}, _attrs: {}, parentNode: null,
    classList: {
      add(...c) { c.forEach((x) => cl.add(x)); },
      remove(...c) { c.forEach((x) => cl.delete(x)); },
      contains(c) { return cl.has(c); },
      toggle(c, f) {
        if (f === undefined) { if (cl.has(c)) { cl.delete(c); return false; } cl.add(c); return true; }
        if (f) cl.add(c); else cl.delete(c); return !!f;
      },
    },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { const a = listeners[t]; if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } },
    dispatch(t, ev) { (listeners[t] || []).forEach((fn) => fn(ev || { type: t, target: el })); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild(c) { if (c) c.parentNode = el; return c; },
    removeChild(c) { if (c) c.parentNode = null; return c; },
    insertBefore(c) { if (c) c.parentNode = el; return c; },
    contains(o) { return o === el; },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    focus() { }, blur() { },
  };
  return el;
}

const countEp = (html) => (String(html).match(/class="eprow/g) || []).length;

function rowEl(epNo, oline) {
  const r = {
    getAttribute(k) {
      if (k === 'data-ep') return String(epNo);
      if (k === 'data-oline') return oline == null ? null : String(oline);
      return null;
    },
  };
  r.closest = () => r;
  return r;
}

function buildUi() {
  return {
    wrap: mkEl('div'), nameEl: mkEl(), titleEl: mkEl(), covEl: mkEl(),
    descEl: null, descBox: null, msgEl: mkEl(), epEl: mkEl(), epN: mkEl(),
    factsEl: mkEl(), airEl: null, tagsEl: mkEl(),
    emptyEl: mkEl(), emptyT: mkEl(), emptyH: mkEl(),
    backBtn: null, keepBtn: null, jumpSlot: null,
  };
}

function makeDoc() {
  return {
    body: mkEl('body'),
    documentElement: mkEl('html'),
    hidden: false,
    createElement: (t) => mkEl(t),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() { }, removeEventListener() { },
  };
}

function baseSandbox(api, post) {
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    Map, Set, encodeURIComponent, decodeURIComponent, parseInt, parseFloat,
    setTimeout() { return 0; }, clearTimeout() { },
    document: makeDoc(),
    ICON: { svg: () => '', btn: () => '', text: () => '' },
    dotsHtml: () => '',
    mhAnimeCoverSrc: (x) => x,
    api, post,
  };
  sandbox.window = sandbox;
  sandbox.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    const s = read('core.js'); vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  sandbox.window.addEventListener = () => { };
  sandbox.window.removeEventListener = () => { };
  return sandbox;
}

/* ============ ① 只加载 anime-detail.js（不创建详情）即可直接调用 MHANIMEMETA ============ */
function makeDetailOnly() {
  const apiCalls = [];
  const postCalls = [];
  const airedDef = deferred();
  const subjectDef = deferred();
  const api = (url) => {
    apiCalls.push(String(url));
    if (String(url).indexOf('/api/anime/aired') >= 0) return airedDef.p;
    return Promise.resolve({ ok: true });
  };
  const post = (url, body) => {
    postCalls.push({ url, body: body ? JSON.parse(JSON.stringify(body)) : body });
    if (url === '/api/anime/subject') return subjectDef.p;
    return Promise.resolve({ ok: true });
  };
  const sandbox = baseSandbox(api, post);
  vm.createContext(sandbox);
  vm.runInContext(read('anime-detail.js'), sandbox, { filename: 'anime-detail.js' });
  return {
    sandbox, apiCalls, postCalls,
    resolveAired: (v) => airedDef.resolve(v),
    resolveSubject: (v) => subjectDef.resolve(v),
  };
}

test('① 仅执行 anime-detail.js（不调任何 create）即初始化 window.MHANIMEMETA，且可直接调用发请求', async () => {
  const h = makeDetailOnly();
  const M = h.sandbox.window.MHANIMEMETA;
  assert.ok(M, 'window.MHANIMEMETA 已存在（脚本加载即初始化）');
  assert.equal(typeof M.loadSubject, 'function', 'loadSubject 是函数');
  assert.equal(typeof M.loadAired, 'function', 'loadAired 是函数');

  /* 直接调用（没有经过任何 openDetail / create）→ 应真实发出请求 */
  const pA = M.loadAired({ q: '测试番 第一季', dir: 'D:/x', sid: 101 });
  const pS = M.loadSubject('测试番 第一季', 101);
  await flush(6);

  assert.ok(h.apiCalls.some((u) => u.indexOf('/api/anime/aired') === 0 && u.indexOf('sid=101') >= 0),
    'loadAired 直接发出带 sid=101 的 aired GET');
  assert.ok(h.postCalls.some((c) => c.url === '/api/anime/subject' && c.body && c.body.sid === 101),
    'loadSubject 直接发出含 sid=101 的 subject POST');

  h.resolveAired({ ok: true, sid: 101, eps: [{ e: 1, name: '启航' }] });
  h.resolveSubject({ ok: true, sid: 101, tags: ['奇幻'] });
  const [ra, rs] = await Promise.all([pA, pS]);
  assert.equal(ra.sid, 101, 'loadAired 返回结果');
  assert.equal(rs.sid, 101, 'loadSubject 返回结果');
});

/* ============ ② 真实跨模块：详情 loader + 在线面板 ============ */
function makeIntegrationHarness(opts) {
  opts = opts || {};
  const posts = [];
  const toasts = [];
  const plays = [];
  const airedUrls = [];
  const airedCalls = [];
  const subjectCalls = [];
  let closed = false;
  const detailDef = deferred();
  const airedDef = deferred();
  const subjectDef = deferred();

  function post(url, body) {
    posts.push({ url, body: body ? JSON.parse(JSON.stringify(body)) : body });
    if (url === '/api/anime/onsrc/detail') return detailDef.p;
    if (url === '/api/anime/onsrc/warm') return Promise.resolve({ ok: true });
    if (url === '/api/anime/online/state') return Promise.resolve({ ok: true, kept: false });
    if (url === '/api/anime/subject') return subjectDef.p;
    if (url === '/api/anime/onsrc/search') return Promise.resolve({ ok: true, items: [] });
    if (url === '/api/anime/onsrc/prepare') return Promise.resolve({ ok: true });
    return Promise.resolve({ ok: true });
  }
  function api(url) {
    if (String(url).indexOf('/api/anime/aired') >= 0) { airedUrls.push(String(url)); return airedDef.p; }
    return Promise.resolve({ ok: true });
  }

  const sandbox = baseSandbox(api, post);
  vm.createContext(sandbox);
  /* 1) 先加载真实详情模块，拿到模块级单例 window.MHANIMEMETA */
  vm.runInContext(read('anime-detail.js'), sandbox, { filename: 'anime-detail.js' });
  const realMeta = sandbox.window.MHANIMEMETA;
  assert.ok(realMeta && typeof realMeta.loadAired === 'function', '真实 MHANIMEMETA 已就绪');
  /* 2) 包一层计数代理（保留原实现），证明面板确实调用的是这一个 */
  sandbox.window.MHANIMEMETA = {
    loadSubject(name, sid) { subjectCalls.push([name, sid]); return realMeta.loadSubject(name, sid); },
    loadAired(body) { airedCalls.push(body); return realMeta.loadAired(body); },
  };
  /* 3) 再加载在线面板真实运行路径 */
  vm.runInContext(read('onsrc/dom.js'), sandbox, { filename: 'dom.js' });
  vm.runInContext(read('onsrc/run.js'), sandbox, { filename: 'run.js' });

  const osStub = {
    ctx: { data: () => ({ series: [] }) },
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    post, api, toast: (m) => toasts.push(m), reloadList() { },
  };
  const DOM = sandbox.MH_ONSRC_DOM(osStub);
  Object.assign(osStub, DOM);
  osStub.onsrcPlayEp = (u, o, st, epNo) => { plays.push(epNo); };
  osStub.onsrcProbeNext = function () { };
  osStub.osProbeOf = function () { return {}; };
  osStub.onsrcScrollToHead = function () { };
  osStub.srcLabelOf = function () { return ''; };
  osStub.isMovie = DOM.isMovie;
  osStub.removeLocalAnime = function () { return Promise.resolve(); };

  const RUN = sandbox.MH_ONSRC_RUN(osStub);
  const ui = buildUi();
  const o = Object.assign({
    sid: 'src-1', title: '测试番', source: 'age', src: 'age', srcLabel: 'AGE',
    year: '2026', subject: '12345', dir: 'D:/x', desc: '', kind: '', status: '',
    cover: '', compact: false, keepable: false,
  }, opts.o || {});
  const quit = RUN.onsrcRun(ui, o, function () { closed = true; });

  return {
    ui, o, posts, toasts, plays, airedUrls, airedCalls, subjectCalls,
    get closed() { return closed; },
    quit,
    resolveDetail(r) { detailDef.resolve(r); },
    resolveAired(r) { airedDef.resolve(r); },
    resolveSubject(r) { subjectDef.resolve(r); },
    subjectPosts: () => posts.filter((p) => p.url === '/api/anime/subject'),
  };
}

const AIRED12 = (() => {
  const out = [];
  for (let i = 1; i <= 12; i++) out.push({ e: i, name: '标题' + i, nameCn: '中文名' + i, date: '2026-01-0' + ((i % 9) + 1) });
  return out;
})();

const ONLINE_LINES = {
  ok: true,
  lines: [{ line: 1, eps: [{ no: 1, label: '第1集 在线一' }, { no: 2, label: '第2集 在线二' }, { no: 3, label: '第3集 在线三' }] }],
};

test('② 未开详情直接开在线面板：走真实 MHANIMEMETA.loadSubject/loadAired，sid 贯通，Bangumi 集标题先渲染再切在线', async () => {
  const h = makeIntegrationHarness();
  await flush(4);

  /* 确实经由 window.MHANIMEMETA（同一份加载器），而非面板自起一套 */
  assert.ok(h.airedCalls.length >= 1, '在线面板调用了 window.MHANIMEMETA.loadAired');
  assert.ok(h.subjectCalls.length >= 1, '在线面板调用了 window.MHANIMEMETA.loadSubject');
  assert.deepEqual(h.subjectCalls[0], ['测试番', 12345], 'loadSubject 入参 (title, 数字 Bangumi id)');

  /* 真实加载器发出的请求：aired GET URL 含 sid=12345，subject POST body 含 sid=12345 */
  assert.ok(h.airedUrls.some((u) => u.indexOf('sid=12345') >= 0), 'aired GET URL 含 sid=12345');
  const sp = h.subjectPosts();
  assert.equal(sp.length, 1, 'subject POST 恰一次（缓存/单飞）');
  assert.equal(sp[0].body.sid, 12345, 'subject POST body.sid=12345');
  assert.equal(sp[0].body.name, '测试番', 'subject POST body.name 正确');
  assert.equal(h.airedCalls[0].sid, 12345, 'loadAired 传入 body.sid=12345');

  /* 在线 detail 未回前，Bangumi aired 先把 12 集标题铺满 */
  assert.equal(countEp(h.ui.epEl.innerHTML), 0, '初始为骨架/空');
  h.resolveAired({ ok: true, eps: AIRED12 });
  await flush(12);
  assert.equal(countEp(h.ui.epEl.innerHTML), 12, 'Bangumi aired 先铺 12 集');
  assert.ok(h.ui.epEl.innerHTML.indexOf('标题1') >= 0, '集标题来自 Bangumi');

  /* 在线 detail 回来后正确切到在线线路 */
  h.resolveDetail(ONLINE_LINES);
  await flush(20);
  assert.equal(countEp(h.ui.epEl.innerHTML), 3, '在线线路回来切为 3 集');
  h.ui.epEl.dispatch('click', { type: 'click', target: rowEl(2) });
  await flush(2);
  assert.deepEqual(h.plays, [2], '点击在线集行正常播放（第2集）');
});
