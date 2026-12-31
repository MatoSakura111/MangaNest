'use strict';
/* 在线看面板「先 Bangumi 秒填、在线线路后台接上」的行为回归。
   真实加载 onsrc/dom.js + onsrc/run.js（vm 沙箱），post/api/MHANIMEMETA 用可控 Promise，
   断言落在真实 DOM 输出（集行数 / 集名 / toast / 播放调用），不看源码字符串。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function deferred() {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}

/* 极简可控 DOM：只满足 onsrcRun/onsrcPaintLines 用到的接口。 */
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

function makeHarness(opts) {
  opts = opts || {};
  const posts = [];
  const toasts = [];
  const plays = [];
  const subjectCalls = [];
  const airedCalls = [];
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
    if (String(url).indexOf('/api/anime/aired') >= 0) return airedDef.p;
    return Promise.resolve({ ok: true });
  }
  function toast(m) { toasts.push(m); }
  toast.clear = function () { toasts.length = 0; };

  const doc = {
    body: mkEl('body'),
    createElement: (t) => mkEl(t),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() { }, removeEventListener() { },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite, encodeURIComponent,
    setTimeout() { return 0; }, clearTimeout() { },
    document: doc,
    ICON: { svg: () => '', btn: () => '' },
    dotsHtml: () => '',
    mhAnimeCoverSrc: (x) => x,
  };
  sandbox.window = sandbox;
  sandbox.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    const s = read('core.js'); vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  if (opts.useMeta !== false) {
    sandbox.MHANIMEMETA = {
      loadSubject(name, sid) { subjectCalls.push([name, sid]); return subjectDef.p; },
      loadAired(body) { airedCalls.push(body); return airedDef.p; },
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(read('onsrc/dom.js'), sandbox, { filename: 'dom.js' });
  vm.runInContext(read('onsrc/run.js'), sandbox, { filename: 'run.js' });

  const osStub = {
    ctx: { data: () => ({ series: [] }) },
    esc: (s) => String(s == null ? '' : s),
    escAttr: (s) => String(s == null ? '' : s),
    post, api, toast, reloadList() { },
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
    ui, o,
    posts, toasts, plays, subjectCalls, airedCalls,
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

test('① 在线 detail 未返回前：Bangumi aired 先铺满 12 集带标题（不等骨架）', async () => {
  const h = makeHarness();
  /* detail 故意不 resolve */
  await flush(2);
  assert.equal(countEp(h.ui.epEl.innerHTML), 0, '初始为骨架/空，还没有集行');

  h.resolveAired({ ok: true, eps: AIRED12 });
  await flush(8);

  assert.equal(countEp(h.ui.epEl.innerHTML), 12, 'line 就绪前应渲染 12 条 Bangumi 集行');
  assert.ok(h.ui.epEl.innerHTML.indexOf('标题1') >= 0, '第1集应带 Bangumi 中文标题');
  assert.ok(h.ui.epEl.innerHTML.indexOf('第 1 集') >= 0, '集号标签显示「第 1 集」');
  /* 走 loadAired，不额外 api aired（MHANIMEMETA 优先） */
  assert.equal(h.airedCalls.length, 1, 'loadAired 只调用一次');
  assert.equal(h.airedCalls[0].sid, 12345, 'loadAired 带上 Bangumi id（数字 subject）');
});

test('② 随后 detail resolve 返回在线 lines：集行更新为在线数据，点击走正常播放', async () => {
  const h = makeHarness();
  await flush(2);
  h.resolveAired({ ok: true, eps: AIRED12 });
  await flush(8);
  assert.equal(countEp(h.ui.epEl.innerHTML), 12);

  h.resolveDetail(ONLINE_LINES);
  await flush(14);

  assert.equal(countEp(h.ui.epEl.innerHTML), 3, '在线 lines 回来后集行更新为 3 条（不被 Bangumi 12 条占位）');
  assert.ok(h.ui.epEl.innerHTML.indexOf('data-ep="2"') >= 0, '集行带 data-ep 集号');

  /* 此时 st.lines 已有 → 点击正常播放 */
  h.ui.epEl.dispatch('click', { type: 'click', target: rowEl(2) });
  await flush(2);
  assert.deepEqual(h.plays, [2], '点击在线集行触发一次正常播放（第2集）');
});

test('③ 防晚到覆盖：detail 先填真实 lines，Bangumi aired 晚到绝不覆盖已就绪的 st.lines', async () => {
  const h = makeHarness();
  await flush(2);
  /* detail 先回：真实在线线路就位 */
  h.resolveDetail(ONLINE_LINES);
  await flush(14);
  assert.equal(countEp(h.ui.epEl.innerHTML), 3, '在线线路先就位，3 条集行');
  const snapshot = h.ui.epEl.innerHTML;

  /* Bangumi aired 晚到（12 条）→ 必须被顺序守卫丢弃 */
  h.resolveAired({ ok: true, eps: AIRED12 });
  await flush(10);
  assert.equal(h.ui.epEl.innerHTML, snapshot, '晚到的 Bangumi 集数不得改动已就绪的 DOM');
  assert.equal(countEp(h.ui.epEl.innerHTML), 3, '仍是 3 条在线集行，绝不被 12 条覆盖');
});

test('④ 面板关闭后：晚到的 subject / aired 响应不改 DOM', async () => {
  const h = makeHarness();
  await flush(2);
  h.quit();                          /* 模拟关闭面板：done/st.halted 置真 */
  assert.equal(h.closed, true, '关闭回调已触发');
  const ep = h.ui.epEl.innerHTML;
  const tags = h.ui.tagsEl.innerHTML;

  h.resolveAired({ ok: true, eps: AIRED12 });
  h.resolveSubject({ ok: true, tags: ['迟到标签'], score: 9.1, desc: '迟到简介' });
  await flush(10);

  assert.equal(h.ui.epEl.innerHTML, ep, '关闭后晚到 aired 不得铺集行');
  assert.equal(h.ui.tagsEl.innerHTML, tags, '关闭后晚到 subject 不得改标签区');
  assert.equal(countEp(h.ui.epEl.innerHTML), 0, '关闭后集数区保持关闭时状态');
});

test('⑤ subject 走缓存 helper 只发一次；无 MHANIMEMETA 时 fallback 带 {name,sid}', async () => {
  /* 5a：MHANIMEMETA.loadSubject 存在 → 只调它，不再直接 post /api/anime/subject */
  const a = makeHarness();
  await flush(2);
  a.resolveSubject({ ok: true, tags: ['战斗'], score: 8.6, desc: '简介A', year: '2024', kind: 'TV' });
  await flush(10);
  assert.equal(a.subjectCalls.length, 1, 'loadSubject 只调用一次');
  assert.deepEqual(a.subjectCalls[0], ['测试番', 12345], 'loadSubject 入参 (title, Bangumi id)');
  assert.equal(a.subjectPosts().length, 0, 'MHANIMEMETA 存在时不再直接 post /api/anime/subject');
  assert.ok(a.ui.tagsEl.innerHTML.indexOf('战斗') >= 0, '标签经统一 helper 上屏');
  assert.equal(a.toasts.length, 0, '正常路径无报错 toast');

  /* 5b：无 MHANIMEMETA → fallback 直接 post，body 带 {name, sid} 且不报错 */
  const b = makeHarness({ useMeta: false });
  await flush(2);
  b.resolveSubject({ ok: true, tags: ['冒险'], score: 7.7, desc: '简介B' });
  await flush(10);
  const sp = b.subjectPosts();
  assert.equal(sp.length, 1, '无 MHANIMEMETA 时 fallback 发一次 /api/anime/subject');
  assert.equal(sp[0].body.name, '测试番', 'fallback body.name 正确');
  assert.equal(sp[0].body.sid, 12345, 'fallback body.sid 为正整数 Bangumi id');
  assert.ok(b.ui.tagsEl.innerHTML.indexOf('冒险') >= 0, 'fallback 标签也能上屏');
});

test('⑥ st.lines 为空点 Bangumi 占位行：不播放、给 toast、不影响后续加载', async () => {
  const h = makeHarness();
  await flush(2);
  h.resolveAired({ ok: true, eps: AIRED12 });
  await flush(8);
  assert.equal(countEp(h.ui.epEl.innerHTML), 12, '占位集行已铺好');

  /* 此时 st.lines 仍为空：点占位行不应播放，只 toast 提示 */
  h.ui.epEl.dispatch('click', { type: 'click', target: rowEl(1) });
  await flush(2);
  assert.equal(h.plays.length, 0, 'st.lines 为空时点击不触发播放');
  assert.ok(h.toasts.some((m) => /正在匹配在线线路/.test(m)), '给出「正在匹配在线线路」toast');

  /* 之后在线线路正常回到 → 再点就能播，说明没被那一下打断 */
  h.resolveDetail(ONLINE_LINES);
  await flush(14);
  assert.equal(countEp(h.ui.epEl.innerHTML), 3, '在线线路回来集行更新');
  h.ui.epEl.dispatch('click', { type: 'click', target: rowEl(1) });
  await flush(2);
  assert.deepEqual(h.plays, [1], '恢复正常后点击在线集行可播放');
});

function epNames(html) {
  const out = [];
  const re = /<span class="epname">([^<]*)<\/span>/g;
  let m;
  while ((m = re.exec(String(html)))) out.push(m[1]);
  return out;
}

test('⑦ 占位阶段集名只有集号：不拿番名充数，显示中性加载占位', async () => {
  const h = makeHarness();
  await flush(2);
  h.resolveAired({ ok: true, eps: [{ e: 1, name: '' }, { e: 2, name: '第2集' }] });
  await flush(8);
  assert.equal(countEp(h.ui.epEl.innerHTML), 2, '占位 2 行');
  const names = epNames(h.ui.epEl.innerHTML);
  assert.deepEqual(names, ['…', '…'], '无真实集名时用加载占位');
  assert.equal(h.ui.epEl.innerHTML.indexOf('测试番'), -1, '占位集名绝不能重复番名');
});

test('⑧ 真实线路只有集号标签：用 Bangumi 真实集名补齐，不显示番名', async () => {
  const h = makeHarness();
  await flush(2);
  /* 线路先到：源站标签只有「第N集」 */
  h.resolveDetail({
    ok: true,
    lines: [{ line: 1, eps: [{ no: 1, label: '第1集' }, { no: 2, label: '第2集' }, { no: 3, label: '第3集' }] }],
  });
  await flush(14);
  assert.equal(countEp(h.ui.epEl.innerHTML), 3);
  assert.equal(h.ui.epEl.innerHTML.indexOf('测试番'), -1, '源站无标题时也不能显示番名');
  assert.deepEqual(epNames(h.ui.epEl.innerHTML), ['', '', ''], '暂缺真实集名时留空而非番名');

  /* Bangumi aired 晚到：只补真实集名并重绘，不覆盖真实线路/集数 */
  h.resolveAired({ ok: true, eps: AIRED12 });
  await flush(10);
  assert.equal(countEp(h.ui.epEl.innerHTML), 3, '仍为在线线路 3 集');
  const names = epNames(h.ui.epEl.innerHTML);
  assert.deepEqual(names.slice(0, 3), ['标题1', '标题2', '标题3'], '初始可见页即真实集名');
  assert.equal(h.airedCalls.length, 1, '不重复请求 aired');
});

test('⑨ 纯集名标签（无「第N集」前缀）原样保留，不误显示番名', async () => {
  const h = makeHarness();
  await flush(2);
  h.resolveDetail({
    ok: true,
    lines: [{ line: 1, eps: [{ no: 1, label: '在线一' }, { no: 2, label: 'EP2 在线二' }] }],
  });
  await flush(14);
  assert.deepEqual(epNames(h.ui.epEl.innerHTML), ['在线一', '在线二'], '真实集名正常显示');
  assert.equal(h.ui.epEl.innerHTML.indexOf('测试番'), -1);
});
