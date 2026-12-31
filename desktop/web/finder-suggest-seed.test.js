'use strict';
/* 「去搜索挑一个源」带词跳转回归：
   ① 程序填词后 focus / ensurePinyin / 晚到联想都不弹下拉（联想抑制）；
   ② 用户随后真实敲键(input)联想恢复并 paint；
   ③ 慢的旧联想响应在 suppress 之后到达不重开（请求代数守卫）；
   ④ openFinder(seed) 不画发现首页、直接搜；openFinder('') 仍走首页；
   ⑤ 并发两次同 q 搜索前端只发一次 POST（in-flight 合并）。
   全部用真实模块 vm 加载 + 行为断言，不回读源码字符串。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));

/* ---------------- 联想抑制（真实 finder/suggest.js） ---------------- */
function makeSuggest() {
  const src = read('finder/suggest.js');
  let postCount = 0;
  const pending = [];
  function postStub(p, body) {
    postCount++;
    return new Promise((res, rej) => pending.push({ res, rej, path: p, body }));
  }
  function apiStub(p) {
    return Promise.resolve(String(p).indexOf('titles') >= 0 ? { items: [] } : {});
  }
  const input = {
    value: '',
    _l: {},
    addEventListener(t, fn) { (this._l[t] = this._l[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, ev) { (this._l[t] || []).forEach((fn) => fn(ev || { type: t, target: input })); },
    blur() {}, focus() {},
  };
  const sugBox = { hidden: true, innerHTML: '', addEventListener() {} };
  const goBtn = { onclick: null };
  const S = { AFMODE: 'dl' };
  const searchCalls = [];
  const C = {
    S, esc: (s) => String(s), escAttr: (s) => String(s),
    api: apiStub, post: postStub, input, sugBox, goBtn,
    search: { startSearch(q, m) { searchCalls.push([q, m]); } },
  };
  let pinyinResolve = null;
  const pinyinPromise = new Promise((res) => { pinyinResolve = res; });
  let idleCb = null;
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    setTimeout(fn) { fn(); return 0; },   /* debounce 同步执行，便于断言 */
    clearTimeout() {},
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    mhAnimeCoverSrc: (x) => x,
    requestIdleCallback(fn) { idleCb = fn; return 0; },
  };
  sandbox.window = sandbox;
  sandbox.safeImgUrl = (function () {
    const sb = {}; sb.window = sb; vm.createContext(sb);
    const s = read('core.js'); vm.runInContext(s.slice(s.indexOf('window.safeImgUrl')), sb);
    return sb.window.safeImgUrl;
  })();
  sandbox.MHLOAD = { pinyin() { return pinyinPromise; } };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'suggest.js' });
  const ctrl = sandbox.window.MHFINDER_SUGGEST(C);
  ctrl.bind();
  return {
    ctrl, input, sugBox, S, searchCalls, pending,
    get postCount() { return postCount; },
    resolvePinyin() { pinyinResolve({}); },
    fireIdle() { if (idleCb) idleCb(); },
  };
}

test('① seed 程序填词后 focus / ensurePinyin / 晚到联想都不弹下拉', async () => {
  const fx = makeSuggest();
  fx.input.value = '水星领航员 第一季';
  assert.equal(typeof fx.ctrl.suppress, 'function', 'suggest 控制器应导出 suppress');
  fx.ctrl.suppress();                       /* startSearch 会调用它 */
  assert.equal(fx.sugBox.hidden, true, 'suppress 后下拉保持隐藏');

  fx.input.dispatch('focus');               /* 程序填词后的聚焦 */
  assert.equal(fx.sugBox.hidden, true, 'focus 不得弹下拉');
  assert.equal(fx.postCount, 0, 'focus 不得触发远端联想请求');

  fx.fireIdle();                            /* 模拟空闲期 ensurePinyin 装载 */
  fx.resolvePinyin();                       /* 拼音词典异步 resolve */
  await tick();
  assert.equal(fx.sugBox.hidden, true, 'ensurePinyin 回调后不得弹下拉');
  assert.equal(fx.postCount, 0, 'ensurePinyin 回调不得触发联想请求');
});

test('② 用户随后真实输入(input)联想恢复并 paint', async () => {
  const fx = makeSuggest();
  fx.input.value = '水星领航员 第一季';
  fx.ctrl.suppress();
  assert.equal(fx.sugBox.hidden, true);

  fx.input.value = '水';                     /* 真实敲键 */
  fx.input.dispatch('input', { type: 'input', isComposing: false });
  assert.equal(fx.postCount, 1, '恢复后应发出一次联想请求');
  assert.equal(fx.sugBox.hidden, false, '真实输入后下拉应可弹出');

  fx.pending[0].res({ items: [{ name_cn: '水星领航员', name: '水星领航员' }] });
  await tick();
  assert.equal(fx.sugBox.hidden, false, '联想结果返回后保持显示');
  assert.ok(fx.sugBox.innerHTML.indexOf('水星领航员') >= 0, '联想结果应已 paint');
});

test('③ 慢的旧联想响应在 suppress 之后到达不重开下拉（代数守卫）', async () => {
  const fx = makeSuggest();
  fx.input.value = '水星';
  /* compositionend = 真实上屏，立即打远端（now=true） */
  fx.input.dispatch('compositionend', { type: 'compositionend' });
  assert.equal(fx.postCount, 1, '上屏应发出一次联想请求');
  const oldReq = fx.pending[0];
  assert.equal(fx.sugBox.hidden, false, '旧请求在途时下拉显示 loading');

  fx.ctrl.suppress();                       /* 开始搜索：抑制并联代 */
  assert.equal(fx.sugBox.hidden, true, 'suppress 立即关闭下拉');

  oldReq.res({ items: [{ name_cn: '水星领航员 第二季' }] });   /* 旧响应晚到 */
  await tick();
  assert.equal(fx.sugBox.hidden, true, '晚到的旧响应不得重开下拉');
  assert.equal(fx.sugBox.innerHTML, '', '晚到的旧响应不得 paint');
});

/* ---------------- openFinder 跳过首页绘制（真实 anime-finder.js） ---------------- */
function makeFinderForSeed() {
  function makeEl(tag) {
    const set = new Set();
    const children = [];
    const el = {
      tagName: tag || 'DIV', className: '', innerHTML: '', hidden: false, value: '',
      style: {}, dataset: {}, children, parentNode: null, isConnected: true, firstChild: null,
      onclick: null,
      classList: {
        add(...c) { c.forEach((x) => set.add(x)); },
        remove(...c) { c.forEach((x) => set.delete(x)); },
        contains(c) { return set.has(c); },
        toggle(c, f) {
          if (f === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
          if (f) set.add(c); else set.delete(c); return !!f;
        },
      },
      setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
      appendChild(c) { children.push(c); if (c) c.parentNode = el; return c; },
      insertBefore(c) { children.unshift(c); if (c) c.parentNode = el; return c; },
      removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); if (c) c.parentNode = null; return c; },
      querySelector() { return makeEl('DIV'); },
      querySelectorAll() { return []; },
      closest() { return null; }, focus() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
      contains(o) { return o === el; },
    };
    return el;
  }
  const body = makeEl('BODY');
  const document = {
    body,
    createElement: (t) => makeEl(t),
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains(el) { return el === body; },
  };
  const counters = { showHome: 0, startSearch: 0, lastQ: null, lastMode: null };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    document, setTimeout() { return 0; }, clearTimeout() {},
    MHUNDO: { push() {} }, ANIM: { floatIn() {}, paneIn() {} }, ICON: { svg() { return ''; } },
    MHEPLIST: { closePop() {} },
    MHPEEK: { attach() { return function () {}; }, syncTog() {}, toggle() {} },
    MHPLAYER: { isOpen() { return false; }, isDockedIn() { return false; }, isMini() { return false; }, shrinkToMini() { return false; }, close() {}, restoreMini() {} },
  };
  sandbox.window = sandbox;
  sandbox.MHFINDER_HOME = () => ({
    mount() {
      return {
        showHome() { counters.showHome++; }, dispose() {}, toggleQuarters() {}, showGroup() {},
        modData() { return { items: [], tip: '' }; }, retryTopic() {}, modOf() { return { title: '' }; },
        repaint() {}, restoreTopicView() { return true; }, stashHomeShelf() {}, paintHome() {},
        ensureShelf() {},
      };
    },
  });
  sandbox.MHFINDER_TOPIC = () => ({ showSeason() {}, showGroup() {}, say() {}, stashTopicView() {}, afPageIn() {}, restoreTopicView() { return true; } });
  sandbox.MHFINDER_RESULTS = () => ({ render() {}, showResultShell() {}, paintResults() {}, gotoPage() {}, setWork() {}, setFilter() {} });
  sandbox.MHFINDER_SEARCH = () => ({
    bindEvents() {},
    startSearch(q, m) { counters.startSearch++; counters.lastQ = q; counters.lastMode = m; },
    osTearDown() {}, setMode() {},
  });
  sandbox.MHFINDER_SUGGEST = () => ({ bind() {}, hide() {}, suppress() {} });
  vm.createContext(sandbox);
  vm.runInContext(read('anime-finder.js'), sandbox, { filename: 'anime-finder.js' });
  const ctx = {
    esc: (s) => String(s), escAttr: (s) => String(s),
    api: () => Promise.resolve({ ok: true }), post: () => Promise.resolve({ ok: true }),
    toast() {}, MHMOTION: { leave(el, cb) { if (cb) cb(); } }, escPush: () => function () {},
    SITES: [], openTorrentPick() {}, openSite() {}, copyText() {}, onsrcByName() {}, setLast() {},
  };
  const openFinder = sandbox.window.MHANIME_FINDER(ctx).openFinder;
  return { counters, openFinder };
}

test('④ openFinder(seed) 不画发现首页直接搜；openFinder("") 仍走首页', () => {
  const fx = makeFinderForSeed();
  fx.openFinder('水星领航员 第一季');
  assert.equal(fx.counters.showHome, 0, '带词跳转不应调用 home.showHome 全量绘制首页');
  assert.equal(fx.counters.startSearch, 1, '带词跳转应立即发起一次搜索');
  assert.equal(fx.counters.lastQ, '水星领航员 第一季', '应以 seed 作为搜索词');
  assert.equal(fx.counters.lastMode, 'dl', '应以资源下载模式开搜');

  fx.openFinder('');
  assert.equal(fx.counters.showHome, 1, '普通打开仍走发现首页');
  assert.equal(fx.counters.startSearch, 1, '普通打开不发起搜索');
});

/* ---------------- 并发同 q 搜索合并（真实 finder/search.js） ---------------- */
function makeSearch() {
  const src = read('finder/search.js');
  let postCount = 0;
  const pending = [];
  function postStub(p, body) {
    if (String(p).indexOf('/api/anime/resources') >= 0) postCount++;
    return new Promise((res, rej) => pending.push({ res, rej, path: p, body }));
  }
  const S = {
    TOPIC: 'home', AFMODE: 'dl', SEARCH_Q: '', HAS_RESULT: false, RES_Q: '',
    VIEW: { mode: 'home', mod: '' }, rows: [], OS_GEN: 0, BACKFROM: null, OS_QUIET: 0,
    PREV_TOPIC: null, TOPIC_STASH: null,
  };
  const C = {
    S, esc: (s) => String(s), escAttr: (s) => String(s),
    post: postStub, api: undefined, toast: { clear() {} },
    input: { value: '' }, goBtn: { disabled: false }, listEl: { hidden: false },
    filtersEl: { hidden: false }, cntEl: {}, errBox: { hidden: false, innerHTML: '' },
    afsubEl: { hidden: false }, worksEl: { hidden: false }, pageBar: { hidden: false, innerHTML: '' },
    modesEl: null, osBtn: { disabled: false }, sels: {},
    wrap: { querySelector() { return null; }, classList: { add() {}, remove() {} } },
    siteBox: null, backHomeBtn: null, onsrcByName() {},
    results: { render() {}, showResultShell() {}, paintResults() {}, gotoPage() {}, setWork() {}, setFilter() {} },
    topic: { say() {}, stashTopicView() {}, afPageIn() {}, restoreTopicView() { return true; } },
    home: { showHome() {}, dispose() {}, repaint() {}, restoreTopicView() { return true; } },
    setLast() {}, afHeadForResult() {},
    suggest: { hide() {}, suppress() {} },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, JSON, Date, isFinite,
    setTimeout() { return 0; }, clearTimeout() {}, dotsHtml() { return ''; },
    document: { body: { classList: { contains() { return false; } } } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'search.js' });
  const mod = sandbox.window.MHFINDER_SEARCH(C);
  return { mod, S, pending, get postCount() { return postCount; } };
}

test('⑤ 并发两次同 q 搜索前端只发一次 POST（in-flight 合并）', async () => {
  const fx = makeSearch();
  const p1 = fx.mod.doSearch('水星领航员');
  const p2 = fx.mod.doSearch('水星领航员');
  assert.equal(fx.postCount, 1, '同 q 并发只应发一次 POST');
  assert.equal(p1, p2, '两次调用应复用同一个 Promise');
  assert.equal(fx.pending.length, 1);
  fx.pending[0].res({ items: [] });
  await tick();
  /* settled 后释放：再搜同一个词应重新发一次（说明缓存已清、不会永久吞请求）。 */
  fx.mod.doSearch('水星领航员');
  assert.equal(fx.postCount, 2, 'solved 后同词再次搜索应重新发请求');
  fx.pending[1].res({ items: [] });
  await tick();
});
